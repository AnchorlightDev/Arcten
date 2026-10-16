import type postgres from "postgres";
import { randomUUID } from "node:crypto";

type Log = (message: string, extra?: Record<string, unknown>) => void;
type Dispatch = (nodeId: string) => Promise<void>;

/** Reconciles scheduled-workload persistent-volume backup, restore and deletion operations. */
export function scheduledServiceBackupReconciler(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  return async function tick() {
    const backups = await sql<{ id: string; schedule_id: string; source: string; operation_id: string; status: string; result: { sizeBytes?: number; sha256?: string; storageKey?: string } | null; error: string | null }[]>`
      SELECT b.id, b.schedule_id, b.source, b.operation_id, o.status AS status, o.result, o.error
      FROM service_schedule_backups b JOIN operations o ON o.id = b.operation_id
      WHERE b.status = 'running' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const b of backups) {
      const success = b.status === "succeeded" && !!b.result?.sha256 && !!b.result.storageKey;
      await sql`UPDATE service_schedule_backups SET status = ${success ? "succeeded" : "failed"},
        size_bytes = ${success ? b.result!.sizeBytes ?? null : null}, sha256 = ${success ? b.result!.sha256! : null},
        storage_key = coalesce(${success ? b.result!.storageKey! : null}, storage_key), error = ${success ? null : b.status === "timed_out" ? "The node didn't report back in time; check whether the remote backup completed." : b.error ?? "Scheduled workload backup failed."},
        finished_at = now() WHERE id = ${b.id} AND status = 'running'`;
      if (b.source === "scheduled") {
        await sql`UPDATE service_schedule_backup_schedules SET last_error = ${success ? null : b.status === "timed_out" ? "The node didn't report back in time; check whether the remote backup completed." : b.error ?? "Scheduled workload backup failed."}, updated_at = now() WHERE schedule_id = ${b.schedule_id}`;
      }
      if (!success) log("scheduled workload backup failed", { scheduleId: b.schedule_id, backupId: b.id, error: b.error ?? b.status });
    }

    const restores = await sql<{ id: string; schedule_id: string; status: string; error: string | null }[]>`
      SELECT r.id, r.schedule_id, o.status, o.error FROM service_schedule_restores r JOIN operations o ON o.id = r.operation_id
      WHERE r.status = 'pending' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const r of restores) {
      const success = r.status === "succeeded";
      const error = success ? null : r.status === "timed_out" ? "The node didn't report back in time; the restore outcome is unknown. Keep the schedule paused and inspect its data before retrying." : r.error ?? "Scheduled workload data restore failed; existing data was kept.";
      await sql`UPDATE service_schedule_restores SET status = ${success ? "succeeded" : "failed"}, error = ${error}, finished_at = now() WHERE id = ${r.id} AND status = 'pending'`;
      if (!success) log("scheduled workload restore failed", { scheduleId: r.schedule_id, restoreId: r.id, error });
    }

    const deletes = await sql<{ id: string; schedule_id: string; status: string; sha256: string | null; storage_key: string | null; error: string | null }[]>`
      SELECT b.id, b.schedule_id, b.sha256, b.storage_key, o.status, o.error FROM service_schedule_backups b JOIN operations o ON o.id = b.cleanup_operation_id
      WHERE b.status = 'deleting' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const b of deletes) {
      if (b.status === "succeeded") {
        await sql`UPDATE service_schedule_backups SET status = 'deleted', storage_key = NULL, deleted_at = now(), error = NULL, cleanup_operation_id = NULL WHERE id = ${b.id} AND status = 'deleting'`;
      } else {
        await sql`UPDATE service_schedule_backups SET status = ${b.sha256 && b.storage_key ? "succeeded" : "failed"}, error = ${`Remote deletion failed: ${(b.error ?? b.status).slice(0, 1500)}`}, cleanup_operation_id = NULL WHERE id = ${b.id} AND status = 'deleting'`;
        log("scheduled workload off-node backup deletion failed", { scheduleId: b.schedule_id, backupId: b.id, error: b.error ?? b.status });
      }
    }

    const scheduled = await queueDueBackups(sql, dispatch, log);
    const pruned = await queueExpiredScheduledBackups(sql, dispatch, log);
    return { backups: backups.length, restores: restores.length, deletions: deletes.length, scheduled: scheduled.queued, pruned };
  };
}

async function queueDueBackups(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  const [storage] = await sql`SELECT 1 FROM platform_secrets WHERE key = 'minecraft-backup-storage'`;
  const nodes = new Set<string>();
  let queued = 0;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
    const due = await tx<{
      schedule_id: string; service_id: string; interval_hours: number; storage_prefix: string; enabled: boolean; persistent_mount_path: string | null;
      run_requested_at: Date | null; node_id: string | null; node_connected: boolean | null; desired_state: string; deleted_at: Date | null;
    }[]>`
      SELECT b.schedule_id, j.service_id, b.interval_hours, b.storage_prefix, j.enabled, j.persistent_mount_path, j.run_requested_at,
        s.node_id, n.connection_state = 'connected' AS node_connected, s.desired_state, s.deleted_at
      FROM service_schedule_backup_schedules b JOIN service_schedules j ON j.id = b.schedule_id
      JOIN services s ON s.id = j.service_id LEFT JOIN nodes n ON n.id = s.node_id AND n.removed_at IS NULL
      WHERE b.enabled AND b.next_run_at <= now()
      ORDER BY b.next_run_at LIMIT 10 FOR UPDATE OF b SKIP LOCKED`;
    for (const job of due) {
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${job.schedule_id} AND status IN ('queued','running') LIMIT 1`;
      const [busy] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${job.schedule_id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${job.schedule_id} AND status = 'pending' LIMIT 1`;
      const defer = async (minutes: number, reason: string) => {
        await tx`UPDATE service_schedule_backup_schedules SET next_run_at = now() + ${minutes + " minutes"}::interval,
          last_error = ${reason || null}, updated_at = now() WHERE schedule_id = ${job.schedule_id}`;
      };
      if (active || busy || job.run_requested_at) { await defer(5, ""); continue; }
      if (!job.persistent_mount_path || job.deleted_at || !job.node_id || !job.node_connected || job.desired_state !== "running") {
        await defer(5, "Scheduled workload is stopped, unavailable, or has no persistent data path.");
        continue;
      }
      if (!storage) { await defer(60, "Off-node backup storage is not configured."); continue; }
      const backupId = randomUUID();
      const operationId = randomUUID();
      const storageKey = `${job.storage_prefix ? `${job.storage_prefix}/` : ""}scheduled-jobs/${job.service_id}/${job.schedule_id}/${backupId}.tar.gz`;
      await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
        VALUES (${operationId}, ${job.node_id}, 'service.schedule.backup', ${tx.json({ serviceId: job.service_id, scheduleId: job.schedule_id, backupId,
          $inject: { backupStorage: { serviceId: job.service_id, scheduleId: job.schedule_id, backupId, action: "upload", storageKey } } } as never)}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_schedule_backups (id, schedule_id, operation_id, status, source, storage_key)
        VALUES (${backupId}, ${job.schedule_id}, ${operationId}, 'running', 'scheduled', ${storageKey})`;
      await tx`UPDATE service_schedule_backup_schedules SET next_run_at = now() + ${job.interval_hours + " hours"}::interval, last_error = NULL, updated_at = now()
        WHERE schedule_id = ${job.schedule_id}`;
      nodes.add(job.node_id);
      queued++;
    }
  });
  for (const nodeId of nodes) {
    try { await dispatch(nodeId); }
    catch (error) { log("scheduled workload backup dispatch failed", { nodeId, error: (error as Error).message }); }
  }
  return { queued };
}

