/**
 * Plugin updates for Minecraft servers: Arcten's own, whose `bindingId` is the server's id, and those at a
 * hosting provider.
 *
 * The worker does the work (see apps/worker/src/provider-plugins.ts). These routes show what it found,
 * ask it to look again, link a plugin to its page, and record the updates a person approves.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { pluginGitHub } from "@arcten/core/plugin-github";
import { datapackFromUrl, newestDatapack } from "@arcten/core/datapacks";
import { newestPlugin, PLUGIN_SITES, pluginPlatform, pluginRefFromUrl, PluginSiteError } from "@arcten/core/plugin-sites";
import { DEFAULT_RESTART_MINUTES, MAX_RESTART_COUNTDOWN_S, MIN_RESTART_COUNTDOWN_S, nextDailyRestart, quietestHour } from "@arcten/core/provider-restarts";
import type { Sql } from "../db.js";
import { ApiError, ErrorBody, notFound, requireAuth } from "../http.js";
import { Id } from "../schemas.js";
import { auditServer, serverAccess } from "../server-access.js";

const BindingParams = z.object({ orgId: Id, bindingId: Id });
const FileName = z.string().min(5).max(255).regex(/^[^/\\]+\.(jar|zip)$/i, "Name a .jar file, or a datapack's .zip file.");

const PluginOut = z.object({
  file: z.string(),
  /** A datapack is a .zip in the server's world. An update keeps its file name. */
  kind: z.enum(["plugin", "datapack"]),
  /** What the jar calls itself, or null when it isn't a plugin Arcten can read. For a datapack, the name on its page or else its file name. */
  name: z.string().nullable(),
  version: z.string().nullable(),
  /** The page the plugin comes from, or null when Arcten doesn't know. */
  source: z.object({
    site: z.enum(PLUGIN_SITES), title: z.string().nullable(), url: z.string().nullable(), iconUrl: z.string().nullable(),
    /** "checksum": the site knows this exact file. "website": the jar names this page. "link": a person linked it. "account": a GitHub account this organisation connected publishes a jar with this name. */
    matchedBy: z.enum(["checksum", "website", "link", "account"]),
  }).nullable(),
  /** The newest finished version for this server's Minecraft version. */
  latestVersion: z.string().nullable(),
  latestVersionId: z.string().nullable(),
  updateAvailable: z.boolean(),
  /** New versions are installed without asking, and load at the next restart. */
  autoUpdate: z.boolean(),
  /** The version the last update replaced, while Arcten can still put it back. */
  previous: z.object({
    version: z.string().nullable(), replacedAt: z.string(),
    /** What went wrong when the server started with the new version, if anything. */
    problem: z.string().nullable(),
  }).nullable(),
  /** Whether Arcten can install the newest version itself. When it can't, `note` says why. */
  installable: z.boolean(),
  /** What looking through the file for malware found. Null when it hasn't been looked at yet. */
  scan: z.object({
    /** "malware": a known kind. "suspicious": it does things malware does, but may be fine. "unread": it couldn't be opened completely. "clean": no known signs, which is no guarantee. */
    result: z.enum(["clean", "suspicious", "malware", "unread"]),
    /** What was found, in words. */
    signs: z.array(z.string()),
    /** Someone looked into this exact file and marked it as safe. */
    trusted: z.boolean(),
  }).nullable(),
  note: z.string().nullable(),
  error: z.string().nullable(),
});

export const RESTART = ["none", "now", "quiet"] as const;
const UpdateOut = z.object({
  /** "waiting": the plugins are in place and the restart is still to come. */
  status: z.enum(["queued", "installing", "waiting", "done", "failed", "cancelled"]),
  restart: z.enum(RESTART),
  /** When the restart at the quiet time falls. */
  restartAt: z.string().nullable(),
  requestedAt: z.string(),
  requestedBy: z.string().nullable(),
  note: z.string().nullable(),
  items: z.array(z.object({
    file: z.string(), name: z.string(), from: z.string().nullable(), to: z.string(), status: z.enum(["waiting", "done", "failed"]), newFile: z.string().nullable(), error: z.string().nullable(),
    /** The version from before the last update was put back. */
    undo: z.boolean().optional(),
    /** What a datapack is called. Its `name` is its file name. */
    title: z.string().optional(),
  })),
});

