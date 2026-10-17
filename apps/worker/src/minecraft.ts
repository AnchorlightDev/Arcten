/**
 * Minecraft reconciliation (runs every second with the deployment loop):
 * folds finished agent operations back into server, backup and restore state.
 * Every update is guarded so concurrent workers can't double-apply.
 */
import type postgres from "postgres";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export function minecraftReconciler(sql: postgres.Sql, log: Log) {
  return async function tick() {
    // Lifecycle operations (provision/start/stop/restart/kill).
    const done = await sql<{ id: string; action: string; op_status: string; op_error: string | null; desired_state: string }[]>`
      SELECT m.id, m.pending_action AS action, o.status AS op_status, o.error AS op_error, m.desired_state
      FROM minecraft_servers m JOIN operations o ON o.id = m.pending_operation_id
      WHERE o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const d of done) {
      if (d.op_status === "succeeded") {
        // The heartbeat reports the real state from here; set a sensible interim one.
        const next = d.desired_state === "running" ? "starting" : "stopped";
        await sql`UPDATE minecraft_servers SET pending_operation_id = NULL, pending_action = NULL,
                    applied_at = CASE WHEN ${d.action} = 'provision' THEN now() ELSE applied_at END,
                    observed_state = CASE WHEN observed_state IN ('provisioning', 'stopping', 'starting') THEN ${next} ELSE observed_state END,
                    updated_at = now()
                  WHERE id = ${d.id} AND pending_action = ${d.action}`;
      } else {
        const error = d.op_status === "timed_out" ? "The node didn't report back in time. Check the node; the server may still be changing state." : d.op_error ?? "The operation failed.";
        await sql`UPDATE minecraft_servers SET pending_operation_id = NULL, pending_action = NULL, last_error = ${error},
                    observed_state = CASE WHEN ${d.action} = 'provision' THEN 'failed' ELSE 'unknown' END, updated_at = now()
                  WHERE id = ${d.id} AND pending_action = ${d.action}`;
        log("minecraft operation failed", { server: d.id, action: d.action, error });
      }
    }

    // Backups.
    const backups = await sql<{ id: string; op_status: string; result: { sizeBytes?: number; sha256?: string; storageKey?: string } | null; error: string | null }[]>`
      SELECT b.id, o.status AS op_status, o.result, o.error FROM minecraft_backups b JOIN operations o ON o.id = b.operation_id
      WHERE b.status IN ('pending', 'running') AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const b of backups) {
      if (b.op_status === "succeeded" && b.result?.sha256) {
        await sql`UPDATE minecraft_backups SET status = 'succeeded', size_bytes = ${b.result.sizeBytes ?? null}, sha256 = ${b.result.sha256}, storage_key = ${b.result.storageKey ?? null}, finished_at = now()
                  WHERE id = ${b.id} AND status IN ('pending', 'running')`;
      } else {
        await sql`UPDATE minecraft_backups SET status = 'failed', error = ${b.error ?? "The node didn't report back in time."}, finished_at = now()
                  WHERE id = ${b.id} AND status IN ('pending', 'running')`;
      }
    }

    const cleanup = await sql<{ id: string; op_status: string; op_error: string | null }[]>`
      SELECT b.id, o.status AS op_status, o.error AS op_error FROM minecraft_backups b
      JOIN operations o ON o.id = b.cleanup_operation_id
      WHERE b.status = 'deleting' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const b of cleanup) {
      if (b.op_status === "succeeded") {
        await sql`UPDATE minecraft_backups SET status = 'deleted', cleanup_operation_id = NULL, error = NULL
                  WHERE id = ${b.id} AND status = 'deleting'`;
      } else {
        await sql`UPDATE minecraft_backups SET status = 'succeeded', cleanup_operation_id = NULL, cleanup_attempted_at = now(),
                    error = ${`Automatic retention cleanup failed: ${(b.op_error ?? "The node didn't report back in time.").slice(0, 1500)}`}
                  WHERE id = ${b.id} AND status = 'deleting'`;
        log("scheduled backup retention cleanup failed", { backup: b.id, error: b.op_error });
      }
    }

    // Restores.
    const restores = await sql<{ id: string; server_id: string; op_status: string; error: string | null; desired_state: string }[]>`
      SELECT r.id, r.server_id, o.status AS op_status, o.error, m.desired_state FROM minecraft_restores r JOIN operations o ON o.id = r.operation_id
      JOIN minecraft_servers m ON m.id = r.server_id
      WHERE r.status = 'pending' AND o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const r of restores) {
      const ok = r.op_status === "succeeded";
      await sql`UPDATE minecraft_restores SET status = ${ok ? "succeeded" : "failed"}, error = ${ok ? null : r.error ?? "The node didn't report back in time."}, finished_at = now()
                WHERE id = ${r.id} AND status = 'pending'`;
      if (ok) {
        await sql`UPDATE minecraft_servers SET observed_state = ${r.desired_state === "running" ? "running" : "stopped"}, last_error = NULL, updated_at = now()
                  WHERE id = ${r.server_id} AND observed_state IN ('stopping', 'starting', 'running', 'stopped')`;
      } else {
        await sql`UPDATE minecraft_servers SET observed_state = CASE WHEN ${r.desired_state} = 'running' THEN 'running' ELSE 'stopped' END,
                    last_error = ${`Restore failed: ${r.error ?? "timed out"}. The previous files were kept.`}, updated_at = now() WHERE id = ${r.server_id}`;
      }
    }
  };
}

/** Keeps the last 5000 console lines per server, 24 h of Minecraft metrics, and 30 days of service/database metrics. */
export async function pruneConsoleAndWorkloadMetrics(sql: postgres.Sql) {
  const c = await sql`
    DELETE FROM minecraft_console_lines l USING (
      SELECT server_id, max(seq) AS top FROM minecraft_console_lines GROUP BY server_id) m
    WHERE l.server_id = m.server_id AND l.seq <= m.top - 5000`;
  const m = await sql`DELETE FROM minecraft_metrics WHERE sampled_at < now() - interval '24 hours'`;
  const u = await sql`DELETE FROM minecraft_data_usage_samples WHERE sampled_at < now() - interval '24 hours'`;
  const s = await sql`DELETE FROM service_metrics WHERE sampled_at < now() - interval '30 days'`;
  const d = await sql`DELETE FROM database_metrics WHERE sampled_at < now() - interval '30 days'`;
  return { consoleLines: c.count, minecraftMetrics: m.count, minecraftDataUsage: u.count, serviceMetrics: s.count, databaseMetrics: d.count };
}
