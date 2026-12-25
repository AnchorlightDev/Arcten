/**
 * Reads what the Arcten plugin says about its server, every few minutes. The plugin writes it to a file,
 * which Arcten fetches through the provider. This is also how Arcten knows the plugin is running, and so
 * can be trusted with a restart countdown (see provider-restarts.ts).
 */
import type postgres from "postgres";
import { COMPANION_STATUS_FILE, parseCompanionStatus } from "@arcten/core/companion";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";

/** Servers read per run. The provider's service only runs four commands at a time, and countdowns need some of them. */
const BATCH = 2;
const NEXT_LOOK = "5 minutes";
/** The plugin writes every 30 seconds. An older file was left by a server that crashed. */
const FRESH_MS = 3 * 60_000;
const MAX_BYTES = 16 * 1024;

export function providerCompanionWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET)) {
  return async function readCompanions(): Promise<Record<string, number>> {
    const due = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_companions k
      JOIN external_server_bindings b ON b.id = k.binding_id
      JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE k.poll_after <= now() AND c.status = 'connected' AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes'
      ORDER BY k.poll_after LIMIT ${BATCH}`;
    let running = 0;
    await Promise.all(due.map(async (b) => {
      let status: ReturnType<typeof parseCompanionStatus> = null, error: string | null = null;
      try {
        const { stream } = await runner.downloadFile(b.connection_id, b.external_server_id, COMPANION_STATUS_FILE, MAX_BYTES);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        status = parseCompanionStatus(Buffer.concat(chunks).toString("utf8"));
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
    }));
    return { read: due.length, running };
  };
}
