import type postgres from "postgres";
import { randomUUID } from "node:crypto";

type Log = (msg: string, extra?: Record<string, unknown>) => void;
type Dispatch = (nodeId: string) => Promise<void>;

/** Folds completed database lifecycle operations back into durable instance state. */
export function databaseReconciler(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  return async function tick() {
    const cleanup = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT b.id, o.status, o.error FROM database_backups b JOIN operations o ON o.id = b.cleanup_operation_id
      WHERE b.status = 'deleting' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of cleanup) {
      if (row.status === "succeeded") {
        await sql`UPDATE database_backups SET status = 'deleted', storage_key = NULL, deleted_at = now(), error = NULL, cleanup_operation_id = NULL WHERE id = ${row.id} AND status = 'deleting'`;
      } else {
        await sql`UPDATE database_backups SET status = 'succeeded', error = ${row.status === "timed_out" ? "The node didn't report back; the remote backup may still exist." : row.error ?? "Could not remove the remote backup."}, cleanup_operation_id = NULL WHERE id = ${row.id} AND status = 'deleting'`;
        log("database backup cleanup failed", { backup: row.id, error: row.error ?? row.status });
      }
    }

    const backups = await sql<{ id: string; status: string; error: string | null; result: { sizeBytes?: number; sha256?: string; storageKey?: string } | null }[]>`
      SELECT b.id, o.status, o.error, o.result FROM database_backups b JOIN operations o ON o.id = b.operation_id
      WHERE b.status = 'running' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of backups) {
      const success = row.status === "succeeded" && !!row.result?.sha256 && !!row.result?.storageKey;
      await sql`UPDATE database_backups SET status = ${success ? "succeeded" : "failed"},
        size_bytes = ${success ? row.result!.sizeBytes ?? null : null}, sha256 = ${success ? row.result!.sha256! : null},
        storage_key = ${success ? row.result!.storageKey! : null}, error = ${success ? null : row.status === "timed_out" ? "The node didn't report back in time." : row.error ?? "Database backup failed."},
        finished_at = now() WHERE id = ${row.id} AND status = 'running'`;
      if (!success) log("database backup failed", { backup: row.id, error: row.error ?? row.status });
    }

    const restores = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT r.id, o.status, o.error FROM database_restores r JOIN operations o ON o.id = r.operation_id
      WHERE r.status = 'pending' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of restores) {
      const success = row.status === "succeeded";
      const error = success ? null : row.status === "timed_out" ? "The node didn't report back in time; restore outcome is unknown. Check the database before retrying." : row.error ?? "Database restore failed.";
      await sql`UPDATE database_restores SET status = ${success ? "succeeded" : "failed"}, error = ${error}, finished_at = now() WHERE id = ${row.id} AND status = 'pending'`;
      if (!success) log("database restore failed", { restore: row.id, error });
    }

    const imports = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT i.id, o.status, o.error FROM database_imports i JOIN operations o ON o.id = i.operation_id
      WHERE i.status = 'running' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of imports) {
      const success = row.status === "succeeded";
      const error = success ? null : row.status === "timed_out" ? "The node didn't report back in time; check the data before importing again." : row.error ?? "Database import failed.";
      // The source password is only needed while the import runs.
      await sql`UPDATE database_imports SET status = ${success ? "succeeded" : "failed"}, error = ${error}, finished_at = now(), source_password_cipher = ''::bytea
                WHERE id = ${row.id} AND status = 'running'`;
      if (!success) log("database import failed", { import: row.id, error });
    }

    const done = await sql<{ id: string; action: string; status: string; error: string | null; desired_state: string; shared_redis_acl_version: string | null }[]>`
      SELECT d.id, d.pending_action AS action, o.status, o.error, d.desired_state, o.params->>'sharedRedisAclVersion' AS shared_redis_acl_version
      FROM managed_databases d JOIN operations o ON o.id = d.pending_operation_id
      WHERE d.pending_action IS NOT NULL AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of done) {
      const success = row.status === "succeeded";
      const state = success ? row.desired_state === "stopped" ? "stopped" : "running" : "failed";
      const error = success ? null : row.status === "timed_out" ? "The node didn't report back in time; check it before retrying." : row.error ?? "The database operation failed.";
      await sql`UPDATE managed_databases SET pending_operation_id = NULL, pending_action = NULL, observed_state = ${state}, last_error = ${error},
                shared_redis_acl_version = CASE WHEN ${success && row.shared_redis_acl_version === "1"} THEN 1 ELSE shared_redis_acl_version END,
                observed_at = now(), updated_at = now()
                WHERE id = ${row.id} AND pending_action = ${row.action}`;
      if (!success) log("database operation failed", { database: row.id, action: row.action, error });
    }

    const quotaDone = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT s.id, o.status, o.error FROM database_servers s JOIN operations o ON o.id = s.volume_quota_operation_id
      WHERE s.volume_quota_operation_id IS NOT NULL AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of quotaDone) {
      const success = row.status === "succeeded";
      await sql`UPDATE database_servers SET volume_quota_applied_at = CASE WHEN ${success} THEN now() ELSE volume_quota_applied_at END,
        volume_quota_last_error = ${success ? null : row.status === "timed_out" ? "The node did not report back; check its quota before retrying." : row.error ?? "Database volume quota application failed."},
        volume_quota_retry_at = ${success ? null : sql`now() + interval '1 hour'`}, volume_quota_operation_id = NULL, updated_at = now()
        WHERE id = ${row.id} AND volume_quota_operation_id IS NOT NULL`;
      if (!success) log("database volume quota application failed", { serverId: row.id, error: row.error ?? row.status });
    }

    const dedicatedQuotaDone = await sql<{ id: string; status: string; error: string | null }[]>`
      SELECT d.id, o.status, o.error FROM managed_databases d JOIN operations o ON o.id = d.volume_quota_operation_id
      WHERE d.volume_quota_operation_id IS NOT NULL AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of dedicatedQuotaDone) {
      const success = row.status === "succeeded";
      await sql`UPDATE managed_databases SET volume_quota_applied_at = CASE WHEN ${success} THEN now() ELSE volume_quota_applied_at END,
        volume_quota_last_error = ${success ? null : row.status === "timed_out" ? "The node did not report back; check its quota before retrying." : row.error ?? "Database volume quota application failed."},
        volume_quota_retry_at = ${success ? null : sql`now() + interval '1 hour'`}, volume_quota_operation_id = NULL, updated_at = now()
        WHERE id = ${row.id} AND volume_quota_operation_id IS NOT NULL`;
      if (!success) log("dedicated database volume quota application failed", { databaseId: row.id, error: row.error ?? row.status });
    }

    const quotaBatch = await sql.begin(async (tx) => {
      const candidates = await tx<{ id: string; node_id: string; quota_bytes: string }[]>`
        SELECT s.id, s.node_id,
          (coalesce((SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'database_server' AND owner_id = s.id), 0)
            + CASE WHEN s.replication_role IN ('primary', 'retired') THEN coalesce((SELECT sum(r.disk_bytes) FROM resource_reservations r
                JOIN managed_databases d ON d.id = r.owner_id WHERE r.owner_type = 'database' AND d.server_id = s.id AND d.deleted_at IS NULL), 0) ELSE 0 END)::text AS quota_bytes
        FROM database_servers s JOIN nodes n ON n.id = s.node_id
        WHERE s.mode = 'shared' AND s.deleted_at IS NULL AND n.connection_state = 'connected'
          AND coalesce((n.facts->>'databaseVolumeQuotaSupported')::boolean, false)
          AND s.volume_quota_operation_id IS NULL
          AND (s.volume_quota_applied_at IS NULL OR s.volume_quota_retry_at IS NOT NULL)
          AND (s.volume_quota_retry_at IS NULL OR s.volume_quota_retry_at <= now())
          AND (SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'database_server' AND owner_id = s.id) >= 67108864
        ORDER BY s.created_at LIMIT 20 FOR UPDATE OF s SKIP LOCKED`;
      const nodes = new Set<string>();
      for (const server of candidates) {
        const quotaBytes = Number(server.quota_bytes);
        if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 67108864 || quotaBytes > 64 * 1024 * 1024 * 1024 * 1024) continue;
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${operationId}, ${server.node_id}, 'db.shared.apply-storage-quota', ${tx.json({ databaseId: server.id, serverId: server.id, volumeQuotaBytes: quotaBytes } as never)}, NULL, now() + interval '3 minutes')`;
        await tx`UPDATE database_servers SET volume_quota_operation_id = ${operationId}, updated_at = now() WHERE id = ${server.id} AND volume_quota_operation_id IS NULL`;
        nodes.add(server.node_id);
      }
      return { queued: candidates.length, nodes: [...nodes] };
    });
    for (const nodeId of quotaBatch.nodes) await dispatch(nodeId).catch((error) => log("database volume quota dispatch failed", { nodeId, error: (error as Error).message }));

    const dedicatedQuotaBatch = await sql.begin(async (tx) => {
      const candidates = await tx<{ id: string; node_id: string; quota_bytes: string }[]>`
        SELECT d.id, d.node_id, coalesce((SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'database' AND owner_id = d.id), d.disk_bytes)::text AS quota_bytes
        FROM managed_databases d JOIN database_servers s ON s.id = d.server_id JOIN nodes n ON n.id = d.node_id
        WHERE d.deleted_at IS NULL AND s.mode = 'dedicated' AND s.deleted_at IS NULL AND n.connection_state = 'connected'
          AND coalesce((n.facts->>'databaseVolumeQuotaSupported')::boolean, false)
          AND d.volume_quota_operation_id IS NULL
          AND (d.volume_quota_applied_at IS NULL OR d.volume_quota_retry_at IS NOT NULL)
          AND (d.volume_quota_retry_at IS NULL OR d.volume_quota_retry_at <= now())
          AND d.disk_bytes >= 67108864
        ORDER BY d.created_at LIMIT 20 FOR UPDATE OF d SKIP LOCKED`;
      const nodes = new Set<string>();
      for (const database of candidates) {
        const quotaBytes = Number(database.quota_bytes);
        if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 67108864 || quotaBytes > 64 * 1024 * 1024 * 1024 * 1024) continue;
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${operationId}, ${database.node_id}, 'db.apply-storage-quota', ${tx.json({ databaseId: database.id, volumeQuotaBytes: quotaBytes } as never)}, NULL, now() + interval '3 minutes')`;
        await tx`UPDATE managed_databases SET volume_quota_operation_id = ${operationId}, volume_quota_last_error = NULL, volume_quota_retry_at = NULL, updated_at = now()
          WHERE id = ${database.id} AND volume_quota_operation_id IS NULL`;
        nodes.add(database.node_id);
      }
      return { queued: candidates.length, nodes: [...nodes] };
    });
    for (const nodeId of dedicatedQuotaBatch.nodes) await dispatch(nodeId).catch((error) => log("dedicated database volume quota dispatch failed", { nodeId, error: (error as Error).message }));

    const retiredDone = await sql<{ id: string; operation_status: string; operation_error: string | null }[]>`
      SELECT s.id, o.status AS operation_status, o.error AS operation_error
      FROM database_servers s JOIN operations o ON o.id = s.retirement_operation_id
      WHERE s.replication_role = 'retired' AND s.observed_state = 'fencing_pending'
        AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const row of retiredDone) {
      const success = row.operation_status === "succeeded";
      const changed = await sql`UPDATE database_servers SET
        observed_state = ${success ? "stopped" : "fencing_required"}, retirement_operation_id = NULL,
        retirement_retry_at = CASE WHEN ${success} THEN NULL ELSE now() + interval '5 minutes' END, updated_at = now()
        WHERE id = ${row.id} AND replication_role = 'retired' AND observed_state = 'fencing_pending'`;
      if (changed.count && !success) log("retired PostgreSQL primary stop was not confirmed; external fencing must remain active", { serverId: row.id, error: row.operation_error ?? row.operation_status });
    }

    const retirement = await sql.begin(async (tx) => {
      const candidates = await tx<{ id: string; node_id: string }[]>`
        SELECT s.id, s.node_id FROM database_servers s JOIN nodes n ON n.id = s.node_id
        WHERE s.replication_role = 'retired' AND s.observed_state = 'fencing_required'
          AND s.retirement_operation_id IS NULL AND (s.retirement_retry_at IS NULL OR s.retirement_retry_at <= now())
          AND s.deleted_at IS NULL AND n.connection_state = 'connected'
        ORDER BY s.updated_at LIMIT 25 FOR UPDATE OF s SKIP LOCKED`;
      const nodes = new Set<string>();
      for (const server of candidates) {
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${operationId}, ${server.node_id}, 'db.shared.stop-server', ${tx.json({ databaseId: server.id, serverId: server.id } as never)}, NULL, now() + interval '90 seconds')`;
        const updated = await tx`UPDATE database_servers SET observed_state = 'fencing_pending', retirement_operation_id = ${operationId}, updated_at = now()
          WHERE id = ${server.id} AND replication_role = 'retired' AND observed_state = 'fencing_required' AND retirement_operation_id IS NULL`;
        if (updated.count) nodes.add(server.node_id);
      }
      return { queued: candidates.length, nodes: [...nodes] };
    });
    for (const nodeId of retirement.nodes) await dispatch(nodeId).catch((error) => log("retired database primary stop dispatch failed", { nodeId, error: (error as Error).message }));
    return { retiredStopsQueued: retirement.queued, retiredStopNodes: retirement.nodes.length, volumeQuotasQueued: quotaBatch.queued, volumeQuotaNodes: quotaBatch.nodes.length,
      dedicatedVolumeQuotasQueued: dedicatedQuotaBatch.queued, dedicatedVolumeQuotaNodes: dedicatedQuotaBatch.nodes.length };
  };
}
