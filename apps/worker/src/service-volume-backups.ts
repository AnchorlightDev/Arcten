import type postgres from "postgres";
import { randomUUID } from "node:crypto";

type Log = (message: string, extra?: Record<string, unknown>) => void;
type Dispatch = (nodeId: string) => Promise<void>;

/** Reconciles volume copies, schedules off-node backups, and applies their retention policy. */
export function serviceVolumeBackupReconciler(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  return async function tick() {
    const backups = await sql<{ id: string; service_id: string; source: string; status: string; result: { sizeBytes?: number; sha256?: string; storageKey?: string } | null; error: string | null }[]>`
      SELECT b.id, b.service_id, b.source, o.status, o.result, o.error FROM service_volume_backups b JOIN operations o ON o.id = b.operation_id
      WHERE b.status = 'running' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const backup of backups) {
      const success = backup.status === "succeeded" && !!backup.result?.sha256 && !!backup.result.storageKey;
      const error = success ? null : backup.status === "timed_out"
        ? "The node didn't report back in time; check whether the remote backup completed."
        : backup.error ?? "Service-volume backup failed.";
      await sql`UPDATE service_volume_backups SET status = ${success ? "succeeded" : "failed"},
        size_bytes = ${success ? backup.result!.sizeBytes ?? null : null}, sha256 = ${success ? backup.result!.sha256! : null},
        storage_key = coalesce(${success ? backup.result!.storageKey! : null}, storage_key), error = ${error}, finished_at = now()
        WHERE id = ${backup.id} AND status = 'running'`;
      if (backup.source === "scheduled") {
        await sql`UPDATE service_volume_backup_schedules SET last_error = ${error}, updated_at = now() WHERE service_id = ${backup.service_id}`;
      }
      if (!success) log("service persistent-volume backup failed", { serviceId: backup.service_id, backupId: backup.id, error });
    }

    const restores = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT r.id, o.status, o.error FROM service_volume_restores r JOIN operations o ON o.id = r.operation_id
      WHERE r.status = 'pending' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const restore of restores) {
      const success = restore.status === "succeeded";
      const error = success ? null : restore.status === "timed_out"
        ? "The node didn't report back in time; the restore outcome is unknown. Keep the target stopped and inspect its volume before retrying."
        : restore.error ?? "Service-volume restore failed; the target volume was left untouched.";
      await sql`UPDATE service_volume_restores SET status = ${success ? "succeeded" : "failed"}, error = ${error}, finished_at = now()
        WHERE id = ${restore.id} AND status = 'pending'`;
      if (!success) log("service persistent-volume restore failed", { restoreId: restore.id, error });
    }

    const deletions = await sql<{ id: string; status: string; sha256: string | null; storage_key: string | null; error: string | null }[]>`
      SELECT b.id, b.sha256, b.storage_key, o.status, o.error FROM service_volume_backups b JOIN operations o ON o.id = b.cleanup_operation_id
      WHERE b.status = 'deleting' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const deletion of deletions) {
      if (deletion.status === "succeeded") {
        await sql`UPDATE service_volume_backups SET status = 'deleted', storage_key = NULL, deleted_at = now(), error = NULL, cleanup_operation_id = NULL WHERE id = ${deletion.id} AND status = 'deleting'`;
      } else {
        await sql`UPDATE service_volume_backups SET status = ${deletion.sha256 && deletion.storage_key ? "succeeded" : "failed"},
          error = ${`Remote deletion failed: ${(deletion.error ?? deletion.status).slice(0, 1500)}`}, cleanup_operation_id = NULL WHERE id = ${deletion.id} AND status = 'deleting'`;
        log("service persistent-volume backup deletion failed", { backupId: deletion.id, error: deletion.error ?? deletion.status });
      }
    }

    const scheduled = await queueDueVolumeBackups(sql, dispatch, log);
    const pruned = await queueExpiredVolumeBackups(sql, dispatch, log);
    return { backups: backups.length, restores: restores.length, deletions: deletions.length, scheduled: scheduled.queued, pruned };
  };
}

