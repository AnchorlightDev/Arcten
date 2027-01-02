/** Checks each uptime monitor at its own interval, and keeps the results for 30 days. */
import type postgres from "postgres";
import { checkUptime, internet, type UptimeNetwork } from "./uptime-request.js";

const MAX_CHECKS = 50;
/** So one organisation's slow addresses can't hold up everyone else's checks. */
const MAX_PER_ORGANIZATION = 10;
const KEEP_DAYS = 30;
const BATCH = 20_000;

interface Due {
  id: string; organization_id: string; url: string; method: string; timeout_seconds: number; expected_status: number;
  /** A JSON text inside the JSON for monitors made before anything checked them. */
  headers: Record<string, string> | string; updated_at: string;
}

/**
 * Starts the checks that are due and returns without waiting for them, as one can take a minute. Taking a
 * monitor moves its next check on, so several workers never check the same one, and a check that is lost
 * when a worker stops is simply made again next time.
 */
export function uptimeChecker(sql: postgres.Sql, onError: (err: Error) => void, network: UptimeNetwork = internet) {
  const running = new Map<string, { organizationId: string; done: Promise<void> }>();

  async function check(monitor: Due) {
    const headers = typeof monitor.headers === "string" ? (JSON.parse(monitor.headers) as Record<string, string>) : monitor.headers;
    const result = await checkUptime({
      url: monitor.url, method: monitor.method, timeoutSeconds: monitor.timeout_seconds, expectedStatus: monitor.expected_status, headers,
    }, network);
    // Changed, paused or deleted in the meantime: this result is about something else.
    await sql`
      WITH monitor AS (
        UPDATE uptime_monitors SET last_checked_at = now(), last_status = ${result.status}, last_latency_ms = ${result.latencyMs},
          last_error = ${result.error}, consecutive_failures = CASE WHEN ${result.status === "up"} THEN 0 ELSE consecutive_failures + 1 END,
          -- The second failure in a row raises an alert (alerts.ts). Ask again soon, as the interval can be an hour.
          next_check_at = CASE WHEN ${result.status === "down"} AND consecutive_failures = 0 THEN least(next_check_at, now() + interval '30 seconds') ELSE next_check_at END
        WHERE id = ${monitor.id} AND enabled AND updated_at = ${monitor.updated_at}::text::timestamptz
        RETURNING id)
      INSERT INTO uptime_checks (monitor_id, status, latency_ms, status_code, error)
      SELECT id, ${result.status}, ${result.latencyMs}, ${result.statusCode}, ${result.error} FROM monitor`;
  }

  async function start() {
    const free = MAX_CHECKS - running.size;
    if (free <= 0) return 0;
    const busy = new Map<string, number>();
    for (const { organizationId } of running.values()) busy.set(organizationId, (busy.get(organizationId) ?? 0) + 1);
    // A timeout can be longer than the interval, so a monitor that is still being checked waits.
    const due = await sql<Due[]>`
      UPDATE uptime_monitors m
      SET next_check_at = greatest(m.next_check_at, now() - interval '10 seconds') + make_interval(secs => m.interval_seconds)
      FROM (
        SELECT d.id FROM (
          SELECT id, organization_id, next_check_at, row_number() OVER (PARTITION BY organization_id ORDER BY next_check_at) AS place
          FROM uptime_monitors WHERE enabled AND next_check_at <= now() AND id <> ALL(${[...running.keys()]}::uuid[])) d
        LEFT JOIN unnest(${[...busy.keys()]}::uuid[], ${[...busy.values()]}::int[]) AS b(organization_id, n) ON b.organization_id = d.organization_id
        WHERE d.place + coalesce(b.n, 0) <= ${MAX_PER_ORGANIZATION}
        ORDER BY d.next_check_at LIMIT ${free}) chosen
      WHERE m.id = chosen.id AND m.enabled AND m.next_check_at <= now()
      RETURNING m.id, m.organization_id, m.url, m.method, m.timeout_seconds, m.expected_status, m.headers, m.updated_at::text`;
    for (const monitor of due) {
      const done = check(monitor).catch(onError).finally(() => running.delete(monitor.id));
      running.set(monitor.id, { organizationId: monitor.organization_id, done });
    }
    return due.length;
  }

  return {
    start,
    /** Until every check that was started has its result. */
    settled: async () => { await Promise.all([...running.values()].map((one) => one.done)); },
  };
}

/** In batches, so a large backlog makes progress even when a run is cut short. */
export async function pruneUptimeChecks(sql: postgres.Sql, batch = BATCH) {
  let deleted = 0;
  for (;;) {
    const r = await sql`DELETE FROM uptime_checks WHERE id IN (SELECT id FROM uptime_checks WHERE checked_at < now() - make_interval(days => ${KEEP_DAYS}) LIMIT ${batch})`;
    deleted += r.count;
    if (r.count < batch) return { deleted };
  }
}
