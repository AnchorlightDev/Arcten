/**
 * Restarts Minecraft servers after warning the players: Arcten's own and those at a hosting provider. A
 * countdown can also end in a software update, which is applied by restarting the server.
 *
 * Each run does four things:
 *   1. starts a countdown for every daily restart that is now due, and for one that failed and is tried again,
 *   2. tells players about countdowns that were cancelled,
 *   3. notes restarts that a node reported as failed,
 *   4. moves each running countdown along: the next warning, or the restart itself.
 *
 * Warnings are console commands (see @arcten/core/provider-restarts). A warning that can't be sent
 * never stops the restart: the countdown is a courtesy, the restart is what was asked for.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { dailyRetries, RESTART_WHILE_STOPPED } from "@arcten/core/restart-retries";
import { ServerControl, serverAudit } from "@arcten/core/server-control";
import {
  dueRestartWarning, MIN_RESTART_COUNTDOWN_S, nextDailyRestart, quietestHour, restartCancelCommands, restartNowCommands,
  restartWarningCommands, restartWarningKind, type RestartWarningKind,
} from "@arcten/core/provider-restarts";

interface OpenRestart {
  id: string; binding_id: string; organization_id: string; /** Null for one of Arcten's own servers. */
  connection_id: string | null; external_server_id: string; external_name: string;
  source: "manual" | "daily"; action: "restart" | "update_build" | "update_version"; reason: string; countdown_seconds: number; status: "pending" | "cancelling";
  warned_at_seconds: number | null; remaining: number;
  external_status: string | null; external_edition: string | null; external_software: string | null; game_type: string | null;
  /** The Arcten plugin is running on the server. */
  companion: boolean;
  /** How players were first told of this restart. */
  warning_kind: RestartWarningKind | null;
}

/** How late the first warning may be and still name the full countdown. The job runs every five seconds. */
const FIRST_WARNING_SLACK_S = 20;

/** A restart the worker took on but never finished (it was stopped part way) is given up on after this long. */
const STUCK_AFTER = "5 minutes";
/** A restart the worker only gets to this long after its time (it was off) is skipped: by then it would come as a surprise. */
const TOO_LATE_S = 5 * 60;

