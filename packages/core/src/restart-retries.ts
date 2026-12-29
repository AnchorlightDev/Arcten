/**
 * Daily restarts that failed and are tried again, after a longer wait each time. Used by the worker, which does it,
 * and by the API, which says when. Node only: must not be exported from index.ts.
 */
import type postgres from "postgres";

/** Why a restart did nothing when its server had been stopped in the meantime. That is not a fault: nobody needs an alert, and it isn't tried again. */
export const RESTART_WHILE_STOPPED = "The server was stopped, so it wasn't restarted.";

/** Minutes between a failed try and the warning of the next one. */
export const DAILY_RETRY_MINUTES = [15, 30, 60, 120] as const;
/** No try begins later than this after the first, so a quiet hour's restart doesn't end up in a busy one. */
export const DAILY_RETRY_HOURS = 6;

export interface DailyRetry { /** When players are first warned. */ at: Date; /** Which try it will be: 2 for the first one after the failure. */ attempt: number; countdownSeconds: number }

/** The next try of each server's failed daily restart, by server. Servers that have none coming are left out. */
export async function dailyRetries(sql: postgres.Sql, bindingIds?: readonly string[]): Promise<Map<string, DailyRetry>> {
  const rows = await sql<{ binding_id: string; attempt: number; finished_at: Date; last_scheduled_at: Date; countdown_seconds: number }[]>`
    SELECT s.binding_id, r.attempt, r.finished_at, s.last_scheduled_at, s.countdown_seconds
    FROM external_server_restart_schedules s
    JOIN LATERAL (SELECT * FROM external_server_restarts x WHERE x.binding_id = s.binding_id AND x.source = 'daily' ORDER BY x.created_at DESC LIMIT 1) r ON true
    LEFT JOIN minecraft_servers m ON m.id = s.binding_id
    WHERE s.enabled AND r.status = 'failed' AND r.attempt <= ${DAILY_RETRY_MINUTES.length} AND r.error IS DISTINCT FROM ${RESTART_WHILE_STOPPED}
      AND s.last_scheduled_at > now() - make_interval(hours => ${DAILY_RETRY_HOURS})
      ${bindingIds ? sql`AND s.binding_id = ANY(${bindingIds as string[]})` : sql``}
      -- Restarted some other way since, or about to be.
      AND NOT coalesce(m.started_at > r.finished_at, false)
      AND NOT EXISTS (SELECT 1 FROM external_server_restarts l WHERE l.binding_id = s.binding_id AND (l.status IN ('pending', 'restarting', 'cancelling') OR (l.status = 'done' AND l.finished_at > r.finished_at)))`;
  const found = new Map<string, DailyRetry>();
  for (const r of rows) {
    const at = new Date(r.finished_at.getTime() + DAILY_RETRY_MINUTES[r.attempt - 1]! * 60_000);
    if (at.getTime() < r.last_scheduled_at.getTime() + DAILY_RETRY_HOURS * 3_600_000) found.set(r.binding_id, { at, attempt: r.attempt + 1, countdownSeconds: r.countdown_seconds });
  }
  return found;
}