interface UpdateRow {
  status: z.infer<typeof UpdateOut>["status"]; restart: (typeof RESTART)[number]; restart_at: Date | null; created_at: Date; display_name: string | null;
  note: string | null; items: z.infer<typeof UpdateOut>["items"];
}
const toUpdate = (u: UpdateRow): z.infer<typeof UpdateOut> => ({
  status: u.status, restart: u.restart, restartAt: u.restart_at?.toISOString() ?? null, requestedAt: u.created_at.toISOString(), requestedBy: u.display_name ?? null, note: u.note, items: u.items,
});

/** The server's next quiet hour, from the player counts Arcten keeps. */
export const QuietOut = z.object({ at: z.string(), averagePlayers: z.number() }).nullable();

const ServerPluginsOut = z.object({
  /** False when this server's software doesn't load plugins from these sites. */
  supported: z.boolean(),
  plugins: z.array(PluginOut),
  /** Plugins a schedule turned off. Their jars are still on the server, but it doesn't load them. */
  disabled: z.array(z.object({ name: z.string(), version: z.string().nullable(), disabledAt: z.string() })),
  /** Whether a plugin that is new on this server starts with automatic updates on. */
  autoUpdateDefault: z.boolean(),
  checkedAt: z.string().nullable(),
  /** A check is waiting to run or running now. */
  checking: z.boolean(),
  error: z.string().nullable(),
  /** The update approved most recently. */
  update: UpdateOut.nullable(),
  quietTime: QuietOut,
});

interface Binding { id: string; connection_id: string | null; plugin_auto_update: boolean; organization_id: string; external_server_id: string; external_name: string; external_software: string | null; game_version: string | null }
interface Row {
  binding_id: string; file_name: string; kind: "plugin" | "datapack"; plugin_name: string | null; version: string | null; site: (typeof PLUGIN_SITES)[number] | null; project_id: string | null;
  matched_by: "checksum" | "website" | "link" | "account" | null; project_title: string | null; project_url: string | null; icon_url: string | null; latest_version: string | null; latest_version_id: string | null;
  update_available: boolean; auto_update: boolean; installable: boolean; note: string | null; error: string | null;
  kept_path: string | null; previous_version: string | null; replaced_at: Date | null; problem: string | null;
  sha512: string | null; scan_result: "clean" | "suspicious" | "malware" | "unread" | null; scan_signs: string[]; trusted: boolean;
}

/** What people know a datapack as, for an update's items. */
const titled = (p: Row) => (p.kind === "datapack" && p.project_title ? { title: p.project_title } : {});

/** Plugins together with the version Arcten can put back. */
const pluginRows = (sql: Sql, bindingIds: string[]) => sql<Row[]>`
  SELECT p.*, o.kept_path, o.previous_version, o.replaced_at, o.problem,
         EXISTS (SELECT 1 FROM trusted_plugin_files f JOIN external_server_bindings b ON b.organization_id = f.organization_id WHERE b.id = p.binding_id AND f.sha512 = p.sha512) AS trusted
  FROM external_server_plugins p
  LEFT JOIN external_plugin_previous o ON o.binding_id = p.binding_id AND o.file_name = p.file_name AND o.plugin_name = lower(p.plugin_name)
    -- Someone may have replaced a datapack by hand since, under the same name.
    AND (p.kind = 'plugin' OR o.sha512 = p.sha512)
  WHERE p.binding_id = ANY(${bindingIds}) ORDER BY p.kind DESC, lower(coalesce(p.plugin_name, p.file_name))`;

const toPlugin = (p: Row): z.infer<typeof PluginOut> => ({
  file: p.file_name, kind: p.kind, name: p.kind === "datapack" && p.plugin_name ? p.project_title ?? p.plugin_name.replace(/\.zip$/i, "") : p.plugin_name, version: p.version,
  source: p.site && p.matched_by ? { site: p.site, title: p.project_title, url: p.project_url, iconUrl: p.icon_url, matchedBy: p.matched_by } : null,
  latestVersion: p.latest_version, latestVersionId: p.latest_version_id, updateAvailable: p.update_available, autoUpdate: p.auto_update,
  previous: p.replaced_at ? { version: p.previous_version, replacedAt: p.replaced_at.toISOString(), problem: p.problem } : null,
  installable: p.installable, scan: p.scan_result && { result: p.scan_result, signs: p.scan_signs, trusted: p.trusted }, note: p.note, error: p.error,
});