async function queueDueVolumeBackups(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  const [storage] = await sql`SELECT 1 FROM platform_secrets WHERE key = 'minecraft-backup-storage'`;
  const nodes = new Set<string>();
  let queued = 0;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-volume-backups'))`;
    const due = await tx<{
      service_id: string; interval_hours: number; storage_prefix: string; persistent_mount_path: string | null;
      node_id: string | null; node_connected: boolean | null; desired_state: string; observed_state: string; deleted_at: Date | null;
    }[]>`
      SELECT c.service_id, c.interval_hours, c.storage_prefix, s.persistent_mount_path, s.node_id,
        n.connection_state = 'connected' AS node_connected, s.desired_state, s.observed_state, s.deleted_at
      FROM service_volume_backup_schedules c JOIN services s ON s.id = c.service_id
      LEFT JOIN nodes n ON n.id = s.node_id AND n.removed_at IS NULL
      WHERE c.enabled AND c.next_run_at <= now()
      ORDER BY c.next_run_at LIMIT 10 FOR UPDATE OF c SKIP LOCKED`;
    for (const service of due) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${service.service_id}`}))`;
      const [busy] = await tx`SELECT 1 FROM deployments WHERE service_id = ${service.service_id} AND status IN ('queued','building','deploying')
        UNION ALL SELECT 1 FROM operations WHERE params->>'serviceId' = ${service.service_id}::text AND status IN ('queued','running')
          AND kind NOT IN ('service.logs','service.status')
        UNION ALL SELECT 1 FROM service_volume_backups WHERE service_id = ${service.service_id} AND status IN ('running','deleting')
        UNION ALL SELECT 1 FROM service_volume_restores WHERE target_service_id = ${service.service_id} AND status = 'pending' LIMIT 1`;
      const defer = async (minutes: number, reason: string) => {
        await tx`UPDATE service_volume_backup_schedules SET next_run_at = now() + ${minutes + " minutes"}::interval,
          last_error = ${reason || null}, updated_at = now() WHERE service_id = ${service.service_id}`;
      };
      if (busy) { await defer(5, "Waiting for the current service operation to finish before backing up its volume."); continue; }
      if (!service.persistent_mount_path || service.deleted_at) { await defer(60, "Service volume is no longer available."); continue; }
      if (!service.node_id || !service.node_connected) { await defer(15, "Waiting for the service node to reconnect."); continue; }
      if (service.desired_state !== "stopped" || service.observed_state !== "stopped") {
        await defer(15, "Waiting for the service to be stopped. Automatic volume backups never interrupt a running service."); continue;
      }
      if (!storage) { await defer(60, "Off-node backup storage is not configured."); continue; }
      const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_volume_backups WHERE service_id = ${service.service_id} AND source = 'scheduled' AND status <> 'deleted'`;
      if ((count?.count ?? 0) >= 101) { await defer(60, "The volume has reached the 101 scheduled recovery-point safety limit; remove an older copy or release a protected recovery point."); continue; }
      const backupId = randomUUID();
      const operationId = randomUUID();
      const storageKey = `${service.storage_prefix ? `${service.storage_prefix}/` : ""}service-volumes/${service.service_id}/${backupId}.tar.gz`;
      await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
        VALUES (${operationId}, ${service.node_id}, 'service.volume.backup', ${tx.json({ serviceId: service.service_id, backupId,
          $inject: { backupStorage: { serviceId: service.service_id, backupId, action: "upload", storageKey } } } as never)}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_volume_backups (id, service_id, operation_id, status, source, storage_key)
        VALUES (${backupId}, ${service.service_id}, ${operationId}, 'running', 'scheduled', ${storageKey})`;
      await tx`UPDATE service_volume_backup_schedules SET next_run_at = now() + ${service.interval_hours + " hours"}::interval, last_error = NULL, updated_at = now()
        WHERE service_id = ${service.service_id}`;
      nodes.add(service.node_id);
      queued++;
    }
  });
  for (const nodeId of nodes) {
    try { await dispatch(nodeId); }
    catch (error) { log("scheduled service-volume backup dispatch failed", { nodeId, error: (error as Error).message }); }
  }
  return { queued };
}

async function queueExpiredVolumeBackups(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  const nodes = new Set<string>();
  let queued = 0;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-volume-backups'))`;
    const expired = await tx<{ id: string; service_id: string; node_id: string; storage_key: string }[]>`
      WITH ranked AS (
        SELECT b.id, b.service_id, b.storage_key, c.retention_count,
          row_number() OVER (PARTITION BY b.service_id ORDER BY b.created_at DESC, b.id DESC) AS position
        FROM service_volume_backups b JOIN service_volume_backup_schedules c ON c.service_id = b.service_id
        WHERE b.source = 'scheduled' AND b.status = 'succeeded' AND b.storage_key IS NOT NULL AND b.protected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM service_volume_restores r WHERE r.backup_id = b.id AND r.status = 'pending')
      )
      SELECT ranked.id, ranked.service_id, s.node_id, ranked.storage_key
      FROM ranked JOIN services s ON s.id = ranked.service_id JOIN nodes n ON n.id = s.node_id AND n.connection_state = 'connected' AND n.removed_at IS NULL
      WHERE ranked.position > ranked.retention_count AND s.deleted_at IS NULL
      ORDER BY ranked.service_id, ranked.position LIMIT 50 FOR UPDATE OF s SKIP LOCKED`;
    for (const backup of expired) {
      const operationId = randomUUID();
      const [claimed] = await tx<{ id: string }[]>`UPDATE service_volume_backups SET status = 'deleting', cleanup_operation_id = ${operationId}
        WHERE id = ${backup.id} AND status = 'succeeded' AND protected_at IS NULL RETURNING id`;
      if (!claimed) continue;
      await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
        VALUES (${operationId}, ${backup.node_id}, 'service.volume.backup.delete', ${tx.json({ serviceId: backup.service_id, backupId: backup.id,
          $inject: { backupStorage: { serviceId: backup.service_id, backupId: backup.id, action: 'delete', storageKey: backup.storage_key } } } as never)}, now() + interval '1 hour')`;
      nodes.add(backup.node_id);
      queued++;
    }
  });
  for (const nodeId of nodes) {
    try { await dispatch(nodeId); }
    catch (error) { log("scheduled service-volume backup retention dispatch failed", { nodeId, error: (error as Error).message }); }
  }
  return queued;
}
