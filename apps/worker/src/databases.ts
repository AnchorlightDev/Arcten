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
    return { retiredStopsQueued: retirement.queued, retiredStopNodes: retirement.nodes.length };
  };
}
