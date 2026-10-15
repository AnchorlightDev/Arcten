import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { demand, ErrorBody, orgSubject, requireAuth } from "../http.js";
import { permissionsOf } from "../rbac.js";
import { AuditEvent, Environment, Id, Organization, Page, PageQuery, isoReq } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });

export const orgRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  app.get(
    "/organizations/:orgId",
    {
      schema: {
        tags: ["Organisations"],
        summary: "Get an organisation and your permissions in it",
        params: OrgParams,
        response: { 200: Organization, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      const [o] = await sql<{ id: string; slug: string; name: string; created_at: Date }[]>`
        SELECT id, slug, name, created_at FROM organizations WHERE id = ${req.params.orgId}`;
      return { id: o!.id, slug: o!.slug, name: o!.name, role: s.orgRole, permissions: permissionsOf(s), createdAt: isoReq(o!.created_at) };
    },
  );

  app.get(
    "/organizations/:orgId/overview",
    {
      schema: {
        tags: ["Organisations"],
        summary: "Dashboard summary. Only reports resources that exist in this release.",
        params: OrgParams,
        response: {
          200: z.object({
            projects: z.object({ total: z.number().int(), byEnvironment: z.record(Environment, z.number().int()) }),
            members: z.number().int(),
            pendingInvitations: z.number().int(),
            recentProjects: z.array(z.object({ id: Id, name: z.string(), environment: Environment, updatedAt: z.string() })),
            recentActivity: z.array(AuditEvent),
          }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      const orgId = req.params.orgId;
      const [envRows, [members], [invites], recent, activity] = await Promise.all([
        sql<{ environment: z.infer<typeof Environment>; n: number }[]>`
          SELECT environment, count(*)::int AS n FROM projects WHERE organization_id = ${orgId} AND archived_at IS NULL GROUP BY environment`,
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM organization_memberships WHERE organization_id = ${orgId}`,
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM invitations
          WHERE organization_id = ${orgId} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
        sql<{ id: string; name: string; environment: z.infer<typeof Environment>; updated_at: Date }[]>`
          SELECT id, name, environment, updated_at FROM projects
          WHERE organization_id = ${orgId} AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 5`,
        s.platformRole !== "none" || s.orgRole === "org_admin" || s.orgRole === "operator"
          ? fetchAudit(orgId, 8, 0)
          : Promise.resolve([] as AuditRow[]),
      ]);
      const byEnvironment = { development: 0, staging: 0, production: 0 };
      for (const r of envRows) byEnvironment[r.environment] = r.n;
      return {
        projects: { total: envRows.reduce((a, r) => a + r.n, 0), byEnvironment },
        members: members!.n,
        pendingInvitations: invites!.n,
        recentProjects: recent.map((p) => ({ id: p.id, name: p.name, environment: p.environment, updatedAt: isoReq(p.updated_at) })),
        recentActivity: activity.map(toAudit),
      };
    },
  );

  app.get(
    "/organizations/:orgId/audit-events",
    {
      schema: {
        tags: ["Audit"],
        summary: "Audit log for an organisation, newest first",
        params: OrgParams,
        querystring: PageQuery.extend({ action: z.string().max(64).optional() }),
        response: { 200: Page(AuditEvent), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.audit.read");
      const { limit, offset, action } = req.query;
      const [rows, [count]] = await Promise.all([
        fetchAudit(req.params.orgId, limit, offset, action),
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_events
          WHERE ${scope(req.params.orgId)} ${action ? sql`AND action LIKE ${action + "%"}` : sql``}`,
      ]);
      return { items: rows.map(toAudit), total: count!.n, limit, offset };
    },
  );

  type AuditRow = {
    id: string; occurred_at: Date; actor_label: string; action: string; target_type: string; target_id: string | null;
    outcome: "success" | "failure" | "denied"; ip: string | null; correlation_id: string | null; metadata: Record<string, unknown>;
  };

  /**
   * Events belonging to the organisation, plus account-level events (sign-ins,
   * sessions) of its current members, which aren't tied to any one organisation.
   */
  function scope(orgId: string) {
    return sql`(organization_id = ${orgId} OR (organization_id IS NULL AND action LIKE 'auth.%' AND (
      actor_user_id IN (SELECT user_id FROM organization_memberships WHERE organization_id = ${orgId})
      OR (target_type = 'user' AND target_id IN (SELECT user_id::text FROM organization_memberships WHERE organization_id = ${orgId})))))`;
  }

  function fetchAudit(orgId: string, limit: number, offset: number, action?: string) {
    return sql<AuditRow[]>`
      SELECT id, occurred_at, actor_label, action, target_type, target_id, outcome, host(ip_address) AS ip, correlation_id, metadata
      FROM audit_events WHERE ${scope(orgId)}
      ${action ? sql`AND action LIKE ${action + "%"}` : sql``}
      ORDER BY occurred_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`;
  }

  function toAudit(r: AuditRow): z.infer<typeof AuditEvent> {
    return {
      id: r.id,
      occurredAt: isoReq(r.occurred_at),
      actor: r.actor_label,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      outcome: r.outcome,
      ipAddress: r.ip,
      correlationId: r.correlation_id,
      metadata: r.metadata ?? {},
    };
  }
};
