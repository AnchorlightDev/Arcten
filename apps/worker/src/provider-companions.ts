/**
 * Reads what the Arcten plugin says about its server, every few minutes. The plugin writes it to a file,
 * which Arcten fetches through the node or the provider the server runs on. This is also how Arcten knows the plugin is running, and so
 * can be trusted with a restart countdown (see provider-restarts.ts). When the status names a new lag
 * report, that is fetched too and its cause worked out (see packages/core/src/lag-report.ts).
 */
import type postgres from "postgres";
import { COMPANION_STATUS_FILE, parseCompanionStatus } from "@arcten/core/companion";
import { diagnoseLag, LAG_FOLDER, lagReportIds, MAX_LAG_PROFILE_BYTES, MAX_LAG_SCENE_BYTES, parseLagScene, type LagDiagnosis, type LagScene } from "@arcten/core/lag-report";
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

  /** Fetch the newest report that Arcten doesn't have. The next look gets the one after it. */
  async function readLagReport(b: Server, ids: string[]) {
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
    const added = await sql`
      INSERT INTO external_lag_reports (organization_id, binding_id, report_key, kind, happened_at, worst_ms, average_ms, players_online, entities, has_profile, headline, diagnosis)
      VALUES (${b.organization_id}, ${b.id}, ${id}, ${scene.kind}, ${scene.kind === "asked" ? scene.end : scene.at}, ${scene.worstMs}, ${scene.averageMs}, ${scene.online}, ${scene.entities}, ${profile !== null}, ${diagnosis.headline}, ${sql.json(diagnosis as never)})
      ON CONFLICT DO NOTHING`;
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
      await readLagReport(b, reports).then((n) => { lagReports += n; }, (err) => { if (!(err instanceof RunnerError)) throw err; });
    }));
    return { read: due.length, running, lagReports };
  };
}
