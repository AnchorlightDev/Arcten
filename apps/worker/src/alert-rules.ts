/** The alert rules people make on the Alerts page. They raise alerts of their own, next to the built-in ones. */
import type postgres from "postgres";
import { CONDITION_LIMITS, type RuleCondition } from "@arcten/core/alert-rules";

/**
 * Raises an alert for every rule and every thing it is about that has the problem right now. evaluateAlerts
 * resolves those that are over, and those of rules since turned off or deleted.
 */
export async function evaluateAlertRules(sql: postgres.Sql): Promise<void> {
  const limit = (condition: RuleCondition) => sql`coalesce(r.value, ${CONDITION_LIMITS[condition]!.default}::numeric)`;
  // Without a target a rule is about all of that type.
  const about = (type: string, id: postgres.Fragment) => sql`(r.target_type = 'all' OR r.target_type = ${type}) AND (r.target_id IS NULL OR r.target_id = ${id})`;
  // Nodes belong to the platform. A rule about them stops working when the person behind it is no longer an administrator.
  const mayUseNodes = sql`EXISTS (SELECT 1 FROM users u WHERE u.id = r.created_by AND u.disabled_at IS NULL AND u.platform_role <> 'none')`;

  await sql`
    WITH r AS MATERIALIZED (
      SELECT *, CASE WHEN jsonb_typeof(threshold->'value') = 'number' THEN (threshold->>'value')::numeric END AS value FROM alert_rules WHERE enabled
    ), hits (rule_id, target_type, target_id, label, problem) AS (
      SELECT r.id, 'service', s.id, s.name, s.name || CASE WHEN s.observed_state = 'failed' THEN ' has failed.' ELSE ' is running, but its health check is failing.' END
      FROM r JOIN services s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND ${about("service", sql`s.id`)}
      WHERE (r.condition_type = 'service_down' AND s.observed_state = 'failed') OR (r.condition_type = 'service_unhealthy' AND s.observed_state = 'unhealthy')

      UNION ALL
      SELECT r.id, 'node', n.id, n.name, 'Node ' || n.name || ' is offline.'
      FROM r JOIN nodes n ON n.removed_at IS NULL AND n.connection_state = 'disconnected' AND ${about("node", sql`n.id`)}
      WHERE r.condition_type = 'node_offline' AND ${mayUseNodes}

      -- CPU and memory over the last five minutes, like the built-in alerts. Workloads are compared with their own limits.
      UNION ALL
      SELECT r.id, 'service', s.id, s.name, s.name || ' averaged ' || round(m.cpu)::text || '% of its CPU limit over the last five minutes.'
      FROM r JOIN services s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND s.observed_state = 'running' AND ${about("service", sql`s.id`)}
      JOIN service_revisions v ON v.id = s.current_revision_id
      JOIN LATERAL (SELECT count(*) AS n, avg(x.cpu_percent)::numeric / nullif(s.cpu_millis / 10.0, 0) * 100 AS cpu FROM service_metrics x
                    WHERE x.service_id = s.id AND x.revision = v.number AND x.sampled_at > now() - interval '5 minutes') m ON true
      WHERE r.condition_type = 'cpu_threshold' AND m.n >= 3 AND m.cpu >= ${limit("cpu_threshold")}
      UNION ALL
      SELECT r.id, 'service', s.id, s.name, s.name || ' used up to ' || round(m.memory)::text || '% of its memory limit in the last five minutes.'
      FROM r JOIN services s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND s.observed_state = 'running' AND ${about("service", sql`s.id`)}
      JOIN service_revisions v ON v.id = s.current_revision_id
      JOIN LATERAL (SELECT count(*) AS n, max(x.memory_used_bytes)::numeric / nullif(s.memory_bytes, 0) * 100 AS memory FROM service_metrics x
                    WHERE x.service_id = s.id AND x.revision = v.number AND x.sampled_at > now() - interval '5 minutes') m ON true
      WHERE r.condition_type = 'memory_threshold' AND m.n >= 3 AND m.memory >= ${limit("memory_threshold")}
      UNION ALL
      SELECT r.id, 'minecraft_server', s.id, s.name, CASE r.condition_type
               WHEN 'cpu_threshold' THEN s.name || ' averaged ' || round(m.cpu)::text || '% of its CPU limit over the last five minutes.'
               ELSE s.name || ' used up to ' || round(m.memory)::text || '% of its memory limit in the last five minutes.' END
      FROM r JOIN minecraft_servers s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND s.observed_state = 'running' AND ${about("minecraft_server", sql`s.id`)}
      JOIN LATERAL (SELECT count(x.cpu_percent) AS cpu_n, avg(x.cpu_percent)::numeric / nullif(s.cpu_millis / 10.0, 0) * 100 AS cpu,
                           count(x.memory_used_bytes) AS memory_n, max(x.memory_used_bytes)::numeric / nullif(s.memory_bytes, 0) * 100 AS memory
                    FROM minecraft_metrics x WHERE x.server_id = s.id AND x.sampled_at > now() - interval '5 minutes') m ON true
      WHERE (r.condition_type = 'cpu_threshold' AND m.cpu_n >= 3 AND m.cpu >= ${limit("cpu_threshold")})
         OR (r.condition_type = 'memory_threshold' AND m.memory_n >= 3 AND m.memory >= ${limit("memory_threshold")})
      UNION ALL
      SELECT r.id, 'node', n.id, n.name, CASE r.condition_type
               WHEN 'cpu_threshold' THEN 'Node ' || n.name || ' averaged ' || round(m.cpu)::text || '% CPU over the last five minutes.'
               ELSE 'Node ' || n.name || ' used up to ' || round(m.memory)::text || '% of its memory in the last five minutes.' END
      FROM r JOIN nodes n ON r.target_type = 'node' AND n.removed_at IS NULL AND n.connection_state = 'connected' AND (r.target_id IS NULL OR r.target_id = n.id)
      JOIN LATERAL (SELECT count(*) AS n, avg(x.cpu_percent)::numeric AS cpu,
                           max(x.memory_used_bytes)::numeric / nullif(CASE WHEN n.facts->>'memoryTotalBytes' ~ '^[0-9]+$' THEN (n.facts->>'memoryTotalBytes')::numeric END, 0) * 100 AS memory
                    FROM node_metrics x WHERE x.node_id = n.id AND x.sampled_at > now() - interval '5 minutes') m ON true
      WHERE m.n >= 3 AND ${mayUseNodes} AND ((r.condition_type = 'cpu_threshold' AND m.cpu >= ${limit("cpu_threshold")})
         OR (r.condition_type = 'memory_threshold' AND m.memory >= ${limit("memory_threshold")}))

      UNION ALL
      SELECT r.id, 'service', s.id, s.name, s.name || ' logged ' || l.n::text || ' errors in the last five minutes.'
      FROM r JOIN services s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND ${about("service", sql`s.id`)}
      JOIN LATERAL (SELECT count(*) AS n FROM service_logs x WHERE x.service_id = s.id AND x.level IN ('error', 'fatal') AND x.occurred_at > now() - interval '5 minutes') l ON true
      WHERE r.condition_type = 'error_log_rate' AND l.n >= ${limit("error_log_rate")}

      UNION ALL
      SELECT r.id, 'service', s.id, s.name, 'The latest deployment of ' || s.name || ' failed.'
      FROM r JOIN services s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND ${about("service", sql`s.id`)}
      JOIN LATERAL (SELECT status, created_at FROM deployments x WHERE x.service_id = s.id ORDER BY x.created_at DESC, x.number DESC LIMIT 1) d ON true
      WHERE r.condition_type = 'deployment_failed' AND d.status = 'failed' AND d.created_at > now() - interval '24 hours'

      UNION ALL
      SELECT r.id, 'database', d.id, d.name, 'Database ' || d.name || ' is ' || d.observed_state || '.'
      FROM r JOIN managed_databases d ON d.organization_id = r.organization_id AND d.deleted_at IS NULL AND ${about("database", sql`d.id`)}
      WHERE r.condition_type = 'database_unhealthy' AND d.observed_state IN ('failed', 'unhealthy')

      -- Arcten's own servers are measured all the time. At a hosting provider, the Arcten plugin's report is read every five minutes.
      UNION ALL
      SELECT r.id, 'minecraft_server', s.id, s.name, s.name || ' averaged ' || round(m.tps, 1)::text || ' TPS over the last five minutes.'
      FROM r JOIN minecraft_servers s ON s.organization_id = r.organization_id AND s.deleted_at IS NULL AND s.observed_state = 'running' AND ${about("minecraft_server", sql`s.id`)}
      JOIN LATERAL (SELECT count(x.tps_1m) AS n, avg(x.tps_1m)::numeric AS tps FROM minecraft_metrics x WHERE x.server_id = s.id AND x.tick_sampled_at > now() - interval '5 minutes') m ON true
      WHERE r.condition_type = 'minecraft_tps_low' AND m.n >= 3 AND m.tps < ${limit("minecraft_tps_low")}
      UNION ALL
      SELECT r.id, 'external_server', b.id, b.external_name, b.external_name || ' is running at ' || round(c.tps::numeric, 1)::text || ' TPS.'
      FROM r JOIN external_server_bindings b ON b.organization_id = r.organization_id AND b.connection_id IS NOT NULL AND ${about("minecraft_server", sql`b.id`)}
      JOIN external_server_companions c ON c.binding_id = b.id AND c.running AND c.reported_at > now() - interval '12 minutes'
      WHERE r.condition_type = 'minecraft_tps_low' AND c.tps < ${limit("minecraft_tps_low")}
    ), raised AS (
      INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at, notify_channels)
      SELECT gen_random_uuid(), r.organization_id, 'rule_' || r.condition_type, r.severity, h.target_type, h.target_id, h.label,
             r.name || ': ' || h.problem, k.key, now(), r.notify_channels
      FROM hits h JOIN r ON r.id = h.rule_id CROSS JOIN LATERAL (SELECT 'rule:' || r.id || ':' || h.target_id AS key) k
      -- The cooldown counts from when the last one was raised. It never ends one that is still open.
      WHERE EXISTS (SELECT 1 FROM alerts a WHERE a.dedupe_key = k.key AND a.status <> 'resolved')
         OR NOT EXISTS (SELECT 1 FROM alerts a WHERE a.dedupe_key = k.key AND a.first_seen_at > now() - make_interval(mins => r.cooldown_minutes))
      ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
      DO UPDATE SET last_seen_at = now(), kind = EXCLUDED.kind, severity = EXCLUDED.severity, target_label = EXCLUDED.target_label, message = EXCLUDED.message, notify_channels = EXCLUDED.notify_channels
      RETURNING split_part(dedupe_key, ':', 2)::uuid AS rule_id, first_seen_at
    )
    UPDATE alert_rules a SET last_triggered_at = x.at
    FROM (SELECT rule_id, max(first_seen_at) AS at FROM raised GROUP BY rule_id) x
    WHERE a.id = x.rule_id AND a.last_triggered_at IS DISTINCT FROM x.at`;
}
