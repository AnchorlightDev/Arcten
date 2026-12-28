import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { demand, ErrorBody, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, PageQuery, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const OrgParams = z.object({ orgId: Id });

const Monitor = z.object({
  id: Id, name: z.string(), url: z.string(), method: z.string(),
  intervalSeconds: z.number(), timeoutSeconds: z.number(), expectedStatus: z.number(),
  enabled: z.boolean(), lastCheckedAt: z.string().nullable(), lastStatus: z.string().nullable(),
  lastLatencyMs: z.number().nullable(), lastError: z.string().nullable(),
  consecutiveFailures: z.number(), createdAt: z.string(),
});

const Incident = z.object({
  id: Id, title: z.string(), status: z.string(), severity: z.string(),
  message: z.string(), startedAt: z.string(), resolvedAt: z.string().nullable(), createdAt: z.string(),
});

const UptimeCheck = z.object({
  id: z.number(), checkedAt: z.string(), status: z.string(),
  latencyMs: z.number().nullable(), statusCode: z.number().nullable(), error: z.string().nullable(),
});

export const uptimeRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  // ── Uptime monitors CRUD ─────────────────────────────────────────────────

  app.get("/organizations/:orgId/uptime-monitors", {
    schema: {
      tags: ["Uptime"], summary: "List uptime monitors",
      params: OrgParams,
      response: { 200: z.object({ items: z.array(Monitor) }), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    type Row = {
      id: string; name: string; url: string; method: string;
      interval_seconds: number; timeout_seconds: number; expected_status: number;
      enabled: boolean; last_checked_at: Date | null; last_status: string | null;
      last_latency_ms: number | null; last_error: string | null;
      consecutive_failures: number; created_at: Date;
    };
    const rows = await sql<Row[]>`SELECT * FROM uptime_monitors WHERE organization_id = ${req.params.orgId} ORDER BY created_at DESC`;
    return {
      items: rows.map((r) => ({
        id: r.id, name: r.name, url: r.url, method: r.method,
        intervalSeconds: r.interval_seconds, timeoutSeconds: r.timeout_seconds, expectedStatus: r.expected_status,
        enabled: r.enabled, lastCheckedAt: r.last_checked_at ? isoReq(r.last_checked_at) : null,
        lastStatus: r.last_status, lastLatencyMs: r.last_latency_ms, lastError: r.last_error,
        consecutiveFailures: r.consecutive_failures, createdAt: isoReq(r.created_at),
      })),
    };
  });

  app.post("/organizations/:orgId/uptime-monitors", {
    schema: {
      tags: ["Uptime"], summary: "Create an uptime monitor",
      params: OrgParams,
      body: z.object({
        name: z.string().min(1).max(100),
        url: z.string().url().max(2000),
        method: z.enum(["GET", "HEAD", "POST"]).default("GET"),
        intervalSeconds: z.number().int().min(15).max(3600).default(60),
        timeoutSeconds: z.number().int().min(1).max(60).default(10),
        expectedStatus: z.number().int().min(100).max(599).default(200),
        headers: z.record(z.string(), z.string()).optional(),
      }),
      response: { 201: Monitor, 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const id = newId();
    const { name, url, method, intervalSeconds, timeoutSeconds, expectedStatus, headers } = req.body;
    await sql`INSERT INTO uptime_monitors (id, organization_id, name, url, method, interval_seconds, timeout_seconds, expected_status, headers, created_by)
      VALUES (${id}, ${req.params.orgId}, ${name}, ${url}, ${method}, ${intervalSeconds}, ${timeoutSeconds}, ${expectedStatus}, ${JSON.stringify(headers ?? {})}, ${auth.userId})`;
    await audit(sql, req, { action: "uptime_monitor.create", targetType: "uptime_monitor", targetId: id, outcome: "success", metadata: { name, url } });
    return reply.code(201).send({
      id, name, url, method, intervalSeconds, timeoutSeconds, expectedStatus,
      enabled: true, lastCheckedAt: null, lastStatus: null, lastLatencyMs: null, lastError: null,
      consecutiveFailures: 0, createdAt: new Date().toISOString(),
    });
  });

  app.patch("/organizations/:orgId/uptime-monitors/:monitorId", {
    schema: {
      tags: ["Uptime"], summary: "Update an uptime monitor",
      params: OrgParams.extend({ monitorId: Id }),
      body: z.object({
        name: z.string().min(1).max(100).optional(),
        url: z.string().url().max(2000).optional(),
        method: z.enum(["GET", "HEAD", "POST"]).optional(),
        intervalSeconds: z.number().int().min(15).max(3600).optional(),
        timeoutSeconds: z.number().int().min(1).max(60).optional(),
        expectedStatus: z.number().int().min(100).max(599).optional(),
        enabled: z.boolean().optional(),
      }),
      response: { 200: z.object({ id: Id, name: z.string() }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const { name, url, method, intervalSeconds, timeoutSeconds, expectedStatus, enabled } = req.body;
    const [row] = await sql<{ id: string; name: string }[]>`
      UPDATE uptime_monitors SET
        name = coalesce(${name ?? null}, name),
        url = coalesce(${url ?? null}, url),
        method = coalesce(${method ?? null}, method),
        interval_seconds = coalesce(${intervalSeconds ?? null}, interval_seconds),
        timeout_seconds = coalesce(${timeoutSeconds ?? null}, timeout_seconds),
        expected_status = coalesce(${expectedStatus ?? null}, expected_status),
        enabled = coalesce(${enabled ?? null}, enabled),
        updated_at = now()
      WHERE id = ${req.params.monitorId} AND organization_id = ${req.params.orgId}
      RETURNING id, name`;
    if (!row) throw notFound("Uptime monitor");
    await audit(sql, req, { action: "uptime_monitor.update", targetType: "uptime_monitor", targetId: row.id, outcome: "success", metadata: { name: row.name } });
    return row;
  });

  app.delete("/organizations/:orgId/uptime-monitors/:monitorId", {
    schema: {
      tags: ["Uptime"], summary: "Delete an uptime monitor",
      params: OrgParams.extend({ monitorId: Id }),
      response: { 204: z.void(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const [row] = await sql<{ id: string; name: string }[]>`DELETE FROM uptime_monitors WHERE id = ${req.params.monitorId} AND organization_id = ${req.params.orgId} RETURNING id, name`;
    if (!row) throw notFound("Uptime monitor");
    await audit(sql, req, { action: "uptime_monitor.delete", targetType: "uptime_monitor", targetId: row.id, outcome: "success", metadata: { name: row.name } });
    return reply.code(204).send();
  });

  // ── Uptime check history ─────────────────────────────────────────────────

  app.get("/organizations/:orgId/uptime-monitors/:monitorId/checks", {
    schema: {
      tags: ["Uptime"], summary: "Get recent uptime check results",
      params: OrgParams.extend({ monitorId: Id }),
      querystring: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(100) }),
      response: { 200: z.object({ items: z.array(UptimeCheck) }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    const [monitor] = await sql<{ id: string }[]>`SELECT id FROM uptime_monitors WHERE id = ${req.params.monitorId} AND organization_id = ${req.params.orgId}`;
    if (!monitor) throw notFound("Uptime monitor");
    type Row = { id: string; checked_at: Date; status: string; latency_ms: number | null; status_code: number | null; error: string | null };
    const rows = await sql<Row[]>`SELECT id, checked_at, status, latency_ms, status_code, error FROM uptime_checks
      WHERE monitor_id = ${req.params.monitorId} ORDER BY checked_at DESC LIMIT ${req.query.limit}`;
    return {
      items: rows.map((r) => ({
        id: Number(r.id), checkedAt: isoReq(r.checked_at), status: r.status,
        latencyMs: r.latency_ms, statusCode: r.status_code, error: r.error,
      })),
    };
  });

  // ── Uptime summary (overall status) ──────────────────────────────────────

  app.get("/organizations/:orgId/uptime-summary", {
    schema: {
      tags: ["Uptime"], summary: "Get uptime summary across all monitors",
      params: OrgParams,
      response: {
        200: z.object({
          totalMonitors: z.number(), monitorsUp: z.number(), monitorsDown: z.number(),
          overallStatus: z.enum(["operational", "degraded", "outage"]),
        }),
        403: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    type Row = { total: number; up: number; down: number };
    const [row] = await sql<Row[]>`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE last_status = 'up' OR last_status IS NULL)::int AS up,
        count(*) FILTER (WHERE last_status = 'down')::int AS down
      FROM uptime_monitors WHERE organization_id = ${req.params.orgId} AND enabled = true`;
    const r = row ?? { total: 0, up: 0, down: 0 };
    const overallStatus = r.down > 0 ? "outage" as const : (r.total > r.up + r.down ? "degraded" as const : "operational" as const);
    return { totalMonitors: r.total, monitorsUp: r.up, monitorsDown: r.down, overallStatus };
  });

  // ── Incidents CRUD ───────────────────────────────────────────────────────

  app.get("/organizations/:orgId/incidents", {
    schema: {
      tags: ["Uptime"], summary: "List incidents",
      params: OrgParams,
      querystring: PageQuery.extend({ status: z.enum(["investigating", "identified", "monitoring", "resolved", "active", "all"]).default("all") }),
      response: { 200: z.object({ items: z.array(Incident), total: z.number() }), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    const { limit, offset, status } = req.query;
    const statusFilter = status === "all" ? sql`` : status === "active" ? sql`AND status != 'resolved'` : sql`AND status = ${status}`;
    type Row = { id: string; title: string; status: string; severity: string; message: string; started_at: Date; resolved_at: Date | null; created_at: Date };
    const [rows, [count]] = await Promise.all([
      sql<Row[]>`SELECT id, title, status, severity, message, started_at, resolved_at, created_at
        FROM incidents WHERE organization_id = ${req.params.orgId} ${statusFilter}
        ORDER BY started_at DESC LIMIT ${limit} OFFSET ${offset}`,
      sql<{ n: number }[]>`SELECT count(*)::int AS n FROM incidents WHERE organization_id = ${req.params.orgId} ${statusFilter}`,
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id, title: r.title, status: r.status, severity: r.severity,
        message: r.message, startedAt: isoReq(r.started_at),
        resolvedAt: r.resolved_at ? isoReq(r.resolved_at) : null, createdAt: isoReq(r.created_at),
      })),
      total: count!.n,
    };
  });

  app.post("/organizations/:orgId/incidents", {
    schema: {
      tags: ["Uptime"], summary: "Create an incident",
      params: OrgParams,
      body: z.object({
        title: z.string().min(1).max(200),
        severity: z.enum(["minor", "major", "critical"]).default("minor"),
        message: z.string().max(4000).default(""),
      }),
      response: { 201: Incident, 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const id = newId();
    const { title, severity, message } = req.body;
    await sql`INSERT INTO incidents (id, organization_id, title, severity, message, created_by)
      VALUES (${id}, ${req.params.orgId}, ${title}, ${severity}, ${message}, ${auth.userId})`;
    await audit(sql, req, { action: "incident.create", targetType: "incident", targetId: id, outcome: "success", metadata: { title, severity } });
    return reply.code(201).send({
      id, title, status: "investigating", severity, message,
      startedAt: new Date().toISOString(), resolvedAt: null, createdAt: new Date().toISOString(),
    });
  });

  app.patch("/organizations/:orgId/incidents/:incidentId", {
    schema: {
      tags: ["Uptime"], summary: "Update an incident (status, message, severity)",
      params: OrgParams.extend({ incidentId: Id }),
      body: z.object({
        status: z.enum(["investigating", "identified", "monitoring", "resolved"]).optional(),
        severity: z.enum(["minor", "major", "critical"]).optional(),
        message: z.string().max(4000).optional(),
        title: z.string().min(1).max(200).optional(),
      }),
      response: { 200: Incident, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const { status, severity, message, title } = req.body;
    const resolvedAt = status === "resolved" ? sql`now()` : status ? sql`NULL` : sql`resolved_at`;
    type Row = { id: string; title: string; status: string; severity: string; message: string; started_at: Date; resolved_at: Date | null; created_at: Date };
    const [row] = await sql<Row[]>`
      UPDATE incidents SET
        status = coalesce(${status ?? null}, status),
        severity = coalesce(${severity ?? null}, severity),
        message = coalesce(${message ?? null}, message),
        title = coalesce(${title ?? null}, title),
        resolved_at = ${resolvedAt},
        updated_at = now()
      WHERE id = ${req.params.incidentId} AND organization_id = ${req.params.orgId}
      RETURNING id, title, status, severity, message, started_at, resolved_at, created_at`;
    if (!row) throw notFound("Incident");
    await audit(sql, req, { action: "incident.update", targetType: "incident", targetId: row.id, outcome: "success", metadata: { title: row.title, status: row.status } });
    return {
      id: row.id, title: row.title, status: row.status, severity: row.severity,
      message: row.message, startedAt: isoReq(row.started_at),
      resolvedAt: row.resolved_at ? isoReq(row.resolved_at) : null, createdAt: isoReq(row.created_at),
    };
  });

  app.delete("/organizations/:orgId/incidents/:incidentId", {
    schema: {
      tags: ["Uptime"], summary: "Delete an incident",
      params: OrgParams.extend({ incidentId: Id }),
      response: { 204: z.void(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "service.operate");
    const [row] = await sql<{ id: string; title: string }[]>`DELETE FROM incidents WHERE id = ${req.params.incidentId} AND organization_id = ${req.params.orgId} RETURNING id, title`;
    if (!row) throw notFound("Incident");
    await audit(sql, req, { action: "incident.delete", targetType: "incident", targetId: row.id, outcome: "success", metadata: { title: row.title } });
    return reply.code(204).send();
  });

  // ── Resource usage summary ───────────────────────────────────────────────

  app.get("/organizations/:orgId/resource-usage", {
    schema: {
      tags: ["Monitoring"], summary: "Get current resource usage summary across all services",
      params: OrgParams,
      response: {
        200: z.object({
          services: z.object({ total: z.number(), running: z.number(), stopped: z.number() }),
          databases: z.object({ total: z.number(), running: z.number(), stopped: z.number() }),
          nodes: z.object({ total: z.number(), online: z.number(), offline: z.number() }),
          compute: z.object({
            totalCpuPercent: z.number(), totalMemoryBytes: z.number(),
            totalNetworkRxBytesPerSecond: z.number(), totalNetworkTxBytesPerSecond: z.number(),
          }),
          topServices: z.array(z.object({
            id: Id, name: z.string(), cpuPercent: z.number(), memoryBytes: z.number(),
            networkRxBytesPerSecond: z.number().nullable(), networkTxBytesPerSecond: z.number().nullable(),
          })),
          storageBytes: z.number(),
        }),
        403: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    const orgId = req.params.orgId;

    type SvcCount = { total: number; running: number; stopped: number };
    type DbCount = { total: number; running: number; stopped: number };
    type NodeCount = { total: number; online: number; offline: number };
    type TopSvc = { id: string; name: string; cpu_percent: number; memory_used_bytes: number; network_rx_bytes_per_second: number | null; network_tx_bytes_per_second: number | null };
    type Storage = { total_bytes: number };

    const [svcRows, dbRows, nodeRows, topRows, storageRows] = await Promise.all([
      sql<SvcCount[]>`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE observed_state = 'running')::int AS running,
          count(*) FILTER (WHERE observed_state != 'running')::int AS stopped
        FROM services WHERE organization_id = ${orgId} AND deleted_at IS NULL`,
      sql<DbCount[]>`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE desired_state = 'running')::int AS running,
          count(*) FILTER (WHERE desired_state != 'running')::int AS stopped
        FROM managed_databases WHERE organization_id = ${orgId} AND deleted_at IS NULL`,
      sql<NodeCount[]>`
        SELECT count(DISTINCT n.id)::int AS total,
          count(DISTINCT n.id) FILTER (WHERE n.connection_state = 'connected')::int AS online,
          count(DISTINCT n.id) FILTER (WHERE n.connection_state != 'connected')::int AS offline
        FROM nodes n
        WHERE n.removed_at IS NULL AND n.id IN (
          SELECT DISTINCT node_id FROM services WHERE organization_id = ${orgId} AND deleted_at IS NULL AND node_id IS NOT NULL
          UNION SELECT DISTINCT node_id FROM managed_databases WHERE organization_id = ${orgId} AND deleted_at IS NULL AND node_id IS NOT NULL
        )`,
      sql<TopSvc[]>`
        -- memory_used_bytes is a bigint, which the database driver hands back as text. Read as text it broke
        -- the totals and the response, so it is turned into an ordinary number here.
        SELECT DISTINCT ON (m.service_id) m.service_id AS id, s.name, m.cpu_percent, m.memory_used_bytes::float8 AS memory_used_bytes,
               m.network_rx_bytes_per_second, m.network_tx_bytes_per_second
        FROM service_metrics m
        JOIN services s ON s.id = m.service_id
        WHERE s.organization_id = ${orgId} AND s.deleted_at IS NULL AND m.sampled_at > now() - interval '5 minutes'
        ORDER BY m.service_id, m.sampled_at DESC`,
      sql<Storage[]>`
        SELECT coalesce(sum(rr.disk_bytes), 0)::bigint AS total_bytes
        FROM resource_reservations rr
        JOIN services s ON s.id = rr.owner_id AND rr.owner_type = 'service'
        WHERE s.organization_id = ${orgId} AND s.deleted_at IS NULL`,
    ]);

    const svc = svcRows[0] ?? { total: 0, running: 0, stopped: 0 };
    const db = dbRows[0] ?? { total: 0, running: 0, stopped: 0 };
    const nd = nodeRows[0] ?? { total: 0, online: 0, offline: 0 };
    const stor = storageRows[0] ?? { total_bytes: 0 };

    const totalCpu = topRows.reduce((sum, r) => sum + r.cpu_percent, 0);
    const totalMem = topRows.reduce((sum, r) => sum + r.memory_used_bytes, 0);
    const totalRx = topRows.reduce((sum, r) => sum + (r.network_rx_bytes_per_second ?? 0), 0);
    const totalTx = topRows.reduce((sum, r) => sum + (r.network_tx_bytes_per_second ?? 0), 0);

    const sorted = [...topRows].sort((a, b) => b.cpu_percent - a.cpu_percent).slice(0, 10);

    return {
      services: svc,
      databases: db,
      nodes: nd,
      compute: { totalCpuPercent: totalCpu, totalMemoryBytes: totalMem, totalNetworkRxBytesPerSecond: totalRx, totalNetworkTxBytesPerSecond: totalTx },
      topServices: sorted.map((r) => ({
        id: r.id, name: r.name, cpuPercent: r.cpu_percent, memoryBytes: r.memory_used_bytes,
        networkRxBytesPerSecond: r.network_rx_bytes_per_second, networkTxBytesPerSecond: r.network_tx_bytes_per_second,
      })),
      storageBytes: Number(stor.total_bytes),
    };
  });
};
