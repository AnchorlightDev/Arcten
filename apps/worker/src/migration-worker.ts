/**
 * Migrations copy a server from an external provider onto an Arcten node. Copying needs the provider's
 * file or backup access, which Arcten doesn't have yet, so a started migration is failed with that reason
 * instead of being left waiting or reported as transferred.
 */
import type postgres from "postgres";

const REASON = "Arcten can't copy files or backups from this provider yet, so nothing was transferred. The original server wasn't changed.";

export function migrationWorker(sql: postgres.Sql) {
  return async function processMigrations(): Promise<Record<string, number>> {
    const failed = await sql`
      WITH failed AS (
        UPDATE server_migrations SET status = 'failed', current_stage = 'failed', failure_reason = ${REASON}, updated_at = now()
        WHERE status = 'transferring' RETURNING id
      )
      INSERT INTO migration_events (id, migration_id, stage, severity, message)
      SELECT gen_random_uuid(), id, 'failure', 'error', ${REASON} FROM failed RETURNING id`;
    return { failed: failed.length };
  };
}
