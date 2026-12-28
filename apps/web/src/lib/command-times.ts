/** Turning the times a schedule can be set to into a five-field cron expression, and back into words. */
export type When =
  | { kind: "minutes"; every: number }
  | { kind: "hours"; every: number }
  | { kind: "daily"; time: string }
  | { kind: "weekly"; time: string; days: number[] }
  | { kind: "custom"; cron: string };

export const MINUTE_STEPS = [5, 10, 15, 20, 30];
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];
/** Monday first. The numbers are cron's: Sunday is 0. */
export const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]] as const;

const hhmm = (h: string, m: string) => `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;

export function toCron(w: When): string {
  if (w.kind === "minutes") return `*/${w.every} * * * *`;
  if (w.kind === "hours") return w.every === 1 ? "0 * * * *" : `0 */${w.every} * * *`;
  if (w.kind === "custom") return w.cron.trim();
  const [h, m] = w.time.split(":").map(Number);
  return `${m} ${h} * * ${w.kind === "daily" ? "*" : [...w.days].sort().join(",")}`;
}

export function fromCron(cron: string): When {
  let m = /^\*\/(\d+) \* \* \* \*$/.exec(cron);
  if (m && MINUTE_STEPS.includes(Number(m[1]))) return { kind: "minutes", every: Number(m[1]) };
  if (cron === "0 * * * *") return { kind: "hours", every: 1 };
  m = /^0 \*\/(\d+) \* \* \*$/.exec(cron);
  if (m && HOUR_STEPS.includes(Number(m[1]))) return { kind: "hours", every: Number(m[1]) };
  m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6](?:,[0-6])*)$/.exec(cron);
  if (m) {
    const time = hhmm(m[2]!, m[1]!);
    return m[3] === "*" ? { kind: "daily", time } : { kind: "weekly", time, days: m[3]!.split(",").map(Number) };
  }
  return { kind: "custom", cron };
}

export function describeCron(cron: string): string {
  const w = fromCron(cron);
  switch (w.kind) {
    case "minutes": return `Every ${w.every} minutes`;
    case "hours": return w.every === 1 ? "Every hour, on the hour" : `Every ${w.every} hours, on the hour`;
    case "daily": return `Every day at ${w.time}`;
    case "weekly": return `${DAYS.filter(([n]) => w.days.includes(n)).map(([, d]) => d).join(", ")} at ${w.time}`;
    case "custom": return `Cron: ${w.cron}`;
  }
}
