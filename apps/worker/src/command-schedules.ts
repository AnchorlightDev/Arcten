/**
 * Sends console commands to Minecraft servers at set times: Arcten's own and those at a hosting provider.
 *
 * A schedule's next time is moved on before anything is sent, so a run that is cut short is never repeated.
 * What happened on each server is kept in minecraft_command_runs.
 */
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { ServerControl } from "@arcten/core/server-control";
import { nextCronRun } from "./cron.js";

/** A run Arcten only gets to this long after its time (it was off) is skipped: an announcement would be out of place by then. */
const TOO_LATE_MS = 5 * 60_000;

interface Due {
  id: string; commands: string[]; cron: string; time_zone: string; only_with_players: boolean;
  next_run_at: Date | null; run_requested_at: Date | null; now: Date; /** Its time has come. */ due: boolean;
}
interface Target { id: string; connection_id: string | null; external_server_id: string; external_status: string | null; seen: boolean; players: number | null }

export function commandScheduleWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}) {
  const servers = new ServerControl(sql, runner, publish);

  /** Send the commands to one server, in order. Stops at the first that fails. */
  async function send(s: Due, b: Target): Promise<["done" | "skipped" | "failed", string | null]> {
    if (b.external_status === "offline" || b.external_status === "stopping" || b.external_status === "crashed") return ["skipped", "The server wasn't running."];
    if (!b.seen) return ["failed", "Arcten couldn't see this server."];
    // Asked for by a person: they want it sent, whoever is on.
    if (s.only_with_players && !s.run_requested_at && b.players === 0) return ["skipped", "Nobody was online."];
    let sent = 0;
    try {
      for (const command of s.commands) { await servers.consoleSend(b.connection_id, b.external_server_id, command); sent++; }
      return ["done", null];
    } catch (err) {
      const why = err instanceof RunnerError ? err.message.slice(0, 300) : "The command could not be sent.";
      return ["failed", sent ? `${sent} of ${s.commands.length} commands were sent. ${why}` : why];
    }
  }

  return async function runScheduledCommands(): Promise<Record<string, number>> {
    const schedules = await sql<Due[]>`
      SELECT id, commands, cron, time_zone, only_with_players, next_run_at, run_requested_at, now() AS now, (enabled AND next_run_at <= now()) IS TRUE AS due
      FROM minecraft_command_schedules WHERE (enabled AND next_run_at <= now()) OR run_requested_at IS NOT NULL
      ORDER BY next_run_at LIMIT 20`;
    const count = { done: 0, skipped: 0, failed: 0 };
    await Promise.all(schedules.map(async (s) => {
      let next = s.next_run_at;
      if (s.due) try { next = nextCronRun(s.cron, s.now, s.time_zone); } catch { next = null; }
      // Taken by whoever moves it on first.
      const [mine] = await sql`
        UPDATE minecraft_command_schedules SET next_run_at = ${next}, run_requested_at = NULL
        WHERE id = ${s.id} AND next_run_at IS NOT DISTINCT FROM ${s.next_run_at} AND run_requested_at IS NOT DISTINCT FROM ${s.run_requested_at} RETURNING id`;
      if (!mine) return;
      const late = !s.run_requested_at && s.now.getTime() - s.next_run_at!.getTime() > TOO_LATE_MS;
      const targets = await sql<Target[]>`
        SELECT b.id, b.connection_id, b.external_server_id, b.external_status, coalesce(b.last_seen_at > now() - interval '10 minutes', false) AS seen,
               (b.external_metadata->>'playersOnline')::int AS players
        FROM minecraft_command_schedule_servers x JOIN external_server_bindings b ON b.id = x.binding_id WHERE x.schedule_id = ${s.id}`;
      await Promise.all(targets.map(async (b) => {
        const [status, detail] = late ? ["skipped", "Arcten wasn't running at the time."] as const : await send(s, b);
        count[status]++;
        // The schedule or the server may have been deleted in the meantime.
        await sql`INSERT INTO minecraft_command_runs (schedule_id, binding_id, status, detail)
                  SELECT x.schedule_id, x.binding_id, ${status}, ${detail} FROM minecraft_command_schedule_servers x WHERE x.schedule_id = ${s.id} AND x.binding_id = ${b.id}`;
      }));
    }));
    return count;
  };
}
