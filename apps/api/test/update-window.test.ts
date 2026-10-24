import { describe, expect, it } from "vitest";
import { inWindow, isValidTimeZone, isValidWindowTime, nextWindowStart } from "../src/update-window.js";

const syd = { start: "02:00", end: "05:00", timeZone: "Australia/Sydney" };

describe("update windows", () => {
  it("validates times and zones", () => {
    expect(isValidWindowTime("02:00")).toBe(true);
    expect(isValidWindowTime("24:00")).toBe(false);
    expect(isValidTimeZone("Australia/Sydney")).toBe(true);
    expect(isValidTimeZone("Mars/Base")).toBe(false);
  });

  it("checks a same-day window in the configured zone", () => {
    // 03:30 AEDT (UTC+11) on 25 Oct 2026 = 16:30 UTC on 24 Oct.
    expect(inWindow(new Date("2026-10-24T16:30:00Z"), syd)).toBe(true);
    // 12:00 AEDT = 01:00 UTC.
    expect(inWindow(new Date("2026-10-25T01:00:00Z"), syd)).toBe(false);
    // End is exclusive: 05:00 AEDT = 18:00 UTC.
    expect(inWindow(new Date("2026-10-24T18:00:00Z"), syd)).toBe(false);
  });

  it("handles windows that wrap past midnight", () => {
    const w = { start: "22:00", end: "04:00", timeZone: "UTC" };
    expect(inWindow(new Date("2026-10-24T23:00:00Z"), w)).toBe(true);
    expect(inWindow(new Date("2026-10-24T03:59:00Z"), w)).toBe(true);
    expect(inWindow(new Date("2026-10-24T12:00:00Z"), w)).toBe(false);
  });

  it("treats equal start and end as any time", () => {
    const at = new Date("2026-10-24T12:34:00Z");
    expect(inWindow(at, { start: "00:00", end: "00:00", timeZone: "UTC" })).toBe(true);
    expect(nextWindowStart(at, { start: "03:00", end: "03:00", timeZone: "UTC" })).toBe(at);
  });

  it("finds the next opening", () => {
    // 12:00 AEDT 25 Oct → next 02:00 AEDT 26 Oct = 15:00 UTC 25 Oct.
    expect(nextWindowStart(new Date("2026-10-25T01:00:00Z"), syd).toISOString()).toBe("2026-10-25T15:00:00.000Z");
    const inside = new Date("2026-10-24T16:30:00Z");
    expect(nextWindowStart(inside, syd)).toBe(inside);
  });
});
