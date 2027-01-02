import type { Sql } from "postgres";
import { z } from "zod";

export const UptimeStatus = z.enum(["none", "pending", "operational", "degraded", "outage"]);

/** How an organisation's monitors are doing. Ones that weren't checked yet say nothing about their address, so they count as neither up nor down. */
export async function uptimeSummary(sql: Sql, orgId: string) {
  const [row] = await sql<[{ total: number; up: number; pending: number }]>`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE last_status = 'up')::int AS up, count(*) FILTER (WHERE last_status IS NULL)::int AS pending
    FROM uptime_monitors WHERE organization_id = ${orgId} AND enabled`;
  const { total, up, pending } = row, checked = total - pending;
  const overallStatus: z.infer<typeof UptimeStatus> =
    total === 0 ? "none" : checked === 0 ? "pending" : up === checked ? "operational" : up === 0 ? "outage" : "degraded";
  return { total, up, pending, down: checked - up, overallStatus };
}
