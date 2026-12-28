import type postgres from "postgres";

const TIMESTAMP = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)$/;

export type LogLine = { at: string; stream: string; text: string };

/**
 * Stores lines read from a service. Reading a log starts with its last lines, and several people can
 * follow the same one, so lines that are already stored are skipped. So are lines the organisation's
 * retention would delete again.
 */
export async function storeServiceLogs(sql: postgres.Sql, service: { id: string; node_id: string | null }, lines: LogLine[]): Promise<number> {
  // A line without a time the database can read would have the whole batch refused.
  lines = lines.filter((l) => TIMESTAMP.test(l.at) && Number.isFinite(Date.parse(l.at)));
  if (lines.length === 0) return 0;
  return sql.begin(async (tx) => {
    // One at a time per service, or two people following it would both find a line missing.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`service-logs:${service.id}`}, 0))`;
    const r = await tx`
      INSERT INTO service_logs (organization_id, service_id, node_id, occurred_at, stream, level, message)
      SELECT s.organization_id, s.id, ${service.node_id}::uuid, l.at::timestamptz, l.stream,
        CASE WHEN l.stream = 'stderr' THEN 'error' ELSE 'info' END, left(l.text, 4000)
      FROM unnest(${lines.map((l) => l.at)}::text[], ${lines.map((l) => l.stream)}::text[], ${lines.map((l) => l.text)}::text[])
        WITH ORDINALITY AS l(at, stream, text, n)
      JOIN services s ON s.id = ${service.id}
      LEFT JOIN log_retention_policies p ON p.organization_id = s.organization_id
      WHERE l.at::timestamptz >= now() - make_interval(days => coalesce(p.retention_days, 30))
        AND NOT EXISTS (SELECT 1 FROM service_logs x
          WHERE x.service_id = s.id AND x.occurred_at = l.at::timestamptz AND x.stream = l.stream AND x.message = left(l.text, 4000))
      ORDER BY l.n`;
    return r.count;
  });
}
