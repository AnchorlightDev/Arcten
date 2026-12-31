/**
 * Reads what the Arcten plugin says about its server, every few minutes. The plugin writes it to a file,
 * which Arcten fetches through the node or the provider the server runs on. This is also how Arcten knows the plugin is running, and so
 * can be trusted with a restart countdown (see provider-restarts.ts). When the status names a new lag
 * report, that is fetched too and its cause worked out (see packages/core/src/lag-report.ts).
 */
import type postgres from "postgres";
import { COMPANION_FILE, COMPANION_STATUS_FILE, COMPANION_VERSION, parseCompanionStatus } from "@arcten/core/companion";
import { comparePluginVersions } from "@arcten/core/plugin-sites";
import { diagnoseLag, LAG_FOLDER, lagReportIds, MAX_LAG_PROFILE_BYTES, MAX_LAG_SCENE_BYTES, parseLagScene, sharedFreeze, type LagDiagnosis, type LagScene } from "@arcten/core/lag-report";
import { readSparkProfile, type SparkProfile } from "@arcten/core/spark-profile";
import { ServerControl } from "@arcten/core/server-control";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";

/** Servers read per run. The provider's service only runs four commands at a time, and countdowns need some of them. */
const BATCH = 2;
const NEXT_LOOK = "5 minutes";
/** The plugin writes every 30 seconds. An older file was left by a server that crashed. */
const FRESH_MS = 3 * 60_000;
const MAX_BYTES = 16 * 1024;
/** Reports older than this aren't news. */
const LAG_REPORT_AGE_MS = 7 * 86_400_000;
/** The first version that looks at the main thread itself during a freeze. */
const SEES_FREEZES = "1.5.0";

