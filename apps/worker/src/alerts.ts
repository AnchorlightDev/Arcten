/**
 * Alert evaluation (Milestone 5). Each pass upserts an alert for every current
 * problem (keyed by a dedupe key) and resolves any alert whose condition is no
 * longer true. Idempotent: running it repeatedly converges.
 */
import type postgres from "postgres";
import { evaluateAlertRules } from "./alert-rules.js";
import { DAILY_RETRY_MINUTES, dailyRetries, RESTART_WHILE_STOPPED } from "@arcten/core/restart-retries";

type S = postgres.Sql;

function positiveIntegerSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^[1-9]\d*$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= 1_000_000 ? value : fallback;
}

function positiveNumberSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 1_000_000 ? value : fallback;
}

const TCP_SYN_WARNING = positiveIntegerSetting("ARCTEN_TCP_SYN_RECV_WARNING", 256);
const TCP_SYN_CRITICAL = Math.max(TCP_SYN_WARNING + 1, positiveIntegerSetting("ARCTEN_TCP_SYN_RECV_CRITICAL", 1024));
const TRAFFIC_SPIKE_MIN_MBPS = positiveNumberSetting("ARCTEN_NODE_TRAFFIC_SPIKE_MIN_MBPS", 100);
const TRAFFIC_SPIKE_MULTIPLIER = Math.max(2, positiveNumberSetting("ARCTEN_NODE_TRAFFIC_SPIKE_MULTIPLIER", 5));
const SERVICE_TRAFFIC_SPIKE_MIN_MBPS = positiveNumberSetting("ARCTEN_SERVICE_TRAFFIC_SPIKE_MIN_MBPS", 50);
const SERVICE_TRAFFIC_SPIKE_MULTIPLIER = Math.max(2, positiveNumberSetting("ARCTEN_SERVICE_TRAFFIC_SPIKE_MULTIPLIER", 5));
const MINECRAFT_TRAFFIC_SPIKE_MIN_MBPS = positiveNumberSetting("ARCTEN_MINECRAFT_TRAFFIC_SPIKE_MIN_MBPS", 50);
const MINECRAFT_TRAFFIC_SPIKE_MULTIPLIER = Math.max(2, positiveNumberSetting("ARCTEN_MINECRAFT_TRAFFIC_SPIKE_MULTIPLIER", 5));
const DATABASE_TRAFFIC_SPIKE_MIN_MBPS = positiveNumberSetting("ARCTEN_DATABASE_TRAFFIC_SPIKE_MIN_MBPS", 50);
const DATABASE_TRAFFIC_SPIKE_MULTIPLIER = Math.max(2, positiveNumberSetting("ARCTEN_DATABASE_TRAFFIC_SPIKE_MULTIPLIER", 5));

