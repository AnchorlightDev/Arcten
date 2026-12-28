/** How much of its reserved disk each workload has written, as reported by its node. */
import type { Sql } from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OWNERS = ["service", "minecraft_server", "database", "database_server"];

/**
 * Replaces what is known for every reservation on the node: one missing from the report counts as
 * unused. A shared database server and its databases write to one volume but reserve separately, so
 * the volume's size fills the server's reservation first, then each database's.
 */
export async function recordDiskUsage(sql: Sql, nodeId: string, reported: { ownerType: string; ownerId: string; usedBytes: number }[]) {
  const valid = reported.slice(0, 2000).filter((w) => OWNERS.includes(w.ownerType) && UUID.test(w.ownerId) && Number.isSafeInteger(w.usedBytes) && w.usedBytes >= 0);
  await sql`
    WITH reported AS (
      SELECT owner_type, owner_id, max(used) AS used
      FROM unnest(${valid.map((w) => w.ownerType)}::text[], ${valid.map((w) => w.ownerId)}::uuid[], ${valid.map((w) => w.usedBytes)}::float8[]) AS w(owner_type, owner_id, used)
      GROUP BY owner_type, owner_id
    ), reservations AS (
      SELECT r.id, r.owner_type, r.created_at, r.disk_bytes,
             CASE WHEN shared.id IS NULL THEN r.owner_type ELSE 'database_server' END AS volume_type,
             coalesce(shared.id, r.owner_id) AS volume_id
      FROM resource_reservations r
      LEFT JOIN managed_databases d ON r.owner_type = 'database' AND d.id = r.owner_id
      LEFT JOIN database_servers shared ON shared.id = d.server_id AND shared.mode = 'shared'
      WHERE r.node_id = ${nodeId}
    ), filled AS (
      SELECT v.id, w.used::bigint AS used, v.disk_bytes,
             coalesce(sum(v.disk_bytes) OVER (PARTITION BY v.volume_type, v.volume_id
               ORDER BY (v.owner_type = 'database_server') DESC, v.created_at, v.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before
      FROM reservations v LEFT JOIN reported w ON w.owner_type = v.volume_type AND w.owner_id = v.volume_id
    )
    UPDATE resource_reservations r
    SET disk_used_bytes = least(f.disk_bytes, greatest(0, f.used - f.before)), disk_used_at = CASE WHEN f.used IS NOT NULL THEN now() END
    FROM filled f WHERE f.id = r.id`;
}
