import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { canReadAlert as mayReadAlert, canSeeTarget, hasAccess, PROVIDER_TARGETS, type Scope } from "../access.js";
import { CONDITION_LIMITS, CONDITION_TARGETS, RULE_CONDITIONS, RULE_TARGETS, ruleNeedsNodes, type RuleCondition, type RuleTarget } from "@arcten/core/alert-rules";
import { Cloudflare, getCloudflareConfig, zoneForDomain } from "../cloudflare.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { Id, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const OrgParams = z.object({ orgId: Id });

const AlertThresholds = z.object({
  minecraftTpsMin: z.number().min(1).max(20),
  minecraftMsptMeanMax: z.number().min(1).max(10000),
  minecraftMsptP95Max: z.number().min(1).max(10000),
  minecraftMinimumSamples: z.number().int().min(3).max(100),
});
const AlertThresholdsInput = AlertThresholds.extend({ minecraftMinimumSamples: z.number().int().min(3).max(5) });
const DEFAULT_ALERT_THRESHOLDS = { minecraftTpsMin: 18, minecraftMsptMeanMax: 50, minecraftMsptP95Max: 50, minecraftMinimumSamples: 3 };

const Count = z.object({ total: z.number(), unhealthy: z.number() });
const Alert = z.object({
  id: Id, kind: z.string(), /** Which of the notification preferences it falls under. */ category: z.string(), severity: z.enum(["info", "warning", "critical"]), status: z.enum(["active", "acknowledged", "resolved"]),
  targetType: z.string(), targetId: Id, targetLabel: z.string(), message: z.string(), platformWide: z.boolean(),
  firstSeenAt: z.string(), lastSeenAt: z.string(), acknowledgedAt: z.string().nullable(),
});

function promLabel(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, "\\\"");
}

function promSample(name: string, labels: Record<string, string>, value: number | string) {
  const pairs = Object.entries(labels).map(([key, raw]) => `${key}="${promLabel(raw)}"`).join(",");
  const numeric = Number(value);
  return `${name}{${pairs}} ${Number.isFinite(numeric) ? numeric : 0}`;
}

function promFamily(name: string, help: string, type: "gauge" | "counter", samples: string[]) {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples].join("\n");
}

