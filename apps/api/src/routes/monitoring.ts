import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, isoReq } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });

const Count = z.object({ total: z.number(), unhealthy: z.number() });
const Alert = z.object({
  id: Id, kind: z.string(), severity: z.enum(["info", "warning", "critical"]), status: z.enum(["active", "acknowledged", "resolved"]),
  targetType: z.string(), targetId: Id, targetLabel: z.string(), message: z.string(), platformWide: z.boolean(),
  firstSeenAt: z.string(), lastSeenAt: z.string(), acknowledgedAt: z.string().nullable(),
});

export const monitoringRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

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