export function providerRestartWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}) {
  const servers = new ServerControl(sql, runner, publish);

  /** Send console commands one after another. Stops at the first that fails and returns its message. */
  async function send(r: OpenRestart, commands: string[]): Promise<string | null> {
    try {
      for (const command of commands) await servers.consoleSend(r.connection_id, r.external_server_id, command);
      return null;
    } catch (err) {
      return err instanceof RunnerError ? err.message.slice(0, 300) : "The warning could not be sent.";
    }
  }

  const kindOf = (r: OpenRestart): RestartWarningKind =>
    r.warning_kind ?? restartWarningKind({ gameType: r.game_type ?? "minecraft", edition: r.external_edition ?? "unknown", software: r.external_software, companion: r.companion });

  async function audit(r: OpenRestart, outcome: "success" | "failure", error: string | null) {
    const { action, targetType } = serverAudit(r.connection_id, r.action === "restart" ? "provider.server.restart" : "provider.server.software.update");
    await sql`
      INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
      VALUES (${randomUUID()}, ${r.organization_id}, 'Arcten worker', ${action},
              ${targetType}, ${r.binding_id}, ${outcome},
              ${sql.json({ externalServerId: r.external_server_id, name: r.external_name, source: r.source, action: r.action, reason: r.reason, error })})`;
  }

  /** Start a countdown for each daily restart whose time is closer than its warning period. */
  async function scheduleDaily(): Promise<number> {
    const due = await sql<{ binding_id: string; organization_id: string; use_quietest: boolean; restart_time: string; time_zone: string; countdown_seconds: number }[]>`
      SELECT s.binding_id, b.organization_id, s.use_quietest, s.restart_time, s.time_zone, s.countdown_seconds
      FROM external_server_restart_schedules s
      JOIN external_server_bindings b ON b.id = s.binding_id
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE s.enabled AND (b.connection_id IS NULL OR c.status = 'connected')
        -- A stopped server is left stopped, and one Arcten has lost sight of is left alone.
        AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes'
        AND (s.last_scheduled_at IS NULL OR s.last_scheduled_at < now() - interval '12 hours')
        AND NOT EXISTS (SELECT 1 FROM external_server_restarts r WHERE r.binding_id = s.binding_id AND r.status IN ('pending', 'restarting', 'cancelling'))`;
    let started = 0;
    for (const s of due) {
      let quiet: number | null = null;
      if (s.use_quietest) {
        const hours = await sql<{ hour: number; average: number; first: Date }[]>`
          SELECT extract(hour FROM sampled_at AT TIME ZONE 'UTC')::int AS hour, avg(players_online)::float8 AS average, min(sampled_at) AS first
          FROM external_server_player_samples
          WHERE binding_id = ${s.binding_id} AND sampled_at > now() - interval '14 days'
          GROUP BY 1`;
        quiet = quietestHour(hours, hours.length ? new Date(Math.min(...hours.map((h) => h.first.getTime()))) : null);
      }
      const now = new Date();
      const at = nextDailyRestart(now, { useQuietest: s.use_quietest, quietestHourUtc: quiet, time: s.restart_time, timeZone: s.time_zone });
      const wait = (at.getTime() - now.getTime()) / 1000;
      if (wait > s.countdown_seconds) continue;
      // The worker was down when the countdown should have begun: players still get a minute's notice.
      const seconds = Math.max(MIN_RESTART_COUNTDOWN_S, Math.round(wait));
      const added = await sql`
        INSERT INTO external_server_restarts (binding_id, organization_id, source, reason, countdown_seconds, restart_at)
        VALUES (${s.binding_id}, ${s.organization_id}, 'daily', 'daily restart', ${seconds}, now() + make_interval(secs => ${seconds}))
        ON CONFLICT DO NOTHING`;
      if (added.count) {
        await sql`UPDATE external_server_restart_schedules SET last_scheduled_at = now() WHERE binding_id = ${s.binding_id}`;
        started++;
      }
    }
    return started;
  }

  /** Try failed daily restarts again once their wait is over, with the full warning. One whose server can't be seen now waits until it can. */
  async function retryDaily(): Promise<number> {
    let started = 0;
    for (const [bindingId, retry] of await dailyRetries(sql)) {
      if (retry.at.getTime() > Date.now()) continue;
      const added = await sql`
        INSERT INTO external_server_restarts (binding_id, organization_id, source, reason, countdown_seconds, restart_at, attempt)
        SELECT b.id, b.organization_id, 'daily', 'daily restart', ${retry.countdownSeconds}, now() + make_interval(secs => ${retry.countdownSeconds}), ${retry.attempt}
        FROM external_server_bindings b LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
        WHERE b.id = ${bindingId} AND (b.connection_id IS NULL OR c.status = 'connected') AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes'
        ON CONFLICT DO NOTHING`;
      started += added.count;
    }
    return started;
  }

  async function finish(r: OpenRestart, status: "done" | "failed" | "cancelled", error: string | null) {
    await sql`UPDATE external_server_restarts SET status = ${status}, error = ${error}, finished_at = now() WHERE id = ${r.id}`;
  }

  async function cancel(r: OpenRestart) {
    // Marked first, so players are told once even if this run is cut short.
    const [mine] = await sql`UPDATE external_server_restarts SET status = 'cancelled', finished_at = now() WHERE id = ${r.id} AND status = 'cancelling' RETURNING id`;
    if (!mine) return;
    // Players only saw a warning if one was sent.
    if (r.warned_at_seconds !== null) {
      const problem = await send(r, restartCancelCommands(kindOf(r)));
      if (problem) await sql`UPDATE external_server_restarts SET error = ${problem} WHERE id = ${r.id}`;
    }
  }

  async function restart(r: OpenRestart) {
    const [mine] = await sql`UPDATE external_server_restarts SET status = 'restarting' WHERE id = ${r.id} AND status = 'pending' RETURNING id`;
    if (!mine) return;
    if (r.remaining < -TOO_LATE_S) {
      const error = "Arcten wasn't running when this restart was due, so it was skipped.";
      await finish(r, "failed", error);
      await audit(r, "failure", error);
      // Players may still be looking at the countdown.
      if (r.warned_at_seconds !== null) await send(r, restartCancelCommands(kindOf(r)));
      return;
    }
    const update = r.action !== "restart";
    // A plain restart leaves a stopped server stopped. An update is still saved, ready for its next start.
    if (!update && (r.external_status === "offline" || r.external_status === "stopping")) {
      await finish(r, "failed", RESTART_WHILE_STOPPED);
      return;
    }
    if (r.warned_at_seconds !== null) await send(r, restartNowCommands(kindOf(r)));
    let operation: string | null = null;
    try {
      if (update) {
        // Recorded first, with what the server runs now, so a later check can tell whether the update took.
        await sql`
          UPDATE external_server_software
          SET update_requested_at = now(), update_from_version = version, update_from_build = build, check_after = now() + interval '2 minutes'
          WHERE binding_id = ${r.binding_id}`;
        operation = await servers.updateSoftware(r.connection_id, r.external_server_id, r.action === "update_version" ? "version" : "build");
      } else {
        operation = await servers.restart(r.connection_id, r.external_server_id);
      }
      // The Arcten plugin may be loaded for the first time now.
      await sql`UPDATE external_server_companions SET running = false, poll_after = now() + interval '2 minutes' WHERE binding_id = ${r.binding_id}`;
      // Shown straight away. The next sync, within a minute, records what really happened. An own server's state is already right.
      if (r.connection_id && r.external_status !== "offline") await sql`UPDATE external_server_bindings SET external_status = 'restarting', updated_at = now() WHERE id = ${r.binding_id}`;
      await finish(r, "done", null);
      if (operation) await sql`UPDATE external_server_restarts SET operation_id = ${operation} WHERE id = ${r.id}`;
      await audit(r, "success", null);
    } catch (err) {
      if (update) await sql`UPDATE external_server_software SET update_requested_at = NULL, check_after = now() WHERE binding_id = ${r.binding_id}`;
      const message = err instanceof RunnerError ? err.message.slice(0, 300) : update ? "The update failed." : "The restart failed.";
      await finish(r, "failed", message);
      await audit(r, "failure", message);
    }
  }

  async function warn(r: OpenRestart, seconds: number) {
    const first = r.warned_at_seconds === null, kind = kindOf(r);
    // Recorded first: a warning that is slow to send must not be sent again by the next run.
    const [mine] = await sql`
      UPDATE external_server_restarts SET warned_at_seconds = ${seconds}, warning_kind = ${kind}
      WHERE id = ${r.id} AND status = 'pending' AND (warned_at_seconds IS NULL OR warned_at_seconds > ${seconds}) RETURNING id`;
    if (!mine || r.external_status === "offline") return;
    // The plugin counts every second, so it gets the exact time.
    const problem = await send(r, restartWarningCommands(kind, { remaining: kind === "plugin" ? r.remaining : seconds, total: r.countdown_seconds, reason: r.reason, first }));
    await sql`UPDATE external_server_restarts SET error = ${problem} WHERE id = ${r.id} AND status = 'pending'`;
  }

  return async function restartProviderServers(): Promise<Record<string, number>> {
    const scheduled = await scheduleDaily(), retried = await retryDaily();

    const stuck = await sql`
      UPDATE external_server_restarts SET status = 'failed', error = 'Arcten stopped part way through this restart. Check the server.', finished_at = now()
      WHERE status = 'restarting' AND restart_at < now() - ${STUCK_AFTER}::interval`;

    // A node says how it went when it is done, which can be minutes later.
    const failed = await sql`
      UPDATE external_server_restarts r
      SET status = 'failed', operation_id = NULL,
          error = CASE WHEN o.status = 'timed_out' THEN 'The node didn''t report back in time.' ELSE left(coalesce(o.error, 'The node couldn''t restart this server.'), 300) END
      FROM operations o WHERE o.id = r.operation_id AND r.status = 'done' AND o.status IN ('failed', 'timed_out', 'cancelled')`;

    const open = await sql<OpenRestart[]>`
      SELECT r.id, r.binding_id, r.organization_id, r.source, r.action, r.reason, r.countdown_seconds, r.status, r.warned_at_seconds, r.warning_kind,
             extract(epoch FROM r.restart_at - now())::float8 AS remaining,
             b.connection_id, b.external_server_id, b.external_name, b.external_status, b.external_edition, b.external_software,
             b.external_metadata->>'gameType' AS game_type,
             coalesce(k.running AND k.polled_at > now() - interval '15 minutes', false) AS companion
      FROM external_server_restarts r JOIN external_server_bindings b ON b.id = r.binding_id
      LEFT JOIN external_server_companions k ON k.binding_id = b.id
      WHERE r.status IN ('pending', 'cancelling')
      ORDER BY r.restart_at LIMIT 50`;

    let warned = 0, restarted = 0, cancelled = 0;
    // Each server's commands go in order, but servers don't wait for each other.
    await Promise.all(open.map(async (r) => {
      if (r.status === "cancelling") { await cancel(r); cancelled++; return; }
      if (r.remaining <= 0) { await restart(r); restarted++; return; }
      // The first warning goes out a few seconds after the countdown began. It names the time that was
      // asked for ("5 minutes"), not what is left by then ("4 minutes 56 seconds" would read as a mistake).
      const justBegun = r.warned_at_seconds === null && r.countdown_seconds - r.remaining < FIRST_WARNING_SLACK_S;
      const due = justBegun ? r.countdown_seconds : dueRestartWarning(r.remaining, r.warned_at_seconds);
      if (due !== null) { await warn(r, due); warned++; }
    }));
    return { scheduled, retried, warned, restarted, cancelled, stuck: stuck.count, failed: failed.count };
  };
}
