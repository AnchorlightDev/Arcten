import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import type { Sql } from "../db.js";
import { ApiError, ErrorBody, forbidden, noContent, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { refuseMalware } from "../plugin-scan.js";
import { getVersion, latestSparkMod, listProjectVersions, pluginDir, projectInfo, searchPlugins, supportsPlugins } from "../modrinth.js";
import { hasUpdate, pluginUpdates, type PluginRow } from "../plugin-updates.js";
import { resolveSpigotDownload, searchSpigot, spigotFilename, spigotLatestVersion, spigotResource, supportsSpigot } from "../spiget.js";
import { mcHelpers } from "./minecraft-common.js";
import { Id } from "../schemas.js";
import { newId } from "../security.js";

const Params = z.object({ orgId: Id, serverId: Id });

async function requireManage(sql: Sql, auth: AuthContext, orgId: string, serverId: string) {
  const s = await orgSubject(sql, auth, orgId);
  if ((s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes("mc.plugins.manage"))) return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_server", id: serverId }, permission: "mc.plugins.manage" })) return;
  throw forbidden("mc.plugins.manage");
}

const PluginFile = /^[\w.\-+ ()]{1,120}\.jar$/i;

const PluginOut = z.object({
  name: z.string(), size: z.number(), modifiedUnixMs: z.number(),
  source: z.enum(["modrinth", "spigot"]).nullable(), projectId: z.string().nullable(), title: z.string().nullable(), iconUrl: z.string().nullable(), pageUrl: z.string().nullable(),
  version: z.string().nullable(), latestVersion: z.string().nullable(), updateAvailable: z.boolean(), autoUpdate: z.boolean(),
  restartToApply: z.boolean(), lastError: z.string().nullable(),
});

function pluginOut(p: PluginRow | undefined, startedAt: Date | null) {
  if (!p) return { source: null, projectId: null, title: null, iconUrl: null, pageUrl: null, version: null, latestVersion: null, updateAvailable: false, autoUpdate: false, restartToApply: false, lastError: null };
  return {
    source: p.source, projectId: p.project_id, title: p.project_title, iconUrl: p.icon_url,
    pageUrl: p.source === "spigot" ? `https://www.spigotmc.org/resources/${p.project_id}/` : `https://modrinth.com/project/${p.project_id}`,
    version: p.version_number, latestVersion: p.latest_version_number, updateAvailable: hasUpdate(p), autoUpdate: p.auto_update,
    restartToApply: !!p.applied_at && (!startedAt || new Date(p.applied_at) > new Date(startedAt)), lastError: p.last_error,
  };
}

export const mcPluginRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const { load, runOp, select } = mcHelpers(app);
  const updates = pluginUpdates(sql, runOp);

  // Plugins of Paper, Purpur and Velocity servers are checked and updated by the worker, together with those of
  // servers at a hosting provider (see provider-plugins.ts there). Mods stay here.
  const SHARED = new Set(["paper", "purpur", "velocity"]);
  /** Something in the plugins folder changed: have the worker read it again. */
  async function recheck(r: { id: string; software: string }) {
    if (!SHARED.has(r.software)) return;
    await sql`
      INSERT INTO external_server_plugin_checks (binding_id, check_after) VALUES (${r.id}, now())
      ON CONFLICT (binding_id) DO UPDATE SET check_after = now()`;
  }

  // Background check: each server's mods every 6 hours, applying updates marked automatic.
  // Claiming via plugins_checked_at keeps several API processes from checking the same server.
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  async function sweep() {
    if (running) return;
    running = true;
    try {
      const due = await sql<{ id: string }[]>`
        UPDATE minecraft_servers m SET plugins_checked_at = now()
        WHERE m.id IN (
          SELECT m2.id FROM minecraft_servers m2 JOIN nodes n ON n.id = m2.node_id
          WHERE m2.deleted_at IS NULL AND m2.edition = 'java' AND m2.software NOT IN ('vanilla', 'paper', 'purpur', 'velocity') AND n.connection_state = 'connected'
            AND (m2.plugins_checked_at IS NULL OR m2.plugins_checked_at < now() - interval '6 hours')
          ORDER BY m2.plugins_checked_at NULLS FIRST LIMIT 10)
        RETURNING m.id`;
      for (const { id } of due) {
        const [r] = await select(sql`m.id = ${id}`);
        if (!r) continue;
        const res = await updates.check(r, null, { applyAuto: true }).catch((e: Error) => { app.log.warn({ server: id, err: e.message }, "plugin update check failed"); return null; });
        if (res?.applied.length) {
          await sql`INSERT INTO audit_events (id, organization_id, actor_user_id, actor_label, action, target_type, target_id, outcome, ip_address, correlation_id, metadata)
                    VALUES (${newId()}, ${r.organization_id}, NULL, 'plugin-updater', 'minecraft.plugin.auto_update', 'minecraft_server', ${r.id}, 'success', NULL, ${newId()}, ${sql.json({ files: res.applied })})`.catch(() => {});
        }
      }
    } catch (e) {
      app.log.warn({ err: (e as Error).message }, "plugin update sweep failed");
    } finally {
      running = false;
    }
  }
  if (!process.env.VITEST) {
    app.addHook("onReady", async () => { timer = setInterval(() => void sweep(), 10 * 60_000); timer.unref(); setTimeout(() => void sweep(), 60_000).unref(); });
    app.addHook("onClose", async () => { if (timer) clearInterval(timer); });
  }

  // ── Installed plugins ────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "List installed plugins/mods",
        params: Params,
        response: { 200: z.object({
          dir: z.string(), supported: z.boolean(), spigotSupported: z.boolean(), autoUpdateDefault: z.boolean(), checkedAt: z.string().nullable(),
          plugins: z.array(PluginOut), sparkInstallAvailable: z.boolean(), sparkInstalled: z.boolean(), serverStopped: z.boolean(),
        }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const r = await load(req.params.orgId, req.params.serverId);
      const dir = pluginDir(r.software);
      const base = { dir, spigotSupported: supportsSpigot(r.software), autoUpdateDefault: !!r.plugin_auto_update, checkedAt: r.plugins_checked_at ? new Date(r.plugins_checked_at).toISOString() : null };
      if (!supportsPlugins(r.software)) return { ...base, supported: false, plugins: [], sparkInstallAvailable: false, sparkInstalled: false, serverStopped: false };
      const res = { plugins: await updates.listJars(r, auth.userId) };
      const tracked = new Map((await updates.rows(r.id)).map((p) => [p.filename, p]));
      const sparkCompatible = r.edition === "java" && (["fabric", "forge", "neoforge"] as string[]).includes(r.software);
      return {
        ...base, supported: true,
        plugins: res.plugins.map((j) => {
          const t = tracked.get(j.name);
          // A tracked Modrinth record only describes this jar while the file's hash still matches.
          const p = t && (t.source === "spigot" || !j.sha512 || !t.sha512 || t.sha512 === j.sha512) ? t : undefined;
          return { name: j.name, size: j.size, modifiedUnixMs: j.modifiedUnixMs, ...pluginOut(p, r.started_at) };
        }),
        sparkInstallAvailable: sparkCompatible && /^\d+\.\d+(?:\.\d+)?$/.test(r.mc_version),
        sparkInstalled: sparkCompatible && res.plugins.some((plugin) => /^spark(?:[-_. ]|\.jar)/i.test(plugin.name)),
        serverStopped: r.observed_state === "stopped" && r.desired_state === "stopped" && r.pending_operation_id == null,
      };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/install-spark",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Install the latest stable Spark mod compatible with this Minecraft server",
        params: Params,
        response: { 200: z.object({ filename: z.string(), size: z.number(), version: z.string() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (r.edition !== "java" || !(["fabric", "forge", "neoforge"] as string[]).includes(r.software)) {
        throw new ApiError(400, "spark_mod_unsupported", "Spark auto-install is available for Fabric, Forge, and NeoForge servers.");
      }
      if (r.observed_state !== "stopped" || r.desired_state !== "stopped" || r.pending_operation_id != null) {
        throw new ApiError(409, "server_must_be_stopped", "Stop the server and wait for pending operations before installing a mod.");
      }
      const installed = await runOp<{ plugins: { name: string }[] }>(r, "mc.plugins.list", { dir: "mods" }, auth.userId, { timeoutS: 15 });
      if (installed.plugins.some((plugin) => /^spark(?:[-_. ]|\.jar)/i.test(plugin.name))) {
        throw new ApiError(409, "spark_already_installed", "A Spark mod file is already present. Remove or update it from the mods page first.");
      }
      const version = await latestSparkMod(r.software, r.mc_version);
      if (!version?.file) throw new ApiError(404, "spark_version_unavailable", `No stable Spark mod build is currently available for ${r.software} on Minecraft ${r.mc_version}.`);
      const result = await runOp<{ filename: string; size: number }>(r, "mc.plugins.install", {
        dir: "mods", url: version.file.url, checksum: `sha512:${version.file.sha512}`, filename: version.file.filename,
      }, auth.userId, { timeoutS: 120 });
      await recheck(r);
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.spark.install", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { filename: result.filename, version: version.versionNumber, minecraftVersion: r.mc_version, software: r.software } });
      return { ...result, version: version.versionNumber };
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
      const projects = await projectInfo([v.projectId]).catch(() => ({} as Awaited<ReturnType<typeof projectInfo>>));
      await updates.record(r, { filename: res.filename, sha512: v.file.sha512, source: "modrinth", project_id: v.projectId, project_title: projects[v.projectId]?.title ?? null, icon_url: projects[v.projectId]?.iconUrl ?? null, version_id: v.id, version_number: v.versionNumber });
      await recheck(r);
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
      await refuseMalware(sql, req.params.orgId, `${dir}/${req.body.filename}`, Buffer.from(req.body.base64, "base64"));
      await runOp(r, "mc.files.write", { path: `${dir}/${req.body.filename}`, base64: req.body.base64 }, auth.userId, { scrub: true, timeoutS: 60 });
      await recheck(r);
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
      await sql`DELETE FROM mc_plugins WHERE server_id = ${r.id} AND filename = ${req.params.filename}`;
      await recheck(r);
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
  // ── Updates ──────────────────────────────────────────────────────────────────
  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/check-updates",
    {
      schema: {
        tags: ["Minecraft"], summary: "Check installed plugins/mods for newer versions now",
        params: Params,
        response: { 200: z.object({ checked: z.number(), updates: z.number(), applied: z.array(z.string()), errors: z.array(z.string()) }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      return updates.check(r, auth.userId, { applyAuto: false });
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/:filename/update",
    {
      schema: {
        tags: ["Minecraft"], summary: "Update one plugin/mod to its newest compatible version (loads on next restart)",
        params: Params.extend({ filename: z.string().regex(PluginFile) }),
        response: { 200: z.object({ filename: z.string(), version: z.string() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      const [p] = await sql<PluginRow[]>`SELECT * FROM mc_plugins WHERE server_id = ${r.id} AND filename = ${req.params.filename}`;
      if (!p) throw new ApiError(404, "not_tracked", "Arcten doesn't know where this jar came from, so it can't update it. Check for updates first, or reinstall it from Modrinth or SpigotMC.");
      const res = await updates.update(r, p, auth.userId);
      await recheck(r);
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.update", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { from: p.filename, to: res.filename, version: res.version, source: p.source } });
      return res;
    },
  );

  app.put(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/:filename/auto-update",
    {
      schema: {
        tags: ["Minecraft"], summary: "Turn automatic updates on or off for one plugin/mod",
        params: Params.extend({ filename: z.string().regex(PluginFile) }),
        body: z.object({ enabled: z.boolean() }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      const done = await sql`UPDATE mc_plugins SET auto_update = ${req.body.enabled}, updated_at = now() WHERE server_id = ${r.id} AND filename = ${req.params.filename} RETURNING 1`;
      if (SHARED.has(r.software)) {
        const same = await sql`UPDATE external_server_plugins SET auto_update = ${req.body.enabled} WHERE binding_id = ${r.id} AND file_name = ${req.params.filename} RETURNING 1`;
        if (same.length) return noContent(reply);
      }
      if (!done.length) throw new ApiError(404, "not_tracked", "Arcten doesn't know where this jar came from, so it can't update it automatically.");
      return noContent(reply);
    },
  );

  app.put(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/auto-update",
    {
      schema: {
        tags: ["Minecraft"], summary: "Default automatic updates for newly installed plugins (optionally apply to all)",
        params: Params,
        body: z.object({ enabled: z.boolean(), applyToAll: z.boolean().default(false) }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      await sql`UPDATE minecraft_servers SET plugin_auto_update = ${req.body.enabled} WHERE id = ${r.id}`;
      if (req.body.applyToAll) await sql`UPDATE external_server_plugins SET auto_update = ${req.body.enabled} WHERE binding_id = ${r.id} AND kind = 'plugin'`;
      if (req.body.applyToAll) await sql`UPDATE mc_plugins SET auto_update = ${req.body.enabled}, updated_at = now() WHERE server_id = ${r.id}`;
      await recheck(r);
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.auto_update_setting", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { enabled: req.body.enabled, applyToAll: req.body.applyToAll } });
      return noContent(reply);
    },
  );

  // ── SpigotMC ─────────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/spigot/search",
    {
      schema: {
        tags: ["Minecraft"], summary: "Search SpigotMC (via Spiget) for plugins",
        params: Params,
        querystring: z.object({ q: z.string().trim().max(120).default("") }),
        response: { 200: z.object({ hits: z.array(z.object({ resourceId: z.number(), title: z.string(), description: z.string(), downloads: z.number(), iconUrl: z.string().nullable(), installable: z.boolean(), reason: z.string().nullable(), pageUrl: z.string() })) }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!supportsSpigot(r.software)) return { hits: [] };
      return { hits: await searchSpigot(req.query.q) };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/plugins/install-spigot",
    {
      schema: {
        tags: ["Minecraft"], summary: "Install a free SpigotMC plugin (its latest version)",
        params: Params,
        body: z.object({ resourceId: z.number().int().positive() }),
        response: { 200: z.object({ filename: z.string(), size: z.number(), version: z.string() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!supportsSpigot(r.software)) throw new ApiError(400, "spigot_unsupported", "SpigotMC plugins run on Paper and Purpur servers.");
      const id = req.body.resourceId;
      const [res, latest] = await Promise.all([spigotResource(id), spigotLatestVersion(id)]);
      if (!res.installable) throw new ApiError(409, "spigot_not_installable", res.reason ?? "This SpigotMC resource can't be downloaded automatically.");
      const dl = await resolveSpigotDownload(id);
      const filename = spigotFilename(res.name, latest.name, id);
      const out = await runOp<{ filename: string; size: number }>(r, "mc.plugins.install", { dir: pluginDir(r.software), url: dl.url, checksum: `sha512:${dl.sha512}`, filename }, auth.userId, { timeoutS: 120 });
      await updates.record(r, { filename, sha512: dl.sha512, source: "spigot", project_id: String(id), project_title: res.name, icon_url: res.iconUrl, version_id: latest.id, version_number: latest.name });
      await recheck(r);
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.plugin.install", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { filename, source: "spigot", resourceId: id, version: latest.name } });
      return { ...out, version: latest.name };
    },
  );
};
