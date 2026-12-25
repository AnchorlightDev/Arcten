/** Keeps discovered servers up to date, and deletes logins whose connection no longer exists. */
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";

export function providerSyncWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET)) {
  return async function syncProviders(): Promise<Record<string, number>> {
    // Covers connections removed while the runner was down, and organisations that were deleted.
    let removed = 0;
    const saved = await runner.listConnections().catch(() => null);
    if (saved === null) return { runnerUnavailable: 1 };
    if (saved.length) {
      const known = new Set((await sql<{ id: string }[]>`SELECT id FROM hosting_provider_connections WHERE id = ANY(${saved}::uuid[])`).map((r) => r.id));
      for (const id of saved.filter((x) => !known.has(x))) {
        await runner.removeConnection(id);
        removed++;
      }
    }

    const connections = await sql<{ id: string; organization_id: string }[]>`
      SELECT id, organization_id FROM hosting_provider_connections
      WHERE status = 'connected' AND (last_sync_at IS NULL OR last_sync_at < now() - interval '50 seconds')
      ORDER BY last_sync_at ASC NULLS FIRST LIMIT 5`;
    let synced = 0;
    let errors = 0;
    for (const conn of connections) {
      try {
        const servers = await runner.listServers(conn.id);
        // Servers missing from the list are left alone: one bad response must not remove anything.
        for (const s of servers) {
          await sql`
            UPDATE external_server_bindings
            SET external_name = ${s.name}, external_status = ${s.status}, external_address = ${s.address}, external_port = ${s.port},
                external_metadata = external_metadata || ${sql.json({ playersOnline: s.playersOnline, maxPlayers: s.maxPlayers })},
                last_seen_at = now(), updated_at = now()
            WHERE connection_id = ${conn.id} AND external_server_id = ${s.id}`;
        }
        await sql`UPDATE hosting_provider_connections SET last_sync_at = now(), last_sync_error = NULL, updated_at = now() WHERE id = ${conn.id}`;
        // This runs every minute, so an hourly entry is enough.
        await sql`
          INSERT INTO provider_sync_history (id, connection_id, organization_id, sync_type, status, servers_found, started_at, completed_at)
          SELECT gen_random_uuid(), ${conn.id}, ${conn.organization_id}, 'periodic', 'completed', ${servers.length}, now(), now()
          WHERE NOT EXISTS (SELECT 1 FROM provider_sync_history WHERE connection_id = ${conn.id} AND started_at > now() - interval '1 hour')`;
        synced++;
      } catch (err) {
        const signedOut = err instanceof RunnerError && err.code === "not_signed_in";
        await sql`
          UPDATE hosting_provider_connections
          SET last_sync_error = ${err instanceof RunnerError ? err.message.slice(0, 500) : "Sync failed."},
              status = CASE WHEN ${signedOut} THEN 'authentication_required' ELSE status END, updated_at = now()
          WHERE id = ${conn.id}`;
        errors++;
      }
    }
    return { synced, errors, removed };
  };
}