async function queueExpiredScheduledBackups(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  const nodes = new Set<string>();
  let queued = 0;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
    const expired = await tx<{ id: string; schedule_id: string; service_id: string; node_id: string; storage_key: string }[]>`
      WITH ranked AS (
        SELECT b.id, b.schedule_id, b.storage_key, cfg.retention_count,
          row_number() OVER (PARTITION BY b.schedule_id ORDER BY b.created_at DESC, b.id DESC) AS position
        FROM service_schedule_backups b JOIN service_schedule_backup_schedules cfg ON cfg.schedule_id = b.schedule_id
        WHERE b.source = 'scheduled' AND b.status = 'succeeded' AND b.storage_key IS NOT NULL AND b.protected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM service_schedule_restores r WHERE r.backup_id = b.id AND r.status = 'pending')
      )
      SELECT ranked.id, ranked.schedule_id, s.id AS service_id, s.node_id, ranked.storage_key
      FROM ranked JOIN service_schedules j ON j.id = ranked.schedule_id JOIN services s ON s.id = j.service_id
      JOIN nodes n ON n.id = s.node_id AND n.connection_state = 'connected' AND n.removed_at IS NULL
      WHERE ranked.position > ranked.retention_count AND s.deleted_at IS NULL
      ORDER BY ranked.schedule_id, ranked.position LIMIT 50 FOR UPDATE OF s SKIP LOCKED`;
    for (const backup of expired) {
      const operationId = randomUUID();
      await tx`UPDATE service_schedule_backups SET status = 'deleting', cleanup_operation_id = ${operationId} WHERE id = ${backup.id} AND status = 'succeeded' AND protected_at IS NULL`;
      await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
        VALUES (${operationId}, ${backup.node_id}, 'service.schedule.backup.delete', ${tx.json({ serviceId: backup.service_id, scheduleId: backup.schedule_id, backupId: backup.id,
          $inject: { backupStorage: { serviceId: backup.service_id, scheduleId: backup.schedule_id, backupId: backup.id, action: "delete", storageKey: backup.storage_key } } } as never)}, now() + interval '1 hour')`;
      nodes.add(backup.node_id);
      queued++;
    }
  });
  for (const nodeId of nodes) {
    try { await dispatch(nodeId); }
    catch (error) { log("scheduled workload backup retention dispatch failed", { nodeId, error: (error as Error).message }); }
  }
  return queued;
}
