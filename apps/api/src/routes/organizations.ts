import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, orgSubject, requireAuth } from "../http.js";
import { newId, slugify } from "../security.js";
import { can, permissionsOf } from "../rbac.js";
import { projectLogoUrl } from "../project-logo.js";
import { AuditEvent, Environment, Id, Organization, Page, PageQuery, isoReq } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });

export const orgRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  app.post(
    "/organizations",
    {
      schema: {
        tags: ["Organisations"],
        summary: "Create an organisation (platform administrators). You become its admin.",
        body: z.object({ name: z.string().trim().min(1).max(80) }),
        response: { 201: Organization, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can create organisations. Ask one to create it and invite you.");
      if (auth.tokenOrganizationId) throw new ApiError(403, "forbidden", "API tokens are bound to one organisation and can't create others. Sign in to the panel instead.");
      const id = newId();
      const base = (slugify(req.body.name) || "organisation").replace(/-+$/, "").slice(0, 40) || "organisation";
      const o = await sql.begin(async (tx) => {
        // Pick the first free slug: name, name-2, name-3, …
        const taken = new Set((await tx<{ slug: string }[]>`SELECT slug FROM organizations WHERE slug = ${base} OR slug LIKE ${`${base}-%`}`).map((x) => x.slug));
        let slug = base;
        for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
        const [row] = await tx<{ id: string; slug: string; name: string; brand_color: string | null; logo_url: string | null; created_at: Date }[]>`
          INSERT INTO organizations (id, slug, name) VALUES (${id}, ${slug}, ${req.body.name})
          RETURNING id, slug, name, brand_color, logo_url, created_at`;
        await tx`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${id}, ${auth.userId}, 'org_admin')`;
        return row!;
      });
      await audit(sql, req, { organizationId: id, action: "organization.create", targetType: "organization", targetId: id, outcome: "success", metadata: { name: o.name, slug: o.slug } });
      const s = await orgSubject(sql, auth, id);
      return reply.code(201).send({ id: o.id, slug: o.slug, name: o.name, role: s.orgRole, permissions: permissionsOf(s), brandColor: o.brand_color, logoUrl: o.logo_url, createdAt: isoReq(o.created_at) });
    },
  );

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
      const [o] = await sql<{ id: string; slug: string; name: string; brand_color: string | null; logo_url: string | null; created_at: Date }[]>`
        SELECT id, slug, name, brand_color, logo_url, created_at FROM organizations WHERE id = ${req.params.orgId}`;
      return { id: o!.id, slug: o!.slug, name: o!.name, role: s.orgRole, permissions: permissionsOf(s), brandColor: o!.brand_color, logoUrl: o!.logo_url, createdAt: isoReq(o!.created_at) };
    },
  );

  app.patch(
    "/organizations/:orgId",
    {
      schema: {
        tags: ["Organisations"],
        summary: "Update organisation name and branding",
        params: OrgParams,
        body: z.object({
          name: z.string().trim().min(1).max(80).optional(),
          brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, "A hex colour like #5491ff").nullable().optional(),
          // An https:// image URL or a small data: URI (for an uploaded logo).
          logoUrl: z.string().max(256 * 1024).refine((u) => u === "" || /^https:\/\//.test(u) || /^data:image\//.test(u), "Use an https:// image URL").nullable().optional(),
        }),
        response: { 200: Organization, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      const b = req.body;
      const logo = b.logoUrl === "" ? null : b.logoUrl;
      const [o] = await sql<{ id: string; slug: string; name: string; brand_color: string | null; logo_url: string | null; created_at: Date }[]>`
        UPDATE organizations SET
          name = ${b.name ?? sql`name`},
          brand_color = ${b.brandColor !== undefined ? b.brandColor : sql`brand_color`},
          logo_url = ${logo !== undefined ? logo : sql`logo_url`},
          updated_at = now()
        WHERE id = ${req.params.orgId}
        RETURNING id, slug, name, brand_color, logo_url, created_at`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "organization.update", targetType: "organization", targetId: req.params.orgId, outcome: "success", metadata: { name: b.name, brandColor: b.brandColor, logo: logo ? "set" : logo === null ? "cleared" : undefined } });
      return { id: o!.id, slug: o!.slug, name: o!.name, role: s.orgRole, permissions: permissionsOf(s), brandColor: o!.brand_color, logoUrl: o!.logo_url, createdAt: isoReq(o!.created_at) };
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
            recentProjects: z.array(z.object({ id: Id, name: z.string(), environment: Environment, logoUrl: z.string().nullable(), updatedAt: z.string() })),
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
        sql<{ id: string; name: string; environment: z.infer<typeof Environment>; logo_sha256: string | null; updated_at: Date }[]>`
          SELECT p.id, p.name, p.environment, l.sha256 AS logo_sha256, p.updated_at
          FROM projects p LEFT JOIN project_logos l ON l.project_id = p.id
          WHERE p.organization_id = ${orgId} AND p.archived_at IS NULL ORDER BY p.updated_at DESC LIMIT 5`,
        can(s, "org.audit.read")
          ? fetchAudit(orgId, 8, 0, sql``)
          : Promise.resolve([] as AuditRow[]),
      ]);
      const byEnvironment = { development: 0, staging: 0, production: 0 };
      for (const r of envRows) byEnvironment[r.environment] = r.n;
      return {
        projects: { total: envRows.reduce((a, r) => a + r.n, 0), byEnvironment },
        members: members!.n,
        pendingInvitations: can(s, "org.members.manage") ? invites!.n : 0,
        recentProjects: recent.map((p) => ({ id: p.id, name: p.name, environment: p.environment, logoUrl: projectLogoUrl(orgId, p.id, p.logo_sha256), updatedAt: isoReq(p.updated_at) })),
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
        querystring: PageQuery.extend({
          action: z.string().max(64).optional(),
          outcome: z.enum(["success", "failure", "denied"]).optional(),
          actor: z.string().max(128).optional(),
          targetType: z.string().max(64).optional(),
          since: z.string().datetime({ offset: true }).optional(),
          until: z.string().datetime({ offset: true }).optional(),
          search: z.string().max(128).optional(),
        }),
        response: { 200: Page(AuditEvent), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.audit.read");
      const { limit, offset, action, outcome, actor, targetType, since, until, search } = req.query;
      const filters = buildAuditFilters({ action, outcome, actor, targetType, since, until, search });
      const [rows, [count]] = await Promise.all([
        fetchAudit(req.params.orgId, limit, offset, filters),
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_events WHERE ${scope(req.params.orgId)} ${filters}`,
      ]);
      return { items: rows.map(toAudit), total: count!.n, limit, offset };
    },
  );

  type AuditRow = {
    id: string; occurred_at: Date; actor_label: string; action: string; target_type: string; target_id: string | null;
    outcome: "success" | "failure" | "denied"; ip: string | null; correlation_id: string | null; metadata: Record<string, unknown>;
    via_kind: "app" | "token" | null; via_name: string | null;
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

  function buildAuditFilters(f: { action?: string; outcome?: string; actor?: string; targetType?: string; since?: string; until?: string; search?: string }) {
    return sql`
      ${f.action ? sql`AND action LIKE ${f.action + "%"}` : sql``}
      ${f.outcome ? sql`AND outcome = ${f.outcome}` : sql``}
      ${f.actor ? sql`AND actor_label ILIKE ${"%" + f.actor + "%"}` : sql``}
      ${f.targetType ? sql`AND target_type = ${f.targetType}` : sql``}
      ${f.since ? sql`AND occurred_at >= ${f.since}::timestamptz` : sql``}
      ${f.until ? sql`AND occurred_at <= ${f.until}::timestamptz` : sql``}
      ${f.search ? sql`AND (actor_label ILIKE ${"%" + f.search + "%"} OR via_name ILIKE ${"%" + f.search + "%"} OR action ILIKE ${"%" + f.search + "%"} OR target_type ILIKE ${"%" + f.search + "%"} OR target_id ILIKE ${"%" + f.search + "%"})` : sql``}
    `;
  }

  function fetchAudit(orgId: string, limit: number, offset: number, filters: ReturnType<typeof buildAuditFilters>) {
    return sql<AuditRow[]>`
      SELECT id, occurred_at, actor_label, action, target_type, target_id, outcome, host(ip_address) AS ip, correlation_id, metadata, via_kind, via_name
      FROM audit_events WHERE ${scope(orgId)} ${filters}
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
      via: r.via_kind && r.via_name !== null ? { kind: r.via_kind, name: r.via_name } : null,
      metadata: r.metadata ?? {},
    };
  }
};
