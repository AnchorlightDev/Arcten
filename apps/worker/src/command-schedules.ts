/**
 * Runs schedules on Minecraft servers: Arcten's own and those at a hosting provider. A schedule sends console
 * commands, then turns plugins on or off, then starts the countdown to a restart. It does any of the three,
 * again and again or once.
 *
 * A schedule's next time is moved on before anything is sent, so a run that is cut short is never repeated.
 * What happened on each server is kept in minecraft_command_runs.
 */
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { ServerControl } from "@arcten/core/server-control";
import { nextCronRun } from "./cron.js";
import { type PluginChange, pluginSwitch, PluginSwitchError, type SwitchTarget } from "./plugin-switch.js";

/** A run Arcten only gets to this long after its time (it was off) is skipped: an announcement would be out of place by then. */
const TOO_LATE_MS = 5 * 60_000;
/** A run that takes longer than this, because a server is busy for instance, is finished in the background, so other schedules still start on time. */
const WAIT_MS = 10_000;

interface Due {
  id: string; name: string; commands: string[]; plugin_changes: PluginChange[]; restart_countdown_seconds: number | null; created_by: string | null;
  /** Null for a schedule that runs once. */
  cron: string | null; time_zone: string; only_with_players: boolean;
  next_run_at: Date | null; run_requested_at: Date | null; now: Date; /** Its time has come. */ due: boolean;
}
interface Target extends SwitchTarget { external_status: string | null; seen: boolean; players: number | null }

