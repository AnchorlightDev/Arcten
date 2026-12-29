/**
 * Restarts of servers at a hosting provider, with a warning to players first.
 *
 * The worker decides when things happen. This file holds the rules it shares with the API:
 * when to warn, what to tell players, and when the daily restart falls.
 *
 * Players are warned through the server's console. With the Arcten plugin on the server, one command
 * starts a countdown that the plugin runs by itself. Without it, Arcten sends each chat message and boss
 * bar change as Minecraft's own commands, which needs nothing installed.
 */

/** The boss bar Arcten shows during a countdown. It is removed before the restart. */
export const RESTART_BOSSBAR_ID = "arcten:restart";

/** Players are told again when this many seconds are left. They are always told once at the start. */
export const RESTART_WARNING_STEPS = [1800, 900, 600, 300, 120, 60, 30, 10] as const;

export const MIN_RESTART_COUNTDOWN_S = 60;
export const MAX_RESTART_COUNTDOWN_S = 60 * 60;
/** How long players are warned unless someone picks another time. */
export const DEFAULT_RESTART_MINUTES = 15;
export const MAX_RESTART_REASON = 80;

/** How much player history Arcten wants before it trusts a quiet hour. */
export const MIN_ACTIVITY_HISTORY_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * How players can be warned on a server:
 * - "plugin": the Arcten plugin is running there and does all of it, on Velocity too
 * - "bossbar": chat messages and a boss bar (Minecraft: Java Edition servers)
 * - "chat": chat messages only (Bedrock Edition has no boss bar command)
 * - "alert": BungeeCord's alert command, which reaches every server behind the proxy
 * - "none": the server has no console command that reaches players (Velocity, and other games)
 */
export type RestartWarningKind = "plugin" | "bossbar" | "chat" | "alert" | "none";

export function restartWarningKind(server: { gameType: string; edition: string; software: string | null; companion?: boolean }): RestartWarningKind {
  if (server.companion) return "plugin";
  if (!server.gameType.toLowerCase().includes("minecraft")) return "none";
  const software = (server.software ?? "").toLowerCase();
  if (software.includes("velocity")) return "none";
  if (/bungee|waterfall/.test(software)) return "alert";
  return server.edition === "bedrock" ? "chat" : "bossbar";
}

/** "5 minutes", "1 minute", "30 seconds". Times of a minute or more are rounded to whole minutes. */
export function countdownText(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.round(seconds / 60);
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const s = Math.max(1, Math.round(seconds));
  return `${s} second${s === 1 ? "" : "s"}`;
}

/**
 * A reason that is safe to put in a console command. Quotes and backslashes would end the boss bar's
 * name early, and "@" would let the say command expand a selector such as @a into player names.
 */
