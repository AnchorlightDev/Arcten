import type postgres from "postgres";

const BATCH = 20_000;

/** Deletes stored service logs older than their organisation keeps them: 30 days unless it chose otherwise. In batches, so a large backlog makes progress even when a run is cut short. */
export async function pruneServiceLogs(sql: postgres.Sql, batch = BATCH) {
  let deleted = 0;
  for (;;) {
    const r = await sql`
      DELETE FROM service_logs WHERE id IN (
        SELECT l.id FROM organizations o
        LEFT JOIN log_retention_policies p ON p.organization_id = o.id
        JOIN service_logs l ON l.organization_id = o.id AND l.occurred_at < now() - make_interval(days => coalesce(p.retention_days, 30))
        LIMIT ${batch})`;
    deleted += r.count;
    if (r.count < batch) return { deleted };
  }
}