export const monitoringRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;

  async function canReadResource(auth: AuthContext, orgId: string, subject: Awaited<ReturnType<typeof orgSubject>>, target: Scope, permission = "service.view") {
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
      tokenOrganizationId: auth.tokenOrganizationId, orgId, target, permission });
  }

  const canReadAlert = (auth: AuthContext, orgId: string, subject: Awaited<ReturnType<typeof orgSubject>>, alert: { target_type: string; target_id: string; organization_id: string | null }) =>
    mayReadAlert(sql, { userId: auth.userId, platformRole: subject.platformRole, orgRole: subject.orgRole, tokenScopes: subject.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId }, orgId, alert);

  app.get("/organizations/:orgId/monitoring/thresholds", {
    schema: { tags: ["Monitoring"], summary: "Read organisation Minecraft alert thresholds", params: OrgParams,
      response: { 200: AlertThresholds, 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const [row] = await sql<{ minecraft_tps_min: string; minecraft_mspt_mean_max: string; minecraft_mspt_p95_max: string; minecraft_minimum_samples: number }[]>`
      SELECT minecraft_tps_min, minecraft_mspt_mean_max, minecraft_mspt_p95_max, minecraft_minimum_samples
      FROM organization_alert_thresholds WHERE organization_id = ${req.params.orgId}`;
    return row ? { minecraftTpsMin: Number(row.minecraft_tps_min), minecraftMsptMeanMax: Number(row.minecraft_mspt_mean_max),
      minecraftMsptP95Max: Number(row.minecraft_mspt_p95_max), minecraftMinimumSamples: Math.min(row.minecraft_minimum_samples, 5) } : DEFAULT_ALERT_THRESHOLDS;
  });

  app.put("/organizations/:orgId/monitoring/thresholds", {
    schema: { tags: ["Monitoring"], summary: "Set organisation Minecraft alert thresholds", params: OrgParams, body: AlertThresholdsInput,
      response: { 200: AlertThresholds, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "org.members.manage");
    const b = req.body;
    const [row] = await sql<{ minecraft_tps_min: string; minecraft_mspt_mean_max: string; minecraft_mspt_p95_max: string; minecraft_minimum_samples: number }[]>`
      INSERT INTO organization_alert_thresholds (organization_id, minecraft_tps_min, minecraft_mspt_mean_max, minecraft_mspt_p95_max, minecraft_minimum_samples, updated_by, updated_at)
      VALUES (${req.params.orgId}, ${b.minecraftTpsMin}, ${b.minecraftMsptMeanMax}, ${b.minecraftMsptP95Max}, ${b.minecraftMinimumSamples}, ${auth.userId}, now())
      ON CONFLICT (organization_id) DO UPDATE SET minecraft_tps_min = EXCLUDED.minecraft_tps_min,
        minecraft_mspt_mean_max = EXCLUDED.minecraft_mspt_mean_max, minecraft_mspt_p95_max = EXCLUDED.minecraft_mspt_p95_max,
        minecraft_minimum_samples = EXCLUDED.minecraft_minimum_samples, updated_by = EXCLUDED.updated_by, updated_at = now()
      RETURNING minecraft_tps_min, minecraft_mspt_mean_max, minecraft_mspt_p95_max, minecraft_minimum_samples`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "monitoring.alert_thresholds.update", targetType: "organization", targetId: req.params.orgId, outcome: "success", metadata: b });
    return { minecraftTpsMin: Number(row!.minecraft_tps_min), minecraftMsptMeanMax: Number(row!.minecraft_mspt_mean_max),
      minecraftMsptP95Max: Number(row!.minecraft_mspt_p95_max), minecraftMinimumSamples: row!.minecraft_minimum_samples };
  });

  app.get(
    "/organizations/:orgId/monitoring/overview",
    {
      schema: {
        tags: ["Monitoring"],
        summary: "Health summary across workloads and nodes",
        params: OrgParams,
        response: {
          200: z.object({
            services: Count, minecraft: Count, databases: Count,
            minecraftPerformance: z.array(z.object({
              id: z.string(), name: z.string(), edition: z.string(), state: z.string(),
              sampledAt: z.string().nullable(), networkSampledAt: z.string().nullable(), networkRxBytesPerSecond: z.number().nullable(), networkTxBytesPerSecond: z.number().nullable(),
              tps1m: z.number().nullable(), tps5m: z.number().nullable(), tps15m: z.number().nullable(),
              msptMean: z.number().nullable(), msptMin: z.number().nullable(), msptMedian: z.number().nullable(), msptP95: z.number().nullable(), msptMax: z.number().nullable(),
            })),
            nodes: z.object({ total: z.number(), online: z.number(), offline: z.number() }),
            alerts: z.object({ active: z.number(), critical: z.number() }),
          }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subject = await orgSubject(sql, auth, req.params.orgId);
      demand(subject, "project.read");
      const org = req.params.orgId;
      const [serviceRows, minecraftRows, databaseRows] = await Promise.all([
        sql<{ id: string; node_id: string | null; observed_state: string }[]>`SELECT id, node_id, observed_state FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`,
        sql<{ id: string; node_id: string | null; observed_state: string }[]>`SELECT id, node_id, observed_state FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL`,
        sql<{ id: string; project_id: string; node_id: string | null; observed_state: string }[]>`SELECT id, project_id, node_id, observed_state FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`,
      ]);
      const [visibleServices, visibleMinecraft, visibleDatabases] = await Promise.all([
        Promise.all(serviceRows.map(async (row) => await canReadResource(auth, org, subject, { type: "service", id: row.id }) ? row : null)),
        Promise.all(minecraftRows.map(async (row) => await canReadResource(auth, org, subject, { type: "minecraft_server", id: row.id }) ? row : null)),
        Promise.all(databaseRows.map(async (row) => await canReadResource(auth, org, subject, { type: "project", id: row.project_id }) ? row : null)),
      ]).then((groups) => groups.map((rows) => rows.filter((row) => row !== null)) as [typeof serviceRows, typeof minecraftRows, typeof databaseRows]);
      const visibleMinecraftIds = new Set(visibleMinecraft.map((row) => row.id));
      const metricsMinecraftRows = await Promise.all(visibleMinecraft.map(async (row) => await canReadResource(auth, org, subject, { type: "minecraft_server", id: row.id }, "service.metrics.view") ? row : null));
      const visibleMinecraftMetricsIds = new Set(metricsMinecraftRows.filter((row) => row !== null).map((row) => row!.id));
      const minecraftPerformance = await sql<{
        id: string; name: string; edition: string; state: string; sampled_at: Date | null; network_sampled_at: Date | null;
        network_rx_bytes_per_second: number | null; network_tx_bytes_per_second: number | null;
        tps_1m: number | null; tps_5m: number | null; tps_15m: number | null;
        mspt_mean: number | null; mspt_min: number | null; mspt_median: number | null; mspt_p95: number | null; mspt_max: number | null;
      }[]>`
        SELECT s.id, s.name, s.edition, s.observed_state AS state, m.tick_sampled_at AS sampled_at,
               traffic.sampled_at AS network_sampled_at, traffic.network_rx_bytes_per_second, traffic.network_tx_bytes_per_second,
               m.tps_1m, m.tps_5m, m.tps_15m, m.mspt_mean, m.mspt_min, m.mspt_median, m.mspt_p95, m.mspt_max
        FROM minecraft_servers s LEFT JOIN LATERAL (
          SELECT tick_sampled_at, tps_1m, tps_5m, tps_15m, mspt_mean, mspt_min, mspt_median, mspt_p95, mspt_max
          FROM minecraft_metrics
          WHERE server_id = s.id AND tick_sampled_at > now() - interval '5 minutes'
          ORDER BY tick_sampled_at DESC LIMIT 1
        ) m ON true LEFT JOIN LATERAL (
          SELECT sampled_at, network_rx_bytes_per_second, network_tx_bytes_per_second
          FROM minecraft_metrics
          WHERE server_id = s.id AND sampled_at > now() - interval '2 minutes'
            AND (network_rx_bytes_per_second IS NOT NULL OR network_tx_bytes_per_second IS NOT NULL)
          ORDER BY sampled_at DESC LIMIT 1
        ) traffic ON true
        WHERE s.organization_id = ${org} AND s.deleted_at IS NULL AND s.id = ANY(${[...visibleMinecraftMetricsIds]})
        ORDER BY s.name, s.id`;
      const visibleServiceIds = new Set(visibleServices.map((row) => row.id));
      const visibleDatabaseIds = new Set(visibleDatabases.map((row) => row.id));
      const alertRows = await sql<{ severity: string; status: string; target_type: string; target_id: string; organization_id: string | null }[]>`
        SELECT severity, status, target_type, target_id, organization_id FROM alerts WHERE organization_id = ${org} OR organization_id IS NULL`;
      const visibleAlerts = await Promise.all(alertRows.map(async (row) => {
        if (row.organization_id === null) return subject.platformRole !== "none" ? row : null;
        if (row.target_type === "service") return visibleServiceIds.has(row.target_id) ? row : null;
        if (row.target_type === "minecraft_server") return visibleMinecraftIds.has(row.target_id) ? row : null;
        if (row.target_type === "database") return visibleDatabaseIds.has(row.target_id) ? row : null;
        return canSeeTarget(subject, row.target_type) ? row : null;
      }));
      const visibleNodeIds = [...new Set([...visibleServices, ...visibleMinecraft, ...visibleDatabases].flatMap((row) => row.node_id ? [row.node_id] : []))];
      const nodeRows = visibleNodeIds.length ? await sql<{ connection_state: string }[]>`SELECT connection_state FROM nodes WHERE id = ANY(${visibleNodeIds}) AND removed_at IS NULL` : [];
      const summary = (rows: { observed_state: string }[], unhealthy: string[]) => ({ total: rows.length, unhealthy: rows.filter((row) => unhealthy.includes(row.observed_state)).length });
      return {
        services: summary(visibleServices, ["failed", "unhealthy"]), minecraft: summary(visibleMinecraft, ["crashed", "failed"]),
        minecraftPerformance: minecraftPerformance.map((row) => ({
          id: row.id, name: row.name, edition: row.edition, state: row.state,
          sampledAt: row.sampled_at?.toISOString() ?? null,
          networkSampledAt: row.network_sampled_at?.toISOString() ?? null,
          networkRxBytesPerSecond: row.network_rx_bytes_per_second, networkTxBytesPerSecond: row.network_tx_bytes_per_second,
          tps1m: row.tps_1m, tps5m: row.tps_5m, tps15m: row.tps_15m,
          msptMean: row.mspt_mean, msptMin: row.mspt_min, msptMedian: row.mspt_median, msptP95: row.mspt_p95, msptMax: row.mspt_max,
        })),
        databases: summary(visibleDatabases, ["failed"]),
        nodes: { total: nodeRows.length, online: nodeRows.filter((row) => row.connection_state === "connected").length, offline: nodeRows.filter((row) => row.connection_state === "disconnected").length },
        alerts: { active: visibleAlerts.filter((row) => row && row.status !== "resolved").length, critical: visibleAlerts.filter((row) => row && row.status !== "resolved" && row.severity === "critical").length },
      };
    },
  );

  app.get("/organizations/:orgId/monitoring/protection", {
    schema: {
      tags: ["Monitoring"], summary: "Show verified network protection coverage for an organisation", params: OrgParams,
      response: { 200: z.object({
        provider: z.object({ name: z.literal("Cloudflare"), configured: z.boolean(), rangesCurrent: z.boolean(), status: z.enum(["protected", "not_configured", "degraded", "unknown"]) }),
        httpRequestLimit: z.object({ enabled: z.boolean(), averagePerSecond: z.number().int().nonnegative(), burst: z.number().int().positive() }),
        webEndpoints: z.array(z.object({ hostname: z.string(), status: z.enum(["protected", "not_protected", "unknown"]), protocols: z.array(z.enum(["http", "https"])) })),
        gamePorts: z.array(z.object({ name: z.string(), protocol: z.enum(["tcp", "udp"]), port: z.number(), exposure: z.enum(["public", "private"]), status: z.literal("not_configured") })),
        networkTraffic: z.array(z.object({ nodeId: Id, nodeName: z.string(), receiveMbps: z.number().nullable(), transmitMbps: z.number().nullable(),
          tcpEstablishedConnections: z.number().int().nullable(), tcpSynReceivedConnections: z.number().int().nullable(), connectionTelemetryAvailable: z.boolean(), sampledAt: z.string().nullable() })),
        workloadTraffic: z.array(z.object({ serviceId: Id, name: z.string(), kind: z.enum(["web_application", "static_site", "background_worker"]), receiveMbps: z.number().nullable(), transmitMbps: z.number().nullable(), sampledAt: z.string() })),
        databaseTraffic: z.array(z.object({ databaseId: Id, name: z.string(), engine: z.enum(["postgres", "mysql", "mariadb", "redis"]), receiveMbps: z.number().nullable(), transmitMbps: z.number().nullable(), sampledAt: z.string() })),
        perWorkloadTrafficAnalytics: z.literal("service_container_rates"), generalAnomalyDetection: z.literal("node_level_alert"), mitigationEvents: z.array(z.never()),
      }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "project.read");
    const org = req.params.orgId;
    const [serviceRows, minecraftRows, databaseRows] = await Promise.all([
      sql<{ id: string }[]>`SELECT id FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`,
      sql<{ id: string }[]>`SELECT id FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL`,
      sql<{ id: string; project_id: string }[]>`SELECT id, project_id FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`,
    ]);
    const [visibleServices, visibleMinecraft, visibleDatabases] = await Promise.all([
      Promise.all(serviceRows.map(async (row) => await canReadResource(auth, org, subject, { type: "service", id: row.id }) ? row.id : null)),
      Promise.all(minecraftRows.map(async (row) => await canReadResource(auth, org, subject, { type: "minecraft_server", id: row.id }) ? row.id : null)),
      Promise.all(databaseRows.map(async (row) => await canReadResource(auth, org, subject, { type: "project", id: row.project_id }) ? row : null)),
    ]);
    const serviceIds = visibleServices.filter((id): id is string => id !== null);
    const minecraftIds = visibleMinecraft.filter((id): id is string => id !== null);
    const visibleDatabaseRows = visibleDatabases.filter((row): row is { id: string; project_id: string } => row !== null);
    const [domainRows, portRows, rangeSetting, cfg, edgeSetting] = await Promise.all([
      serviceIds.length ? sql<{ hostname: string; proxy_requested: boolean; origin_firewall_active: boolean; node_firewall_active: boolean; node_firewall_hash: string | null; origin_ip: string | null }[]>`
        SELECT d.hostname, d.cloudflare_proxy_requested AS proxy_requested, d.origin_firewall_active,
          d.node_origin_firewall_active AS node_firewall_active, d.node_origin_firewall_hash AS node_firewall_hash,
          host(coalesce(${process.env.ARCTEN_SHARED_INGRESS_IP?.trim() || null}::inet, n.public_ip)) AS origin_ip
        FROM domains d JOIN services s ON s.id = d.service_id LEFT JOIN nodes n ON n.id = s.node_id
        WHERE s.id = ANY(${serviceIds}) AND s.organization_id = ${org} AND s.deleted_at IS NULL ORDER BY d.hostname` : Promise.resolve([]),
      (serviceIds.length || minecraftIds.length) ? sql<{ owner_type: string; owner_id: string; label: string; protocol: "tcp" | "udp"; port: number; exposure: "public" | "private" }[]>`
        SELECT p.owner_type, p.owner_id, p.label, p.protocol, p.port, p.exposure
        FROM port_allocations p
        WHERE (p.owner_type = 'service' AND p.owner_id = ANY(${serviceIds.length ? serviceIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
           OR (p.owner_type IN ('minecraft_server', 'mc_extra') AND p.owner_id = ANY(${minecraftIds.length ? minecraftIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]))
        ORDER BY p.protocol, p.port` : Promise.resolve([]),
      sql<{ value: { hash?: string; ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`,
      getCloudflareConfig(sql, mk),
      sql<{ value: { rateLimitAverage?: number; rateLimitBurst?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`,
    ]);
    const configuredAverage = edgeSetting[0]?.value.rateLimitAverage;
    const configuredBurst = edgeSetting[0]?.value.rateLimitBurst;
    const averagePerSecond = Number.isSafeInteger(configuredAverage) && configuredAverage! >= 0 && configuredAverage! <= 100_000 ? configuredAverage! : 1000;
    const burst = Number.isSafeInteger(configuredBurst) && configuredBurst! >= 1 && configuredBurst! <= 100_000 ? configuredBurst! : 2000;
    const rangeValue = rangeSetting[0]?.value;
    const rangesCurrent = !!rangeValue?.ranges?.length && rangeValue.fetchedAt != null && rangeValue.fetchedAt <= Date.now() && Date.now() - rangeValue.fetchedAt < 24 * 60 * 60_000;
    const rangeHash = rangesCurrent ? rangeValue!.hash : null;
    let webEndpoints: { hostname: string; status: "protected" | "not_protected" | "unknown"; protocols: ("http" | "https")[] }[] = domainRows.map((row) => ({ hostname: row.hostname, status: "unknown", protocols: ["http", "https"] }));
    if (!cfg) {
      // Keep every endpoint explicitly unknown until a provider account can be verified.
    } else {
      const cf = new Cloudflare(cfg.apiToken);
      const zones = await cf.zones();
      webEndpoints = await Promise.all(domainRows.map(async (row) => {
        const common = { hostname: row.hostname, protocols: ["http", "https"] as ("http" | "https")[] };
        const zoneName = zoneForDomain(row.hostname, zones.map((zone) => zone.name));
        if (!zoneName) return { ...common, status: "not_protected" as const };
        const zone = zones.find((item) => item.name === zoneName)!;
        const record = (await cf.records(zone.id, "A", row.hostname)).find((item) => item.name.toLowerCase() === row.hostname.toLowerCase());
        if (!record) return { ...common, status: "not_protected" as const };
        const originMatches = !!row.origin_ip && record.content === row.origin_ip;
        const nodeFirewallCurrent = row.node_firewall_active && row.node_firewall_hash === rangeHash;
        const protectedNow = rangesCurrent && row.proxy_requested && record.proxied === true && originMatches
          && (!process.env.ARCTEN_SHARED_INGRESS_IP?.trim() || row.origin_firewall_active) && nodeFirewallCurrent;
        return { ...common, status: protectedNow ? "protected" as const : "not_protected" as const };
      }));
    }
    const protectedCount = webEndpoints.filter((endpoint) => endpoint.status === "protected").length;
    const providerStatus = !cfg ? "not_configured" as const
      : !rangesCurrent || webEndpoints.some((endpoint) => endpoint.status === "unknown") ? "degraded" as const
      : webEndpoints.length > 0 && protectedCount === webEndpoints.length ? "protected" as const
      : webEndpoints.length > 0 ? "degraded" as const : "unknown" as const;
    const gamePorts = portRows.filter((port) => port.protocol === "tcp" || port.protocol === "udp").map((port) => ({
      name: port.label || (port.owner_type === "service" ? "Service port" : "Minecraft server port"),
      protocol: port.protocol, port: port.port, exposure: port.exposure, status: "not_configured" as const,
    }));
    const databaseIds = visibleDatabaseRows.map((row) => row.id);
    const nodeIds = serviceIds.length || minecraftIds.length || databaseIds.length ? await sql<{ id: string; name: string }[]>`
      SELECT DISTINCT n.id, n.name FROM nodes n
      WHERE n.removed_at IS NULL AND n.id IN (
        SELECT node_id FROM services WHERE id = ANY(${serviceIds.length ? serviceIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]) AND node_id IS NOT NULL
        UNION SELECT node_id FROM minecraft_servers WHERE id = ANY(${minecraftIds.length ? minecraftIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]) AND node_id IS NOT NULL
        UNION SELECT node_id FROM managed_databases WHERE id = ANY(${databaseIds.length ? databaseIds : ["00000000-0000-0000-0000-000000000000"]}::uuid[]) AND node_id IS NOT NULL
      ) ORDER BY n.name` : [];
    const nodeTrafficRows = nodeIds.length ? await sql<{
      node_id: string; node_name: string; sampled_at: Date | null; receive_mbps: number | null; transmit_mbps: number | null;
      tcp_established: number | null; tcp_syn_received: number | null; connection_telemetry_available: boolean | null;
    }[]>`
      WITH ranked AS (
        SELECT m.node_id, m.sampled_at, m.net_rx_bytes, m.net_tx_bytes,
               row_number() OVER (PARTITION BY m.node_id ORDER BY m.sampled_at DESC) AS rn
        FROM node_metrics m WHERE m.node_id = ANY(${nodeIds.map((node) => node.id)}::uuid[])
          AND m.sampled_at > now() - interval '2 minutes'
      ), pairs AS (
        SELECT node_id,
          max(sampled_at) FILTER (WHERE rn = 1) AS sampled_at,
          max(sampled_at) FILTER (WHERE rn = 2) AS previous_at,
          max(net_rx_bytes) FILTER (WHERE rn = 1) AS receive_bytes,
          max(net_rx_bytes) FILTER (WHERE rn = 2) AS previous_receive_bytes,
          max(net_tx_bytes) FILTER (WHERE rn = 1) AS transmit_bytes,
          max(net_tx_bytes) FILTER (WHERE rn = 2) AS previous_transmit_bytes,
          max(tcp_established_connections) FILTER (WHERE rn = 1) AS tcp_established,
          max(tcp_syn_received_connections) FILTER (WHERE rn = 1) AS tcp_syn_received,
          bool_or(connection_telemetry_available) FILTER (WHERE rn = 1) AS connection_telemetry_available
        FROM ranked WHERE rn <= 2 GROUP BY node_id
      )
      SELECT n.id AS node_id, n.name AS node_name, p.sampled_at,
        p.tcp_established, p.tcp_syn_received, p.connection_telemetry_available,
        CASE WHEN p.sampled_at > now() - interval '45 seconds' AND p.previous_at IS NOT NULL AND p.sampled_at > p.previous_at
          AND p.receive_bytes >= p.previous_receive_bytes
          THEN round(((p.receive_bytes - p.previous_receive_bytes)::numeric * 8 / extract(epoch FROM (p.sampled_at - p.previous_at)) / 1000000), 2)::double precision END AS receive_mbps,
        CASE WHEN p.sampled_at > now() - interval '45 seconds' AND p.previous_at IS NOT NULL AND p.sampled_at > p.previous_at
          AND p.transmit_bytes >= p.previous_transmit_bytes
          THEN round(((p.transmit_bytes - p.previous_transmit_bytes)::numeric * 8 / extract(epoch FROM (p.sampled_at - p.previous_at)) / 1000000), 2)::double precision END AS transmit_mbps
      FROM nodes n LEFT JOIN pairs p ON p.node_id = n.id WHERE n.id = ANY(${nodeIds.map((node) => node.id)}::uuid[]) ORDER BY n.name` : [];
    const metricServiceIds = (await Promise.all(serviceIds.map(async (id) => await canReadResource(auth, req.params.orgId, subject, { type: "service", id }, "service.metrics.view") ? id : null)))
      .filter((id): id is string => id !== null);
    const workloadTrafficRows = metricServiceIds.length ? await sql<{
      id: string; name: string; kind: "web_application" | "static_site" | "background_worker"; sampled_at: Date;
      receive_rate: number | null; transmit_rate: number | null;
    }[]>`
      SELECT s.id, s.name, s.kind, m.sampled_at, m.network_rx_bytes_per_second AS receive_rate, m.network_tx_bytes_per_second AS transmit_rate
      FROM services s JOIN LATERAL (
        SELECT sampled_at, network_rx_bytes_per_second, network_tx_bytes_per_second
        FROM service_metrics WHERE service_id = s.id AND revision = (SELECT number FROM service_revisions WHERE id = s.current_revision_id)
          AND sampled_at > now() - interval '5 minutes' ORDER BY sampled_at DESC LIMIT 1
      ) m ON true
      WHERE s.id = ANY(${metricServiceIds}::uuid[]) AND s.deleted_at IS NULL
        AND s.kind IN ('web_application', 'static_site', 'background_worker')
      ORDER BY s.name` : [];
    const metricDatabaseIds = (await Promise.all(visibleDatabaseRows.map(async (row) => await canReadResource(auth, org, subject, { type: "project", id: row.project_id }, "service.metrics.view") ? row.id : null)))
      .filter((id): id is string => id !== null);
    const databaseTrafficRows = metricDatabaseIds.length ? await sql<{
      id: string; name: string; engine: "postgres" | "mysql" | "mariadb" | "redis"; sampled_at: Date;
      receive_rate: number | null; transmit_rate: number | null;
    }[]>`
      SELECT d.id, d.name, d.engine, m.sampled_at, m.network_rx_bytes_per_second AS receive_rate, m.network_tx_bytes_per_second AS transmit_rate
      FROM managed_databases d JOIN database_servers ds ON ds.id = d.server_id JOIN LATERAL (
        SELECT sampled_at, network_rx_bytes_per_second, network_tx_bytes_per_second FROM database_metrics
        WHERE database_id = d.id AND sampled_at > now() - interval '5 minutes' ORDER BY sampled_at DESC LIMIT 1
      ) m ON true
      WHERE d.id = ANY(${metricDatabaseIds}::uuid[]) AND d.deleted_at IS NULL AND ds.mode = 'dedicated'
      ORDER BY d.name` : [];
    return { provider: { name: "Cloudflare" as const, configured: !!cfg, rangesCurrent, status: providerStatus },
      httpRequestLimit: { enabled: averagePerSecond > 0, averagePerSecond, burst }, webEndpoints, gamePorts,
      networkTraffic: nodeTrafficRows.map((row) => {
        const connectionTelemetryAvailable = row.connection_telemetry_available === true && row.sampled_at != null && row.sampled_at > new Date(Date.now() - 45_000);
        return { nodeId: row.node_id, nodeName: row.node_name, receiveMbps: row.receive_mbps, transmitMbps: row.transmit_mbps,
          tcpEstablishedConnections: connectionTelemetryAvailable ? row.tcp_established : null,
          tcpSynReceivedConnections: connectionTelemetryAvailable ? row.tcp_syn_received : null,
          connectionTelemetryAvailable, sampledAt: row.sampled_at?.toISOString() ?? null };
      }),
      workloadTraffic: workloadTrafficRows.map((row) => ({ serviceId: row.id, name: row.name, kind: row.kind,
        receiveMbps: row.receive_rate == null ? null : Math.round(row.receive_rate * 8 / 10_000) / 100,
        transmitMbps: row.transmit_rate == null ? null : Math.round(row.transmit_rate * 8 / 10_000) / 100,
        sampledAt: row.sampled_at.toISOString() })),
      databaseTraffic: databaseTrafficRows.map((row) => ({ databaseId: row.id, name: row.name, engine: row.engine,
        receiveMbps: row.receive_rate == null ? null : Math.round(row.receive_rate * 8 / 10_000) / 100,
        transmitMbps: row.transmit_rate == null ? null : Math.round(row.transmit_rate * 8 / 10_000) / 100,
        sampledAt: row.sampled_at.toISOString() })),
      perWorkloadTrafficAnalytics: "service_container_rates" as const, generalAnomalyDetection: "node_level_alert" as const, mitigationEvents: [] as never[] };
  });

  app.get("/organizations/:orgId/monitoring/database-traffic", {
    schema: {
      tags: ["Monitoring"], summary: "Read live network rates for dedicated databases in an organisation", params: OrgParams,
      response: { 200: z.object({ items: z.array(z.object({ databaseId: Id, name: z.string(), engine: z.enum(["postgres", "mysql", "mariadb", "redis"]), state: z.string(), receiveBytesPerSecond: z.number().nullable(), transmitBytesPerSecond: z.number().nullable(), sampledAt: z.string().nullable() })) }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const org = req.params.orgId;
    const subject = await orgSubject(sql, auth, org);
    demand(subject, "project.read");
    const databases = await sql<{ id: string; project_id: string }[]>`
      SELECT id, project_id FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`;
    const readable = await Promise.all(databases.map(async (database) => {
      if (!await canReadResource(auth, org, subject, { type: "project", id: database.project_id })) return null;
      if (!await canReadResource(auth, org, subject, { type: "project", id: database.project_id }, "service.metrics.view")) return null;
      return database.id;
    }));
    const ids = readable.filter((id): id is string => id !== null);
    const rows = ids.length ? await sql<{
      id: string; name: string; engine: "postgres" | "mysql" | "mariadb" | "redis"; state: string;
      receive_rate: number | null; transmit_rate: number | null; sampled_at: Date | null;
    }[]>`
      SELECT d.id, d.name, d.engine, d.observed_state AS state,
             m.network_rx_bytes_per_second AS receive_rate, m.network_tx_bytes_per_second AS transmit_rate, m.sampled_at
      FROM managed_databases d JOIN database_servers ds ON ds.id = d.server_id
      LEFT JOIN LATERAL (
        SELECT network_rx_bytes_per_second, network_tx_bytes_per_second, sampled_at
        FROM database_metrics WHERE database_id = d.id AND sampled_at > now() - interval '2 minutes'
        ORDER BY sampled_at DESC LIMIT 1
      ) m ON true
      WHERE d.id = ANY(${ids}::uuid[]) AND d.organization_id = ${org} AND d.deleted_at IS NULL AND ds.mode = 'dedicated'
      ORDER BY d.name, d.id`
      : [];
    return { items: rows.map((row) => ({ databaseId: row.id, name: row.name, engine: row.engine, state: row.state,
      receiveBytesPerSecond: row.receive_rate, transmitBytesPerSecond: row.transmit_rate, sampledAt: row.sampled_at?.toISOString() ?? null })) };
  });

  app.get(
    "/organizations/:orgId/monitoring/metrics",
    {
      schema: {
        tags: ["Monitoring"], summary: "Prometheus text exposition for workloads in this organisation",
        params: OrgParams,
        response: { 200: z.string(), 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subject = await orgSubject(sql, auth, req.params.orgId);
      demand(subject, "project.read");
      const org = req.params.orgId;
      const [serviceVisibilityRows, minecraftVisibilityRows, databaseVisibilityRows] = await Promise.all([
        sql<{ id: string; kind: string; state: string; node_id: string | null }[]>`SELECT id, kind, observed_state AS state, node_id FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`,
        sql<{ id: string; state: string; node_id: string | null }[]>`SELECT id, observed_state AS state, node_id FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL`,
        sql<{ id: string; project_id: string; engine: string; state: string; server_id: string; node_id: string | null }[]>`SELECT id, project_id, engine, observed_state AS state, server_id, node_id FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`,
      ]);
      const [visibleServiceRows, visibleMinecraftRows, visibleDatabaseRows] = await Promise.all([
        Promise.all(serviceVisibilityRows.map(async (row) => await canReadResource(auth, org, subject, { type: "service", id: row.id }) ? row : null)),
        Promise.all(minecraftVisibilityRows.map(async (row) => await canReadResource(auth, org, subject, { type: "minecraft_server", id: row.id }) ? row : null)),
        Promise.all(databaseVisibilityRows.map(async (row) => await canReadResource(auth, org, subject, { type: "project", id: row.project_id }) ? row : null)),
      ]).then((groups) => groups.map((rows) => rows.filter((row) => row !== null)) as [typeof serviceVisibilityRows, typeof minecraftVisibilityRows, typeof databaseVisibilityRows]);
      const visibleServiceIds = new Set(visibleServiceRows.map((row) => row.id));
      const visibleMinecraftIds = new Set(visibleMinecraftRows.map((row) => row.id));
      const visibleDatabaseIds = new Set(visibleDatabaseRows.map((row) => row.id));
      const [metricServiceRows, metricMinecraftRows, metricDatabaseRows] = await Promise.all([
        Promise.all(visibleServiceRows.map(async (row) => await canReadResource(auth, org, subject, { type: "service", id: row.id }, "service.metrics.view") ? row : null)),
        Promise.all(visibleMinecraftRows.map(async (row) => await canReadResource(auth, org, subject, { type: "minecraft_server", id: row.id }, "service.metrics.view") ? row : null)),
        Promise.all(visibleDatabaseRows.map(async (row) => await canReadResource(auth, org, subject, { type: "project", id: row.project_id }, "service.metrics.view") ? row : null)),
      ]);
      const metricServiceIds = new Set(metricServiceRows.filter((row) => row !== null).map((row) => row!.id));
      const metricMinecraftIds = new Set(metricMinecraftRows.filter((row) => row !== null).map((row) => row!.id));
      const metricDatabaseServerIds = new Set(metricDatabaseRows.filter((row) => row !== null).map((row) => row!.server_id));
      const metricDatabaseIds = metricDatabaseRows.filter((row) => row !== null && row!.server_id).map((row) => row!.id);
      const databaseNetworkRows = metricDatabaseIds.length ? await sql<{
        id: string; engine: string; receiveRate: number | null; transmitRate: number | null; sampledAt: Date | null;
      }[]>`
        SELECT d.id, d.engine, m.network_rx_bytes_per_second AS "receiveRate", m.network_tx_bytes_per_second AS "transmitRate", m.sampled_at AS "sampledAt"
        FROM managed_databases d JOIN database_servers ds ON ds.id = d.server_id
        LEFT JOIN LATERAL (
          SELECT network_rx_bytes_per_second, network_tx_bytes_per_second, sampled_at FROM database_metrics
          WHERE database_id = d.id AND sampled_at > now() - interval '2 minutes' ORDER BY sampled_at DESC LIMIT 1
        ) m ON true
        WHERE d.id = ANY(${metricDatabaseIds}::uuid[]) AND d.organization_id = ${org} AND d.deleted_at IS NULL AND ds.mode = 'dedicated'
      ` : [];
      const visibleMetricNodeIds = new Set([
        ...metricServiceRows.filter((row) => row !== null),
        ...metricMinecraftRows.filter((row) => row !== null),
        ...metricDatabaseRows.filter((row) => row !== null),
      ].flatMap((row) => row!.node_id ? [row!.node_id] : []));
      const [serviceUsageRows, scheduledDataUsageRows, gameRows, replicationRows, nodeRows, alertRows] = await Promise.all([
        sql<{ id: string; cpu: number; memory: string; cpuLimit: number; memoryLimit: string; healthCheckOk: boolean | null; networkRxBytesPerSecond: number | null; networkTxBytesPerSecond: number | null }[]>`
          SELECT s.id, m.cpu_percent AS cpu, m.memory_used_bytes::text AS memory, s.cpu_millis AS "cpuLimit", s.memory_bytes::text AS "memoryLimit", m.health_check_ok AS "healthCheckOk",
                 m.network_rx_bytes_per_second AS "networkRxBytesPerSecond", m.network_tx_bytes_per_second AS "networkTxBytesPerSecond"
          FROM services s JOIN service_revisions r ON r.id = s.current_revision_id
          JOIN LATERAL (
            SELECT cpu_percent, memory_used_bytes, health_check_ok, network_rx_bytes_per_second, network_tx_bytes_per_second FROM service_metrics
            WHERE service_id = s.id AND revision = r.number AND sampled_at > now() - interval '2 minutes' ORDER BY sampled_at DESC LIMIT 1
          ) m ON true
          WHERE s.organization_id = ${org} AND s.deleted_at IS NULL AND s.kind IN ('web_application', 'static_site', 'background_worker')`,
        sql<{ service_id: string; schedule_id: string; allocated_bytes: string; inode_count: string; sampled_at_unix: number }[]>`
          SELECT s.id AS service_id, j.id AS schedule_id, j.persistent_data_allocated_bytes::text AS allocated_bytes,
                 j.persistent_data_inode_count::text AS inode_count, extract(epoch FROM j.persistent_data_sampled_at)::double precision AS sampled_at_unix
          FROM service_schedules j JOIN services s ON s.id = j.service_id
          WHERE s.organization_id = ${org} AND s.deleted_at IS NULL AND j.persistent_data_sampled_at IS NOT NULL`,
        sql<{ id: string; edition: string; state: string; players: number | null; cpu: number | null; memory: string | null; networkRxBytesPerSecond: number | null; networkTxBytesPerSecond: number | null; tps: number | null; tps5m: number | null; tps15m: number | null; mspt: number | null; msptMin: number | null; msptMedian: number | null; msptP95: number | null; msptMax: number | null; dataUsedBytes: string | null; dataInodeCount: string | null; dataSampledAtUnix: number | null; dataByteLimit: string; dataInodeLimit: number }[]>`
          SELECT s.id, s.edition, s.observed_state AS state, m.players_online AS players, m.cpu_percent AS cpu, m.memory_used_bytes AS memory, m.network_rx_bytes_per_second AS "networkRxBytesPerSecond", m.network_tx_bytes_per_second AS "networkTxBytesPerSecond", t.tps_1m AS tps, t.tps_5m AS "tps5m", t.tps_15m AS "tps15m", t.mspt_mean AS mspt, t.mspt_min AS "msptMin", t.mspt_median AS "msptMedian", t.mspt_p95 AS "msptP95", t.mspt_max AS "msptMax",
                 d.used_bytes AS "dataUsedBytes", d.inode_count AS "dataInodeCount", extract(epoch FROM d.sampled_at)::double precision AS "dataSampledAtUnix",
                 s.disk_bytes::text AS "dataByteLimit", 10000000 AS "dataInodeLimit"
          FROM minecraft_servers s LEFT JOIN LATERAL (
            SELECT players_online, cpu_percent, memory_used_bytes, network_rx_bytes_per_second, network_tx_bytes_per_second FROM minecraft_metrics
            WHERE server_id = s.id AND sampled_at > now() - interval '2 minutes' ORDER BY sampled_at DESC LIMIT 1
          ) m ON true LEFT JOIN LATERAL (
            SELECT tps_1m, tps_5m, tps_15m, mspt_mean, mspt_min, mspt_median, mspt_p95, mspt_max FROM minecraft_metrics
            WHERE server_id = s.id AND tick_sampled_at > now() - interval '2 minutes' ORDER BY tick_sampled_at DESC LIMIT 1
          ) t ON true LEFT JOIN LATERAL (
            SELECT used_bytes::text AS used_bytes, inode_count::text AS inode_count, sampled_at FROM minecraft_data_usage_samples
            WHERE server_id = s.id AND sampled_at > now() - interval '2 minutes' ORDER BY sampled_at DESC LIMIT 1
          ) d ON true WHERE s.organization_id = ${org} AND s.deleted_at IS NULL`,
        sql<{ id: string; engine: string; status: string; lag_bytes: string | null; auto_failover_enabled: boolean; auto_failover_state: string; primary_server_id: string; replica_server_id: string }[]>`
          SELECT r.id, p.engine, r.status, r.lag_bytes::text, r.auto_failover_enabled, r.auto_failover_state, r.primary_server_id, r.replica_server_id
          FROM database_server_replications r
          JOIN database_servers p ON p.id = r.primary_server_id
          WHERE EXISTS (
            SELECT 1 FROM managed_databases d
            WHERE d.organization_id = ${org} AND d.deleted_at IS NULL
              AND d.server_id IN (r.primary_server_id, r.replica_server_id)
          )`,
        sql<{ id: string; state: string; cpu: number | null; memory: string | null; memoryTotal: string | null; disk: string | null; diskTotal: string | null; cpuCores: number | null; rx: string | null; tx: string | null; load: number | null; tcpEstablished: number | null; tcpSynReceived: number | null; connectionTelemetryAvailable: boolean; wireguardConfigured: boolean; wireguardRoutingConfigured: boolean; wireguardHandshakeTelemetryAvailable: boolean; wireguardPeerCount: number; wireguardPeersHandshakenRecently: number; wireguardLatestHandshakeUnixSeconds: string }[]>`
          WITH used_nodes AS (
            SELECT node_id FROM services WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
            UNION SELECT node_id FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
            UNION SELECT node_id FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
          ), latest AS (
            SELECT DISTINCT ON (m.node_id) m.node_id, m.cpu_percent, m.memory_used_bytes, m.disk_free_bytes, m.net_rx_bytes, m.net_tx_bytes, m.load1,
                   m.tcp_established_connections, m.tcp_syn_received_connections, m.connection_telemetry_available
            FROM node_metrics m JOIN used_nodes u ON u.node_id = m.node_id
            WHERE m.sampled_at > now() - interval '2 minutes' ORDER BY m.node_id, m.sampled_at DESC
          )
          SELECT n.id, n.connection_state AS state, l.cpu_percent AS cpu, l.memory_used_bytes AS memory, l.disk_free_bytes AS disk,
                 l.net_rx_bytes AS rx, l.net_tx_bytes AS tx, l.load1 AS load,
                 l.tcp_established_connections AS "tcpEstablished", l.tcp_syn_received_connections AS "tcpSynReceived",
                 coalesce(l.connection_telemetry_available, false) AS "connectionTelemetryAvailable",
                 nullif(n.facts->>'memoryTotalBytes', '')::bigint::text AS "memoryTotal",
                 nullif(n.facts->>'diskTotalBytes', '')::bigint::text AS "diskTotal",
                 nullif(n.facts->>'cpuCores', '')::int AS "cpuCores",
                 coalesce((n.facts->>'wireguardConfigured')::boolean, false) AS "wireguardConfigured",
                 coalesce((n.facts->>'wireguardRoutingConfigured')::boolean, false) AS "wireguardRoutingConfigured",
                 coalesce(nullif(n.facts->>'wireguardPeerCount', '')::int, 0) AS "wireguardPeerCount",
                 coalesce(nullif(n.facts->>'wireguardPeersHandshakenRecently', '')::int, 0) AS "wireguardPeersHandshakenRecently",
                 coalesce(nullif(n.facts->>'wireguardLatestHandshakeUnixSeconds', '')::bigint, 0)::text AS "wireguardLatestHandshakeUnixSeconds",
                 coalesce((n.facts->>'wireguardHandshakeTelemetryAvailable')::boolean, false) AS "wireguardHandshakeTelemetryAvailable"
          FROM nodes n JOIN used_nodes u ON u.node_id = n.id LEFT JOIN latest l ON l.node_id = n.id WHERE n.removed_at IS NULL`,
        sql<{ severity: string; status: string; target_type: string; target_id: string; organization_id: string | null }[]>`
          SELECT severity, status, target_type, target_id, organization_id FROM alerts WHERE organization_id = ${org} OR organization_id IS NULL`,
      ]);

      const serviceUsage = serviceUsageRows.filter((row) => metricServiceIds.has(row.id));
      const scheduledDataUsage = scheduledDataUsageRows.filter((row) => metricServiceIds.has(row.service_id));
      const game = gameRows.filter((row) => metricMinecraftIds.has(row.id));
      const databases = new Map<string, number>();
      for (const row of visibleDatabaseRows) databases.set(`${row.engine}\0${row.state}`, (databases.get(`${row.engine}\0${row.state}`) ?? 0) + 1);
      const databaseMetrics = [...databases].map(([key, count]) => { const [engine, state] = key.split("\0"); return { engine: engine!, state: state!, count }; });
      const replications = replicationRows.filter((row) => metricDatabaseServerIds.has(row.primary_server_id) || metricDatabaseServerIds.has(row.replica_server_id));
      const nodes = nodeRows.filter((row) => visibleMetricNodeIds.has(row.id));
      const visibleAlertRows = alertRows.filter((row) => row.organization_id === null
        ? subject.platformRole !== "none"
        : row.target_type === "service" ? visibleServiceIds.has(row.target_id)
          : row.target_type === "minecraft_server" ? visibleMinecraftIds.has(row.target_id)
            : row.target_type === "database" ? visibleDatabaseIds.has(row.target_id)
              : canSeeTarget(subject, row.target_type));
      const alertCounts = new Map<string, number>();
      for (const row of visibleAlertRows) alertCounts.set(`${row.severity}\0${row.status}`, (alertCounts.get(`${row.severity}\0${row.status}`) ?? 0) + 1);
      const alerts = [...alertCounts].map(([key, count]) => { const [severity, status] = key.split("\0"); return { severity: severity!, status: status!, count }; });
      const workloads = new Map<string, number>();
      for (const row of visibleServiceRows) workloads.set(`${row.kind}\0${row.state}`, (workloads.get(`${row.kind}\0${row.state}`) ?? 0) + 1);
      const workloadMetrics = [...workloads].map(([key, count]) => { const [kind, state] = key.split("\0"); return { kind: kind!, state: state!, count }; });

      const out = [
        promFamily("arcten_workloads", "Arcten workloads grouped by type and observed state.", "gauge", workloadMetrics.map((r) => promSample("arcten_workloads", { kind: r.kind, state: r.state }, r.count))),
        promFamily("arcten_service_cpu_percent", "CPU usage of one host core for the active service revision.", "gauge", serviceUsage.map((r) => promSample("arcten_service_cpu_percent", { service_id: r.id }, r.cpu))),
        promFamily("arcten_service_memory_used_bytes", "Memory used by the active service revision.", "gauge", serviceUsage.map((r) => promSample("arcten_service_memory_used_bytes", { service_id: r.id }, r.memory))),
        promFamily("arcten_service_network_receive_bytes_per_second", "Recent container receive rate for the active web, static-site, or worker revision; omitted when agent counter telemetry is unavailable.", "gauge", serviceUsage.filter((r) => r.networkRxBytesPerSecond != null).map((r) => promSample("arcten_service_network_receive_bytes_per_second", { service_id: r.id }, r.networkRxBytesPerSecond!))),
        promFamily("arcten_service_network_transmit_bytes_per_second", "Recent container transmit rate for the active web, static-site, or worker revision; omitted when agent counter telemetry is unavailable.", "gauge", serviceUsage.filter((r) => r.networkTxBytesPerSecond != null).map((r) => promSample("arcten_service_network_transmit_bytes_per_second", { service_id: r.id }, r.networkTxBytesPerSecond!))),
        promFamily("arcten_service_cpu_limit_utilization_ratio", "CPU usage divided by the configured service CPU limit; 1.0 means the limit is reached.", "gauge", serviceUsage.map((r) => promSample("arcten_service_cpu_limit_utilization_ratio", { service_id: r.id }, r.cpu / (r.cpuLimit / 10)))),
        promFamily("arcten_service_memory_limit_utilization_ratio", "Memory usage divided by the configured service memory limit; 1.0 means the limit is reached.", "gauge", serviceUsage.map((r) => promSample("arcten_service_memory_limit_utilization_ratio", { service_id: r.id }, Number(r.memory) / Number(r.memoryLimit)))),
        promFamily("arcten_service_health_check_ok", "Latest private HTTP health check for supported web services; 1 means healthy and 0 means failing.", "gauge", serviceUsage.filter((r) => r.healthCheckOk != null).map((r) => promSample("arcten_service_health_check_ok", { service_id: r.id }, r.healthCheckOk ? 1 : 0))),
        promFamily("arcten_scheduled_workload_data_allocated_bytes", "Allocated persistent data bytes from the latest on-demand scheduled-workload usage sample.", "gauge", scheduledDataUsage.map((r) => promSample("arcten_scheduled_workload_data_allocated_bytes", { service_id: r.service_id, schedule_id: r.schedule_id }, r.allocated_bytes))),
        promFamily("arcten_scheduled_workload_data_inode_count", "Persistent data inode count from the latest on-demand scheduled-workload usage sample.", "gauge", scheduledDataUsage.map((r) => promSample("arcten_scheduled_workload_data_inode_count", { service_id: r.service_id, schedule_id: r.schedule_id }, r.inode_count))),
        promFamily("arcten_scheduled_workload_data_sample_timestamp_seconds", "Unix timestamp of the latest on-demand scheduled-workload persistent data usage sample.", "gauge", scheduledDataUsage.map((r) => promSample("arcten_scheduled_workload_data_sample_timestamp_seconds", { service_id: r.service_id, schedule_id: r.schedule_id }, r.sampled_at_unix))),
        promFamily("arcten_databases", "Managed logical databases grouped by engine and observed state.", "gauge", databaseMetrics.map((r) => promSample("arcten_databases", { engine: r.engine, state: r.state }, r.count))),
        promFamily("arcten_database_network_receive_bytes_per_second", "Recent Docker-container receive rate for a dedicated database instance; shared database pools are excluded because they cannot be attributed to one logical database.", "gauge", databaseNetworkRows.filter((r) => r.receiveRate != null).map((r) => promSample("arcten_database_network_receive_bytes_per_second", { database_id: r.id, engine: r.engine }, r.receiveRate!))),
        promFamily("arcten_database_network_transmit_bytes_per_second", "Recent Docker-container transmit rate for a dedicated database instance; shared database pools are excluded because they cannot be attributed to one logical database.", "gauge", databaseNetworkRows.filter((r) => r.transmitRate != null).map((r) => promSample("arcten_database_network_transmit_bytes_per_second", { database_id: r.id, engine: r.engine }, r.transmitRate!))),
        promFamily("arcten_database_replication_status", "Database server replication state; the active state has value 1.", "gauge", replications.map((r) => promSample("arcten_database_replication_status", { replication_id: r.id, engine: r.engine, status: r.status }, 1))),
        promFamily("arcten_database_replication_lag_bytes", "Bytes of replication lag reported by the primary, when available.", "gauge", replications.filter((r) => r.lag_bytes != null).map((r) => promSample("arcten_database_replication_lag_bytes", { replication_id: r.id, engine: r.engine }, r.lag_bytes!))),
        promFamily("arcten_database_auto_failover_enabled", "Whether automatic database standby promotion is armed.", "gauge", replications.map((r) => promSample("arcten_database_auto_failover_enabled", { replication_id: r.id, engine: r.engine }, r.auto_failover_enabled ? 1 : 0))),
        promFamily("arcten_database_auto_failover_state", "Automatic database failover state; the active state has value 1.", "gauge", replications.map((r) => promSample("arcten_database_auto_failover_state", { replication_id: r.id, state: r.auto_failover_state }, 1))),
        promFamily("arcten_minecraft_servers_up", "Whether a Minecraft server is reported running.", "gauge", game.map((r) => promSample("arcten_minecraft_servers_up", { server_id: r.id, edition: r.edition }, r.state === "running" ? 1 : 0))),
        promFamily("arcten_minecraft_players_online", "Players reported online on a Minecraft server.", "gauge", game.filter((r) => r.players != null).map((r) => promSample("arcten_minecraft_players_online", { server_id: r.id, edition: r.edition }, r.players!))),
        promFamily("arcten_minecraft_tps_1m", "One-minute ticks per second reported by Paper, Purpur, or a Spark-enabled Java server.", "gauge", game.filter((r) => r.tps != null).map((r) => promSample("arcten_minecraft_tps_1m", { server_id: r.id }, r.tps!))),
        promFamily("arcten_minecraft_tps_5m", "Five-minute ticks per second reported by Spark.", "gauge", game.filter((r) => r.tps5m != null).map((r) => promSample("arcten_minecraft_tps_5m", { server_id: r.id }, r.tps5m!))),
        promFamily("arcten_minecraft_tps_15m", "Fifteen-minute ticks per second reported by Spark.", "gauge", game.filter((r) => r.tps15m != null).map((r) => promSample("arcten_minecraft_tps_15m", { server_id: r.id }, r.tps15m!))),
        promFamily("arcten_minecraft_mspt_mean", "Mean milliseconds per tick reported by the server's /mspt command; may be unavailable on Spark-only server software.", "gauge", game.filter((r) => r.mspt != null).map((r) => promSample("arcten_minecraft_mspt_mean", { server_id: r.id }, r.mspt!))),
        promFamily("arcten_minecraft_mspt_min", "One-minute minimum milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptMin != null).map((r) => promSample("arcten_minecraft_mspt_min", { server_id: r.id }, r.msptMin!))),
        promFamily("arcten_minecraft_mspt_median", "One-minute median milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptMedian != null).map((r) => promSample("arcten_minecraft_mspt_median", { server_id: r.id }, r.msptMedian!))),
        promFamily("arcten_minecraft_mspt_p95", "One-minute 95th percentile milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptP95 != null).map((r) => promSample("arcten_minecraft_mspt_p95", { server_id: r.id }, r.msptP95!))),
        promFamily("arcten_minecraft_mspt_max", "One-minute maximum milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptMax != null).map((r) => promSample("arcten_minecraft_mspt_max", { server_id: r.id }, r.msptMax!))),
        promFamily("arcten_minecraft_network_receive_bytes_per_second", "Recent Docker container receive rate for a Minecraft server; omitted when counter telemetry is unavailable.", "gauge", game.filter((r) => r.networkRxBytesPerSecond != null).map((r) => promSample("arcten_minecraft_network_receive_bytes_per_second", { server_id: r.id, edition: r.edition }, r.networkRxBytesPerSecond!))),
        promFamily("arcten_minecraft_network_transmit_bytes_per_second", "Recent Docker container transmit rate for a Minecraft server; omitted when counter telemetry is unavailable.", "gauge", game.filter((r) => r.networkTxBytesPerSecond != null).map((r) => promSample("arcten_minecraft_network_transmit_bytes_per_second", { server_id: r.id, edition: r.edition }, r.networkTxBytesPerSecond!))),
        promFamily("arcten_minecraft_data_used_bytes", "Latest sampled persistent Minecraft data bytes; omitted when quota telemetry is unavailable or stale.", "gauge", game.filter((r) => r.dataUsedBytes != null).map((r) => promSample("arcten_minecraft_data_used_bytes", { server_id: r.id, edition: r.edition }, r.dataUsedBytes!))),
        promFamily("arcten_minecraft_data_inode_count", "Latest sampled persistent Minecraft data inode count; omitted when quota telemetry is unavailable or stale.", "gauge", game.filter((r) => r.dataInodeCount != null).map((r) => promSample("arcten_minecraft_data_inode_count", { server_id: r.id, edition: r.edition }, r.dataInodeCount!))),
        promFamily("arcten_minecraft_data_byte_limit", "Persistent Minecraft data byte quota.", "gauge", game.map((r) => promSample("arcten_minecraft_data_byte_limit", { server_id: r.id, edition: r.edition }, r.dataByteLimit))),
        promFamily("arcten_minecraft_data_inode_limit", "Persistent Minecraft data inode quota.", "gauge", game.map((r) => promSample("arcten_minecraft_data_inode_limit", { server_id: r.id, edition: r.edition }, r.dataInodeLimit))),
        promFamily("arcten_minecraft_data_sample_timestamp_seconds", "Unix timestamp of the latest sampled persistent Minecraft data usage.", "gauge", game.filter((r) => r.dataSampledAtUnix != null).map((r) => promSample("arcten_minecraft_data_sample_timestamp_seconds", { server_id: r.id, edition: r.edition }, r.dataSampledAtUnix!))),
        promFamily("arcten_minecraft_cpu_percent", "CPU percentage reported for a Minecraft server.", "gauge", game.filter((r) => r.cpu != null).map((r) => promSample("arcten_minecraft_cpu_percent", { server_id: r.id }, r.cpu!))),
        promFamily("arcten_minecraft_memory_used_bytes", "Memory used by a Minecraft server.", "gauge", game.filter((r) => r.memory != null).map((r) => promSample("arcten_minecraft_memory_used_bytes", { server_id: r.id }, r.memory!))),
        promFamily("arcten_node_cpu_percent", "Most recently sampled node CPU utilization percentage.", "gauge", nodes.filter((r) => r.cpu != null).map((r) => promSample("arcten_node_cpu_percent", { node_id: r.id }, r.cpu!))),
        promFamily("arcten_node_memory_used_bytes", "Most recently sampled node memory usage.", "gauge", nodes.filter((r) => r.memory != null).map((r) => promSample("arcten_node_memory_used_bytes", { node_id: r.id }, r.memory!))),
        promFamily("arcten_node_memory_total_bytes", "Total host memory reported for a node hosting an organisation workload.", "gauge", nodes.filter((r) => r.memoryTotal != null).map((r) => promSample("arcten_node_memory_total_bytes", { node_id: r.id }, r.memoryTotal!))),
        promFamily("arcten_node_memory_utilization_ratio", "Most recently sampled node memory usage divided by reported host memory total.", "gauge", nodes.filter((r) => r.memory != null && r.memoryTotal != null && Number(r.memoryTotal) > 0).map((r) => promSample("arcten_node_memory_utilization_ratio", { node_id: r.id }, Number(r.memory) / Number(r.memoryTotal!)))),
        promFamily("arcten_node_disk_free_bytes", "Most recently sampled free disk space on a node.", "gauge", nodes.filter((r) => r.disk != null).map((r) => promSample("arcten_node_disk_free_bytes", { node_id: r.id }, r.disk!))),
        promFamily("arcten_node_disk_total_bytes", "Total disk capacity at the agent's configured disk path on a node hosting an organisation workload.", "gauge", nodes.filter((r) => r.diskTotal != null).map((r) => promSample("arcten_node_disk_total_bytes", { node_id: r.id }, r.diskTotal!))),
        promFamily("arcten_node_disk_utilization_ratio", "Disk space used at the agent's configured disk path divided by its reported total capacity.", "gauge", nodes.filter((r) => r.disk != null && r.diskTotal != null && Number(r.diskTotal) > 0).map((r) => promSample("arcten_node_disk_utilization_ratio", { node_id: r.id }, (Number(r.diskTotal!) - Number(r.disk!)) / Number(r.diskTotal!)))),
        promFamily("arcten_node_cpu_cores", "Logical CPU cores reported by a node hosting an organisation workload.", "gauge", nodes.filter((r) => r.cpuCores != null).map((r) => promSample("arcten_node_cpu_cores", { node_id: r.id }, r.cpuCores!))),
        promFamily("arcten_node_network_receive_bytes_total", "Node network bytes received since the host counters started.", "counter", nodes.filter((r) => r.rx != null).map((r) => promSample("arcten_node_network_receive_bytes_total", { node_id: r.id }, r.rx!))),
        promFamily("arcten_node_network_transmit_bytes_total", "Node network bytes transmitted since the host counters started.", "counter", nodes.filter((r) => r.tx != null).map((r) => promSample("arcten_node_network_transmit_bytes_total", { node_id: r.id }, r.tx!))),
        promFamily("arcten_node_tcp_established_connections", "Most recently observed host-wide established TCP socket count.", "gauge", nodes.filter((r) => r.connectionTelemetryAvailable && r.tcpEstablished != null).map((r) => promSample("arcten_node_tcp_established_connections", { node_id: r.id }, r.tcpEstablished!))),
        promFamily("arcten_node_tcp_syn_received_connections", "Most recently observed host-wide half-open TCP socket count; an indicator, not attack attribution.", "gauge", nodes.filter((r) => r.connectionTelemetryAvailable && r.tcpSynReceived != null).map((r) => promSample("arcten_node_tcp_syn_received_connections", { node_id: r.id }, r.tcpSynReceived!))),
        promFamily("arcten_node_load1", "Most recently sampled one-minute node load average.", "gauge", nodes.filter((r) => r.load != null).map((r) => promSample("arcten_node_load1", { node_id: r.id }, r.load!))),
        promFamily("arcten_node_up", "Whether a node hosting an organisation workload is connected.", "gauge", nodes.map((r) => promSample("arcten_node_up", { node_id: r.id }, r.state === "connected" ? 1 : 0))),
        promFamily("arcten_node_wireguard_configured", "Whether the Arcten WireGuard interface is configured on a node hosting an organisation workload.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_configured", { node_id: r.id }, r.wireguardConfigured ? 1 : 0))),
        promFamily("arcten_node_wireguard_routing_configured", "Whether WireGuard workload routing is configured on a node hosting an organisation workload.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_routing_configured", { node_id: r.id }, r.wireguardRoutingConfigured ? 1 : 0))),
        promFamily("arcten_node_wireguard_peer_count", "Configured WireGuard peers for an Arcten node hosting an organisation workload.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_peer_count", { node_id: r.id }, r.wireguardPeerCount))),
        promFamily("arcten_node_wireguard_handshake_telemetry_available", "Whether the node could read its current WireGuard peer handshake telemetry.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_handshake_telemetry_available", { node_id: r.id }, r.wireguardHandshakeTelemetryAvailable ? 1 : 0))),
        promFamily("arcten_node_wireguard_peers_handshaken_recently", "Configured WireGuard peers with a successful handshake in the last 180 seconds.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_peers_handshaken_recently", { node_id: r.id }, r.wireguardPeersHandshakenRecently))),
        promFamily("arcten_node_wireguard_latest_handshake_unixtime", "Unix timestamp of the most recent WireGuard peer handshake; zero means no handshake has been observed.", "gauge", nodes.map((r) => promSample("arcten_node_wireguard_latest_handshake_unixtime", { node_id: r.id }, r.wireguardLatestHandshakeUnixSeconds))),
        promFamily("arcten_alerts", "Arcten alerts grouped by severity and status.", "gauge", alerts.map((r) => promSample("arcten_alerts", { severity: r.severity, status: r.status }, r.count))),
      ];
      return reply.type("text/plain; version=0.0.4; charset=utf-8").send(`${out.join("\n")}\n`);
    },
  );

  app.get(
    "/organizations/:orgId/alerts",
    {
      schema: {
        tags: ["Monitoring"],
        summary: "Alerts for this organisation (plus platform-wide node alerts)",
        params: OrgParams,
        querystring: z.object({ status: z.enum(["active", "resolved", "all"]).default("active") }),
        response: { 200: z.object({ items: z.array(Alert) }), 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subject = await orgSubject(sql, auth, req.params.orgId);
      demand(subject, "project.read");
      const { status } = req.query;
      const [serviceRows, minecraftRows, databaseRows] = await Promise.all([
        sql<{ id: string }[]>`SELECT id FROM services WHERE organization_id = ${req.params.orgId} AND deleted_at IS NULL`,
        sql<{ id: string }[]>`SELECT id FROM minecraft_servers WHERE organization_id = ${req.params.orgId} AND deleted_at IS NULL`,
        sql<{ id: string; project_id: string }[]>`SELECT id, project_id FROM managed_databases WHERE organization_id = ${req.params.orgId} AND deleted_at IS NULL`,
      ]);
      const [visibleServices, visibleMinecraft, visibleDatabases] = await Promise.all([
        Promise.all(serviceRows.map(async (row) => await canReadResource(auth, req.params.orgId, subject, { type: "service", id: row.id }) ? row.id : null)),
        Promise.all(minecraftRows.map(async (row) => await canReadResource(auth, req.params.orgId, subject, { type: "minecraft_server", id: row.id }) ? row.id : null)),
        Promise.all(databaseRows.map(async (row) => await canReadResource(auth, req.params.orgId, subject, { type: "project", id: row.project_id }) ? row.id : null)),
      ]);
      const visibleServiceIds = visibleServices.filter((id): id is string => id !== null);
      const visibleMinecraftIds = visibleMinecraft.filter((id): id is string => id !== null);
      const visibleDatabaseIds = visibleDatabases.filter((id): id is string => id !== null);
      const rows = await sql<
        { id: string; kind: string; category: string; severity: "info" | "warning" | "critical"; status: "active" | "acknowledged" | "resolved"; target_type: string; target_id: string; target_label: string; message: string; organization_id: string | null; first_seen_at: Date; last_seen_at: Date; acknowledged_at: Date | null }[]
      >`SELECT id, kind, category, severity, status, target_type, target_id, target_label, message, organization_id, first_seen_at, last_seen_at, acknowledged_at
        FROM alerts
        WHERE ((organization_id = ${req.params.orgId} AND (
                 (target_type = 'service' AND target_id = ANY(${visibleServiceIds})) OR
                 (target_type = 'minecraft_server' AND target_id = ANY(${visibleMinecraftIds})) OR
                 (target_type = 'database' AND target_id = ANY(${visibleDatabaseIds})) OR
                 target_type = ANY(${[...PROVIDER_TARGETS, "uptime_monitor", "node"].filter((type) => canSeeTarget(subject, type))})))
               OR (organization_id IS NULL AND ${subject.platformRole !== "none"}))
          ${status === "all" ? sql`` : status === "resolved" ? sql`AND status = 'resolved'` : sql`AND status <> 'resolved'`}
        ORDER BY (severity = 'critical') DESC, last_seen_at DESC, id DESC LIMIT 200`;
      return {
        items: rows.map((r) => ({
          id: r.id, kind: r.kind, category: r.category, severity: r.severity, status: r.status, targetType: r.target_type, targetId: r.target_id,
          targetLabel: r.target_label, message: r.message, platformWide: r.organization_id === null,
          firstSeenAt: isoReq(r.first_seen_at), lastSeenAt: isoReq(r.last_seen_at), acknowledgedAt: r.acknowledged_at ? isoReq(r.acknowledged_at) : null,
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/alerts/:alertId/:action",
    {
      schema: {
        tags: ["Monitoring"],
        summary: "Acknowledge or resolve an alert",
        params: z.object({ orgId: Id, alertId: Id, action: z.enum(["acknowledge", "resolve"]) }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "service.operate");
      const [alert] = await sql<{ target_type: string; target_id: string; organization_id: string | null }[]>`
        SELECT target_type, target_id, organization_id FROM alerts WHERE id = ${req.params.alertId}
          AND (organization_id = ${req.params.orgId} OR (organization_id IS NULL AND ${s.platformRole !== "none"}))`;
      if (!alert || !(await canReadAlert(auth, req.params.orgId, s, alert))) throw notFound("Alert");
      // Node (platform-wide) alerts can only be actioned by platform admins.
      const scope = s.platformRole !== "none" ? sql`(organization_id = ${req.params.orgId} OR organization_id IS NULL)` : sql`organization_id = ${req.params.orgId}`;
      const set = req.params.action === "acknowledge"
        ? sql`status = 'acknowledged', acknowledged_at = now(), acknowledged_by = ${auth.userId}`
        : sql`status = 'resolved', resolved_at = now()`;
      const res = await sql`UPDATE alerts SET ${set} WHERE id = ${req.params.alertId} AND ${scope} AND status <> 'resolved' RETURNING id`;
      if (!res.length) throw notFound("Alert");
      await audit(sql, req, { organizationId: req.params.orgId, action: `alert.${req.params.action}`, targetType: "alert", targetId: req.params.alertId, outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Alert rules ───────────────────────────────────────────────────────────

  const SEVERITIES = ["info", "warning", "critical"] as const;

  const AlertRuleSchema = z.object({
    id: Id, name: z.string(), enabled: z.boolean(),
    conditionType: z.enum(RULE_CONDITIONS), targetType: z.enum(RULE_TARGETS), targetId: z.string().nullable(),
    threshold: z.record(z.string(), z.unknown()), severity: z.enum(SEVERITIES),
    cooldownMinutes: z.number().int(), notifyChannels: z.array(z.string()),
    lastTriggeredAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
  });

  const Threshold = z.object({
    /** For CPU and memory the percentage of the limit, for error logs how many in five minutes, for Minecraft the TPS it must stay above. */
    value: z.number().optional(),
  });
  const invalidRule = (message: string) => new ApiError(400, "invalid_alert_rule", message);

  /** Turns down rules that could never raise an alert, or would tell people about nodes they can't see. */
  async function checkRule(s: Awaited<ReturnType<typeof orgSubject>>, orgId: string, rule: { conditionType: RuleCondition; targetType: RuleTarget; targetId: string | null; threshold: Record<string, unknown>; notifyChannels: string[] }) {
    const { conditionType: condition, targetType: target, targetId: id } = rule;
    if (!CONDITION_TARGETS[condition].includes(target)) throw invalidRule(`The condition ${condition} can't be about ${target}. Choose one of: ${CONDITION_TARGETS[condition].join(", ")}.`);
    if (ruleNeedsNodes(condition, target) && s.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can make alert rules about nodes.");
    if (target === "all" && id) throw invalidRule("A rule for everything can't also name one resource.");
    const limit = CONDITION_LIMITS[condition], value = rule.threshold.value;
    if (limit && value !== undefined && (typeof value !== "number" || value < limit.min || value > limit.max)) throw invalidRule(`The limit for ${condition} must be between ${limit.min} and ${limit.max}.`);
    if (id) {
      const found = target === "node" ? await sql`SELECT 1 FROM nodes WHERE id = ${id} AND removed_at IS NULL`
        : target === "service" ? await sql`SELECT 1 FROM services WHERE id = ${id} AND organization_id = ${orgId} AND deleted_at IS NULL`
        : target === "database" ? await sql`SELECT 1 FROM managed_databases WHERE id = ${id} AND organization_id = ${orgId} AND deleted_at IS NULL`
        : await sql`SELECT 1 FROM minecraft_servers WHERE id = ${id} AND organization_id = ${orgId} AND deleted_at IS NULL
                    UNION ALL SELECT 1 FROM external_server_bindings WHERE id = ${id} AND organization_id = ${orgId}`;
      if (!found.length) throw invalidRule("What this rule is about wasn't found in this organisation.");
    }
    const channels = [...new Set(rule.notifyChannels)];
    if (channels.length) {
      const known = await sql`SELECT id FROM alert_webhooks WHERE id = ANY(${channels}) AND (organization_id IS NULL OR organization_id = ${orgId})`;
      if (known.length !== channels.length) throw invalidRule("A chosen notification channel doesn't exist, or is for another organisation.");
    }
  }

  app.get(
    "/organizations/:orgId/alert-rules",
    {
      schema: {
        tags: ["Monitoring"], summary: "List alert rules for the organisation",
        params: OrgParams,
        response: { 200: z.object({ items: z.array(AlertRuleSchema) }), 403: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.read");
      type Row = { id: string; name: string; enabled: boolean; condition_type: string; target_type: string; target_id: string | null; threshold: Record<string, unknown>; severity: string; cooldown_minutes: number; notify_channels: string[]; last_triggered_at: Date | null; created_at: Date; updated_at: Date };
      const rows = await sql<Row[]>`SELECT * FROM alert_rules WHERE organization_id = ${req.params.orgId} ORDER BY created_at DESC`;
      return {
        items: rows.map((r) => ({
          id: r.id, name: r.name, enabled: r.enabled,
          conditionType: r.condition_type as "service_down", targetType: r.target_type as "all",
          targetId: r.target_id, threshold: r.threshold, severity: r.severity as "warning",
          cooldownMinutes: r.cooldown_minutes, notifyChannels: r.notify_channels,
          lastTriggeredAt: r.last_triggered_at ? isoReq(r.last_triggered_at) : null,
          createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/alert-rules",
    {
      schema: {
        tags: ["Monitoring"], summary: "Create an alert rule",
        params: OrgParams,
        body: z.object({
          name: z.string().trim().min(1).max(120),
          conditionType: z.enum(RULE_CONDITIONS),
          targetType: z.enum(RULE_TARGETS),
          /** Without one, the rule is about all of them. */
          targetId: Id.nullish(),
          threshold: Threshold.default({}),
          severity: z.enum(SEVERITIES).default("warning"),
          cooldownMinutes: z.number().int().min(1).max(1440).default(15),
          notifyChannels: z.array(Id).max(10).default([]),
        }),
        response: { 201: AlertRuleSchema, 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "service.operate");
      const id = newId();
      const b = req.body;
      await checkRule(s, req.params.orgId, { ...b, targetId: b.targetId ?? null });
      const [row] = await sql<{ created_at: Date; updated_at: Date }[]>`
        INSERT INTO alert_rules (id, organization_id, name, condition_type, target_type, target_id, threshold, severity, cooldown_minutes, notify_channels, created_by)
        VALUES (${id}, ${req.params.orgId}, ${b.name}, ${b.conditionType}, ${b.targetType}, ${b.targetId ?? null}, ${sql.json(b.threshold as never)}, ${b.severity}, ${b.cooldownMinutes}, ${b.notifyChannels}, ${auth.userId})
        RETURNING created_at, updated_at`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "alert.rule.create", targetType: "alert_rule", targetId: id, outcome: "success", metadata: { name: b.name, conditionType: b.conditionType } });
      return reply.code(201).send({
        id, name: b.name, enabled: true, conditionType: b.conditionType, targetType: b.targetType,
        targetId: b.targetId ?? null, threshold: b.threshold, severity: b.severity,
        cooldownMinutes: b.cooldownMinutes, notifyChannels: b.notifyChannels,
        lastTriggeredAt: null, createdAt: isoReq(row!.created_at), updatedAt: isoReq(row!.updated_at),
      });
    },
  );

  app.patch(
    "/organizations/:orgId/alert-rules/:ruleId",
    {
      schema: {
        tags: ["Monitoring"], summary: "Update an alert rule",
        params: z.object({ orgId: Id, ruleId: Id }),
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          enabled: z.boolean().optional(),
          conditionType: z.enum(RULE_CONDITIONS).optional(),
          targetType: z.enum(RULE_TARGETS).optional(),
          targetId: Id.nullable().optional(),
          threshold: Threshold.optional(),
          severity: z.enum(SEVERITIES).optional(),
          cooldownMinutes: z.number().int().min(1).max(1440).optional(),
          notifyChannels: z.array(Id).max(10).optional(),
        }).refine((b) => Object.keys(b).length > 0),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "service.operate");
      const b = req.body;
      const [old] = await sql<{ condition_type: RuleCondition; target_type: RuleTarget; target_id: string | null; threshold: Record<string, unknown>; notify_channels: string[] }[]>`
        SELECT condition_type, target_type, target_id, threshold, notify_channels FROM alert_rules WHERE id = ${req.params.ruleId} AND organization_id = ${req.params.orgId}`;
      if (!old) throw notFound("Alert rule");
      const conditionType = b.conditionType ?? old.condition_type, targetType = b.targetType ?? old.target_type;
      // One resource of the old kind, or a limit for the old condition, means nothing for the new one.
      const targetId = b.targetId !== undefined ? b.targetId : targetType === old.target_type ? old.target_id : null;
      const threshold = b.threshold ?? (conditionType === old.condition_type ? old.threshold : {});
      // A rule from before these checks, or about something deleted since, can still be renamed and turned off.
      if (b.enabled || b.conditionType || b.targetType || b.targetId !== undefined || b.threshold || b.notifyChannels) await checkRule(s, req.params.orgId, { conditionType, targetType, targetId, threshold, notifyChannels: b.notifyChannels ?? [] });
      else if (ruleNeedsNodes(conditionType, targetType) && s.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can change alert rules about nodes.");
      const res = await sql`
        UPDATE alert_rules SET
          name = coalesce(${b.name ?? null}, name),
          enabled = coalesce(${b.enabled ?? null}, enabled),
          condition_type = ${conditionType},
          target_type = ${targetType},
          target_id = ${targetId},
          threshold = ${sql.json(threshold as never)},
          severity = coalesce(${b.severity ?? null}, severity),
          cooldown_minutes = coalesce(${b.cooldownMinutes ?? null}, cooldown_minutes),
          notify_channels = ${b.notifyChannels ? sql`${b.notifyChannels}` : sql`notify_channels`},
          -- Rules about nodes only work while the person behind them is a platform administrator.
          created_by = ${ruleNeedsNodes(conditionType, targetType) ? auth.userId : sql`created_by`},
          updated_at = now()
        WHERE id = ${req.params.ruleId} AND organization_id = ${req.params.orgId} RETURNING id`;
      if (!res.length) throw notFound("Alert rule");
      await audit(sql, req, { organizationId: req.params.orgId, action: "alert.rule.update", targetType: "alert_rule", targetId: req.params.ruleId, outcome: "success" });
      return noContent(reply);
    },
  );

  app.delete(
    "/organizations/:orgId/alert-rules/:ruleId",
    {
      schema: {
        tags: ["Monitoring"], summary: "Delete an alert rule",
        params: z.object({ orgId: Id, ruleId: Id }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "service.operate");
      const res = await sql`DELETE FROM alert_rules WHERE id = ${req.params.ruleId} AND organization_id = ${req.params.orgId} RETURNING id`;
      if (!res.length) throw notFound("Alert rule");
      await audit(sql, req, { organizationId: req.params.orgId, action: "alert.rule.delete", targetType: "alert_rule", targetId: req.params.ruleId, outcome: "success" });
      return noContent(reply);
    },
  );
};
