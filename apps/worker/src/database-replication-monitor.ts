import { randomUUID } from "node:crypto";
import type postgres from "postgres";

type Log = (message: string, extra?: Record<string, unknown>) => void;
type Dispatch = (nodeId: string) => Promise<void>;
const MAX_HEALTHY_LAG_BYTES = 64 * 1024 * 1024;

/** Polls PostgreSQL standby health independently of panel visits. It reports status only; promotion stays an operator action. */
export function databaseReplicationMonitor(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  return async function tick(): Promise<Record<string, number>> {
    const completed = await sql<{
      id: string; status_operation_id: string; operation_status: string; operation_error: string | null;
      result: { state?: string; lagBytes?: number | null } | null;
    }[]>`
      SELECT r.id, r.status_operation_id, o.status AS operation_status, o.error AS operation_error, o.result
      FROM database_server_replications r JOIN operations o ON o.id = r.status_operation_id
      WHERE r.status IN ('streaming', 'lagging') AND r.status_operation_id IS NOT NULL
        AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')
      ORDER BY o.finished_at NULLS FIRST LIMIT 50`;
    let reported = 0;
    for (const row of completed) {
      const state = row.operation_status === "succeeded" ? row.result?.state : undefined;
      const lag = row.operation_status === "succeeded" ? row.result?.lagBytes : null;
      const validLag = typeof lag === "number" && Number.isSafeInteger(lag) && lag >= 0 ? lag : null;
      const streaming = state === "streaming";
      const healthy = streaming && validLag !== null && validLag <= MAX_HEALTHY_LAG_BYTES;
      const status = healthy ? "streaming" : "lagging";
      const error = row.operation_status !== "succeeded"
        ? row.operation_status === "timed_out" ? "The primary did not report replication health before the status check timed out." : row.operation_error ?? "The primary could not report replication health."
        : !streaming ? `The primary reports the standby state as ${String(state ?? "unknown")}.`
          : validLag === null ? "The primary did not report a valid replication lag value."
            : validLag > MAX_HEALTHY_LAG_BYTES ? `The standby is ${validLag} bytes behind, above the ${MAX_HEALTHY_LAG_BYTES}-byte warning threshold.` : null;
      const changed = await sql`
        UPDATE database_server_replications SET status = ${status}, lag_bytes = ${validLag}, last_error = ${error},
          consecutive_failures = CASE WHEN ${streaming} THEN 0 ELSE consecutive_failures + 1 END,
          status_operation_id = NULL, updated_at = now()
        WHERE id = ${row.id} AND status_operation_id = ${row.status_operation_id} AND status IN ('streaming', 'lagging')`;
      reported += changed.count;
      if (changed.count && !healthy) log("database standby health degraded", { replication: row.id, state: state ?? row.operation_status, lagBytes: validLag });
    }

    const queued = await sql.begin(async (tx) => {
      const due = await tx<{
        id: string; primary_server_id: string; primary_node_id: string; admin_username: string; slot_name: string;
      }[]>`
        SELECT r.id, p.id AS primary_server_id, p.node_id AS primary_node_id, p.admin_username, r.slot_name
        FROM database_server_replications r
        JOIN database_servers p ON p.id = r.primary_server_id
        JOIN nodes n ON n.id = p.node_id
        WHERE r.status IN ('streaming', 'lagging') AND r.status_operation_id IS NULL
          AND r.auto_failover_state IN ('disabled', 'armed')
          AND r.updated_at < now() - interval '30 seconds'
          AND p.replication_role = 'primary' AND p.deleted_at IS NULL
          AND p.observed_state = 'running' AND n.connection_state = 'connected'
        ORDER BY r.updated_at LIMIT 20 FOR UPDATE OF r SKIP LOCKED`;
      const nodes = new Set<string>();
      for (const row of due) {
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${operationId}, ${row.primary_node_id}, 'db.shared.replication.primary-status', ${tx.json({
            serverId: row.primary_server_id, adminUsername: row.admin_username, slotName: row.slot_name,
            $inject: { dbServerSecret: { serverId: row.primary_server_id } },
          } as never)}, NULL, now() + interval '25 seconds')`;
        const updated = await tx`UPDATE database_server_replications SET status_operation_id = ${operationId}, updated_at = now()
          WHERE id = ${row.id} AND status_operation_id IS NULL AND status IN ('streaming', 'lagging')`;
        if (updated.count) nodes.add(row.primary_node_id);
      }
      return { count: due.length, nodes: [...nodes] };
    });
    for (const nodeId of queued.nodes) await dispatch(nodeId).catch((error) => log("database replication status dispatch failed", { nodeId, error: (error as Error).message }));
    return { reported, queued: queued.count, nodesDispatched: queued.nodes.length };
  };
}