/** Upserts alerts for current problems and resolves stale ones. */
export async function evaluateAlerts(sql: S): Promise<Record<string, number>> {
  // The database's clock, as last_seen_at is set by it. With the worker's own clock, a database running a little
  // behind would have every alert resolved in the pass that raised it.
  const [{ t0 }] = await sql<[{ t0: Date }]>`SELECT clock_timestamp() AS t0`;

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
    SELECT gen_random_uuid(), NULL, 'wireguard_peer_stale', 'warning', 'node', n.id, n.name,
           'Node ' || n.name || ' has ' || (coalesce(nullif(n.facts->>'wireguardPeerCount', '')::int, 0) - coalesce(nullif(n.facts->>'wireguardPeersHandshakenRecently', '')::int, 0))::text ||
           ' configured WireGuard peer(s) without a handshake in the last 180 seconds.', 'wireguard_peer_stale:' || n.id, now()
    FROM nodes n
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
      AND coalesce((n.facts->>'wireguardConfigured')::boolean, false)
      AND coalesce((n.facts->>'wireguardHandshakeTelemetryAvailable')::boolean, false)
      AND coalesce(nullif(n.facts->>'wireguardPeerCount', '')::int, 0) > 0
      AND coalesce(nullif(n.facts->>'wireguardPeersHandshakenRecently', '')::int, 0) < coalesce(nullif(n.facts->>'wireguardPeerCount', '')::int, 0)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_down', 'critical', 'service', s.id, s.name,
           'Service ' || s.name || ' is ' || s.observed_state, 'service_down:' || s.id, now()
    FROM services s WHERE s.deleted_at IS NULL AND s.observed_state IN ('failed', 'unhealthy')
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_failover_failed', 'critical', 'service', s.id, s.name,
           'Cold failover for ' || s.name || ' needs operator review at stage: ' || f.stage || '. Review the attempt in Arcten.',
           'service_failover_failed:' || f.id, now()
    FROM service_failovers f JOIN services s ON s.id = f.service_id
    WHERE f.status = 'needs_operator' OR (f.status = 'failed' AND NOT f.retry_requested)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_resource_pressure',
           CASE WHEN max(m.memory_used_bytes)::numeric / nullif(s.memory_bytes, 0) >= 0.98 THEN 'critical' ELSE 'warning' END,
           'service', s.id, s.name,
           'Service ' || s.name || ' averaged ' || round((avg(m.cpu_percent / nullif(s.cpu_millis / 10.0, 0)) * 100)::numeric)::text || '% of its CPU limit and peaked at ' ||
           round((max(m.memory_used_bytes)::numeric / nullif(s.memory_bytes, 0) * 100))::text || '% of its memory limit over the last five minutes.',
           'service_resource_pressure:' || s.id, now()
    FROM services s
    JOIN service_revisions r ON r.id = s.current_revision_id
    JOIN service_metrics m ON m.service_id = s.id AND m.revision = r.number AND m.sampled_at > now() - interval '5 minutes'
    WHERE s.deleted_at IS NULL AND s.kind IN ('web_application', 'background_worker') AND s.observed_state = 'running'
      AND s.cpu_millis > 0 AND s.memory_bytes > 0
    GROUP BY s.id, s.organization_id, s.name, s.cpu_millis, s.memory_bytes
    HAVING count(*) >= 3 AND (avg(m.cpu_percent / nullif(s.cpu_millis / 10.0, 0)) >= 0.90 OR max(m.memory_used_bytes)::numeric / nullif(s.memory_bytes, 0) >= 0.90)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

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

  // SYN-RECV is a host-wide backlog pressure signal. It can indicate abusive
  // traffic, but does not identify a workload or prove a DDoS attack.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_tcp_syn_received_high',
           CASE WHEN avg(m.tcp_syn_received_connections) >= ${TCP_SYN_CRITICAL} THEN 'critical' ELSE 'warning' END,
           'node', n.id, n.name,
           'Node ' || n.name || ' averaged ' || round(avg(m.tcp_syn_received_connections)::numeric)::text ||
           ' half-open TCP connections over five minutes. This may indicate connection abuse; verify services and upstream traffic.',
           'node_tcp_syn_received_high:' || n.id, now()
    FROM nodes n JOIN node_metrics m ON m.node_id = n.id AND m.sampled_at > now() - interval '5 minutes'
      AND m.connection_telemetry_available
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
    GROUP BY n.id, n.name
    HAVING count(*) >= 3 AND avg(m.tcp_syn_received_connections) >= ${TCP_SYN_WARNING}
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Detect sustained host-wide traffic spikes against the node's own recent
  // baseline. This is an operational anomaly signal, not DDoS attribution.
  await sql`
    WITH counters AS (
      SELECT node_id, sampled_at, net_rx_bytes, net_tx_bytes,
             lag(sampled_at) OVER (PARTITION BY node_id ORDER BY sampled_at) AS previous_at,
             lag(net_rx_bytes) OVER (PARTITION BY node_id ORDER BY sampled_at) AS previous_rx,
             lag(net_tx_bytes) OVER (PARTITION BY node_id ORDER BY sampled_at) AS previous_tx
      FROM node_metrics
      WHERE sampled_at > now() - interval '35 minutes'
    ), rates AS (
      SELECT node_id, sampled_at,
             ((net_rx_bytes - previous_rx)::numeric + (net_tx_bytes - previous_tx)::numeric) * 8 /
               extract(epoch FROM (sampled_at - previous_at)) / 1000000 AS mbps
      FROM counters
      WHERE previous_at IS NOT NULL AND sampled_at > previous_at
        AND extract(epoch FROM (sampled_at - previous_at)) BETWEEN 5 AND 180
        AND net_rx_bytes >= previous_rx AND net_tx_bytes >= previous_tx
    ), baseline AS (
      SELECT node_id, percentile_cont(0.95) WITHIN GROUP (ORDER BY mbps) AS p95_mbps, count(*) AS sample_count
      FROM rates
      WHERE sampled_at <= now() - interval '5 minutes'
      GROUP BY node_id
    ), current_rates AS (
      SELECT node_id, avg(mbps) AS avg_mbps, count(*) AS sample_count, max(sampled_at) AS latest_at
      FROM rates
      WHERE sampled_at > now() - interval '5 minutes'
      GROUP BY node_id
    )
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_network_traffic_spike',
           CASE WHEN c.avg_mbps >= greatest(${TRAFFIC_SPIKE_MIN_MBPS} * 3, b.p95_mbps * ${TRAFFIC_SPIKE_MULTIPLIER} * 3) THEN 'critical' ELSE 'warning' END,
           'node', n.id, n.name,
           'Node ' || n.name || ' averaged ' || round(c.avg_mbps::numeric, 1)::text || ' Mbps of combined receive/transmit traffic over five minutes, above its recent baseline. This host-wide signal does not identify a workload or prove an attack.',
           'node_network_traffic_spike:' || n.id, now()
    FROM nodes n JOIN baseline b ON b.node_id = n.id JOIN current_rates c ON c.node_id = n.id
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
      AND b.sample_count >= 10 AND c.sample_count >= 3 AND c.latest_at > now() - interval '2 minutes'
      AND c.avg_mbps >= greatest(${TRAFFIC_SPIKE_MIN_MBPS}, b.p95_mbps * ${TRAFFIC_SPIKE_MULTIPLIER})
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Service container rates use the same baseline window but stay scoped to
  // the customer workload and never claim connection- or attack-level insight.
  await sql`
    WITH rates AS (
      SELECT m.service_id, m.revision, m.sampled_at,
             (m.network_rx_bytes_per_second + m.network_tx_bytes_per_second) * 8 / 1000000.0 AS mbps
      FROM service_metrics m
      WHERE m.sampled_at > now() - interval '35 minutes'
        AND m.network_rx_bytes_per_second IS NOT NULL AND m.network_tx_bytes_per_second IS NOT NULL
    ), baseline AS (
      SELECT service_id, revision, percentile_cont(0.95) WITHIN GROUP (ORDER BY mbps) AS p95_mbps, count(*) AS sample_count
      FROM rates WHERE sampled_at <= now() - interval '5 minutes'
      GROUP BY service_id, revision
    ), current_rates AS (
      SELECT service_id, revision, avg(mbps) AS avg_mbps, count(*) AS sample_count, max(sampled_at) AS latest_at
      FROM rates WHERE sampled_at > now() - interval '5 minutes'
      GROUP BY service_id, revision
    )
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_network_traffic_spike',
           CASE WHEN c.avg_mbps >= greatest(${SERVICE_TRAFFIC_SPIKE_MIN_MBPS} * 3, b.p95_mbps * ${SERVICE_TRAFFIC_SPIKE_MULTIPLIER} * 3) THEN 'critical' ELSE 'warning' END,
           'service', s.id, s.name,
           'Container traffic for ' || s.name || ' averaged ' || round(c.avg_mbps::numeric, 1)::text || ' Mbps over five minutes, above its recent baseline. Review workload activity; this signal does not identify individual connections or prove an attack.',
           'service_network_traffic_spike:' || s.id, now()
    FROM services s JOIN service_revisions r ON r.id = s.current_revision_id
    JOIN baseline b ON b.service_id = s.id AND b.revision = r.number
    JOIN current_rates c ON c.service_id = s.id AND c.revision = r.number
    WHERE s.deleted_at IS NULL AND s.observed_state = 'running'
      AND s.kind IN ('web_application', 'static_site', 'background_worker')
      AND b.sample_count >= 10 AND c.sample_count >= 3 AND c.latest_at > now() - interval '2 minutes'
      AND c.avg_mbps >= greatest(${SERVICE_TRAFFIC_SPIKE_MIN_MBPS}, b.p95_mbps * ${SERVICE_TRAFFIC_SPIKE_MULTIPLIER})
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // A per-server baseline helps surface unusual Minecraft container traffic
  // without claiming that a rate spike is hostile or identifying its source.
  await sql`
    WITH rates AS (
      SELECT m.server_id, m.sampled_at,
             (m.network_rx_bytes_per_second + m.network_tx_bytes_per_second) * 8 / 1000000.0 AS mbps
      FROM minecraft_metrics m
      WHERE m.sampled_at > now() - interval '35 minutes'
        AND m.network_rx_bytes_per_second IS NOT NULL AND m.network_tx_bytes_per_second IS NOT NULL
    ), baseline AS (
      SELECT server_id, percentile_cont(0.95) WITHIN GROUP (ORDER BY mbps) AS p95_mbps, count(*) AS sample_count
      FROM rates WHERE sampled_at <= now() - interval '5 minutes'
      GROUP BY server_id
    ), current_rates AS (
      SELECT server_id, avg(mbps) AS avg_mbps, count(*) AS sample_count, max(sampled_at) AS latest_at
      FROM rates WHERE sampled_at > now() - interval '5 minutes'
      GROUP BY server_id
    )
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'minecraft_network_traffic_spike',
           CASE WHEN c.avg_mbps >= greatest(${MINECRAFT_TRAFFIC_SPIKE_MIN_MBPS} * 3, b.p95_mbps * ${MINECRAFT_TRAFFIC_SPIKE_MULTIPLIER} * 3) THEN 'critical' ELSE 'warning' END,
           'minecraft_server', s.id, s.name,
           'Container traffic for Minecraft server ' || s.name || ' averaged ' || round(c.avg_mbps::numeric, 1)::text || ' Mbps over five minutes, above its recent baseline. Review server activity; this signal does not identify players or connections or prove an attack.',
           'minecraft_network_traffic_spike:' || s.id, now()
    FROM minecraft_servers s JOIN baseline b ON b.server_id = s.id JOIN current_rates c ON c.server_id = s.id
    WHERE s.deleted_at IS NULL AND s.observed_state = 'running'
      AND b.sample_count >= 10 AND c.sample_count >= 3 AND c.latest_at > now() - interval '2 minutes'
      AND c.avg_mbps >= greatest(${MINECRAFT_TRAFFIC_SPIKE_MIN_MBPS}, b.p95_mbps * ${MINECRAFT_TRAFFIC_SPIKE_MULTIPLIER})
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Shared database containers are excluded because their container counters
  // include traffic from multiple logical databases.
  await sql`
    WITH rates AS (
      SELECT m.database_id, m.sampled_at,
             (m.network_rx_bytes_per_second + m.network_tx_bytes_per_second) * 8 / 1000000.0 AS mbps
      FROM database_metrics m
      WHERE m.sampled_at > now() - interval '35 minutes'
        AND m.network_rx_bytes_per_second IS NOT NULL AND m.network_tx_bytes_per_second IS NOT NULL
    ), baseline AS (
      SELECT database_id, percentile_cont(0.95) WITHIN GROUP (ORDER BY mbps) AS p95_mbps, count(*) AS sample_count
      FROM rates WHERE sampled_at <= now() - interval '5 minutes'
      GROUP BY database_id
    ), current_rates AS (
      SELECT database_id, avg(mbps) AS avg_mbps, count(*) AS sample_count, max(sampled_at) AS latest_at
      FROM rates WHERE sampled_at > now() - interval '5 minutes'
      GROUP BY database_id
    )
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), d.organization_id, 'database_network_traffic_spike',
           CASE WHEN c.avg_mbps >= greatest(${DATABASE_TRAFFIC_SPIKE_MIN_MBPS} * 3, b.p95_mbps * ${DATABASE_TRAFFIC_SPIKE_MULTIPLIER} * 3) THEN 'critical' ELSE 'warning' END,
           'database', d.id, d.name,
           'Dedicated database traffic for ' || d.name || ' averaged ' || round(c.avg_mbps::numeric, 1)::text || ' Mbps over five minutes, above its recent baseline. Review database activity; this signal does not identify clients or queries or prove an attack.',
           'database_network_traffic_spike:' || d.id, now()
    FROM managed_databases d JOIN database_servers ds ON ds.id = d.server_id
    JOIN baseline b ON b.database_id = d.id JOIN current_rates c ON c.database_id = d.id
    WHERE d.deleted_at IS NULL AND d.observed_state = 'running' AND ds.mode = 'dedicated'
      AND b.sample_count >= 10 AND c.sample_count >= 3 AND c.latest_at > now() - interval '2 minutes'
      AND c.avg_mbps >= greatest(${DATABASE_TRAFFIC_SPIKE_MIN_MBPS}, b.p95_mbps * ${DATABASE_TRAFFIC_SPIKE_MULTIPLIER})
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_disk_low',
           CASE WHEN min(m.disk_free_bytes)::numeric / nullif((n.facts->>'diskTotalBytes')::numeric, 0) <= 0.10 THEN 'critical' ELSE 'warning' END,
           'node', n.id, n.name,
           'Node ' || n.name || CASE WHEN min(m.disk_free_bytes)::numeric / nullif((n.facts->>'diskTotalBytes')::numeric, 0) <= 0.10 THEN ' has less than 10% free disk space' ELSE ' has less than 20% free disk space' END,
           'node_disk_low:' || n.id, now()
    FROM nodes n JOIN node_metrics m ON m.node_id = n.id AND m.sampled_at > now() - interval '5 minutes'
    WHERE n.removed_at IS NULL AND n.connection_state = 'connected'
      AND nullif(n.facts->>'diskTotalBytes', '') ~ '^[0-9]+$'
    GROUP BY n.id, n.name, n.facts
    HAVING count(*) >= 3 AND min(m.disk_free_bytes)::numeric / nullif((n.facts->>'diskTotalBytes')::numeric, 0) <= 0.20
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // The system disk, on nodes that keep workloads on another one. Agents report a size of zero when it is the same disk.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), NULL, 'node_disk_low', CASE WHEN d.free <= 0.10 THEN 'critical' ELSE 'warning' END, 'node', d.id, d.name,
           'Node ' || d.name || ' has less than ' || CASE WHEN d.free <= 0.10 THEN '10' ELSE '20' END || '% free space on its system disk',
           'node_system_disk_low:' || d.id, now()
    FROM (
      SELECT id, name, (last_metrics->>'systemDiskFreeBytes')::numeric / nullif((facts->>'systemDiskTotalBytes')::numeric, 0) AS free
      FROM nodes WHERE removed_at IS NULL AND connection_state = 'connected' AND last_heartbeat_at > now() - interval '5 minutes'
    ) d
    WHERE d.free <= 0.20
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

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
           ' ms, Spark p95 MSPT ' || coalesce(round(avg(x.mspt_p95)::numeric, 1)::text, 'unavailable') || ' ms; limits are TPS below ' ||
           coalesce(max(t.minecraft_tps_min), 18)::text || ', mean MSPT above ' || coalesce(max(t.minecraft_mspt_mean_max), 50)::text ||
           ' ms, and p95 MSPT above ' || coalesce(max(t.minecraft_mspt_p95_max), 50)::text || ' ms).',
           'minecraft_tick_performance:' || m.id, now()
    FROM minecraft_servers m JOIN minecraft_metrics x ON x.server_id = m.id AND x.tick_sampled_at > now() - interval '5 minutes'
    LEFT JOIN organization_alert_thresholds t ON t.organization_id = m.organization_id
    WHERE m.deleted_at IS NULL AND m.edition = 'java' AND m.kind = 'server' AND m.software IN ('paper', 'purpur', 'fabric', 'forge', 'neoforge', 'custom') AND m.observed_state = 'running'
    GROUP BY m.id, m.organization_id, m.name
    HAVING (count(x.tps_1m) >= least(coalesce(max(t.minecraft_minimum_samples), 3), 5) AND avg(x.tps_1m) < coalesce(max(t.minecraft_tps_min), 18))
        OR (count(x.mspt_mean) >= least(coalesce(max(t.minecraft_minimum_samples), 3), 5) AND avg(x.mspt_mean) > coalesce(max(t.minecraft_mspt_mean_max), 50))
        OR (count(x.mspt_p95) >= least(coalesce(max(t.minecraft_minimum_samples), 3), 5) AND avg(x.mspt_p95) > coalesce(max(t.minecraft_mspt_p95_max), 50))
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
    SELECT gen_random_uuid(), s.organization_id, 'database_binding_redeploy_failed', 'critical', 'service', s.id, s.name,
           'A managed database endpoint changed, but ' || s.name || ' could not be redeployed with the new connection. Review and retry the deployment.',
           'database_binding_redeploy_failed:' || s.id, now()
    FROM services s JOIN service_database_bindings b ON b.service_id = s.id
    WHERE s.deleted_at IS NULL AND b.needs_redeploy AND b.redeploy_failed
    GROUP BY s.id, s.organization_id, s.name
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'scheduled_job_failed', 'warning', 'service', latest.service_id, latest.service_name,
           'The latest scheduled command run for ' || latest.service_name || ' failed or timed out. Review its schedule run history.',
           'scheduled_job_failed:' || latest.schedule_id, now()
    FROM (
      SELECT DISTINCT ON (j.id) j.id AS schedule_id, s.organization_id, s.id AS service_id, s.name AS service_name, r.status, r.started_at
      FROM service_schedule_runs r JOIN service_schedules j ON j.id = r.schedule_id JOIN services s ON s.id = r.service_id
      WHERE s.deleted_at IS NULL
      ORDER BY j.id, r.started_at DESC, r.id DESC
    ) latest
    WHERE latest.status IN ('failed', 'timed_out') AND latest.started_at > now() - interval '24 hours'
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
    SELECT gen_random_uuid(), latest.organization_id, 'scheduled_data_backup_failed', 'warning', 'service', latest.service_id, latest.name,
           'The latest scheduled workload data backup for ' || latest.name || ' failed. Keep the schedule paused and review its backup status.',
           'scheduled_data_backup_failed:' || latest.schedule_id, now()
    FROM (
      SELECT DISTINCT ON (j.id) j.id AS schedule_id, s.organization_id, s.id AS service_id, s.name, b.status, b.created_at
      FROM service_schedule_backups b JOIN service_schedules j ON j.id = b.schedule_id JOIN services s ON s.id = j.service_id
      WHERE s.deleted_at IS NULL AND b.status <> 'deleted'
      ORDER BY j.id, b.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'service_volume_backup_failed', 'warning', 'service', latest.service_id, latest.name,
           'The latest off-node persistent-volume backup for ' || latest.name || ' failed. Keep the service stopped and review its backup status.',
           'service_volume_backup_failed:' || latest.service_id, now()
    FROM (
      SELECT DISTINCT ON (s.id) s.id AS service_id, s.organization_id, s.name, b.status, b.created_at
      FROM service_volume_backups b JOIN services s ON s.id = b.service_id
      WHERE s.deleted_at IS NULL AND b.status <> 'deleted'
      ORDER BY s.id, b.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'service_volume_backup_stale', 'warning', 'service', s.id, s.name,
           'The off-node recovery point for ' || s.name || ' is older than its backup schedule. Check the node, schedule status, and latest backup before relying on this volume for disaster recovery.',
           'service_volume_backup_stale:' || s.id, now()
    FROM service_volume_backup_schedules schedule
    JOIN services s ON s.id = schedule.service_id
    LEFT JOIN LATERAL (
      SELECT max(finished_at) AS last_success_at
      FROM service_volume_backups
      WHERE service_id = s.id AND status = 'succeeded' AND storage_key IS NOT NULL AND sha256 IS NOT NULL
    ) latest ON true
    WHERE schedule.enabled AND s.deleted_at IS NULL AND s.persistent_mount_path IS NOT NULL
      AND coalesce(latest.last_success_at, schedule.updated_at) < now() - make_interval(hours => schedule.interval_hours + CASE WHEN schedule.interval_hours = 24 THEN 6 ELSE 24 END)
      AND NOT EXISTS (SELECT 1 FROM service_volume_backups b WHERE b.service_id = s.id AND b.status = 'running')
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'service_volume_restore_failed', 'critical', 'service', latest.service_id, latest.name,
           'A persistent-volume recovery for ' || latest.name || ' failed. Keep the target stopped and inspect it before retrying.',
           'service_volume_restore_failed:' || latest.service_id, now()
    FROM (
      SELECT DISTINCT ON (s.id) s.id AS service_id, s.organization_id, s.name, r.status, r.created_at
      FROM service_volume_restores r JOIN services s ON s.id = r.target_service_id
      WHERE s.deleted_at IS NULL
      ORDER BY s.id, r.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), latest.organization_id, 'scheduled_data_restore_failed', 'critical', 'service', latest.service_id, latest.name,
           'A persistent data restore for ' || latest.name || ' failed or timed out. Keep the schedule paused and inspect the data directory before retrying.',
           'scheduled_data_restore_failed:' || latest.schedule_id, now()
    FROM (
      SELECT DISTINCT ON (j.id) j.id AS schedule_id, s.organization_id, s.id AS service_id, s.name, r.status, r.created_at
      FROM service_schedule_restores r JOIN service_schedules j ON j.id = r.schedule_id JOIN services s ON s.id = j.service_id
      WHERE s.deleted_at IS NULL
      ORDER BY j.id, r.created_at DESC
    ) latest
    WHERE latest.status = 'failed' AND latest.created_at > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Persistent-volume caps are enforced on the node; recent explicit usage
  // samples warn before a byte or inode limit blocks the next write.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), s.organization_id, 'scheduled_data_quota_pressure',
           CASE WHEN max(j.persistent_data_allocated_bytes)::numeric / max(j.persistent_data_limit_bytes)::numeric >= 0.95
                  OR max(j.persistent_data_inode_count)::numeric / max(j.persistent_data_limit_inodes)::numeric >= 0.95
                THEN 'critical' ELSE 'warning' END,
           'service', s.id, s.name,
           'Persistent data for ' || s.name || ' is using ' ||
           round(max(j.persistent_data_allocated_bytes)::numeric / max(j.persistent_data_limit_bytes)::numeric * 100, 1)::text || '% of its byte limit and ' ||
           round(max(j.persistent_data_inode_count)::numeric / max(j.persistent_data_limit_inodes)::numeric * 100, 1)::text || '% of its inode limit. Reduce usage or raise the configured caps before writes are blocked.',
           'scheduled_data_quota_pressure:' || j.id, now()
    FROM service_schedules j JOIN services s ON s.id = j.service_id
    WHERE s.deleted_at IS NULL AND j.persistent_mount_path IS NOT NULL
      AND j.persistent_data_limit_bytes IS NOT NULL AND j.persistent_data_limit_inodes IS NOT NULL
      AND j.persistent_data_initialized
      AND j.persistent_data_sampled_at > now() - interval '15 minutes'
    GROUP BY j.id, s.id, s.organization_id, s.name
    HAVING max(j.persistent_data_allocated_bytes)::numeric / max(j.persistent_data_limit_bytes)::numeric >= 0.80
        OR max(j.persistent_data_inode_count)::numeric / max(j.persistent_data_limit_inodes)::numeric >= 0.80
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), m.organization_id, 'minecraft_data_quota_pressure',
           CASE WHEN u.used_bytes::numeric / m.disk_bytes::numeric >= 0.95
                  OR u.inode_count::numeric / 10000000 >= 0.95
                THEN 'critical' ELSE 'warning' END,
           'minecraft_server', m.id, m.name,
           'Persistent world data for ' || m.name || ' is using ' ||
           round(u.used_bytes::numeric / m.disk_bytes::numeric * 100, 1)::text || '% of its byte limit and ' ||
           round(u.inode_count::numeric / 10000000 * 100, 1)::text || '% of its inode limit. Reduce usage or raise the configured limits before writes are blocked.',
           'minecraft_data_quota_pressure:' || m.id, now()
    FROM minecraft_servers m JOIN LATERAL (
      SELECT used_bytes, inode_count FROM minecraft_data_usage_samples
      WHERE server_id = m.id AND sampled_at > now() - interval '15 minutes'
      ORDER BY sampled_at DESC LIMIT 1
    ) u ON true
    WHERE m.deleted_at IS NULL AND m.disk_bytes > 0
      AND (u.used_bytes::numeric / m.disk_bytes::numeric >= 0.80 OR u.inode_count::numeric / 10000000 >= 0.80)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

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

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), d.organization_id, 'database_replication_degraded',
           CASE WHEN r.status = 'failed' OR r.auto_failover_state = 'blocked' OR n.connection_state <> 'connected' THEN 'critical' ELSE 'warning' END,
           'database', min(d.id::text)::uuid, min(d.name),
           CASE WHEN r.auto_failover_state = 'blocked' THEN coalesce(r.auto_failover_error, 'Automatic PostgreSQL failover for ' || min(d.name) || ' is blocked; operator action is required.')
             WHEN r.status = 'failed' THEN 'The shared PostgreSQL standby for ' || min(d.name) || ' failed.'
             WHEN n.connection_state <> 'connected' THEN 'The primary node for the shared PostgreSQL standby serving ' || min(d.name) || ' is offline. The standby cannot be promoted safely until the old primary host is fenced; node disconnection alone does not prove it is stopped.'
             WHEN r.updated_at < now() - interval '2 minutes' THEN 'The shared PostgreSQL standby health check for ' || min(d.name) || ' is stale.'
             ELSE 'The shared PostgreSQL standby for ' || min(d.name) || ' is lagging (' || coalesce(r.lag_bytes::text, 'unknown') || ' bytes behind).' END,
           'database_replication_degraded:' || r.id || ':' || d.organization_id, now()
    FROM database_server_replications r
    JOIN database_servers p ON p.id = r.primary_server_id
    JOIN nodes n ON n.id = p.node_id
    JOIN managed_databases d ON d.server_id = p.id AND d.deleted_at IS NULL
    WHERE r.status IN ('failed', 'lagging', 'streaming')
      AND (r.status IN ('failed', 'lagging') OR r.auto_failover_state = 'blocked' OR n.connection_state <> 'connected' OR r.updated_at < now() - interval '2 minutes' OR r.lag_bytes > 67108864)
    GROUP BY r.id, r.status, r.lag_bytes, r.updated_at, r.auto_failover_state, r.auto_failover_error, n.connection_state, d.organization_id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), d.organization_id, 'database_retired_primary_unstopped', 'critical', 'database', min(d.id::text)::uuid, min(d.name),
           'The former PostgreSQL primary for ' || min(d.name) || ' is not confirmed stopped (state: ' || p.observed_state || '). Keep its external fence in place until Arcten confirms the retired server is stopped.',
           'database_retired_primary_unstopped:' || r.id || ':' || d.organization_id, now()
    FROM database_server_replications r
    JOIN database_servers p ON p.id = r.primary_server_id
    JOIN database_servers s ON s.id = r.replica_server_id
    JOIN managed_databases d ON d.server_id = s.id AND d.deleted_at IS NULL
    WHERE r.status = 'promoted' AND p.replication_role = 'retired' AND p.observed_state <> 'stopped'
    GROUP BY r.id, p.observed_state, d.organization_id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // The rest is the same for Arcten's own Minecraft servers and those at a hosting provider. Both have a row
  // in external_server_bindings; one of Arcten's own has no connection there.
  const target = sql`CASE WHEN b.connection_id IS NULL THEN 'minecraft_server' ELSE 'external_server' END, b.id, b.external_name`;

  // Arcten's own servers were done above, with minecraft_down.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'minecraft_down', 'critical', ${target},
           b.external_name || ' has crashed.', 'minecraft_down:' || b.id, now()
    FROM external_server_bindings b
    WHERE b.connection_id IS NOT NULL AND b.external_status = 'crashed' AND b.last_seen_at > now() - interval '10 minutes'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  const retrying = [...(await dailyRetries(sql)).keys()];
  // A restart that failed, until a later one works, the server starts some other way, or a day has passed.
  // One that found the server already stopped isn't news.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'server_restart_failed', 'warning', ${target},
           CASE WHEN r.action <> 'restart' THEN 'The software update of ' WHEN r.source = 'daily' THEN 'The daily restart of ' ELSE 'The restart of ' END
             || b.external_name || ' failed. ' || coalesce(r.error, '')
             || CASE WHEN r.source <> 'daily' THEN '' WHEN r.attempt > ${DAILY_RETRY_MINUTES.length} THEN ' It was tried ' || r.attempt || ' times. The next try is at tomorrow''s daily restart.'
                     WHEN b.id = ANY(${retrying}) THEN ' Arcten tries again by itself.' ELSE '' END,
           'server_restart_failed:' || b.id, now()
    FROM external_server_bindings b
    JOIN LATERAL (SELECT * FROM external_server_restarts x WHERE x.binding_id = b.id AND x.status IN ('done', 'failed') ORDER BY x.finished_at DESC LIMIT 1) r ON true
    LEFT JOIN minecraft_servers m ON m.id = b.id
    WHERE r.status = 'failed' AND r.finished_at > now() - interval '24 hours' AND r.error IS DISTINCT FROM ${RESTART_WHILE_STOPPED}
      AND NOT coalesce(m.started_at > r.finished_at, false)
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // A software update that was carried out, but the server came back on the build it had.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'server_update_failed', 'warning', ${target},
           b.external_name || ' was updated, but it still runs build ' || s.build || '.', 'server_update_failed:' || b.id, now()
    FROM external_server_software s JOIN external_server_bindings b ON b.id = s.binding_id
    WHERE s.update_requested_at BETWEEN now() - interval '24 hours' AND now() - interval '15 minutes' AND s.checked_at > s.update_requested_at + interval '10 minutes'
      AND s.build = s.update_from_build AND s.version = s.update_from_version AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // Plugins that couldn't be updated the last time it was tried.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'plugin_update_failed', 'warning', ${target},
           CASE WHEN f.names IS NULL THEN 'A plugin update on ' || b.external_name || ' was cut off. ' || coalesce(u.note, '')
                ELSE 'Not updated on ' || b.external_name || ': ' || f.names || '. Its plugins page says why.' END,
           'plugin_update_failed:' || b.id, now()
    FROM external_server_bindings b
    JOIN LATERAL (SELECT * FROM external_plugin_updates x WHERE x.binding_id = b.id AND x.status IN ('waiting', 'done', 'failed') ORDER BY x.created_at DESC LIMIT 1) u ON true
    CROSS JOIN LATERAL (SELECT string_agg(i->>'name', ', ') AS names FROM jsonb_array_elements(u.items) i WHERE i->>'status' = 'failed') f
    WHERE (f.names IS NOT NULL OR u.status = 'failed') AND coalesce(u.installed_at, u.started_at, u.created_at) > now() - interval '24 hours'
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // An updated plugin that didn't load, or took the server down with it. Over once it is undone or updated again, or after a day.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'plugin_update_broken', CASE WHEN bool_or(p.checked_at IS NULL) THEN 'critical' ELSE 'warning' END, ${target},
           CASE WHEN bool_or(p.checked_at IS NULL) THEN b.external_name || ' hasn''t come back since these plugins were updated: ' ELSE 'Not working on ' || b.external_name || ' since the update: ' END
             || string_agg(coalesce(l.plugin_name, p.plugin_name) || ' ' || coalesce(p.version, ''), ', ' ORDER BY p.plugin_name) || '. You can undo the update on its plugins page.',
           'plugin_update_broken:' || b.id, now()
    FROM external_plugin_previous p JOIN external_server_bindings b ON b.id = p.binding_id
    JOIN external_server_plugins l ON l.binding_id = p.binding_id AND l.file_name = p.file_name
    WHERE p.problem IS NOT NULL AND coalesce(p.checked_at, now()) > now() - interval '24 hours' AND p.replaced_at > now() - interval '3 days'
    GROUP BY b.id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Plugins and datapacks with signs of malware, until they are gone or someone marks them as safe.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'plugin_malware', CASE WHEN bool_or(p.scan_result = 'malware') THEN 'critical' ELSE 'warning' END, ${target},
           CASE WHEN bool_or(p.scan_result = 'malware') THEN 'Malware found on ' || b.external_name || ': ' || string_agg(p.file_name, ', ' ORDER BY p.file_name) FILTER (WHERE p.scan_result = 'malware')
                ELSE 'Possible malware on ' || b.external_name || ': ' || string_agg(p.file_name, ', ' ORDER BY p.file_name) END || '. Its plugins page says what was found.',
           'plugin_malware:' || b.id, now()
    FROM external_server_plugins p JOIN external_server_bindings b ON b.id = p.binding_id
    WHERE p.scan_result IN ('malware', 'suspicious')
      AND NOT EXISTS (SELECT 1 FROM trusted_plugin_files f WHERE f.organization_id = b.organization_id AND f.sha512 = p.sha512)
    GROUP BY b.id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // The same for its other files. A datapack is in both lists, and only the one above tells of it.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'file_malware', CASE WHEN bool_or(f.scan_result = 'malware') THEN 'critical' ELSE 'warning' END, ${target},
           CASE WHEN bool_or(f.scan_result = 'malware') THEN 'Malware found on ' ELSE 'Possible malware on ' END || b.external_name || ': '
             || (array_agg(f.path ORDER BY f.scan_result = 'malware' DESC, f.path))[1] || CASE WHEN count(*) > 1 THEN ' and ' || count(*) - 1 || ' more' ELSE '' END || '. Its Files page says what was found.',
           'file_malware:' || b.id, now()
    FROM external_server_files f JOIN external_server_bindings b ON b.id = f.binding_id
    WHERE f.scan_result IN ('malware', 'suspicious')
      AND NOT EXISTS (SELECT 1 FROM trusted_plugin_files t WHERE t.organization_id = b.organization_id AND t.sha512 = f.sha512)
      AND NOT EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = f.binding_id AND p.kind = 'datapack' AND p.sha512 = f.sha512 AND right(f.path, length(p.file_name) + 11) = '/datapacks/' || p.file_name)
    GROUP BY b.id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), severity = EXCLUDED.severity, message = EXCLUDED.message`;

  // Schedules that failed on a server the last time.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), b.organization_id, 'scheduled_command_failed', 'warning', ${target},
           'A schedule failed on ' || b.external_name || ': ' || string_agg(s.name, ', ' ORDER BY s.name) || '.', 'scheduled_command_failed:' || b.id, now()
    FROM minecraft_command_schedule_servers x JOIN minecraft_command_schedules s ON s.id = x.schedule_id JOIN external_server_bindings b ON b.id = x.binding_id
    JOIN LATERAL (SELECT status, ran_at FROM minecraft_command_runs r WHERE r.schedule_id = x.schedule_id AND r.binding_id = x.binding_id ORDER BY r.ran_at DESC, r.id DESC LIMIT 1) r ON true
    WHERE s.enabled AND r.status = 'failed' AND r.ran_at > now() - interval '24 hours'
    GROUP BY b.id
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // Lag. It counts as over when nothing new was reported for half an hour.
  // Players and places are left out: alerts also go to email and chat.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT DISTINCT ON (b.id) gen_random_uuid(), b.organization_id, 'server_lag', 'warning', ${target},
           b.external_name || CASE r.kind WHEN 'freeze' THEN ' froze for ' || round((r.worst_ms / 1000)::numeric, 1)::text || ' seconds. ' ELSE ' is running slowly. ' END || r.headline || coalesce(', in ' || (r.diagnosis->>'culprit'), '') || '.'
             -- Without a sure answer, say what is known and why there isn't more.
             || CASE WHEN r.diagnosis->>'sure' = 'false' THEN coalesce(' ' || nullif(r.diagnosis->>'detail', ''), '') ELSE '' END,
           'server_lag:' || b.id, now()
    FROM external_lag_reports r JOIN external_server_bindings b ON b.id = r.binding_id
    WHERE r.kind <> 'asked' AND r.happened_at > now() - interval '30 minutes'
    ORDER BY b.id, r.happened_at DESC
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), message = EXCLUDED.message`;

  // Without its provider, Arcten can't see or restart a server. A short interruption isn't worth a message.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), c.organization_id, CASE WHEN c.status = 'authentication_required' THEN 'provider_signed_out' ELSE 'provider_unreachable' END, 'critical',
           'provider_connection', c.id, c.label,
           CASE WHEN c.status = 'authentication_required' THEN 'Arcten is signed out of ' || c.label || '. Sign in again under Providers: until then its servers aren''t watched or restarted.'
                ELSE 'Arcten hasn''t been able to reach ' || c.label || ' for ' || (extract(epoch FROM now() - c.last_sync_at) / 60)::int || ' minutes. ' || coalesce(c.last_sync_error, '') END,
           'provider_connection:' || c.id, now()
    FROM hosting_provider_connections c
    WHERE EXISTS (SELECT 1 FROM external_server_bindings b WHERE b.connection_id = c.id)
      AND (c.status = 'authentication_required' OR (c.status = 'connected' AND c.last_sync_at < now() - interval '15 minutes'))
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), kind = EXCLUDED.kind, message = EXCLUDED.message`;

  // An uptime monitor's address. Once can be a hiccup, so it takes two failed checks in a row. The address itself
  // is left out, as it can hold a key and alerts also go to email and chat.
  await sql`
    INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key, last_seen_at)
    SELECT gen_random_uuid(), m.organization_id, 'uptime_down', 'critical', 'uptime_monitor', m.id, m.name,
           m.name || ' is down. ' || coalesce(m.last_error, ''), 'uptime_down:' || m.id, now()
    FROM uptime_monitors m WHERE m.enabled AND m.last_status = 'down' AND m.consecutive_failures >= 2
    ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
    DO UPDATE SET last_seen_at = now(), target_label = EXCLUDED.target_label, message = EXCLUDED.message`;

  await evaluateAlertRules(sql);

  // Anything not re-seen this pass has recovered.
  const resolved = await sql`
    UPDATE alerts SET status = 'resolved', resolved_at = now()
    WHERE status IN ('active', 'acknowledged') AND last_seen_at < ${t0}`;

  const [active] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM alerts WHERE status <> 'resolved'`;
  return { active: active?.n ?? 0, resolved: resolved.count };
}
