import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { demand, ErrorBody, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, PageQuery, isoReq } from "../schemas.js";

export const logRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  const OrgParams = z.object({ orgId: Id });

  const LogEntry = z.object({
    id: z.number(),
    serviceId: Id,
    serviceName: z.string(),
    occurredAt: z.string(),
    stream: z.enum(["stdout", "stderr"]),
    level: z.enum(["debug", "info", "warn", "error", "fatal"]),
    message: z.string(),
    nodeName: z.string().nullable(),
  });

  const LogQueryParams = PageQuery.extend({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    serviceId: Id.optional(),
    stream: z.enum(["stdout", "stderr"]).optional(),
    level: z.enum(["debug", "info", "warn", "error", "fatal"]).optional(),
    minLevel: z.enum(["debug", "info", "warn", "error", "fatal"]).optional(),
    search: z.string().max(256).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
  });

  const LEVEL_ORDER: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 };

  // ── Query stored logs ─────────────────────────────────────────────────────

  app.get(
    "/organizations/:orgId/logs",
    {
      schema: {
        tags: ["Logs"],
        summary: "Search stored log entries across all services in the organisation",
        params: OrgParams,
        querystring: LogQueryParams,
        response: { 200: z.object({ items: z.array(LogEntry), total: z.number().int(), limit: z.number().int(), offset: z.number().int() }), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.audit.read");

      const { limit, offset, serviceId, stream, level, minLevel, search, since, until } = req.query;
      const filters = sql`
        ${serviceId ? sql`AND l.service_id = ${serviceId}` : sql``}
        ${stream ? sql`AND l.stream = ${stream}` : sql``}
        ${level ? sql`AND l.level = ${level}` : sql``}
        ${minLevel ? sql`AND l.level IN (${sql.unsafe(Object.entries(LEVEL_ORDER).filter(([, v]) => v >= (LEVEL_ORDER[minLevel] ?? 0)).map(([k]) => `'${k}'`).join(","))})` : sql``}
        ${search ? sql`AND l.message ILIKE ${"%" + search + "%"}` : sql``}
        ${since ? sql`AND l.occurred_at >= ${since}::timestamptz` : sql``}
        ${until ? sql`AND l.occurred_at <= ${until}::timestamptz` : sql``}
      `;

      type LogRow = {
        id: string; service_id: string; service_name: string; occurred_at: Date;
        stream: "stdout" | "stderr"; level: string; message: string; node_name: string | null;
      };

      const [rows, [count]] = await Promise.all([
        sql<LogRow[]>`
          SELECT l.id, l.service_id, s.name AS service_name, l.occurred_at, l.stream, l.level, left(l.message, 2000) AS message, n.name AS node_name
          FROM service_logs l
          JOIN services s ON s.id = l.service_id
          LEFT JOIN nodes n ON n.id = l.node_id
          WHERE l.organization_id = ${req.params.orgId} ${filters}
          ORDER BY l.occurred_at DESC, l.id DESC LIMIT ${limit} OFFSET ${offset}`,
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM service_logs l WHERE l.organization_id = ${req.params.orgId} ${filters}`,
      ]);

      return {
        items: rows.map((r) => ({
          id: Number(r.id), // bigint, which arrives as text
          serviceId: r.service_id,
          serviceName: r.service_name,
          occurredAt: isoReq(r.occurred_at),
          stream: r.stream,
          level: r.level as "info",
          message: r.message,
          nodeName: r.node_name,
        })),
        total: count!.n,
        limit,
        offset,
      };
    },
  );

  // ── Log ingest (called by agents via gateway) ─────────────────────────────

  app.post(
    "/organizations/:orgId/services/:serviceId/logs/ingest",
    {
      schema: {
        tags: ["Logs"],
        summary: "Ingest a batch of log lines from an agent",
        params: z.object({ orgId: Id, serviceId: Id }),
        body: z.object({
          nodeId: Id,
          revisionId: Id.optional(),
          lines: z.array(z.object({
            at: z.string(),
            stream: z.enum(["stdout", "stderr"]).default("stdout"),
            level: z.enum(["debug", "info", "warn", "error", "fatal"]).default("info"),
            text: z.string().max(4000),
            metadata: z.record(z.string(), z.unknown()).optional(),
          })).min(1).max(1000),
        }),
        response: { 202: z.object({ ingested: z.number().int() }), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "service.operate");
      const [svc] = await sql<{ id: string; organization_id: string }[]>`
        SELECT id, organization_id FROM services WHERE id = ${req.params.serviceId} AND organization_id = ${req.params.orgId} AND deleted_at IS NULL`;
      if (!svc) throw notFound("Service");

      const { nodeId, revisionId, lines } = req.body;
      if (lines.length) {
        const timestamps = lines.map((l) => {
          const ms = new Date(l.at).getTime();
          return Number.isFinite(ms) ? ms : Date.now();
        });
        await sql`
          INSERT INTO service_logs (organization_id, service_id, node_id, revision_id, occurred_at, stream, level, message, metadata)
          SELECT ${svc.organization_id}, ${svc.id}, ${nodeId}, ${revisionId ?? null},
            to_timestamp(l.at_ms / 1000.0), l.stream, l.level, left(l.text, 4000), l.meta::jsonb
          FROM unnest(
            ${timestamps}::float8[],
            ${lines.map((l) => l.stream)}::text[],
            ${lines.map((l) => l.level)}::text[],
            ${lines.map((l) => l.text)}::text[],
            ${lines.map((l) => l.metadata ? JSON.stringify(l.metadata) : null)}::text[]
          ) AS l(at_ms, stream, level, text, meta)`;
      }

      return reply.code(202).send({ ingested: lines.length });
    },
  );

  // ── Retention policy ──────────────────────────────────────────────────────

  app.get(
    "/organizations/:orgId/log-retention",
    {
      schema: {
        tags: ["Logs"],
        summary: "Get the log retention policy",
        params: OrgParams,
        response: {
          200: z.object({ retentionDays: z.number().int(), updatedAt: z.string().nullable() }),
          403: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.audit.read");
      const [row] = await sql<{ retention_days: number; updated_at: Date | null }[]>`
        SELECT retention_days, updated_at FROM log_retention_policies WHERE organization_id = ${req.params.orgId}`;
      return { retentionDays: row?.retention_days ?? 30, updatedAt: row?.updated_at ? isoReq(row.updated_at) : null };
    },
  );

  app.put(
    "/organizations/:orgId/log-retention",
    {
      schema: {
        tags: ["Logs"],
        summary: "Set the log retention policy",
        params: OrgParams,
        body: z.object({ retentionDays: z.number().int().min(1).max(365) }),
        response: { 200: z.object({ retentionDays: z.number().int() }), 403: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      await sql`
        INSERT INTO log_retention_policies (organization_id, retention_days, updated_at, updated_by)
        VALUES (${req.params.orgId}, ${req.body.retentionDays}, now(), ${auth.userId})
        ON CONFLICT (organization_id) DO UPDATE SET retention_days = excluded.retention_days, updated_at = now(), updated_by = excluded.updated_by`;
      return { retentionDays: req.body.retentionDays };
    },
  );
};
