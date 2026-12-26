/**
 * The Arcten plugin and spark on external servers: where they are on, and turning them on and off.
 *
 * Turning them on queues the install as a plugin update, so the worker does it, with the same choice of
 * restart. From then on the worker keeps them there and up to date (see apps/worker/src/provider-plugins.ts).
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { COMPANION_VERSION, companionItems, companionUnsupported, isCompanionJar, sparkIncluded } from "@arcten/core/companion";
import { LAG_FOLDER, type LagDiagnosis } from "@arcten/core/lag-report";
import { comparePluginVersions } from "@arcten/core/plugin-sites";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { MAX_RESTART_COUNTDOWN_S, MIN_RESTART_COUNTDOWN_S } from "@arcten/core/provider-restarts";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id } from "../schemas.js";
import { QuietOut, quietTime, RESTART } from "./provider-plugins.js";

const CompanionOut = z.object({
  bindingId: Id,
  name: z.string(),
  software: z.string().nullable(),
  /** Why the Arcten plugin can't run on this server, or null when it can. */
  unsupported: z.string().nullable(),
  /** Arcten keeps the plugin, and spark where it is needed, on this server. */
  enabled: z.boolean(),
  /** The Arcten plugin's version in the plugins folder, or null when it isn't there. */
  installedVersion: z.string().nullable(),
  /** The version this Arcten installs. */
  latestVersion: z.string(),
  /** The plugin was running when Arcten last looked, a few minutes ago at most. */
  running: z.boolean(),
  runningVersion: z.string().nullable(),
  /** "included": part of the server's software. "installed": a jar in the plugins folder. */
  spark: z.enum(["included", "installed", "missing"]),
  /** Ticks per second over the last minute, 20 at best. Null on a proxy, or when the plugin isn't running. */
  tps: z.number().nullable(),
  /** How long a tick takes, in milliseconds. */
  mspt: z.number().nullable(),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Plugins are being installed, or are in place and waiting for a restart. */
  busy: z.boolean(),
  quietTime: QuietOut,
});

const LagReportOut = z.object({
  id: Id,
  /** "freeze": one long pause. "slow": low ticks per second for a while. "asked": someone asked for it. */
  kind: z.enum(["freeze", "slow", "asked"]),
  happenedAt: z.string(),
  worstMs: z.number(), averageMs: z.number(), playersOnline: z.number().int(), entities: z.number().int(),
  /** What caused it, in a few words. */
  headline: z.string(), detail: z.string(),
  /** False when the evidence doesn't point at one thing. */
  sure: z.boolean(),
  causes: z.array(z.object({
    kind: z.enum(["plugin", "game", "memory"]), name: z.string(), /** From 0 to 1. */ share: z.number(), ms: z.number(),
    method: z.string().nullable(), waiting: z.enum(["database", "web", "disk", "chunks"]).nullable(),
  })),
  /** Where in the world to look, with the players who were near. */
  places: z.array(z.object({ world: z.string(), x: z.number(), z: z.number(), what: z.string(), players: z.array(z.object({ name: z.string(), distance: z.number() })) })),
  /** spark's own file on the server, for spark's viewer. The plugin keeps the last five. */
  profilePath: z.string().nullable(),
});

interface Row {
  id: string; external_server_id: string; connection_id: string; external_name: string; software: string | null; version: string | null; enabled: boolean; busy: boolean;
  running: boolean | null; reported_version: string | null; tps: number | null; mspt: number | null; polled_at: Date | null; error: string | null;
  plugins: { file_name: string; plugin_name: string | null; version: string | null }[];
}