export function cleanRestartReason(raw: string): string {
  return raw.replace(/["\\@]/g, "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_RESTART_REASON);
}

/**
 * Which warning is due, if any. `warnedAt` is the number of seconds that were left when players were
 * last told (null if they haven't been told yet). Returns the number of seconds to announce.
 *
 * If several steps were missed (the worker was down, say), only the latest one is announced.
 */
export function dueRestartWarning(remaining: number, warnedAt: number | null): number | null {
  if (remaining <= 0) return null;
  if (warnedAt === null) return Math.ceil(remaining);
  const crossed = RESTART_WARNING_STEPS.filter((step) => step >= remaining);
  const step = crossed.length ? Math.min(...crossed) : null;
  return step !== null && step < warnedAt ? step : null;
}

/**
 * Console commands that tell players a restart is coming, in the order to send them.
 * The chat message goes first: it matters most if the rest can't be sent in time.
 */
export function restartWarningCommands(kind: RestartWarningKind, w: { remaining: number; total: number; reason: string; first: boolean }): string[] {
  if (kind === "none") return [];
  const left = countdownText(w.remaining);
  const reason = cleanRestartReason(w.reason);
  // Repeated at each step: it starts a countdown that never arrived, and otherwise only corrects the time.
  if (kind === "plugin") return [`arcten restart ${Math.max(1, Math.round(w.remaining))} ${Math.max(1, Math.round(w.total))} ${reason}`.trim()];
  const message = `Server restarting in ${left}.${reason && w.first ? ` Reason: ${reason}` : ""}`;
  if (kind === "alert") return [`alert ${message}`];
  if (kind === "chat") return [`say ${message}`];

  const bar = `bossbar set ${RESTART_BOSSBAR_ID}`;
  const name = `"Restart in ${left}"`;
  const value = Math.max(0, Math.min(w.total, Math.round(w.remaining)));
  if (w.first) {
    return [
      `say ${message}`,
      `bossbar add ${RESTART_BOSSBAR_ID} ${name}`,
      `${bar} max ${Math.max(1, Math.round(w.total))}`,
      `${bar} value ${value}`,
      `${bar} color ${w.remaining <= 60 ? "red" : "yellow"}`,
      `${bar} players @a`,
    ];
  }
  // Each command takes a moment to reach the server, so the last warning sends only what matters.
  if (w.remaining <= 10) return [`say ${message}`, `${bar} name ${name}`];
  return [
    `say ${message}`,
    `${bar} name ${name}`,
    `${bar} value ${value}`,
    ...(w.remaining <= 60 ? [`${bar} color red`] : []),
    // Shown to everyone again, so players who joined since the last warning see it too.
    `${bar} players @a`,
  ];
}

/** Sent just before the restart. The boss bar is removed because Minecraft would keep it in the world's save. */
export function restartNowCommands(kind: RestartWarningKind): string[] {
  if (kind === "none") return [];
  if (kind === "plugin") return ["arcten now"];
  if (kind === "alert") return ["alert Server restarting now."];
  if (kind === "chat") return ["say Server restarting now."];
  return ["say Server restarting now.", `bossbar remove ${RESTART_BOSSBAR_ID}`];
}

/** Sent when a countdown is cancelled. */
export function restartCancelCommands(kind: RestartWarningKind): string[] {
  if (kind === "none") return [];
  if (kind === "plugin") return ["arcten cancel"];
  if (kind === "alert") return ["alert The restart was cancelled."];
  if (kind === "chat") return ["say The restart was cancelled."];
  return [`bossbar remove ${RESTART_BOSSBAR_ID}`, "say The restart was cancelled."];
}

/** Player counts for one hour of the day (UTC), averaged over the days looked at. */
export interface ActivityHour { hour: number; average: number }

/**
 * The hour of the day (UTC) with the fewest players on average, or null when there isn't enough
 * history: at least three days of counts, with every hour of the day seen. Less than that would be a guess.
 */
export function quietestHour(hours: ActivityHour[], since: Date | null, now: Date = new Date()): number | null {
  if (!since || now.getTime() - since.getTime() < MIN_ACTIVITY_HISTORY_MS || hours.length < 24) return null;
  return hours.reduce((a, b) => (b.average < a.average ? b : a)).hour;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const isRestartTime = (v: string) => HHMM.test(v);

export function isTimeZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); return true; } catch { return false; }
}

/** Seconds since midnight on the clock of the given time zone. */
function secondsOfDay(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return part("hour") * 3600 + part("minute") * 60 + part("second");
}

export interface DailyRestart {
  /** Restart at the quietest hour when Arcten knows it. Until then, `time` is used. */
  useQuietest: boolean;
  /** The quietest hour of the day in UTC, or null when it isn't known yet. */
  quietestHourUtc: number | null;
  /** "HH:MM" on the clock of `timeZone`. */
  time: string;
  timeZone: string;
}

/**
 * When the daily restart next falls, at or after `now`.
 * On the two days a year when clocks change, a fixed time can come out an hour early or late.
 */
export function nextDailyRestart(now: Date, s: DailyRestart): Date {
  const day = 24 * 3600;
  const [target, current] = s.useQuietest && s.quietestHourUtc !== null
    ? [s.quietestHourUtc * 3600, secondsOfDay(now, "UTC")]
    : [Number(s.time.slice(0, 2)) * 3600 + Number(s.time.slice(3, 5)) * 60, secondsOfDay(now, s.timeZone)];
  const wait = ((target - current) % day + day) % day;
  return new Date(Math.floor(now.getTime() / 1000) * 1000 + wait * 1000);
}
