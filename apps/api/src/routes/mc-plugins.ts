import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import type { Sql } from "../db.js";
import { ApiError, ErrorBody, forbidden, noContent, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { getVersion, listProjectVersions, pluginDir, searchPlugins, supportsPlugins } from "../modrinth.js";
import { mcHelpers } from "./minecraft-common.js";
import { Id } from "../schemas.js";

const Params = z.object({ orgId: Id, serverId: Id });

async function requireManage(sql: Sql, auth: AuthContext, orgId: string, serverId: string) {
  const s = await orgSubject(sql, auth, orgId);
  if (s.platformRole !== "none" || s.orgRole === "org_admin") return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId, target: { type: "minecraft_server", id: serverId }, permission: "mc.plugins.manage" })) return;
  throw forbidden("mc.plugins.manage");
}

const PluginFile = /^[\w.\-+ ()]{1,120}\.jar$/i;

export const mcPluginRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const { load, runOp } = mcHelpers(app);

  // ── Installed plugins ────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "List installed plugins/mods",
        params: Params,
        response: { 200: z.object({ dir: z.string(), supported: z.boolean(), plugins: z.array(z.object({ name: z.string(), size: z.number(), modifiedUnixMs: z.number() })) }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const r = await load(req.params.orgId, req.params.serverId);
      const dir = pluginDir(r.software);
      if (!supportsPlugins(r.software)) return { dir, supported: false, plugins: [] };
      const res = await runOp<{ plugins: { name: string; size: number; modifiedUnixMs: number }[] }>(r, "mc.plugins.list", { dir }, auth.userId, { timeoutS: 15 });
      return { dir, supported: true, plugins: res.plugins };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/install",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Install a plugin/mod from Modrinth by version",
        params: Params,
        body: z.object({ versionId: z.string().min(1).max(64) }),
        response: { 200: z.object({ filename: z.string(), size: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!supportsPlugins(r.software)) throw new ApiError(400, "no_plugins", "This server software doesn't support plugins or mods.");
      const v = await getVersion(req.body.versionId);
      if (!v.file) throw new ApiError(400, "no_file", "That Modrinth version has no downloadable file with a checksum.");
      const dir = pluginDir(r.software);
      const res = await runOp<{ filename: string; size: number }>(
        r, "mc.plugins.install", { dir, url: v.file.url, checksum: `sha512:${v.file.sha512}`, filename: v.file.filename }, auth.userId, { timeoutS: 120 },
      );
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.install", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { filename: res.filename, versionId: req.body.versionId, dir } });
      return res;
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/upload",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Upload a plugin/mod jar",
        params: Params,
        body: z.object({ filename: z.string().regex(PluginFile, "A .jar filename"), base64: z.string().min(1).max(80 * 1024 * 1024) }),
        response: { 200: z.object({ filename: z.string() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!supportsPlugins(r.software)) throw new ApiError(400, "no_plugins", "This server software doesn't support plugins or mods.");
      const dir = pluginDir(r.software);
      await runOp(r, "mc.files.write", { path: `${dir}/${req.body.filename}`, base64: req.body.base64 }, auth.userId, { scrub: true, timeoutS: 60 });
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.upload", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { filename: req.body.filename, dir } });
      return { filename: req.body.filename };
    },
  );

  app.delete(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/:filename",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Remove an installed plugin/mod",
        params: Params.extend({ filename: z.string().regex(PluginFile) }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      const dir = pluginDir(r.software);
      await runOp(r, "mc.plugins.delete", { dir, filename: req.params.filename }, auth.userId, { timeoutS: 15 });
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.remove", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { filename: req.params.filename, dir } });
      return noContent(reply);
    },
  );

  // ── Modrinth browse ──────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/search",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Search Modrinth for plugins/mods compatible with this server",
        params: Params,
        querystring: z.object({ q: z.string().trim().max(120).default(""), gameVersion: z.string().max(32).optional() }),
        response: { 200: z.object({ hits: z.array(z.object({ projectId: z.string(), slug: z.string(), title: z.string(), description: z.string(), downloads: z.number(), iconUrl: z.string().nullable(), projectType: z.string() })) }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!supportsPlugins(r.software)) return { hits: [] };
      const hits = await searchPlugins({ query: req.query.q, software: r.software, gameVersion: req.query.gameVersion ?? r.mc_version });
      return { hits };
    },
  );

  app.get(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/modrinth/:projectId/versions",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Modrinth versions of a project compatible with this server",
        params: Params.extend({ projectId: z.string().min(1).max(64) }),
        querystring: z.object({ gameVersion: z.string().max(32).optional() }),
        response: { 200: z.object({ versions: z.array(z.object({ id: z.string(), name: z.string(), versionNumber: z.string(), gameVersions: z.array(z.string()), datePublished: z.string(), hasFile: z.boolean() })) }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const r = await load(req.params.orgId, req.params.serverId);
      const versions = await listProjectVersions(req.params.projectId, r.software, req.query.gameVersion);
      return { versions: versions.map((v) => ({ id: v.id, name: v.name, versionNumber: v.versionNumber, gameVersions: v.gameVersions, datePublished: v.datePublished, hasFile: !!v.file })) };
    },
  );
};