export async function quietTime(sql: Sql, bindingId: string): Promise<z.infer<typeof QuietOut>> {
  const hours = await sql<{ hour: number; average: number; first: Date }[]>`
    SELECT extract(hour FROM sampled_at AT TIME ZONE 'UTC')::int AS hour, avg(players_online)::float8 AS average, min(sampled_at) AS first
    FROM external_server_player_samples WHERE binding_id = ${bindingId} AND sampled_at > now() - interval '14 days' GROUP BY 1`;
  const hour = quietestHour(hours, hours.length ? new Date(Math.min(...hours.map((h) => h.first.getTime()))) : null);
  if (hour === null) return null;
  const at = nextDailyRestart(new Date(), { useQuietest: true, quietestHourUtc: hour, time: "00:00", timeZone: "UTC" });
  return { at: at.toISOString(), averagePlayers: Math.round(hours.find((h) => h.hour === hour)!.average * 10) / 10 };
}

export const providerPluginRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const github = pluginGitHub(sql, app.deps.mk.key, { remember: false });

  async function findBinding(orgId: string, bindingId: string): Promise<Binding> {
    const [b] = await sql<Binding[]>`
      SELECT b.id, b.connection_id, b.plugin_auto_update, b.organization_id, b.external_server_id, b.external_name, b.external_software, coalesce(s.version, b.external_version) AS game_version
      FROM external_server_bindings b LEFT JOIN external_server_software s ON s.binding_id = b.id
      WHERE b.id = ${bindingId} AND b.organization_id = ${orgId}`;
    if (!b) throw notFound("Server");
    return b;
  }

  async function state(b: Binding): Promise<z.infer<typeof ServerPluginsOut>> {
    if (!pluginPlatform(b.external_software)) return { supported: false, plugins: [], disabled: [], autoUpdateDefault: false, checkedAt: null, checking: false, error: null, update: null, quietTime: null };
    const [plugins, [check], [u], quiet, disabled] = await Promise.all([
      pluginRows(sql, [b.id]),
      sql<{ checked_at: Date | null; due: boolean; error: string | null }[]>`SELECT checked_at, check_after <= now() AS due, error FROM external_server_plugin_checks WHERE binding_id = ${b.id}`,
      sql<UpdateRow[]>`
        SELECT u.status, u.restart, u.restart_at, u.created_at, u.note, u.items, who.display_name FROM external_plugin_updates u
        LEFT JOIN users who ON who.id = u.requested_by WHERE u.binding_id = ${b.id} ORDER BY u.created_at DESC LIMIT 1`,
      quietTime(sql, b.id),
      sql<{ plugin_name: string; version: string | null; disabled_at: Date }[]>`
        SELECT DISTINCT ON (lower(d.plugin_name)) d.plugin_name, d.version, d.disabled_at FROM external_disabled_plugins d
        -- An older version can still be put away while another one is on.
        WHERE d.binding_id = ${b.id} AND NOT EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = d.binding_id AND lower(p.plugin_name) = lower(d.plugin_name))
        ORDER BY lower(d.plugin_name), d.disabled_at DESC`,
    ]);
    return {
      supported: true, plugins: plugins.map(toPlugin), disabled: disabled.map((d) => ({ name: d.plugin_name, version: d.version, disabledAt: d.disabled_at.toISOString() })), autoUpdateDefault: b.plugin_auto_update, checkedAt: check?.checked_at?.toISOString() ?? null, checking: !check || check.due, error: check?.error ?? null, quietTime: quiet,
      update: u ? toUpdate(u) : null,
    };
  }

  app.get("/organizations/:orgId/providers/servers/:bindingId/plugins", {
    schema: {
      tags: ["Hosting Providers"], summary: "The plugins and datapacks on a server, where each comes from, and whether Hangar, Modrinth, SpigotMC, its GitHub releases or PGM Downloads have a newer version",
      params: BindingParams, response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "view");
    return state(b);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/plugins/check", {
    schema: {
      tags: ["Hosting Providers"], summary: "Look for plugin updates now. The check runs in the background: read the plugins again a few seconds later.",
      params: BindingParams, response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "plugins");
    await sql`INSERT INTO external_server_plugin_checks (binding_id) VALUES (${b.id}) ON CONFLICT (binding_id) DO UPDATE SET check_after = now()`;
    return state(b);
  });

  // --- Linking a plugin to its page ---

  /** Have every server that runs a plugin checked again. */
  const recheck = (orgId: string, pluginName: string) => sql`
    UPDATE external_server_plugin_checks SET check_after = now()
    WHERE binding_id IN (SELECT p.binding_id FROM external_server_plugins p JOIN external_server_bindings b ON b.id = p.binding_id
                         WHERE b.organization_id = ${orgId} AND lower(p.plugin_name) = ${pluginName.toLowerCase()})`;

  async function findPlugin(b: Binding, file: string): Promise<Row & { plugin_name: string }> {
    const [p] = await sql<Row[]>`SELECT * FROM external_server_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
    if (!p) throw notFound("Plugin");
    if (!p.plugin_name) throw new ApiError(409, "not_a_plugin", "Arcten can't read what this file is, so it can't be linked.");
    return p as Row & { plugin_name: string };
  }

  app.put("/organizations/:orgId/providers/servers/:bindingId/plugins/link", {
    schema: {
      tags: ["Hosting Providers"], summary: "Say which Modrinth, Hangar or SpigotMC page, GitHub repository or dl.pgm.fyi download a plugin comes from, or which Modrinth page a datapack does. Counts for the plugin, or the datapack with this file name, on every server of the organisation. Audited.",
      params: BindingParams, body: z.object({ file: FileName, url: z.string().max(500) }),
      response: { 200: ServerPluginsOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.requirePluginLinks(b);
    const p = await findPlugin(b, req.body.file);
    const typed = req.body.url.trim();
    const address = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`, pack = p.kind === "datapack", project = pack ? datapackFromUrl(address) : null;
    if (pack && !project) throw new ApiError(400, "invalid_plugin_page", "Paste the address of the datapack's page on modrinth.com. Arcten only updates datapacks from there.");
    const ref = project ? { site: "modrinth" as const, projectId: project } : pluginRefFromUrl(address);
    if (!ref) throw new ApiError(400, "invalid_plugin_page", "Paste the address of the plugin's page on modrinth.com, hangar.papermc.io or spigotmc.org, of its repository on github.com, or of its download on dl.pgm.fyi.");
    let page;
    try {
      page = pack ? await newestDatapack(ref.projectId, b.game_version) : await newestPlugin(ref, { platform: pluginPlatform(b.external_software) ?? "paper", gameVersion: b.game_version, currentFile: p.file_name, pluginName: p.plugin_name }, github(b.organization_id));
    } catch (err) {
      if (err instanceof PluginSiteError) throw new ApiError(502, "upstream_error", err.message);
      throw err;
    }
    if (!page) {
      throw new ApiError(400, "invalid_plugin_page", ref.site === "github"
        ? "Arcten can't see a repository at that address. If it is private, connect its GitHub account under Settings, Integrations first."
        : `There is no ${p.kind} at that address.`);
    }
    await sql`
      INSERT INTO external_plugin_links (organization_id, plugin_name, site, project_id, created_by)
      VALUES (${b.organization_id}, ${p.plugin_name.toLowerCase()}, ${ref.site}, ${ref.projectId}, ${auth.userId})
      ON CONFLICT (organization_id, plugin_name) DO UPDATE SET site = excluded.site, project_id = excluded.project_id, created_by = excluded.created_by, created_at = now()`;
    await recheck(b.organization_id, p.plugin_name);
    await auditServer(sql, req, b.organization_id, b, "provider.plugin.link", { plugin: p.plugin_name, site: ref.site, project: ref.projectId, title: page.title });
    return state(b);
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/plugins/link", {
    schema: {
      tags: ["Hosting Providers"], summary: "Remove the page a person linked a plugin to, on every server of the organisation. Audited.",
      params: BindingParams, querystring: z.object({ file: FileName }), response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.requirePluginLinks(b);
    const p = await findPlugin(b, req.query.file);
    const gone = await sql`DELETE FROM external_plugin_links WHERE organization_id = ${b.organization_id} AND plugin_name = ${p.plugin_name.toLowerCase()}`;
    if (!gone.count) throw notFound("Plugin link");
    await recheck(b.organization_id, p.plugin_name);
    await auditServer(sql, req, b.organization_id, b, "provider.plugin.unlink", { plugin: p.plugin_name });
    return state(b);
  });

  // --- Malware ---

  app.put("/organizations/:orgId/providers/servers/:bindingId/plugins/trust", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Mark a plugin or datapack that has signs of malware as safe, or take that back. Counts for this exact file on every server of the organisation, not for other versions of it. Audited.",
      params: BindingParams, body: z.object({ file: FileName, trusted: z.boolean() }),
      response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.requirePluginLinks(b);
    const { file, trusted } = req.body;
    const [p] = await sql<Row[]>`SELECT * FROM external_server_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
    if (!p) throw notFound("Plugin");
    if (!p.sha512 || (trusted && p.scan_result !== "malware" && p.scan_result !== "suspicious")) throw new ApiError(409, "nothing_to_trust", "Arcten found no signs of malware in this file.");
    if (trusted) await sql`INSERT INTO trusted_plugin_files (organization_id, sha512, file_name, created_by) VALUES (${b.organization_id}, ${p.sha512}, ${file}, ${auth.userId}) ON CONFLICT DO NOTHING`;
    else await sql`DELETE FROM trusted_plugin_files WHERE organization_id = ${b.organization_id} AND sha512 = ${p.sha512}`;
    await auditServer(sql, req, b.organization_id, b, trusted ? "provider.plugin.trust" : "provider.plugin.untrust", { file, sha512: p.sha512, found: p.scan_signs });
    return state(b);
  });

  // --- Automatic updates ---

  app.put("/organizations/:orgId/providers/servers/:bindingId/plugins/auto-update", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Turn automatic updates on or off for one plugin, or for every plugin on a server and those added later, but not its datapacks. New versions are installed when Arcten finds them and load at the next restart. Audited.",
      params: BindingParams, body: z.object({ /** Leave out for every plugin. */ file: FileName.optional(), enabled: z.boolean() }),
      response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "plugins");
    const { file, enabled } = req.body;
    if (file) {
      const done = await sql`UPDATE external_server_plugins SET auto_update = ${enabled} WHERE binding_id = ${b.id} AND file_name = ${file}`;
      if (!done.count) throw notFound("Plugin");
    } else {
      await sql`UPDATE external_server_plugins SET auto_update = ${enabled} WHERE binding_id = ${b.id} AND kind = 'plugin'`;
      // An own server's row follows minecraft_servers, so its setting is kept there.
      if (b.connection_id) await sql`UPDATE external_server_bindings SET plugin_auto_update = ${enabled} WHERE id = ${b.id}`;
      else await sql`UPDATE minecraft_servers SET plugin_auto_update = ${enabled} WHERE id = ${b.id}`;
      b.plugin_auto_update = enabled;
    }
    if (enabled) await sql`UPDATE external_server_plugin_checks SET check_after = now() WHERE binding_id = ${b.id}`;
    await auditServer(sql, req, b.organization_id, b, "provider.plugin.auto_update", { externalServerId: b.external_server_id, name: b.external_name, plugin: file ?? "all", enabled });
    return state(b);
  });

  // --- Updates ---

  app.get("/organizations/:orgId/providers/plugins/updates", {
    schema: {
      tags: ["Hosting Providers"], summary: "Every server with plugin updates, which plugins have one, and how far an approved update is. A server stays listed until its update has finished, and for ten minutes after.",
      params: z.object({ orgId: Id }),
      response: {
        200: z.array(z.object({
          bindingId: Id, name: z.string(),
          /** One of Arcten's own servers. `bindingId` is then the server's id. */
          own: z.boolean(),
          plugins: z.array(PluginOut), quietTime: QuietOut,
          /** An update is being installed, or is in place and waiting for its restart. */
          busy: z.boolean(),
          /** The update approved most recently, with what happened to each plugin. */
          update: UpdateOut.nullable(),
        })),
        403: ErrorBody,
      },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const bindings = await access.visible(await sql<{ id: string; connection_id: string | null; external_name: string }[]>`
      SELECT b.id, b.connection_id, b.external_name FROM external_server_bindings b
      WHERE b.organization_id = ${req.params.orgId} AND (
        EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = b.id AND p.update_available)
        OR EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = b.id
                   AND (u.status IN ('queued', 'installing', 'waiting') OR u.installed_at > now() - interval '10 minutes')))
      ORDER BY lower(b.external_name), b.id`);
    const ids = bindings.map((b) => b.id);
    if (!ids.length) return [];
    const [plugins, updates] = await Promise.all([
      pluginRows(sql, ids).then((rows) => rows.filter((p) => p.update_available)),
      sql<(UpdateRow & { binding_id: string })[]>`
        SELECT DISTINCT ON (u.binding_id) u.binding_id, u.status, u.restart, u.restart_at, u.created_at, u.note, u.items, who.display_name
        FROM external_plugin_updates u LEFT JOIN users who ON who.id = u.requested_by
        WHERE u.binding_id = ANY(${ids}) ORDER BY u.binding_id, u.created_at DESC`,
    ]);
    return Promise.all(bindings.map(async (b) => {
      const u = updates.find((x) => x.binding_id === b.id);
      return {
        bindingId: b.id, name: b.external_name, own: !b.connection_id, plugins: plugins.filter((p) => p.binding_id === b.id).map(toPlugin),
        busy: !!u && ["queued", "installing", "waiting"].includes(u.status), update: u ? toUpdate(u) : null, quietTime: await quietTime(sql, b.id),
      };
    }));
  });

  app.post("/organizations/:orgId/providers/plugins/update", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Approve plugin updates on one or several servers. Only the versions named here are installed. Each server gets its own line in the answer. Audited per server, and per plugin once installed.",
      params: z.object({ orgId: Id }),
      body: z.object({
        servers: z.array(z.object({ bindingId: Id, plugins: z.array(z.object({ file: FileName, versionId: z.string().min(1).max(100) })).min(1).max(200) })).min(1).max(50),
        /** A plugin loads when the server starts. "none": at its next restart, whenever that is. "now": restart after a warning. "quiet": restart at the server's quietest hour. */
        restart: z.enum(RESTART),
        /** How long players are warned before the restart. */
        delayMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(MAX_RESTART_COUNTDOWN_S / 60).default(DEFAULT_RESTART_MINUTES),
      }),
      response: { 200: z.object({ results: z.array(z.object({ bindingId: Id, name: z.string().nullable(), started: z.boolean(), error: z.string().nullable() })) }), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    await access.requireAny(req.body.servers.map((s) => s.bindingId), "plugins");
    const results = [];
    for (const wanted of req.body.servers) {
      let name: string | null = null;
      try {
        const b = await findBinding(req.params.orgId, wanted.bindingId);
        await access.require(b, "plugins");
        // A restart that comes with it is a restart all the same.
        if (req.body.restart !== "none") await access.require(b, "restart");
        name = b.external_name;
        const rows = new Map((await sql<Row[]>`SELECT * FROM external_server_plugins WHERE binding_id = ${b.id}`).map((p) => [p.file_name, p]));
        const items = [...new Map(wanted.plugins.map((w) => [w.file, w])).values()].map((w) => {
          const p = rows.get(w.file);
          if (!p?.update_available || !p.site || !p.project_id || !p.latest_version) throw new ApiError(409, "no_update", `There is no update for ${p?.plugin_name ?? w.file} any more.`);
          if (p.latest_version_id !== w.versionId) throw new ApiError(409, "version_changed", `A newer version of ${p.plugin_name} came out in the meantime. Look at the list again.`);
          if (!p.installable) throw new ApiError(409, "not_installable", `${p.plugin_name}: ${p.note ?? "Arcten can't download it."}`);
          return { file: p.file_name, name: p.plugin_name, ...titled(p), from: p.version, to: p.latest_version, versionId: w.versionId, site: p.site, projectId: p.project_id, status: "waiting", newFile: null, error: null };
        });
        const quiet = req.body.restart === "quiet" ? await quietTime(sql, b.id) : null;
        if (req.body.restart === "quiet" && !quiet) throw new ApiError(409, "quiet_time_unknown", "Arcten needs three days of player counts to know when this server is quiet. Choose another time to restart.");
        const added = await sql`
          INSERT INTO external_plugin_updates (binding_id, organization_id, requested_by, items, restart, countdown_seconds, restart_at)
          VALUES (${b.id}, ${b.organization_id}, ${auth.userId}, ${sql.json(items as never)}, ${req.body.restart}, ${req.body.delayMinutes * 60}, ${quiet?.at ?? null})
          ON CONFLICT DO NOTHING`;
        if (!added.count) throw new ApiError(409, "update_in_progress", "Plugin updates are already under way on this server.");
        await auditServer(sql, req, b.organization_id, b, "provider.plugin.update.approve", {
          externalServerId: b.external_server_id, name, restart: req.body.restart, restartAt: quiet?.at ?? null,
          plugins: items.map((i) => `${i.name} ${i.from ?? "?"} to ${i.to} (${i.site})`),
        });
        results.push({ bindingId: wanted.bindingId, name, started: true, error: null });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        results.push({ bindingId: wanted.bindingId, name, started: false, error: err.message });
      }
    }
    return { results };
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/plugins/undo", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Put back the version a plugin had before its last update. The old jar loads at the next restart. What the newer version changed in the plugin's own settings and data stays changed. Audited.",
      params: BindingParams,
      body: z.object({
        files: z.array(FileName).min(1).max(200),
        restart: z.enum(["none", "now"]),
        delayMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(MAX_RESTART_COUNTDOWN_S / 60).default(DEFAULT_RESTART_MINUTES),
      }),
      response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "plugins");
    if (req.body.restart !== "none") await access.require(b, "restart");
    const rows = new Map((await pluginRows(sql, [b.id])).map((p) => [p.file_name, p]));
    const items = [...new Set(req.body.files)].map((file) => {
      const p = rows.get(file);
      if (!p?.kept_path || !p.plugin_name) throw new ApiError(409, "nothing_to_undo", `Arcten has no older version of ${p?.project_title ?? p?.plugin_name ?? file} to put back.`);
      return {
        file, name: p.plugin_name, ...titled(p), from: p.version, to: p.previous_version ?? "the version before", versionId: "previous", site: p.site ?? "modrinth", projectId: p.project_id ?? "",
        status: "waiting", newFile: null, error: null, undo: true,
      };
    });
    const added = await sql.begin(async (tx) => {
      // The new versions are in place and only wait for their quiet restart: undoing one takes over from that.
      await tx`UPDATE external_plugin_updates SET status = 'done', note = 'The restart was dropped because an update was undone.' WHERE binding_id = ${b.id} AND status = 'waiting'`;
      return tx`
        INSERT INTO external_plugin_updates (binding_id, organization_id, requested_by, items, restart, countdown_seconds)
        VALUES (${b.id}, ${b.organization_id}, ${auth.userId}, ${tx.json(items as never)}, ${req.body.restart}, ${req.body.delayMinutes * 60}) ON CONFLICT DO NOTHING`;
    });
    if (!added.count) throw new ApiError(409, "update_in_progress", "Plugin updates are already under way on this server.");
    await auditServer(sql, req, b.organization_id, b, "provider.plugin.undo.approve", {
      externalServerId: b.external_server_id, name: b.external_name, restart: req.body.restart, plugins: items.map((i) => `${i.name} ${i.from ?? "?"} to ${i.to}`),
    });
    return state(b);
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/plugins/update", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Cancel plugin updates that haven't started, or the restart at the quiet time that would load them. Plugins already installed stay, and load at the next restart. Audited.",
      params: BindingParams, response: { 200: ServerPluginsOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const b = await findBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "plugins");
    const [u] = await sql<{ installed: boolean }[]>`
      UPDATE external_plugin_updates
      SET status = 'cancelled', note = CASE WHEN status = 'waiting' THEN 'The restart was cancelled. The new versions are in place and load when the server next restarts.' ELSE 'Cancelled before anything was changed.' END
      WHERE binding_id = ${b.id} AND status IN ('queued', 'waiting') RETURNING installed_at IS NOT NULL AS installed`;
    if (!u) throw notFound("Plugin update");
    await auditServer(sql, req, b.organization_id, b, "provider.plugin.update.cancel", { externalServerId: b.external_server_id, name: b.external_name, installed: u.installed });
    return state(b);
  });
};
