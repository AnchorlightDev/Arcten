/**
 * Maintenance windows for automatic control-plane updates.
 *
 * A window is a daily "HH:MM"–"HH:MM" range in an IANA time zone. It may wrap past midnight
 * (22:00–04:00). Equal start and end means "any time", so updates apply as soon as they're found.
 */
export interface UpdateWindow { start: string; end: string; timeZone: string }

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidWindowTime(v: string): boolean {
  return HHMM.test(v);
}

export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch { return false; }
}

const minutesOf = (hhmm: string) => { const m = HHMM.exec(hhmm)!; return Number(m[1]) * 60 + Number(m[2]); };

const formatters = new Map<string, Intl.DateTimeFormat>();
/** Minutes since local midnight in the given zone. */
function localMinutes(at: Date, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(at);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

export function isAnyTime(w: UpdateWindow): boolean {
  return w.start === w.end;
}

export function inWindow(at: Date, w: UpdateWindow): boolean {
  if (isAnyTime(w)) return true;
  const now = localMinutes(at, w.timeZone), s = minutesOf(w.start), e = minutesOf(w.end);
  return s < e ? now >= s && now < e : now >= s || now < e;
}

/** `at` itself when it's inside the window, otherwise the first minute the window next opens. */
export function nextWindowStart(at: Date, w: UpdateWindow): Date {
  if (inWindow(at, w)) return at;
  // Step minute by minute (at most two days; DST shifts make arithmetic on local times unreliable).
  const t = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
  for (let i = 1; i <= 2 * 24 * 60; i++) {
    const c = new Date(t.getTime() + i * 60_000);
    if (inWindow(c, w)) return c;
  }
  return at;
}
