/**
 * Player history of Arcten's own Minecraft servers, for working out when each one is quiet. It is kept the
 * same way as for servers at a hosting provider (see provider-sync.ts): a count about every five minutes.
 */
import type postgres from "postgres";

/** A little under five minutes, so a job that runs every minute doesn't drift to six. */
const GAP = "4 minutes 30 seconds";

export function ownServerSampler(sql: postgres.Sql) {
  return async function sampleOwnServers(): Promise<Record<string, number>> {
    const added = await sql`
      INSERT INTO external_server_player_samples (binding_id, players_online)
      SELECT b.id, m.players_online
      FROM external_server_bindings b JOIN minecraft_servers m ON m.id = b.id
      WHERE b.connection_id IS NULL AND m.observed_state = 'running' AND m.observed_at > now() - interval '2 minutes' AND m.players_online >= 0
        AND NOT EXISTS (SELECT 1 FROM external_server_player_samples s WHERE s.binding_id = b.id AND s.sampled_at > now() - ${GAP}::interval)
      ON CONFLICT DO NOTHING`;
    return { sampled: added.count };
  };
}
