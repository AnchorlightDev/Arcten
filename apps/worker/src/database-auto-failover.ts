import { randomUUID } from "node:crypto";
import type postgres from "postgres";

type Log = (message: string, extra?: Record<string, unknown>) => void;
type Dispatch = (nodeId: string) => Promise<void>;

const STOPPED_STATES = new Set(["exited", "absent", "stopped"]);

/** Promotes an enabled PostgreSQL standby only after the reachable primary is stopped and the standby is caught up. */
export function databaseAutoFailover(sql: postgres.Sql, dispatch: Dispatch, log: Log) {
  return async function tick(): Promise<Record<string, number>> {
    let advanced = 0;
    const completed = await sql<{
      id: string; state: string; replication_status: string; operation_id: string; operation_kind: string; operation_status: string;
      operation_error: string | null; result: { state?: string; walLsn?: string; inRecovery?: boolean; caughtUp?: boolean } | null;
      primary_server_id: string; primary_node_id: string; replica_server_id: string; replica_node_id: string;
      replica_admin_username: string;
    }[]>`
      SELECT r.id, r.auto_failover_state AS state, r.status AS replication_status, r.auto_failover_operation_id AS operation_id,
             o.kind AS operation_kind, o.status AS operation_status, o.error AS operation_error, o.result,
             ps.id AS primary_server_id, ps.node_id AS primary_node_id,
             rs.id AS replica_server_id, rs.node_id AS replica_node_id, rs.admin_username AS replica_admin_username
      FROM database_server_replications r
      JOIN operations o ON o.id = r.auto_failover_operation_id
      JOIN database_servers ps ON ps.id = r.primary_server_id
      JOIN database_servers rs ON rs.id = r.replica_server_id
      WHERE r.auto_failover_state IN ('stopping_primary', 'checking_standby', 'restarting_primary')
        AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')
      ORDER BY o.finished_at NULLS FIRST LIMIT 50`;

    for (const row of completed) {
      const result = await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-replication:${row.id}`}))`;
        const [locked] = await tx<{ id: string }[]>`SELECT id FROM database_server_replications
          WHERE id = ${row.id} AND auto_failover_state = ${row.state} AND auto_failover_operation_id = ${row.operation_id} FOR UPDATE`;
        if (!locked) return { advanced: false, dispatchNode: null as string | null, blocked: false };

        const succeeded = row.operation_status === "succeeded";
        if (row.state === "stopping_primary") {
          if (!succeeded || row.operation_kind !== "db.shared.replication.stop-primary" || !STOPPED_STATES.has(row.result?.state ?? "") || !row.result?.walLsn || !/^[0-9A-F]+\/[0-9A-F]+$/i.test(row.result.walLsn)) {
            const message = "Automatic promotion stopped because Arcten could not confirm the primary's stopped state and final WAL checkpoint. Check its state; if its node is unreachable, externally fence it before manual promotion.";
            await tx`UPDATE database_server_replications SET auto_failover_enabled = false, auto_failover_state = 'blocked', auto_failover_operation_id = NULL,
              auto_failover_error = ${message}, status = 'lagging', last_error = ${message}, updated_at = now() WHERE id = ${row.id}`;
            return { advanced: true, dispatchNode: null, blocked: true };
          }
          const operationId = randomUUID();
          await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
            VALUES (${operationId}, ${row.replica_node_id}, 'db.shared.replication.check-ready', ${tx.json({
              databaseId: row.replica_server_id, serverId: row.replica_server_id, adminUsername: row.replica_admin_username,
              expectedWalLsn: row.result.walLsn,
              $inject: { dbServerSecret: { serverId: row.replica_server_id } },
            } as never)}, NULL, now() + interval '35 seconds')`;
          await tx`UPDATE database_server_replications SET auto_failover_state = 'checking_standby', auto_failover_operation_id = ${operationId}, updated_at = now() WHERE id = ${row.id}`;
          return { advanced: true, dispatchNode: row.replica_node_id, blocked: false };
        }

        if (row.state === "checking_standby") {
          if (succeeded && row.operation_kind === "db.shared.replication.check-ready" && row.result?.inRecovery && row.result.caughtUp && ["streaming", "lagging"].includes(row.replication_status)) {
            const operationId = randomUUID();
            await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${operationId}, ${row.replica_node_id}, 'db.shared.replication.promote', ${tx.json({
                databaseId: row.replica_server_id, serverId: row.replica_server_id, adminUsername: row.replica_admin_username,
                replicationId: row.id, sourceWasConnected: true,
                $inject: { dbServerSecret: { serverId: row.replica_server_id } },
              } as never)}, NULL, now() + interval '5 minutes')`;
            await tx`UPDATE database_server_replications SET status = 'promoting', promote_operation_id = ${operationId},
              auto_failover_state = 'promoting', auto_failover_operation_id = NULL, auto_failover_error = NULL, updated_at = now()
              WHERE id = ${row.id} AND status IN ('streaming', 'lagging')`;
            return { advanced: true, dispatchNode: row.replica_node_id, blocked: false };
          }
          const [source] = await tx<{ connected: boolean }[]>`SELECT connection_state = 'connected' AS connected FROM nodes WHERE id = ${row.primary_node_id}`;
          if (!source?.connected) {
            const message = "The standby was not confirmed caught up and the primary node is now unreachable. Automatic promotion was cancelled; keep external fencing in place and inspect both servers.";
            await tx`UPDATE database_server_replications SET auto_failover_enabled = false, auto_failover_state = 'blocked', auto_failover_operation_id = NULL,
              auto_failover_error = ${message}, status = 'lagging', last_error = ${message}, updated_at = now() WHERE id = ${row.id}`;
            return { advanced: true, dispatchNode: null, blocked: true };
          }
          const operationId = randomUUID();
          await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
            VALUES (${operationId}, ${row.primary_node_id}, 'db.shared.start-server', ${tx.json({ databaseId: row.primary_server_id, serverId: row.primary_server_id } as never)}, NULL, now() + interval '45 seconds')`;
          await tx`UPDATE database_server_replications SET auto_failover_state = 'restarting_primary', auto_failover_operation_id = ${operationId},
            auto_failover_error = 'The standby was not caught up; Arcten is restarting the primary and will not promote.', updated_at = now() WHERE id = ${row.id}`;
          return { advanced: true, dispatchNode: row.primary_node_id, blocked: false };
        }

        const message = succeeded
          ? "Arcten restarted the primary after the standby failed its catch-up check. Automatic failover is disarmed for this replication; verify both servers before re-arming."
          : `Arcten could not confirm that the primary restarted after the standby failed its catch-up check (${row.operation_error ?? row.operation_status}). Inspect and fence the primary before further recovery.`;
        await tx`UPDATE database_server_replications SET auto_failover_enabled = false, auto_failover_state = 'blocked', auto_failover_operation_id = NULL,
          auto_failover_error = ${message}, status = 'lagging', last_error = ${message}, updated_at = now() WHERE id = ${row.id}`;
        return { advanced: true, dispatchNode: null, blocked: !succeeded };
      });
      if (result.advanced) advanced++;
      if (result.dispatchNode) await dispatch(result.dispatchNode).catch((error) => log("automatic database failover dispatch failed", { replication: row.id, nodeId: result.dispatchNode, error: (error as Error).message }));
      if (result.blocked) log("automatic database failover blocked", { replication: row.id, state: row.state });
    }

    const blockedOffline = await sql`
      UPDATE database_server_replications r SET auto_failover_enabled = false, auto_failover_state = 'blocked',
        auto_failover_error = CASE WHEN pn.connection_state <> 'connected'
          THEN 'The primary node is unreachable. Arcten disarmed automatic promotion; externally fence the old primary before manual promotion.'
          ELSE 'The standby node is unreachable. Arcten disarmed automatic promotion; reconnect the standby and re-arm the policy.' END,
        updated_at = now()
      FROM database_servers ps, nodes pn, database_servers rs, nodes rn
      WHERE ps.id = r.primary_server_id AND pn.id = ps.node_id AND rs.id = r.replica_server_id AND rn.id = rs.node_id
        AND r.auto_failover_enabled AND r.auto_failover_state = 'armed'
        AND (pn.connection_state <> 'connected' OR rn.connection_state <> 'connected')`;

    const started = await sql.begin(async (tx) => {
      const candidates = await tx<{
        id: string; primary_server_id: string; primary_node_id: string; primary_admin_username: string; replica_server_id: string; replica_node_id: string;
      }[]>`
        SELECT r.id, ps.id AS primary_server_id, ps.node_id AS primary_node_id, ps.admin_username AS primary_admin_username,
               rs.id AS replica_server_id, rs.node_id AS replica_node_id
        FROM database_server_replications r
        JOIN database_servers ps ON ps.id = r.primary_server_id JOIN nodes pn ON pn.id = ps.node_id
        JOIN database_servers rs ON rs.id = r.replica_server_id JOIN nodes rn ON rn.id = rs.node_id
        WHERE r.auto_failover_enabled AND r.auto_failover_state = 'armed' AND r.status_operation_id IS NULL AND r.consecutive_failures >= 3
          AND r.status = 'lagging' AND pn.connection_state = 'connected' AND rn.connection_state = 'connected'
          AND ps.replication_role = 'primary' AND ps.deleted_at IS NULL AND ps.observed_state = 'running'
          AND rs.replication_role = 'standby' AND rs.deleted_at IS NULL AND rs.observed_state = 'running'
          AND NOT EXISTS (SELECT 1 FROM managed_databases d WHERE d.server_id = ps.id AND d.deleted_at IS NULL AND (
            d.pending_action IS NOT NULL OR EXISTS (SELECT 1 FROM database_backups b WHERE b.database_id = d.id AND b.status IN ('running', 'deleting'))
            OR EXISTS (SELECT 1 FROM database_restores x WHERE x.database_id = d.id AND x.status = 'pending')))
        ORDER BY r.updated_at LIMIT 10 FOR UPDATE OF r SKIP LOCKED`;
      const nodes = new Set<string>();
      for (const row of candidates) {
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${operationId}, ${row.primary_node_id}, 'db.shared.replication.stop-primary', ${tx.json({ databaseId: row.primary_server_id, serverId: row.primary_server_id,
            adminUsername: row.primary_admin_username, $inject: { dbServerSecret: { serverId: row.primary_server_id } } } as never)}, NULL, now() + interval '90 seconds')`;
        const updated = await tx`UPDATE database_server_replications SET auto_failover_state = 'stopping_primary',
          auto_failover_operation_id = ${operationId}, auto_failover_error = NULL, updated_at = now()
          WHERE id = ${row.id} AND auto_failover_state = 'armed' AND consecutive_failures >= 3 AND status = 'lagging'`;
        if (updated.count) nodes.add(row.primary_node_id);
      }
      return { count: candidates.length, nodes: [...nodes] };
    });
    for (const nodeId of started.nodes) await dispatch(nodeId).catch((error) => log("automatic database failover stop dispatch failed", { nodeId, error: (error as Error).message }));
    return { advanced, blockedOffline: blockedOffline.count, started: started.count, nodesDispatched: started.nodes.length };
  };
}
