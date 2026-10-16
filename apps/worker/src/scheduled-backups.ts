import { randomUUID } from "node:crypto";
import type postgres from "postgres";

type Publish = (nodeId: string) => Promise<void>;
type Log = (msg: string, extra?: Record<string, unknown>) => void;

/** Queues due Minecraft backups and prunes old scheduled archives on their source nodes. */
export function scheduledMinecraftBackups(sql: postgres.Sql, publish: Publish, log: Log) {
  return async function tick() {
    const dispatch: string[] = [];
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-minecraft-backup-schedules'))`;
      const due = await tx<{ server_id: string; interval_hours: number; node_id: string | null; node_connected: boolean | null; observed_state: string; name: string }[]>`
        SELECT p.server_id, p.interval_hours, s.node_id, n.connection_state = 'connected' AS node_connected, s.observed_state, s.name
        FROM minecraft_backup_schedules p JOIN minecraft_servers s ON s.id = p.server_id
        LEFT JOIN nodes n ON n.id = s.node_id
        WHERE p.enabled AND p.next_run_at <= now() AND s.deleted_at IS NULL
        ORDER BY p.next_run_at LIMIT 20 FOR UPDATE OF p SKIP LOCKED`;
      for (const item of due) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${item.server_id}`}))`;
        const [active] = await tx`SELECT 1 FROM minecraft_servers WHERE id = ${item.server_id} AND deleted_at IS NULL`;
        if (!active) continue;
        if (!item.node_id || !item.node_connected || !["running", "stopped"].includes(item.observed_state)) {
          await tx`UPDATE minecraft_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE server_id = ${item.server_id}`;
          continue;
        }
        const [busy] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${item.server_id} AND status IN ('pending', 'running') LIMIT 1`;
        if (busy) {
          await tx`UPDATE minecraft_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE server_id = ${item.server_id}`;
          continue;
        }
        const [restoring] = await tx`SELECT 1 FROM minecraft_restores WHERE server_id = ${item.server_id} AND status = 'pending' LIMIT 1`;
        if (restoring) {
          await tx`UPDATE minecraft_backup_schedules SET next_run_at = now() + interval '15 minutes' WHERE server_id = ${item.server_id}`;
          continue;
        }
        const backupId = randomUUID();
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                 VALUES (${operationId}, ${item.node_id}, 'mc.backup', ${tx.json({ serverId: item.server_id, backupId, $inject: { backupStorage: { serverId: item.server_id, backupId, action: "upload", optional: true } } } as never)}, now() + interval '1 hour')`;
        await tx`INSERT INTO minecraft_backups (id, server_id, kind, note, operation_id, status)
                 VALUES (${backupId}, ${item.server_id}, 'scheduled', ${`Automatic backup of ${item.name}`}, ${operationId}, 'running')`;
        await tx`UPDATE minecraft_backup_schedules SET next_run_at = now() + ${item.interval_hours + " hours"}::interval WHERE server_id = ${item.server_id}`;
        dispatch.push(item.node_id);
      }
    });

    for (const nodeId of dispatch) {
      try { await publish(nodeId); }
      catch (error) { log("scheduled backup dispatch failed", { nodeId, error: (error as Error).message }); }
    }

    const excess = await sql<{ id: string; server_id: string; node_id: string; retention_count: number; storage_key: string | null }[]>`
      SELECT id, server_id, node_id, retention_count, storage_key FROM (
        SELECT b.id, b.server_id, s.node_id, p.retention_count, b.cleanup_attempted_at, b.storage_key,
          row_number() OVER (PARTITION BY b.server_id ORDER BY b.created_at DESC) AS position
        FROM minecraft_backups b JOIN minecraft_backup_schedules p ON p.server_id = b.server_id
        JOIN minecraft_servers s ON s.id = b.server_id
        JOIN nodes n ON n.id = s.node_id AND n.connection_state = 'connected'
        WHERE b.kind = 'scheduled' AND b.status = 'succeeded' AND b.protected_at IS NULL AND s.deleted_at IS NULL
      ) old WHERE position > retention_count AND cleanup_attempted_at IS NULL LIMIT 20`;
    for (const backup of excess) {
      const operationId = randomUUID();
      const claimed = await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${backup.server_id}`}))`;
        const [restoring] = await tx`SELECT 1 FROM minecraft_restores WHERE backup_id = ${backup.id} AND status = 'pending' LIMIT 1`;
        if (restoring) return false;
        const row = await tx`UPDATE minecraft_backups SET status = 'deleting', cleanup_operation_id = ${operationId}
                             WHERE id = ${backup.id} AND status = 'succeeded' AND cleanup_attempted_at IS NULL AND protected_at IS NULL RETURNING id`;
        if (!row.length) return false;
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                 VALUES (${operationId}, ${backup.node_id}, 'mc.backup.delete', ${tx.json({ serverId: backup.server_id, backupId: backup.id, ...(backup.storage_key ? { $inject: { backupStorage: { serverId: backup.server_id, backupId: backup.id, action: "delete", storageKey: backup.storage_key } } } : {}) } as never)}, now() + interval '1 hour')`;
        return true;
      });
      if (!claimed) continue;
      try { await publish(backup.node_id); }
      catch (error) { log("backup retention dispatch failed", { backupId: backup.id, error: (error as Error).message }); }
    }
  };
}