export function providerCompanionWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}) {
  const servers = new ServerControl(sql, runner, publish);
  type Server = { id: string; organization_id: string; connection_id: string | null; external_server_id: string };
  const fetchFile = async (b: Server, path: string, max: number) => {
    const { stream } = await servers.downloadFile(b.connection_id, b.external_server_id, path, max);
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of stream) chunks.push(chunk as Buffer);
    } catch {
      throw new RunnerError("provider_error", "The download was cut short.");
    }
    return Buffer.concat(chunks);
  };

  /** When other servers at the same place froze at the same moment, that says more than anything seen on one of them. */
  async function compareFreezes(b: Server, id: string) {
    const together = await sql<{ id: string; diagnosis: LagDiagnosis }[]>`
      WITH mine AS (SELECT * FROM external_lag_reports WHERE binding_id = ${b.id} AND report_key = ${id}),
      others AS (
        SELECT r.* FROM external_lag_reports r JOIN external_server_bindings o ON o.id = r.binding_id
        LEFT JOIN minecraft_servers theirs ON theirs.id = r.binding_id LEFT JOIN minecraft_servers own ON own.id = ${b.id}, mine
        WHERE r.binding_id <> ${b.id} AND r.organization_id = ${b.organization_id} AND r.kind = 'freeze'
          AND (o.connection_id = ${b.connection_id} OR theirs.node_id = own.node_id)
          -- One began before the other was over, give or take the plugin's timing.
          AND r.happened_at <= mine.happened_at + make_interval(secs => mine.worst_ms / 1000 + 2)
          AND mine.happened_at <= r.happened_at + make_interval(secs => r.worst_ms / 1000 + 2))
      SELECT id, diagnosis FROM others UNION ALL SELECT id, diagnosis FROM mine WHERE EXISTS (SELECT 1 FROM others)`;
    for (const r of together) {
      const shared = sharedFreeze(r.diagnosis);
      if (shared) await sql`UPDATE external_lag_reports SET headline = ${shared.headline}, diagnosis = ${sql.json(shared as never)} WHERE id = ${r.id}`;
    }
  }

  /** What still has to happen before a server runs the version of the plugin that Arcten comes with. */
  async function pendingVersion(b: Server): Promise<string> {
    const [there] = await sql`SELECT 1 FROM external_server_plugins WHERE binding_id = ${b.id} AND file_name = ${COMPANION_FILE}`;
    const [last] = await sql<{ status: string; item: string }[]>`
      SELECT u.status, i->>'status' AS item FROM external_plugin_updates u, jsonb_array_elements(u.items) i
      WHERE u.binding_id = ${b.id} AND i->>'site' = 'arcten' AND i->>'to' = ${COMPANION_VERSION} ORDER BY u.created_at DESC LIMIT 1`;
    const version = `Version ${COMPANION_VERSION}`;
    // The list of plugins is a moment behind an install.
    if (there || last?.item === "done") return `${version} is installed and loads when the server restarts.`;
    if (last?.item === "failed" || last?.status === "failed") return `${version} couldn't be installed. The server's Plugins page says why.`;
    if (last?.status === "queued" || last?.status === "installing") return `${version} is being installed. Restart the server after that to load it.`;
    return `${version} isn't installed yet. Arcten does that by itself, and it loads at the restart after that.`;
  }

  /** Fetch the newest report that Arcten doesn't have. The next look gets the one after it. */
  async function readLagReport(b: Server, ids: string[], plugin: string) {
    if (!ids.length) return 0;
    const known = new Set((await sql<{ report_key: string }[]>`SELECT report_key FROM external_lag_reports WHERE binding_id = ${b.id} AND report_key IN ${sql(ids)}`).map((r) => r.report_key));
    let id = "", scene: LagScene | null = null;
    for (id of ids.filter((i) => !known.has(i) && Date.now() - Number(i) < LAG_REPORT_AGE_MS)) {
      scene = parseLagScene(id, (await fetchFile(b, `${LAG_FOLDER}/${id}.json`, MAX_LAG_SCENE_BYTES)).toString("utf8"));
      if (scene) break;
    }
    if (!scene) return 0;
    let profile: SparkProfile | null = null;
    if (scene.profile) {
      try {
        profile = readSparkProfile(await fetchFile(b, `${LAG_FOLDER}/${id}.sparkprofile`, MAX_LAG_PROFILE_BYTES));
      } catch (err) {
        // Try again later when the provider is the problem. A file that can't be read stays that way.
        if (err instanceof RunnerError && err.code !== "not_found" && err.code !== "too_large") throw err;
      }
    }
    const diagnosis: LagDiagnosis = diagnoseLag(scene, profile);
    if (scene.kind === "freeze" && !scene.seen && !diagnosis.sure && (comparePluginVersions(plugin, SEES_FREEZES) ?? 0) < 0) {
      diagnosis.detail += ` This server runs version ${plugin} of the Arcten plugin, which can't look at a freeze while it happens. ${await pendingVersion(b)}`;
    }
    const added = await sql`
      INSERT INTO external_lag_reports (organization_id, binding_id, report_key, kind, happened_at, worst_ms, average_ms, players_online, entities, has_profile, headline, diagnosis)
      VALUES (${b.organization_id}, ${b.id}, ${id}, ${scene.kind}, ${scene.kind === "asked" ? scene.end : scene.at}, ${scene.worstMs}, ${scene.averageMs}, ${scene.online}, ${scene.entities}, ${profile !== null}, ${diagnosis.headline}, ${sql.json(diagnosis as never)})
      ON CONFLICT DO NOTHING`;
    if (added.count && scene.kind === "freeze") await compareFreezes(b, id);
    return added.count;
  }

  return async function readCompanions(): Promise<Record<string, number>> {
    const due = await sql<Server[]>`
      SELECT b.id, b.organization_id, b.connection_id, b.external_server_id
      FROM external_server_companions k
      JOIN external_server_bindings b ON b.id = k.binding_id
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE k.poll_after <= now() AND (b.connection_id IS NULL OR c.status = 'connected') AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes'
      ORDER BY k.poll_after LIMIT ${BATCH}`;
    let running = 0, lagReports = 0;
    await Promise.all(due.map(async (b) => {
      let status: ReturnType<typeof parseCompanionStatus> = null, error: string | null = null, reports: string[] = [];
      try {
        const text = (await fetchFile(b, COMPANION_STATUS_FILE, MAX_BYTES)).toString("utf8");
        status = parseCompanionStatus(text);
        if (status) reports = lagReportIds(text);
      } catch (err) {
        // No file: the server hasn't restarted since the plugin was put there.
        if (!(err instanceof RunnerError && err.code === "not_found")) error = err instanceof RunnerError ? err.message.slice(0, 300) : "The plugin's status couldn't be read.";
      }
      const live = status !== null && Math.abs(Date.now() - status.at.getTime()) < FRESH_MS;
      if (live) running++;
      await sql`
        UPDATE external_server_companions
        SET polled_at = now(), poll_after = now() + ${NEXT_LOOK}::interval, running = ${live}, error = ${error}
            ${status ? sql`, reported_at = ${status.at}, version = ${status.plugin}, spark = ${status.spark}, tps = ${status.tps?.[0] ?? null}, mspt = ${status.mspt}` : sql``}
        WHERE binding_id = ${b.id}`;
      // The plugin deletes old reports, so one that is gone was simply too old.
      await readLagReport(b, reports, status?.plugin ?? "").then((n) => { lagReports += n; }, (err) => { if (!(err instanceof RunnerError)) throw err; });
    }));
    return { read: due.length, running, lagReports };
  };
}