export const providerCompanionRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config } = app.deps;
  const runner = new ProviderRunnerClient(config.providerRunnerSocket);

  const load = (orgId: string, bindingId: string | null = null) => sql<Row[]>`
    SELECT b.id, b.external_server_id, b.connection_id, b.external_name, b.external_software AS software, coalesce(s.version, b.external_version) AS version, k.binding_id IS NOT NULL AS enabled,
           k.running AND k.polled_at > now() - interval '15 minutes' AND b.external_status = 'online' AS running, k.version AS reported_version, k.tps, k.mspt, k.polled_at, k.error,
           EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = b.id AND u.status IN ('queued', 'installing', 'waiting')) AS busy,
           coalesce((SELECT jsonb_agg(jsonb_build_object('file_name', p.file_name, 'plugin_name', p.plugin_name, 'version', p.version)) FROM external_server_plugins p WHERE p.binding_id = b.id), '[]') AS plugins
    FROM external_server_bindings b
    LEFT JOIN external_server_companions k ON k.binding_id = b.id
    LEFT JOIN external_server_software s ON s.binding_id = b.id
    WHERE b.organization_id = ${orgId} ${bindingId ? sql`AND b.id = ${bindingId}` : sql``}
    ORDER BY lower(b.external_name), b.id`;

  app.get("/organizations/:orgId/providers/companions", {
    schema: {
      tags: ["Hosting Providers"], summary: "The Arcten plugin and spark on each external server: where they are kept installed, whether the plugin is running, and what it reports",
      params: z.object({ orgId: Id }), response: { 200: z.array(CompanionOut), 403: ErrorBody },
    },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "providers.view");
    return Promise.all((await load(req.params.orgId)).map(async (r) => ({
      bindingId: r.id, name: r.external_name, software: r.software, unsupported: companionUnsupported(r.software, r.version), enabled: r.enabled,
      installedVersion: r.plugins.find((p) => isCompanionJar(p.file_name))?.version ?? null, latestVersion: COMPANION_VERSION,
      running: r.running ?? false, runningVersion: r.running ? r.reported_version : null,
      spark: sparkIncluded(r.software, r.version) ? "included" as const : r.plugins.some((p) => p.plugin_name?.toLowerCase() === "spark") ? "installed" as const : "missing" as const,
      tps: r.running ? r.tps : null, mspt: r.running ? r.mspt : null, checkedAt: r.polled_at?.toISOString() ?? null, error: r.error, busy: r.busy, quietTime: await quietTime(sql, r.id),
    })));
  });

  app.post("/organizations/:orgId/providers/companions", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Install the Arcten plugin on one or several external servers, with spark where the server doesn't include it, and keep both installed. Each server gets its own line in the answer. Audited per server.",
      params: z.object({ orgId: Id }),
      body: z.object({
        bindingIds: z.array(Id).min(1).max(50),
        /** A plugin loads when the server starts. "none": at its next restart, whenever that is. "now": restart after a warning. "quiet": restart at the server's quietest hour. */
        restart: z.enum(RESTART),
        /** How long players are warned before the restart. */
        delayMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(MAX_RESTART_COUNTDOWN_S / 60).default(5),
      }),
      response: { 200: z.object({ results: z.array(z.object({ bindingId: Id, name: z.string().nullable(), started: z.boolean(), error: z.string().nullable() })) }), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const { orgId } = req.params;
    demand(await orgSubject(sql, auth, orgId), "providers.operate");
    const results = [];
    for (const bindingId of new Set(req.body.bindingIds)) {
      let name: string | null = null;
      try {
        const [r] = await load(orgId, bindingId);
        if (!r) throw notFound("External server");
        name = r.external_name;
        const unsupported = companionUnsupported(r.software, r.version);
        if (unsupported) throw new ApiError(409, "not_supported", unsupported);
        const quiet = req.body.restart === "quiet" ? await quietTime(sql, r.id) : null;
        if (req.body.restart === "quiet" && !quiet) throw new ApiError(409, "quiet_time_unknown", "Arcten needs three days of player counts to know when this server is quiet. Choose another time to restart.");
        const items = companionItems({ software: r.software, version: r.version }, r.plugins);
        await sql.begin(async (tx) => {
          await tx`INSERT INTO external_server_companions (binding_id, enabled_by) VALUES (${r.id}, ${auth.userId}) ON CONFLICT DO NOTHING`;
          // The list of plugins can be hours old. The check looks at the folder itself and queues what is missing.
          await tx`INSERT INTO external_server_plugin_checks (binding_id) VALUES (${r.id}) ON CONFLICT (binding_id) DO UPDATE SET check_after = now()`;
          if (!items.length) return;
          const added = await tx`
            INSERT INTO external_plugin_updates (binding_id, organization_id, requested_by, items, restart, countdown_seconds, restart_at)
            VALUES (${r.id}, ${orgId}, ${auth.userId}, ${tx.json(items as never)}, ${req.body.restart}, ${req.body.delayMinutes * 60}, ${quiet?.at ?? null})
            ON CONFLICT DO NOTHING`;
          if (!added.count) throw new ApiError(409, "update_in_progress", "Plugin updates are under way on this server. Try again once they are done.");
        });
        await audit(sql, req, {
          organizationId: orgId, action: "provider.companion.enable", targetType: "external_server_binding", targetId: r.id, outcome: "success",
          metadata: { externalServerId: r.external_server_id, name, restart: req.body.restart, installs: items.map((i) => i.name) },
        });
        results.push({ bindingId, name, started: true, error: null });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        results.push({ bindingId, name, started: false, error: err.message });
      }
    }
    return { results };
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/lag-reports", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Lag noticed on an external server in the last 30 days, and what caused it, newest first. The Arcten plugin has to be running there.",
      params: z.object({ orgId: Id, bindingId: Id }), response: { 200: z.array(LagReportOut), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "providers.view");
    const [server] = await sql`SELECT 1 FROM external_server_bindings WHERE id = ${req.params.bindingId} AND organization_id = ${req.params.orgId}`;
    if (!server) throw notFound("External server");
    const rows = await sql<{ id: string; report_key: string; kind: "freeze" | "slow" | "asked"; happened_at: Date; worst_ms: number; average_ms: number; players_online: number; entities: number; has_profile: boolean; diagnosis: LagDiagnosis }[]>`
      SELECT id, report_key, kind, happened_at, worst_ms, average_ms, players_online, entities, has_profile, diagnosis
      FROM external_lag_reports WHERE binding_id = ${req.params.bindingId} ORDER BY happened_at DESC LIMIT 20`;
    return rows.map((r) => ({
      id: r.id, kind: r.kind, happenedAt: r.happened_at.toISOString(), worstMs: r.worst_ms, averageMs: r.average_ms, playersOnline: r.players_online, entities: r.entities,
      profilePath: r.has_profile ? `${LAG_FOLDER}/${r.report_key}.sparkprofile` : null, ...r.diagnosis,
    }));
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/lag-reports", {
    schema: {
      tags: ["Hosting Providers"], summary: "Have the Arcten plugin make a lag report of the last few minutes now. It shows in the list a minute or two later. Audited.",
      params: z.object({ orgId: Id, bindingId: Id }), response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "providers.operate");
    const [r] = await load(req.params.orgId, req.params.bindingId);
    if (!r) throw notFound("External server");
    if (!r.enabled || !r.running || /velocity/i.test(r.software ?? "")) throw new ApiError(409, "plugin_not_running", "Lag reports need the Arcten plugin running on a Paper or Purpur server.");
    if ((comparePluginVersions(r.reported_version, "1.1.0") ?? -1) < 0) throw new ApiError(409, "plugin_outdated", "The server runs an older Arcten plugin. The new one loads at the next restart.");
    try {
      await runner.consoleSend(r.connection_id, r.external_server_id, "arcten report");
    } catch (err) {
      if (!(err instanceof RunnerError)) throw err;
      throw new ApiError(502, "provider_error", err.message);
    }
    // The plugin mentions the report in its status file, which it writes every 30 seconds.
    await sql`UPDATE external_server_companions SET poll_after = now() + interval '45 seconds' WHERE binding_id = ${r.id}`;
    await audit(sql, req, {
      organizationId: req.params.orgId, action: "provider.companion.lag_report", targetType: "external_server_binding", targetId: r.id, outcome: "success",
      metadata: { externalServerId: r.external_server_id, name: r.external_name },
    });
    return noContent(reply);
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/companion", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Take the Arcten plugin off an external server and stop keeping it installed. A running server keeps it loaded until it restarts. spark stays. Audited.",
      params: z.object({ orgId: Id, bindingId: Id }), response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "providers.manage");
    const [r] = await load(req.params.orgId, req.params.bindingId);
    if (!r?.enabled) throw notFound("Arcten plugin");
    const [busy] = await sql`SELECT 1 FROM external_plugin_updates WHERE binding_id = ${r.id} AND status IN ('queued', 'installing')`;
    if (busy) throw new ApiError(409, "update_in_progress", "Plugins are being installed on this server. Try again once that is done.");
    try {
      const jars = (await runner.listFiles(r.connection_id, r.external_server_id, "/plugins")).filter((e) => !e.isDirectory && isCompanionJar(e.name));
      for (const jar of jars) {
        await runner.deleteFile(r.connection_id, r.external_server_id, `/plugins/${jar.name}`);
        await sql`DELETE FROM external_server_plugins WHERE binding_id = ${r.id} AND file_name = ${jar.name}`;
      }
    } catch (err) {
      if (!(err instanceof RunnerError)) throw err;
      throw new ApiError(502, "provider_error", `The plugin couldn't be removed, so nothing was changed. ${err.message}`);
    }
    await sql`DELETE FROM external_server_companions WHERE binding_id = ${r.id}`;
    await sql`UPDATE external_server_plugin_checks SET check_after = now() WHERE binding_id = ${r.id}`;
    await audit(sql, req, {
      organizationId: req.params.orgId, action: "provider.companion.disable", targetType: "external_server_binding", targetId: r.id, outcome: "success",
      metadata: { externalServerId: r.external_server_id, name: r.external_name },
    });
    return noContent(reply);
  });
};
