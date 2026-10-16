import type postgres from "postgres";

type Log = (message: string, extra?: Record<string, unknown>) => void;

/** Persists terminal results for off-node service-volume backup and restore operations. */
export function serviceVolumeBackupReconciler(sql: postgres.Sql, log: Log) {
  return async function tick() {
    const backups = await sql<{ id: string; status: string; result: { sizeBytes?: number; sha256?: string; storageKey?: string } | null; error: string | null }[]>`
      SELECT b.id, o.status, o.result, o.error FROM service_volume_backups b JOIN operations o ON o.id = b.operation_id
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
      if (!success) log("service persistent-volume backup failed", { backupId: backup.id, error });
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
    return { backups: backups.length, restores: restores.length, deletions: deletions.length };
  };
}