export function commandScheduleWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}, waitMs = WAIT_MS) {
  const servers = new ServerControl(sql, runner, publish);

  const switchPlugins = pluginSwitch(sql, servers);
  /** The plugin changes under way, by server. Two schedules changing the same folder at once would go by a list of files that is no longer right. */
  const switching = new Map<string, Promise<void>>();
  async function switchInTurn(b: Target, s: Due) {
    const turn = (switching.get(b.id) ?? Promise.resolve()).catch(() => {}).then(() => switchPlugins(b, s.plugin_changes, s.name));
    switching.set(b.id, turn);
    try { await turn; } finally { if (switching.get(b.id) === turn) switching.delete(b.id); }
  }

  /** Start the countdown that ends in the restart. Returns what to tell people, if anything. */
  async function startRestart(s: Due, b: Target): Promise<string | null> {
    const added = await sql`
      INSERT INTO external_server_restarts (binding_id, organization_id, source, requested_by, reason, countdown_seconds, restart_at)
      VALUES (${b.id}, ${b.organization_id}, 'manual', ${s.created_by}, ${s.plugin_changes.length ? "plugin changes" : ""}, ${s.restart_countdown_seconds}, now() + make_interval(secs => ${s.restart_countdown_seconds}))
      ON CONFLICT DO NOTHING`;
    if (added.count) return null;
    const [open] = await sql`SELECT 1 FROM external_server_restarts WHERE binding_id = ${b.id} AND status = 'pending'`;
    if (open) return "A restart was already counting down on this server.";
    // Being cancelled, or already past the point where the changes would load.
    throw new PluginSwitchError("Another restart was just ending on this server, so this one wasn't started.");
  }

  /** Do one server's part, in order. Stops at the first thing that fails, so a server never restarts with half the changes. */
  async function run(s: Due, b: Target, asked: boolean): Promise<["done" | "skipped" | "failed", string | null]> {
    const stopped = ["offline", "stopping", "crashed"].includes(b.external_status ?? ""), changes = s.plugin_changes.length > 0;
    // A stopped server can still have its plugins changed.
    if (stopped && !changes) return ["skipped", "The server wasn't running."];
    if (!b.seen) return ["failed", "Arcten couldn't see this server."];
    // Asked for by a person: they want it sent, whoever is on.
    const empty = s.only_with_players && !asked && b.players === 0;
    if (empty && !changes && s.restart_countdown_seconds === null) return ["skipped", "Nobody was online."];
    let sent = 0;
    const commands = stopped || empty ? [] : s.commands;
    try {
      for (const command of commands) { await servers.consoleSend(b.connection_id, b.external_server_id, command); sent++; }
    } catch (err) {
      const why = err instanceof RunnerError ? err.message.slice(0, 300) : "The command could not be sent.";
      return ["failed", `${sent ? `${sent} of ${commands.length} commands were sent. ` : ""}${why}${changes || s.restart_countdown_seconds !== null ? " Nothing else was done." : ""}`];
    }
    try {
      if (changes) await switchInTurn(b, s);
      if (stopped) return ["done", "The server is stopped, so the plugin changes load when it next starts."];
      return ["done", s.restart_countdown_seconds === null ? null : await startRestart(s, b)];
    } catch (err) {
      const why = err instanceof RunnerError || err instanceof PluginSwitchError ? err.message : "The plugins couldn't be changed.";
      return ["failed", `${why}${s.restart_countdown_seconds !== null && !why.startsWith("Another restart") ? " The server wasn't restarted." : ""}`];
    }
  }

  return async function runScheduledCommands(): Promise<Record<string, number>> {
    const schedules = await sql<Due[]>`
      SELECT id, name, commands, plugin_changes, restart_countdown_seconds, created_by, cron, time_zone, only_with_players, next_run_at, run_requested_at, now() AS now, (enabled AND next_run_at <= now()) IS TRUE AS due
      FROM minecraft_command_schedules WHERE (enabled AND next_run_at <= now()) OR run_requested_at IS NOT NULL
      ORDER BY next_run_at LIMIT 20`;
    const count = { done: 0, skipped: 0, failed: 0 };
    const work = Promise.all(schedules.map(async (s) => {
      let next = s.next_run_at;
      if (s.due) try { next = s.cron ? nextCronRun(s.cron, s.now, s.time_zone) : null; } catch { next = null; }
      // Taken by whoever moves it on first.
      const [mine] = await sql`
        UPDATE minecraft_command_schedules SET next_run_at = ${next}, run_requested_at = NULL
        WHERE id = ${s.id} AND next_run_at IS NOT DISTINCT FROM ${s.next_run_at} AND run_requested_at IS NOT DISTINCT FROM ${s.run_requested_at} RETURNING id`;
      if (!mine) return;
      const recent = (at: Date | null) => !!at && s.now.getTime() - at.getTime() <= TOO_LATE_MS;
      const asked = recent(s.run_requested_at), late = !asked && !(s.due && recent(s.next_run_at));
      const targets = await sql<Target[]>`
        SELECT b.id, b.organization_id, b.connection_id, b.external_server_id, b.external_name, b.external_status, coalesce(b.last_seen_at > now() - interval '10 minutes', false) AS seen,
               (b.external_metadata->>'playersOnline')::int AS players
        FROM minecraft_command_schedule_servers x JOIN external_server_bindings b ON b.id = x.binding_id WHERE x.schedule_id = ${s.id}`;
      await Promise.all(targets.map(async (b) => {
        // A missed announcement is out of place later. A missed plugin change or restart is something to act on, so it raises an alert.
        const matters = s.plugin_changes.length > 0 || s.restart_countdown_seconds !== null;
        const [status, detail] = late ? [matters ? "failed" : "skipped", "Arcten wasn't running at the time."] as const : await run(s, b, asked);
        count[status]++;
        // The schedule or the server may have been deleted in the meantime.
        await sql`INSERT INTO minecraft_command_runs (schedule_id, binding_id, status, detail)
                  SELECT x.schedule_id, x.binding_id, ${status}, ${detail} FROM minecraft_command_schedule_servers x WHERE x.schedule_id = ${s.id} AND x.binding_id = ${b.id}`;
      }));
    }));
    let timer: NodeJS.Timeout | undefined, waiting = true;
    // Each run was claimed above, so the next look can't start it again.
    work.catch((err) => { if (!waiting) console.error(JSON.stringify({ level: "error", msg: "a schedule's run failed", error: (err as Error).message })); });
    try {
      await Promise.race([work, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
    } finally {
      waiting = false;
      clearTimeout(timer);
    }
    return { ...count };
  };
}
