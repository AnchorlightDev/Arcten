import { describe, expect, it } from "vitest";
import {
  cleanRestartReason, countdownText, dueRestartWarning, nextDailyRestart, quietestHour, restartCancelCommands, restartNowCommands,
  restartWarningCommands, restartWarningKind,
} from "@arcten/core/provider-restarts";

describe("restart warnings", () => {
  it("picks how to warn players from the kind of server", () => {
    const kind = (software: string | null, edition = "java", gameType = "minecraft") => restartWarningKind({ gameType, edition, software });
    expect(kind("Paper")).toBe("bossbar");
    expect(kind(null)).toBe("bossbar");
    expect(kind("Vanilla", "bedrock")).toBe("chat");
    expect(kind("Velocity")).toBe("none");
    expect(kind("BungeeCord")).toBe("alert");
    expect(kind("Waterfall")).toBe("alert");
    expect(kind("Paper", "java", "rust")).toBe("none");
  });

  it("says how long is left in whole minutes or seconds", () => {
    expect([300, 60, 89, 91, 30, 1, 0.2].map(countdownText)).toEqual(["5 minutes", "1 minute", "1 minute", "2 minutes", "30 seconds", "1 second", "1 second"]);
  });

  it("warns once at the start, then at each step, and only the latest step after a gap", () => {
    expect(dueRestartWarning(299.4, null)).toBe(300);
    expect(dueRestartWarning(299, 300)).toBe(null);
    expect(dueRestartWarning(121, 300)).toBe(null);
    expect(dueRestartWarning(120, 300)).toBe(120);
    expect(dueRestartWarning(119, 120)).toBe(null);
    // The worker was away from 4 minutes left until 25 seconds left: one warning, not three.
    expect(dueRestartWarning(25, 300)).toBe(30);
    expect(dueRestartWarning(25, 30)).toBe(null);
    expect(dueRestartWarning(9, 30)).toBe(10);
    expect(dueRestartWarning(0, 10)).toBe(null);
    // A countdown that isn't one of the steps doesn't repeat its first warning.
    expect(dueRestartWarning(239, 240)).toBe(null);
  });

  it("keeps a reason from breaking out of the command it is put in", () => {
    expect(cleanRestartReason('  Plugin "update"\\ for @a\n now ')).toBe("Plugin update for a now");
    expect(cleanRestartReason("x".repeat(200))).toHaveLength(80);
  });

  it("builds the commands for each kind of server", () => {
    const first = { remaining: 300, total: 300, reason: "updates", first: true };
    expect(restartWarningCommands("bossbar", first)).toEqual([
      "say Server restarting in 5 minutes. Reason: updates",
      'bossbar add arcten:restart "Restart in 5 minutes"',
      "bossbar set arcten:restart max 300",
      "bossbar set arcten:restart value 300",
      "bossbar set arcten:restart color yellow",
      "bossbar set arcten:restart players @a",
    ]);
    expect(restartWarningCommands("bossbar", { ...first, remaining: 10, first: false })).toEqual([
      "say Server restarting in 10 seconds.", 'bossbar set arcten:restart name "Restart in 10 seconds"',
    ]);
    expect(restartWarningCommands("chat", first)).toEqual(["say Server restarting in 5 minutes. Reason: updates"]);
    expect(restartWarningCommands("alert", { ...first, reason: "" })).toEqual(["alert Server restarting in 5 minutes."]);
    expect(restartWarningCommands("none", first)).toEqual([]);
    expect(restartNowCommands("bossbar")).toEqual(["say Server restarting now.", "bossbar remove arcten:restart"]);
    expect(restartCancelCommands("bossbar")).toEqual(["bossbar remove arcten:restart", "say The restart was cancelled."]);
    expect([restartNowCommands("none"), restartCancelCommands("none")]).toEqual([[], []]);
    // No command may start with a dash or carry a line break: the provider runner refuses those.
    for (const kind of ["bossbar", "chat", "alert"] as const) {
      for (const c of [...restartWarningCommands(kind, { ...first, reason: "-x\n--help" }), ...restartNowCommands(kind), ...restartCancelCommands(kind)]) {
        expect(c).toMatch(/^[a-z][^\n]*$/);
      }
    }
  });
});

describe("daily restart time", () => {
  const now = new Date("2026-12-25T10:30:20.000Z");
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, average: hour === 17 ? 0.5 : 12 }));

  it("needs three days of counts covering every hour before it names a quiet hour", () => {
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
    expect(quietestHour(hours, daysAgo(4), now)).toBe(17);
    expect(quietestHour(hours, daysAgo(2), now)).toBe(null);
    expect(quietestHour(hours.slice(1), daysAgo(4), now)).toBe(null);
    expect(quietestHour([], null, now)).toBe(null);
  });

  it("falls at the fixed time in its time zone, today or tomorrow", () => {
    const fixed = (time: string, timeZone: string) => nextDailyRestart(now, { useQuietest: false, quietestHourUtc: 17, time, timeZone }).toISOString();
    expect(fixed("11:00", "UTC")).toBe("2026-12-25T11:00:00.000Z");
    expect(fixed("10:00", "UTC")).toBe("2026-12-26T10:00:00.000Z");
    // 04:00 in Melbourne (UTC+11 in December) is 17:00 UTC the day before.
    expect(fixed("04:00", "Australia/Melbourne")).toBe("2026-12-25T17:00:00.000Z");
    // Adelaide is half an hour off the hour.
    expect(fixed("22:00", "Australia/Adelaide")).toBe("2026-12-25T11:30:00.000Z");
  });

  it("uses the quietest hour when it is known, and the fixed time until then", () => {
    const at = (quietestHourUtc: number | null) => nextDailyRestart(now, { useQuietest: true, quietestHourUtc, time: "12:00", timeZone: "UTC" }).toISOString();
    expect(at(17)).toBe("2026-12-25T17:00:00.000Z");
    expect(at(3)).toBe("2026-12-26T03:00:00.000Z");
    expect(at(null)).toBe("2026-12-25T12:00:00.000Z");
  });
});
