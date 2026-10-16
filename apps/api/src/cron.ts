const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

export function parseCron(value: string): number[][] {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Use a five-field UTC cron expression: minute hour day month weekday.");
  return fields.map((field, index) => {
    const [min, max] = RANGES[index]!;
    const allowed = new Set<number>();
    for (const item of field.split(",")) {
      const [base, stepText, extra] = item.split("/");
      if (extra !== undefined || !base) throw new Error("Invalid cron field.");
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) throw new Error("Invalid cron step.");
    let start: number = min;
    let end: number = max;
      if (base !== "*") {
        const range = base.split("-");
        if (range.length > 2 || range.some((x) => !/^\d+$/.test(x))) throw new Error("Cron fields support numbers, ranges, lists and steps.");
        start = Number(range[0]);
        end = range.length === 2 ? Number(range[1]) : stepText === undefined ? start : max;
        if (start < min || end > max || start > end) throw new Error("Cron value is outside its allowed range.");
      }
      for (let n = start; n <= end; n += step) allowed.add(index === 4 && n === 7 ? 0 : n);
    }
    if (!allowed.size) throw new Error("Cron field cannot be empty.");
    return [...allowed].sort((a, b) => a - b);
  });
}

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = WEEKDAYS[value("weekday")];
  if (weekday === undefined) throw new Error("Could not resolve the selected time zone.");
  return { year: Number(value("year")), month: Number(value("month")), day: Number(value("day")), hour: Number(value("hour")), minute: Number(value("minute")), weekday };
}

export function isValidTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }).format(); return true; }
  catch { return false; }
}

/** Return every real instant represented by a local wall-clock time.
 * This naturally skips spring-forward gaps and includes both fall-back repeats.
 */
function localInstants(year: number, month: number, day: number, hour: number, minute: number, timeZone: string, afterMs: number): number[] {
  const wallTime = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const hours of [-36, -24, -12, -6, 0, 6, 12, 24, 36]) {
    const sample = wallTime + hours * 60 * 60_000;
    const local = zonedParts(new Date(sample), timeZone);
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    offsets.add(represented - Math.floor(sample / 60_000) * 60_000);
  }
  return [...offsets]
    .map((offset) => wallTime - offset)
    .filter((instant) => instant >= afterMs)
    .filter((instant) => {
      const local = zonedParts(new Date(instant), timeZone);
      return local.year === year && local.month === month && local.day === day && local.hour === hour && local.minute === minute;
    })
    .sort((a, b) => a - b);
}

export function nextCronRun(value: string, after = new Date(), timeZone = "UTC"): Date {
  const [minutes, hours, days, months, weekdays] = parseCron(value);
  if (!isValidTimeZone(timeZone)) throw new Error("Choose a valid IANA time zone.");
  const fields = value.trim().split(/\s+/);
  const dayMatchesOr = fields[2] !== "*" && fields[4] !== "*";
  const first = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
  const firstLocal = zonedParts(first, timeZone);
  const firstDay = new Date(Date.UTC(firstLocal.year, firstLocal.month - 1, firstLocal.day));
  for (let offset = 0; offset <= 366 * 8; offset++) {
    const date = new Date(firstDay);
    date.setUTCDate(date.getUTCDate() + offset);
    const year = date.getUTCFullYear(), month = date.getUTCMonth() + 1, day = date.getUTCDate();
    const weekday = date.getUTCDay();
    const dayMatch = days!.includes(day);
    const weekdayMatch = weekdays!.includes(weekday);
    if (!months!.includes(month) || !(dayMatchesOr ? dayMatch || weekdayMatch : dayMatch && weekdayMatch)) continue;
    for (const hour of hours!) for (const minute of minutes!) {
      const candidates = localInstants(year, month, day, hour, minute, timeZone, first.getTime());
      if (candidates.length) return new Date(candidates[0]!);
    }
  }
  throw new Error("Cron expression has no run time within the next eight years.");
}
