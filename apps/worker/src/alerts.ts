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

  // Node saturation uses a short rolling window so one noisy sample doesn't
  // page operators. Capacity totals come from the agent's validated facts.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_cpu_high', 'warning', 'node', n.id, n.name,
           'Node ' || n.name || ' averaged ' || round(avg(m.cpu_percent)::numeric)::text || '% CPU over the last five minutes',
           'node_cpu_high:' || n.id, now()
    FROM nodes n JOIN node_metrics m ON m.node_id = n.id AND m.sampled_at > now() - interval '5 minutes'
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
    GROUP BY n.id, n.name
    HAVING count(*) >= 3 AND avg(m.cpu_percent) >= 90
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_memory_high', 'warning', 'node', n.id, n.name,
           'Node ' || n.name || ' used at least 90% of reported memory over the last five minutes',
           'node_memory_high:' || n.id, now()
    FROM nodes n JOIN node_metrics m ON m.node_id = n.id AND m.sampled_at > now() - interval '5 minutes'
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
      AND nullif(n.facts->>'memoryTotalBytes', '') ~ '^[0-9]+$'
    GROUP BY n.id, n.name, n.facts
    HAVING count(*) >= 3 AND max(m.memory_used_bytes)::numeric / nullif((n.facts->>'memoryTotalBytes')::numeric, 0) >= 0.90
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_disk_low', 'critical', 'node', n.id, n.name,
           'Node ' || n.name || ' has less than 10% free disk space', 'node_disk_low:' || n.id, now()
    FROM nodes n JOIN node_metrics m ON m.node_id = n.id AND m.sampled_at > now() - interval '5 minutes'
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
      AND nullif(n.facts->>'diskTotalBytes', '') ~ '^[0-9]+$'
    GROUP BY n.id, n.name, n.facts
    HAVING count(*) >= 3 AND min(m.disk_free_bytes)::numeric / nullif((n.facts->>'diskTotalBytes')::numeric, 0) <= 0.10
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
    SELECT gen_random_uuid(), m.organization_id, 'minecraft_tick_performance', 'warning', 'minecraft_server', m.id, m.name,
           'Tick performance is degraded on ' || m.name || ' (recent one-minute TPS average ' || coalesce(round(avg(x.tps_1m)::numeric, 1)::text, 'unavailable') ||
           ', mean MSPT ' || coalesce(round(avg(x.mspt_mean)::numeric, 1)::text, 'unavailable') ||
           ' ms, Spark p95 MSPT ' || coalesce(round(avg(x.mspt_p95)::numeric, 1)::text, 'unavailable') || ' ms).',
           'minecraft_tick_performance:' || m.id, now()
    FROM minecraft_servers m JOIN minecraft_metrics x ON x.server_id = m.id AND x.sampled_at > now() - interval '5 minutes'
    WHERE m.deleted_at IS NULL AND m.edition = 'java' AND m.kind = 'server' AND m.software IN ('paper', 'purpur') AND m.observed_state = 'running'
    GROUP BY m.id, m.organization_id, m.name
    HAVING (count(x.tps_1m) >= 20 AND avg(x.tps_1m) < 18)
        OR (count(x.mspt_mean) >= 20 AND avg(x.mspt_mean) > 50)
        OR (count(x.mspt_p95) >= 20 AND avg(x.mspt_p95) > 50)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // Surface the latest failed deployment/backup in the active alert list. The
  // alert message avoids copying build or engine errors, which may contain
  // customer-provided text; operators can open the resource for diagnostics.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'deployment_failed', 'warning', 'service', latest.service_id, latest.name,
           'The latest deployment for ' || latest.name || ' failed. Review its deployment details.', 'deployment_failed:' || latest.service_id, now()
    FROM (
      SELECT DISTINCT ON (s.id) s.id AS service_id, s.organization_id, s.name, d.status, d.created_at
      FROM services s JOIN deployments d ON d.service_id = s.id
      WHERE s.deleted_at IS NULL
      ORDER BY s.id, d.created_at DESC, d.number DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'database_backup_failed', 'warning', 'database', latest.database_id, latest.name,
           'The latest database backup for ' || latest.name || ' failed.', 'database_backup_failed:' || latest.database_id, now()
    FROM (
      SELECT DISTINCT ON (d.id) d.id AS database_id, d.organization_id, d.name, b.status, b.created_at
      FROM managed_databases d JOIN database_backups b ON b.database_id = d.id
      WHERE d.deleted_at IS NULL AND b.status <> 'deleted'
      ORDER BY d.id, b.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'minecraft_backup_failed', 'warning', 'minecraft_server', latest.server_id, latest.name,
           'The latest Minecraft backup for ' || latest.name || ' failed.', 'minecraft_backup_failed:' || latest.server_id, now()
    FROM (
      SELECT DISTINCT ON (s.id) s.id AS server_id, s.organization_id, s.name, b.status, b.created_at
      FROM minecraft_servers s JOIN minecraft_backups b ON b.server_id = s.id
      WHERE s.deleted_at IS NULL AND b.status <> 'deleted'
      ORDER BY s.id, b.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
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
