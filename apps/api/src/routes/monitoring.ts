import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, isoReq } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });

const AlertThresholds = z.object({
  minecraftTpsMin: z.number().min(1).max(20),
  minecraftMsptMeanMax: z.number().min(1).max(10000),
  minecraftMsptP95Max: z.number().min(1).max(10000),
  minecraftMinimumSamples: z.number().int().min(3).max(100),
});
const DEFAULT_ALERT_THRESHOLDS = { minecraftTpsMin: 18, minecraftMsptMeanMax: 50, minecraftMsptP95Max: 50, minecraftMinimumSamples: 20 };

const Count = z.object({ total: z.number(), unhealthy: z.number() });
const Alert = z.object({
  id: Id, kind: z.string(), severity: z.enum(["info", "warning", "critical"]), status: z.enum(["active", "acknowledged", "resolved"]),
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
  const { sql } = app.deps;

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
      minecraftMsptP95Max: Number(row.minecraft_mspt_p95_max), minecraftMinimumSamples: row.minecraft_minimum_samples } : DEFAULT_ALERT_THRESHOLDS;
  });

  app.put("/organizations/:orgId/monitoring/thresholds", {
    schema: { tags: ["Monitoring"], summary: "Set organisation Minecraft alert thresholds", params: OrgParams, body: AlertThresholds,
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
            nodes: z.object({ total: z.number(), online: z.number(), offline: z.number() }),
            alerts: z.object({ active: z.number(), critical: z.number() }),
          }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "project.read");
      const org = req.params.orgId;
      const [svc] = await sql<{ total: number; unhealthy: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE observed_state IN ('failed', 'unhealthy'))::int AS unhealthy
        FROM services WHERE organization_id = ${org} AND deleted_at IS NULL`;
      const [mc] = await sql<{ total: number; unhealthy: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE observed_state IN ('crashed', 'failed'))::int AS unhealthy
        FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL`;
      const [db] = await sql<{ total: number; unhealthy: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE observed_state = 'failed')::int AS unhealthy
        FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL`;
      const [nodes] = await sql<{ total: number; online: number; offline: number }[]>`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE connection_state = 'connected')::int AS online,
               count(*) FILTER (WHERE connection_state = 'disconnected')::int AS offline
        FROM nodes WHERE removed_at IS NULL`;
      const [al] = await sql<{ active: number; critical: number }[]>`
        SELECT count(*) FILTER (WHERE status <> 'resolved')::int AS active,
               count(*) FILTER (WHERE status <> 'resolved' AND severity = 'critical')::int AS critical
        FROM alerts WHERE organization_id = ${org} OR organization_id IS NULL`;
      return {
        services: svc!, minecraft: mc!, databases: db!,
        nodes: nodes!, alerts: al!,
      };
    },
  );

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
      demand(await orgSubject(sql, auth, req.params.orgId), "project.read");
      const org = req.params.orgId;
      const [workloads, serviceUsage, game, databases, nodes, alerts] = await Promise.all([
        sql<{ kind: string; state: string; count: number }[]>`
          SELECT kind, observed_state AS state, count(*)::int AS count FROM services
          WHERE organization_id = ${org} AND deleted_at IS NULL GROUP BY kind, observed_state`,
        sql<{ id: string; cpu: number; memory: string; cpuLimit: number; memoryLimit: string }[]>`
          SELECT s.id, m.cpu_percent AS cpu, m.memory_used_bytes::text AS memory, s.cpu_millis AS "cpuLimit", s.memory_bytes::text AS "memoryLimit"
          FROM services s JOIN service_revisions r ON r.id = s.current_revision_id
          JOIN LATERAL (
            SELECT cpu_percent, memory_used_bytes FROM service_metrics
            WHERE service_id = s.id AND revision = r.number AND sampled_at > now() - interval '2 minutes' ORDER BY sampled_at DESC LIMIT 1
          ) m ON true
          WHERE s.organization_id = ${org} AND s.deleted_at IS NULL AND s.kind IN ('web_application', 'background_worker')`,
        sql<{ id: string; edition: string; state: string; players: number | null; cpu: number | null; memory: string | null; tps: number | null; tps5m: number | null; tps15m: number | null; mspt: number | null; msptMedian: number | null; msptP95: number | null }[]>`
          SELECT s.id, s.edition, s.observed_state AS state, m.players_online AS players, m.cpu_percent AS cpu, m.memory_used_bytes AS memory, m.tps_1m AS tps, m.tps_5m AS "tps5m", m.tps_15m AS "tps15m", m.mspt_mean AS mspt, m.mspt_median AS "msptMedian", m.mspt_p95 AS "msptP95"
          FROM minecraft_servers s LEFT JOIN LATERAL (
            SELECT players_online, cpu_percent, memory_used_bytes, tps_1m, tps_5m, tps_15m, mspt_mean, mspt_median, mspt_p95 FROM minecraft_metrics WHERE server_id = s.id ORDER BY sampled_at DESC LIMIT 1
          ) m ON true WHERE s.organization_id = ${org} AND s.deleted_at IS NULL`,
        sql<{ engine: string; state: string; count: number }[]>`
          SELECT engine, observed_state AS state, count(*)::int AS count FROM managed_databases
          WHERE organization_id = ${org} AND deleted_at IS NULL GROUP BY engine, observed_state`,
        sql<{ id: string; state: string; cpu: number | null; memory: string | null; disk: string | null; rx: string | null; tx: string | null; load: number | null }[]>`
          WITH used_nodes AS (
            SELECT node_id FROM services WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
            UNION SELECT node_id FROM minecraft_servers WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
            UNION SELECT node_id FROM managed_databases WHERE organization_id = ${org} AND deleted_at IS NULL AND node_id IS NOT NULL
          ), latest AS (
            SELECT DISTINCT ON (m.node_id) m.node_id, m.cpu_percent, m.memory_used_bytes, m.disk_free_bytes, m.net_rx_bytes, m.net_tx_bytes, m.load1
            FROM node_metrics m JOIN used_nodes u ON u.node_id = m.node_id ORDER BY m.node_id, m.sampled_at DESC
          )
          SELECT n.id, n.connection_state AS state, l.cpu_percent AS cpu, l.memory_used_bytes AS memory, l.disk_free_bytes AS disk,
                 l.net_rx_bytes AS rx, l.net_tx_bytes AS tx, l.load1 AS load
          FROM nodes n JOIN used_nodes u ON u.node_id = n.id LEFT JOIN latest l ON l.node_id = n.id WHERE n.removed_at IS NULL`,
        sql<{ severity: string; status: string; count: number }[]>`
          SELECT severity, status, count(*)::int AS count FROM alerts
          WHERE (organization_id = ${org} OR organization_id IS NULL) GROUP BY severity, status`,
      ]);

      const out = [
        promFamily("arcten_workloads", "Arcten workloads grouped by type and observed state.", "gauge", workloads.map((r) => promSample("arcten_workloads", { kind: r.kind, state: r.state }, r.count))),
        promFamily("arcten_service_cpu_percent", "CPU usage of one host core for the active service revision.", "gauge", serviceUsage.map((r) => promSample("arcten_service_cpu_percent", { service_id: r.id }, r.cpu))),
        promFamily("arcten_service_memory_used_bytes", "Memory used by the active service revision.", "gauge", serviceUsage.map((r) => promSample("arcten_service_memory_used_bytes", { service_id: r.id }, r.memory))),
        promFamily("arcten_service_cpu_limit_utilization_ratio", "CPU usage divided by the configured service CPU limit; 1.0 means the limit is reached.", "gauge", serviceUsage.map((r) => promSample("arcten_service_cpu_limit_utilization_ratio", { service_id: r.id }, r.cpu / (r.cpuLimit / 10)))),
        promFamily("arcten_service_memory_limit_utilization_ratio", "Memory usage divided by the configured service memory limit; 1.0 means the limit is reached.", "gauge", serviceUsage.map((r) => promSample("arcten_service_memory_limit_utilization_ratio", { service_id: r.id }, Number(r.memory) / Number(r.memoryLimit)))),
        promFamily("arcten_databases", "Managed logical databases grouped by engine and observed state.", "gauge", databases.map((r) => promSample("arcten_databases", { engine: r.engine, state: r.state }, r.count))),
        promFamily("arcten_minecraft_servers_up", "Whether a Minecraft server is reported running.", "gauge", game.map((r) => promSample("arcten_minecraft_servers_up", { server_id: r.id, edition: r.edition }, r.state === "running" ? 1 : 0))),
        promFamily("arcten_minecraft_players_online", "Players reported online on a Minecraft server.", "gauge", game.filter((r) => r.players != null).map((r) => promSample("arcten_minecraft_players_online", { server_id: r.id, edition: r.edition }, r.players!))),
        promFamily("arcten_minecraft_tps_1m", "One-minute ticks per second reported by Paper, Purpur, or a Spark-enabled Java server.", "gauge", game.filter((r) => r.tps != null).map((r) => promSample("arcten_minecraft_tps_1m", { server_id: r.id }, r.tps!))),
        promFamily("arcten_minecraft_tps_5m", "Five-minute ticks per second reported by Spark.", "gauge", game.filter((r) => r.tps5m != null).map((r) => promSample("arcten_minecraft_tps_5m", { server_id: r.id }, r.tps5m!))),
        promFamily("arcten_minecraft_tps_15m", "Fifteen-minute ticks per second reported by Spark.", "gauge", game.filter((r) => r.tps15m != null).map((r) => promSample("arcten_minecraft_tps_15m", { server_id: r.id }, r.tps15m!))),
        promFamily("arcten_minecraft_mspt_mean", "Mean milliseconds per tick reported by Paper, Purpur, or a Spark-enabled Java server.", "gauge", game.filter((r) => r.mspt != null).map((r) => promSample("arcten_minecraft_mspt_mean", { server_id: r.id }, r.mspt!))),
        promFamily("arcten_minecraft_mspt_median", "One-minute median milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptMedian != null).map((r) => promSample("arcten_minecraft_mspt_median", { server_id: r.id }, r.msptMedian!))),
        promFamily("arcten_minecraft_mspt_p95", "One-minute 95th percentile milliseconds per tick reported by Spark.", "gauge", game.filter((r) => r.msptP95 != null).map((r) => promSample("arcten_minecraft_mspt_p95", { server_id: r.id }, r.msptP95!))),
        promFamily("arcten_minecraft_cpu_percent", "CPU percentage reported for a Minecraft server.", "gauge", game.filter((r) => r.cpu != null).map((r) => promSample("arcten_minecraft_cpu_percent", { server_id: r.id }, r.cpu!))),
        promFamily("arcten_minecraft_memory_used_bytes", "Memory used by a Minecraft server.", "gauge", game.filter((r) => r.memory != null).map((r) => promSample("arcten_minecraft_memory_used_bytes", { server_id: r.id }, r.memory!))),
        promFamily("arcten_node_cpu_percent", "Most recently sampled node CPU utilization percentage.", "gauge", nodes.filter((r) => r.cpu != null).map((r) => promSample("arcten_node_cpu_percent", { node_id: r.id }, r.cpu!))),
        promFamily("arcten_node_memory_used_bytes", "Most recently sampled node memory usage.", "gauge", nodes.filter((r) => r.memory != null).map((r) => promSample("arcten_node_memory_used_bytes", { node_id: r.id }, r.memory!))),
        promFamily("arcten_node_disk_free_bytes", "Most recently sampled free disk space on a node.", "gauge", nodes.filter((r) => r.disk != null).map((r) => promSample("arcten_node_disk_free_bytes", { node_id: r.id }, r.disk!))),
        promFamily("arcten_node_network_receive_bytes_total", "Node network bytes received since the host counters started.", "counter", nodes.filter((r) => r.rx != null).map((r) => promSample("arcten_node_network_receive_bytes_total", { node_id: r.id }, r.rx!))),
        promFamily("arcten_node_network_transmit_bytes_total", "Node network bytes transmitted since the host counters started.", "counter", nodes.filter((r) => r.tx != null).map((r) => promSample("arcten_node_network_transmit_bytes_total", { node_id: r.id }, r.tx!))),
        promFamily("arcten_node_load1", "Most recently sampled one-minute node load average.", "gauge", nodes.filter((r) => r.load != null).map((r) => promSample("arcten_node_load1", { node_id: r.id }, r.load!))),
        promFamily("arcten_node_up", "Whether a node hosting an organisation workload is connected.", "gauge", nodes.map((r) => promSample("arcten_node_up", { node_id: r.id }, r.state === "connected" ? 1 : 0))),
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
      demand(await orgSubject(sql, auth, req.params.orgId), "project.read");
      const { status } = req.query;
      const rows = await sql<
        { id: string; kind: string; severity: "info" | "warning" | "critical"; status: "active" | "acknowledged" | "resolved"; target_type: string; target_id: string; target_label: string; message: string; organization_id: string | null; first_seen_at: Date; last_seen_at: Date; acknowledged_at: Date | null }[]
      >`SELECT id, kind, severity, status, target_type, target_id, target_label, message, organization_id, first_seen_at, last_seen_at, acknowledged_at
        FROM alerts
        WHERE (organization_id = ${req.params.orgId} OR organization_id IS NULL)
          ${status === "all" ? sql`` : status === "resolved" ? sql`AND status = 'resolved'` : sql`AND status <> 'resolved'`}
        ORDER BY (severity = 'critical') DESC, last_seen_at DESC LIMIT 200`;
      return {
        items: rows.map((r) => ({
          id: r.id, kind: r.kind, severity: r.severity, status: r.status, targetType: r.target_type, targetId: r.target_id,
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
};
