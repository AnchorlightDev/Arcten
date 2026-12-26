/** Keeps discovered servers up to date, and deletes logins whose connection no longer exists. */
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";

/** Servers are checked every minute, but a player count is only kept this often. */
const PLAYER_SAMPLE_GAP = "4 minutes 30 seconds";

export function providerSyncWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET)) {
  return async function syncProviders(): Promise<Record<string, number>> {
    // Covers connections removed while the runner was down, and organisations that were deleted.
    let removed = 0;
    let down = "";
    const saved = await runner.listConnections().catch((err) => {
      down = err instanceof RunnerError ? err.message : "Arcten's provider service isn't answering.";
      return null;
    });
    if (saved === null) {
      // The panel shows this as the reason why the servers have no status. The next good sync clears it.
      await sql`UPDATE hosting_provider_connections SET last_sync_error = ${down.slice(0, 500)} WHERE status = 'connected' AND last_sync_error IS DISTINCT FROM ${down.slice(0, 500)}`;
      return { runnerUnavailable: 1 };
    }
    if (saved.length) {
      const known = new Set((await sql<{ id: string }[]>`SELECT id FROM hosting_provider_connections WHERE id = ANY(${saved}::uuid[])`).map((r) => r.id));
      for (const id of saved.filter((x) => !known.has(x))) {
        // One that can't be removed now is tried again next time. It must not hold up the updates below.
        await runner.removeConnection(id).then(() => { removed++; }, () => {});
      }
    }

    // A saved login on a connection that isn't connected means the sign-in was approved after its page was
    // closed. updated_at also moves on when a sync fails, so failing connections go to the back of the queue.
    const connections = await sql<{ id: string; organization_id: string }[]>`
      SELECT id, organization_id FROM hosting_provider_connections
      WHERE (status = 'connected' OR (status IN ('pending', 'authentication_required') AND id = ANY(${saved}::uuid[])))
        AND (last_sync_at IS NULL OR last_sync_at < now() - interval '50 seconds')
      ORDER BY updated_at LIMIT 20`;
    let synced = 0;
    let errors = 0;
    await Promise.all(connections.map(async (conn) => {
      try {
        const servers = await runner.listServers(conn.id);
        // Servers missing from the list are left alone: one bad response must not remove anything.
        for (const s of servers) {
          await sql`
            UPDATE external_server_bindings
            SET external_name = ${s.name}, external_status = ${s.status}, external_address = ${s.address}, external_port = ${s.port},
                external_software = coalesce(${s.software}, external_software), external_version = coalesce(${s.version}, external_version),
                external_edition = CASE WHEN ${s.edition} = 'unknown' THEN external_edition ELSE ${s.edition} END,
                external_metadata = external_metadata || ${sql.json({ playersOnline: s.playersOnline, maxPlayers: s.maxPlayers })},
                last_seen_at = now(), updated_at = now()
            WHERE connection_id = ${conn.id} AND external_server_id = ${s.id}`;
          // Player history, for finding quiet times. A stopped server has no players to count, so it adds nothing.
          if (s.status === "online" && s.playersOnline != null) {
            await sql`
              INSERT INTO external_server_player_samples (binding_id, players_online)
              SELECT b.id, ${s.playersOnline} FROM external_server_bindings b
              WHERE b.connection_id = ${conn.id} AND b.external_server_id = ${s.id}
                AND NOT EXISTS (SELECT 1 FROM external_server_player_samples p
                                WHERE p.binding_id = b.id AND p.sampled_at > now() - ${PLAYER_SAMPLE_GAP}::interval)`;
          }
        }
        await sql`UPDATE hosting_provider_connections SET status = 'connected', last_sync_at = now(), last_sync_error = NULL, updated_at = now() WHERE id = ${conn.id}`;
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
    }));
    return { synced, errors, removed };
  };
}
