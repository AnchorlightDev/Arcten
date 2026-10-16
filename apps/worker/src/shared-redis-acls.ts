import { randomUUID } from "node:crypto";
import type postgres from "postgres";

type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;

/** Reconcile pre-existing shared Redis users to the current tenant-safe ACL policy. */
export function sharedRedisAclReconciler(sql: postgres.Sql, publish: Publish, log: Log) {
  return async function tick() {
    const candidates = await sql<{ id: string; node_id: string }[]>`
      SELECT d.id, d.node_id
      FROM managed_databases d
      JOIN database_servers s ON s.id = d.server_id
      JOIN nodes n ON n.id = d.node_id
      WHERE d.engine = 'redis' AND s.engine = 'redis' AND s.mode = 'shared'
        AND d.deleted_at IS NULL AND d.shared_redis_acl_version < 1
        AND d.shared_redis_acl_retry_at <= now() AND n.connection_state = 'connected'
      ORDER BY d.shared_redis_acl_retry_at, d.id LIMIT 20`;
    const dispatch = new Set<string>();
    for (const candidate of candidates) {
      const operationId = randomUUID();
      const queued = await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`lodestar-db-backup:${candidate.id}`}))`;
        const [db] = await tx<{
          id: string; node_id: string; engine: string; db_name: string; username: string; server_id: string;
          shared_redis_acl_version: number; pending_action: string | null; deleted_at: Date | null; connected: boolean;
        }[]>`
          SELECT d.id, d.node_id, d.engine, d.db_name, d.username, d.server_id, d.shared_redis_acl_version,
                 d.pending_action, d.deleted_at, n.connection_state = 'connected' AS connected
          FROM managed_databases d JOIN nodes n ON n.id = d.node_id
          WHERE d.id = ${candidate.id} FOR UPDATE OF d`;
        if (!db || db.deleted_at || db.engine !== "redis" || db.shared_redis_acl_version >= 1) return false;
        if (!db.connected || db.pending_action) {
          await tx`UPDATE managed_databases SET shared_redis_acl_retry_at = now() + interval '5 minutes' WHERE id = ${db.id}`;
          return false;
        }
        const [backup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${db.id} AND status IN ('running', 'deleting') LIMIT 1`;
        const [restore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${db.id} AND status = 'pending' LIMIT 1`;
        if (backup || restore) {
          await tx`UPDATE managed_databases SET shared_redis_acl_retry_at = now() + interval '5 minutes' WHERE id = ${db.id}`;
          return false;
        }
        const [active] = await tx`SELECT 1 FROM operations WHERE kind = 'db.shared.create' AND params->>'databaseId' = ${db.id}
          AND params->>'sharedRedisAclVersion' = '1' AND status IN ('queued', 'dispatched') LIMIT 1`;
        if (active) return false;
        await tx`UPDATE managed_databases SET shared_redis_acl_retry_at = now() + interval '15 minutes',
          pending_action = 'provision', pending_operation_id = ${operationId}, updated_at = now() WHERE id = ${db.id}`;
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
          VALUES (${operationId}, ${db.node_id}, 'db.shared.create', ${tx.json({
            databaseId: db.id, serverId: db.server_id, engine: "redis", dbName: db.db_name, username: db.username,
            sharedRedisAclVersion: 1, $inject: { dbSecret: { databaseId: db.id } },
          } as never)}, now() + interval '2 minutes')`;
        return true;
      });
      if (queued) dispatch.add(candidate.node_id);
    }
    for (const nodeId of dispatch) {
      try { await publish(nodeId); }
      catch (error) { log("shared Redis ACL reconciliation dispatch failed", { nodeId, error: (error as Error).message }); }
    }
    return { reconciled: dispatch.size, considered: candidates.length };
  };
}
