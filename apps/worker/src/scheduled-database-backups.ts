import { randomUUID } from "node:crypto";
import type postgres from "postgres";

type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;

/** Creates due database backup operations and enforces each schedule's off-node retention. */
export function scheduledDatabaseBackups(sql: postgres.Sql, publish: Publish, log: Log) {
  return async function tick() {
    const dispatch = new Set<string>();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-database-backup-schedules'))`;
      const due = await tx<{
        database_id: string; interval_hours: number; node_id: string | null; connected: boolean | null;
        observed_state: string; engine: string; db_name: string; username: string; server_id: string | null; server_mode: string | null;
      }[]>`
        SELECT s.database_id, s.interval_hours, d.node_id, n.connection_state = 'connected' AS connected, d.observed_state,
               d.engine, d.db_name, d.username, d.server_id, ds.mode AS server_mode
        FROM database_backup_schedules s JOIN managed_databases d ON d.id = s.database_id
        LEFT JOIN nodes n ON n.id = d.node_id LEFT JOIN database_servers ds ON ds.id = d.server_id
        WHERE s.enabled AND s.next_run_at <= now() AND d.deleted_at IS NULL
        ORDER BY s.next_run_at LIMIT 25`;
      for (const db of due) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${db.database_id}`}))`;
        const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${db.database_id} AND deleted_at IS NULL FOR UPDATE`;
        if (!active) continue;
        if (active.pending_action) {
          await tx`UPDATE database_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE database_id = ${db.database_id}`;
          continue;
        }
        if (!db.node_id || !db.connected || db.observed_state !== "running") {
          await tx`UPDATE database_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE database_id = ${db.database_id}`;
          continue;
        }
        const [storage] = await tx`SELECT 1 FROM platform_secrets WHERE key = 'minecraft-backup-storage'`;
        if (!storage) {
          await tx`UPDATE database_backup_schedules SET next_run_at = now() + interval '1 hour' WHERE database_id = ${db.database_id}`;
          continue;
        }
        const [busy] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${db.database_id} AND status IN ('running', 'deleting') LIMIT 1`;
        if (busy) {
          await tx`UPDATE database_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE database_id = ${db.database_id}`;
          continue;
        }
        const [restoring] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${db.database_id} AND status = 'pending' LIMIT 1`;
        if (restoring) {
          await tx`UPDATE database_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE database_id = ${db.database_id}`;
          continue;
        }
        const backupId = randomUUID();
        const operationId = randomUUID();
        const username = db.engine === "redis" && db.server_mode !== "shared" ? "default" : db.username;
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
          VALUES (${operationId}, ${db.node_id}, 'db.backup', ${tx.json({
            databaseId: db.database_id, ...(db.server_mode === "shared" ? { serverId: db.server_id } : {}),
            engine: db.engine, dbName: db.db_name, username,
            ...(db.engine === "redis" ? { keyPrefix: db.server_mode === "shared" ? `${db.db_name}:` : "" } : {}),
            backupId, $inject: { dbSecret: { databaseId: db.database_id }, backupStorage: { databaseId: db.database_id, backupId, action: "upload" } },
          } as never)}, now() + interval '4 hours')`;
        await tx`INSERT INTO database_backups (id, database_id, operation_id, status) VALUES (${backupId}, ${db.database_id}, ${operationId}, 'running')`;
        await tx`UPDATE database_backup_schedules SET next_run_at = now() + ${db.interval_hours + " hours"}::interval WHERE database_id = ${db.database_id}`;
        dispatch.add(db.node_id);
      }
    });

    for (const db of await sql<{ id: string; database_id: string; node_id: string; storage_key: string | null; retention_count: number }[]>`
      SELECT id, database_id, node_id, storage_key, retention_count FROM (
        SELECT b.id, b.database_id, d.node_id, b.storage_key, s.retention_count,
               row_number() OVER (PARTITION BY b.database_id ORDER BY b.created_at DESC) AS position
        FROM database_backups b JOIN database_backup_schedules s ON s.database_id = b.database_id
        JOIN managed_databases d ON d.id = b.database_id JOIN nodes n ON n.id = d.node_id AND n.connection_state = 'connected'
        WHERE b.status = 'succeeded' AND b.protected_at IS NULL AND d.deleted_at IS NULL
      ) old WHERE position > retention_count AND storage_key IS NOT NULL LIMIT 25`) {
      const operationId = randomUUID();
      const claimed = await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${db.database_id}`}))`;
        const [restoring] = await tx`SELECT 1 FROM database_restores WHERE backup_id = ${db.id} AND status = 'pending' LIMIT 1`;
        if (restoring) return false;
        const row = await tx`UPDATE database_backups SET status = 'deleting', cleanup_operation_id = ${operationId}
          WHERE id = ${db.id} AND status = 'succeeded' AND protected_at IS NULL RETURNING id`;
        if (!row.length) return false;
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
          VALUES (${operationId}, ${db.node_id}, 'db.backup.delete', ${tx.json({ databaseId: db.database_id, backupId: db.id,
            $inject: { backupStorage: { databaseId: db.database_id, backupId: db.id, action: "delete", storageKey: db.storage_key } },
          } as never)}, now() + interval '1 hour')`;
        return true;
      });
      if (claimed) dispatch.add(db.node_id);
    }

    for (const nodeId of dispatch) {
      try { await publish(nodeId); }
      catch (error) { log("scheduled database backup dispatch failed", { nodeId, error: (error as Error).message }); }
    }
    return { dispatchedNodes: dispatch.size };
  };
}
