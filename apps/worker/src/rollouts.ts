/**
 * Advances agent rollouts (every second, with the deployment loop):
 *   canary (1 node) → batches of batch_percent → completed.
 * A node succeeds only when it reconnects reporting the new version. Any failure pauses the rollout.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { compareVersions, isVersion } from "./release-format.js";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

interface Row {
  rollout_id: string; node_id: string; name: string; position: number; state: string; operation_id: string | null; started_at: Date | null;
  agent_version: string | null; connection_state: string; update_hold: boolean; auto_update: boolean | null; last_rollback: string | null;
  op_status: string | null; op_error: string | null; error: string | null;
}

export function rolloutDriver(sql: postgres.Sql, dispatch: (nodeId: string) => Promise<void>, log: Log) {
  return async function tick() {
    const rollouts = await sql<{ id: string; batch_percent: number; version: string; release_id: string }[]>`
      SELECT ro.id, ro.batch_percent, r.version, ro.release_id FROM agent_rollouts ro JOIN agent_releases r ON r.id = ro.release_id
      WHERE ro.status = 'running' ORDER BY ro.created_at`;
    if (!rollouts.length) return;
    const [settings] = await sql<{ value: { verifyTimeoutSeconds?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'updates'`;
    const verifyMs = (settings?.value.verifyTimeoutSeconds ?? 180) * 1000;

    for (const ro of rollouts) {
      const rows = await sql<Row[]>`
        SELECT rn.*, n.name, n.agent_version, n.connection_state, n.update_hold,
          (n.facts->>'autoUpdate')::boolean AS auto_update, n.facts->>'lastRollbackJson' AS last_rollback,
          o.status AS op_status, o.error AS op_error
        FROM agent_rollout_nodes rn JOIN nodes n ON n.id = rn.node_id LEFT JOIN operations o ON o.id = rn.operation_id
        WHERE rn.rollout_id = ${ro.id} ORDER BY rn.position`;
      const set = (r: Row, state: string, error: string | null = null) => {
        r.state = state;
        r.error = error;
        return sql`UPDATE agent_rollout_nodes SET state = ${state}, error = ${error}, finished_at = CASE WHEN ${state} IN ('succeeded', 'failed', 'skipped') THEN now() ELSE finished_at END
                   WHERE rollout_id = ${ro.id} AND node_id = ${r.node_id}`;
      };

      // 1. Advance nodes in flight.
      for (const r of rows) {
        if (r.state === "updating") {
          if (r.op_status === "succeeded") await sql`UPDATE agent_rollout_nodes SET state = 'verifying' WHERE rollout_id = ${ro.id} AND node_id = ${r.node_id}`.then(() => (r.state = "verifying"));
          else if (r.op_status && r.op_status !== "queued" && r.op_status !== "dispatched") await set(r, "failed", r.op_error ?? `The update didn't run (${r.op_status}).`);
        }
        if (r.state === "verifying") {
          const rb = parseRollback(r.last_rollback);
          const rolledBack = rb && rb.from === ro.version && r.started_at && Date.parse(rb.at) >= r.started_at.getTime() - 1000;
          if (r.connection_state === "connected" && r.agent_version === ro.version) await set(r, "succeeded");
          else if (rolledBack) await set(r, "failed", `${rb!.reason} The node is back on ${rb!.to}.`);
          else if (r.started_at && Date.now() - r.started_at.getTime() > verifyMs) {
            await set(r, "failed", `The node didn't come back on ${ro.version} within ${Math.round(verifyMs / 1000)} s. ${r.connection_state === "connected" ? `It reports ${r.agent_version}.` : "It's offline; check it before resuming."}`);
          }
        }
      }

      // 2. Any failure pauses the rollout so a bad release can't spread.
      const failed = rows.filter((r) => r.state === "failed");
      if (failed.length) {
        const f = failed[0]!;
        const paused = await sql`UPDATE agent_rollouts SET status = 'paused', updated_at = now(), paused_reason = ${`Paused automatically: ${f.name} failed to update. ${f.error ?? ""}`.trim()}
                  WHERE id = ${ro.id} AND status = 'running' RETURNING id`;
        if (paused.length) log("rollout paused", { rollout: ro.id, version: ro.version, node: f.name });
        continue;
      }
      if (rows.some((r) => r.state === "updating" || r.state === "verifying")) continue;

      // 3. Done?
      const pending = rows.filter((r) => r.state === "pending");
      if (!pending.length) {
        const done = await sql`UPDATE agent_rollouts SET status = 'completed', finished_at = now(), updated_at = now() WHERE id = ${ro.id} AND status = 'running' RETURNING id`;
        if (done.length) log("rollout completed", { rollout: ro.id, version: ro.version });
        continue;
      }

      // 4. Next batch: one canary first, then batch_percent of the fleet at a time. Offline nodes wait.
      const canaryDone = rows.some((r) => r.state === "succeeded");
      const size = canaryDone ? Math.max(1, Math.ceil((rows.length * ro.batch_percent) / 100)) : 1;
      let started = 0;
      for (const r of pending) {
        if (started >= size) break;
        if (r.connection_state !== "connected") continue;
        if (r.update_hold) { await set(r, "skipped", "Held at its current version."); continue; }
        if (r.agent_version && isVersion(r.agent_version) && compareVersions(r.agent_version, ro.version) >= 0) { await set(r, "succeeded"); continue; }
        if (!r.auto_update) { await set(r, "skipped", "This node's agent can't restart itself. Re-run the installer on it to enable automatic updates."); continue; }
        const opId = randomUUID();
        const claimed = await sql.begin(async (tx) => {
          const c = await tx`UPDATE agent_rollout_nodes SET state = 'updating', started_at = now(), operation_id = NULL
                             WHERE rollout_id = ${ro.id} AND node_id = ${r.node_id} AND state = 'pending' RETURNING node_id`;
          if (!c.length) return false;
          await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at) VALUES (${opId}, ${r.node_id}, 'agent.update', ${tx.json({ releaseId: ro.release_id, version: ro.version })}, now() + interval '5 minutes')`;
          await tx`UPDATE agent_rollout_nodes SET operation_id = ${opId} WHERE rollout_id = ${ro.id} AND node_id = ${r.node_id}`;
          return true;
        });
        if (!claimed) continue;
        started++;
        await dispatch(r.node_id);
        log("updating node", { rollout: ro.id, node: r.name, version: ro.version, canary: !canaryDone });
      }
    }
  };
}

function parseRollback(json: string | null): { from: string; to: string; reason: string; at: string } | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return typeof v?.from === "string" ? v : null;
  } catch {
    return null;
  }
}
