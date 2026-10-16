/**
 * Alert evaluation (Milestone 5). Each pass upserts an alert for every current
 * problem (keyed by a dedupe key) and resolves any alert whose condition is no
 * longer true. Idempotent: running it repeatedly converges.
 */
import type postgres from "postgres";

type S = postgres.Sql;

/** Upserts alerts for current problems and resolves stale ones. */
export async function evaluateAlerts(sql: S): Promise<Record<string, number>> {
  const t0 = new Date();

  // Offline nodes (platform-wide: organization_id NULL).
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_offline', 'warning', 'node', n.id, n.name,
           'Node ' || n.name || ' is offline', 'node_offline:' || n.id, now()
    FROM nodes n WHERE n.removed_at IS NULL AND n.connection_state = 'disconnected'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now()`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_down', 'critical', 'service', s.id, s.name,
           'Service ' || s.name || ' is ' || s.observed_state, 'service_down:' || s.id, now()
    FROM services s WHERE s.deleted_at IS NULL AND s.observed_state IN ('failed', 'unhealthy')
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), m.organization_id, 'minecraft_down', 'critical', 'minecraft_server', m.id, m.name,
           'Minecraft server ' || m.name || ' is ' || m.observed_state, 'minecraft_down:' || m.id, now()
    FROM minecraft_servers m WHERE m.deleted_at IS NULL AND m.observed_state IN ('crashed', 'failed')
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), d.organization_id, 'database_down', 'critical', 'database', d.id, d.name,
           'Database ' || d.name || ' is ' || d.observed_state, 'database_down:' || d.id, now()
    FROM managed_databases d WHERE d.deleted_at IS NULL AND d.observed_state IN ('failed')
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // Anything not re-seen this pass has recovered.
  const resolved = await sql`
    UPDATE alerts SET status = 'resolved', resolved_at = now()
    WHERE status IN ('active', 'acknowledged') AND last_seen_at < ${t0}`;

  const [active] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM alerts WHERE status <> 'resolved'`;
  return { active: active?.n ?? 0, resolved: resolved.count };
}
