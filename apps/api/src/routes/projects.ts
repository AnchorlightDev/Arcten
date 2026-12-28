import { createHash } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { logoType, MAX_LOGO_BYTES, projectLogoUrl } from "../project-logo.js";
import { Environment, Id, Page, PageQuery, Project, Slug, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";

type Row = {
  id: string; organization_id: string; slug: string; name: string; description: string;
  environment: z.infer<typeof Environment>; resource_version: string | number; created_by: string | null;
  creator_name: string | null; logo_sha256: string | null; created_at: Date; updated_at: Date;
};

const toProject = (r: Row): z.infer<typeof Project> => ({
  id: r.id,
  organizationId: r.organization_id,
  slug: r.slug,
  name: r.name,
  description: r.description,
  environment: r.environment,
  logoUrl: projectLogoUrl(r.organization_id, r.id, r.logo_sha256),
  resourceVersion: Number(r.resource_version),
  createdBy: r.created_by ? { id: r.created_by, displayName: r.creator_name ?? "Unknown" } : null,
  createdAt: isoReq(r.created_at),
  updatedAt: isoReq(r.updated_at),
});

const OrgParams = z.object({ orgId: Id });
const ProjectParams = z.object({ orgId: Id, projectId: Id });

export const projectRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  const select = sql`
    SELECT p.id, p.organization_id, p.slug, p.name, p.description, p.environment, p.resource_version,
           p.created_by, u.display_name AS creator_name, l.sha256 AS logo_sha256, p.created_at, p.updated_at
    FROM projects p LEFT JOIN users u ON u.id = p.created_by LEFT JOIN project_logos l ON l.project_id = p.id`;

  async function load(orgId: string, projectId: string) {
    // Always scope by organisation so a project ID from another tenant 404s.
    const [row] = await sql<Row[]>`${select} WHERE p.id = ${projectId} AND p.organization_id = ${orgId} AND p.archived_at IS NULL`;
    if (!row) throw notFound("Project");
    return row;
  }

  /** The organisation's hidden "Ungrouped" project, created on first use. */
  async function ensureUngrouped(orgId: string, userId: string): Promise<Row> {
    const find = () => sql<Row[]>`${select} WHERE p.organization_id = ${orgId} AND p.is_default AND p.archived_at IS NULL`;
    const [existing] = await find();
    if (existing) return existing;
    const id = newId();
    const slug = (await sql`SELECT 1 FROM projects WHERE organization_id = ${orgId} AND slug = 'ungrouped' AND archived_at IS NULL`).length ? `ungrouped-${id.slice(0, 8)}` : "ungrouped";
    try {
      await sql`INSERT INTO projects (id, organization_id, slug, name, description, is_default, created_by)
                VALUES (${id}, ${orgId}, ${slug}, 'Ungrouped', 'Resources not grouped into a project.', true, ${userId})`;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        const [again] = await find(); // created concurrently
        if (again) return again;
      }
      throw err;
    }
    return (await sql<Row[]>`${select} WHERE p.id = ${id}`)[0]!;
  }

  app.post(
    "/organizations/:orgId/projects/ensure-ungrouped",
    {
      schema: {
        tags: ["Projects"],
        summary: "Get (creating on first use) the organisation's Ungrouped project, for resources without a project",
        params: OrgParams,
        response: { 200: Project, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "project.read");
      return toProject(await ensureUngrouped(req.params.orgId, auth.userId));
    },
  );

  app.get(
    "/organizations/:orgId/projects",
    {
      schema: {
        tags: ["Projects"],
        summary: "List projects",
        params: OrgParams,
        querystring: PageQuery.extend({
          q: z.string().trim().max(80).optional(),
          environment: Environment.optional(),
          sort: z.enum(["name", "updated"]).default("name"),
        }),
        response: { 200: Page(Project), 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.read");
      const { limit, offset, q, environment, sort } = req.query;
      const where = sql`p.organization_id = ${req.params.orgId} AND p.archived_at IS NULL AND NOT p.is_default
        ${q ? sql`AND (p.name ILIKE ${"%" + q + "%"} OR p.slug ILIKE ${"%" + q + "%"})` : sql``}
        ${environment ? sql`AND p.environment = ${environment}` : sql``}`;
      const [rows, [count]] = await Promise.all([
        sql<Row[]>`${select} WHERE ${where}
          ORDER BY ${sort === "updated" ? sql`p.updated_at DESC` : sql`lower(p.name) ASC`}
          LIMIT ${limit} OFFSET ${offset}`,
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM projects p WHERE ${where}`,
      ]);
      return { items: rows.map(toProject), total: count!.n, limit, offset };
    },
  );

  app.post(
    "/organizations/:orgId/projects",
    {
      schema: {
        tags: ["Projects"],
        summary: "Create a project",
        params: OrgParams,
        body: z.object({
          name: z.string().trim().min(2).max(80),
          slug: Slug.optional(),
          description: z.string().trim().max(500).default(""),
          environment: Environment.default("production"),
        }),
        response: { 201: Project, 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.create");
      const b = req.body;
      const slug = b.slug ?? slugify(b.name);
      if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with at least one letter or number.");
      const id = newId();
      try {
        await sql`INSERT INTO projects (id, organization_id, slug, name, description, environment, created_by)
                  VALUES (${id}, ${req.params.orgId}, ${slug}, ${b.name}, ${b.description}, ${b.environment}, ${auth.userId})`;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ApiError(409, "slug_taken", `A project with the slug "${slug}" already exists in this organisation.`);
        }
        throw err;
      }
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "project.create", targetType: "project", targetId: id,
        outcome: "success", metadata: { name: b.name, environment: b.environment },
      });
      return reply.code(201).send(toProject(await load(req.params.orgId, id)));
    },
  );

  app.get(
    "/organizations/:orgId/projects/:projectId",
    { schema: { tags: ["Projects"], summary: "Get a project", params: ProjectParams, response: { 200: Project, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.read");
      return toProject(await load(req.params.orgId, req.params.projectId));
    },
  );

  app.patch(
    "/organizations/:orgId/projects/:projectId",
    {
      schema: {
        tags: ["Projects"],
        summary: "Update a project (optimistic concurrency via resourceVersion)",
        params: ProjectParams,
        body: z.object({
          resourceVersion: z.number().int().positive(),
          name: z.string().trim().min(2).max(80).optional(),
          description: z.string().trim().max(500).optional(),
          environment: Environment.optional(),
        }),
        response: { 200: Project, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.update");
      const before = await load(req.params.orgId, req.params.projectId);
      const b = req.body;
      const updated = await sql`
        UPDATE projects SET
          name = coalesce(${b.name ?? null}, name),
          description = coalesce(${b.description ?? null}, description),
          environment = coalesce(${b.environment ?? null}, environment),
          resource_version = resource_version + 1,
          updated_at = now()
        WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND resource_version = ${b.resourceVersion}
        RETURNING id`;
      if (updated.length === 0) {
        throw new ApiError(409, "conflict", "This project was changed by someone else. Reload and try again.");
      }
      const changes: Record<string, unknown> = {};
      for (const k of ["name", "description", "environment"] as const) {
        if (b[k] !== undefined && b[k] !== before[k]) changes[k] = { from: before[k], to: b[k] };
      }
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "project.update", targetType: "project",
        targetId: req.params.projectId, outcome: "success", metadata: changes,
      });
      return toProject(await load(req.params.orgId, req.params.projectId));
    },
  );

  // A logo is sent as the image's bytes and nothing else. The parser only applies to the routes in this file.
  app.addContentTypeParser(/^image\//, { parseAs: "buffer", bodyLimit: MAX_LOGO_BYTES }, (_req, body, done) => done(null, body));

  app.put("/organizations/:orgId/projects/:projectId/logo", {
    bodyLimit: MAX_LOGO_BYTES,
    schema: {
      tags: ["Projects"],
      summary: "Set a project's logo (raw bytes of a PNG, JPEG or WebP image, up to 1 MiB, with its own Content-Type)",
      params: ProjectParams,
      response: { 200: Project, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 413: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const { orgId, projectId } = req.params;
    demand(await orgSubject(sql, auth, orgId), "project.update");
    await load(orgId, projectId);
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new ApiError(400, "empty_upload", "Send the image's bytes with its Content-Type, such as image/png.");
    const type = logoType(body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    await sql`INSERT INTO project_logos (project_id, content_type, sha256, content) VALUES (${projectId}, ${type}, ${sha256}, ${body})
              ON CONFLICT (project_id) DO UPDATE SET content_type = excluded.content_type, sha256 = excluded.sha256, content = excluded.content, updated_at = now()`;
    await audit(sql, req, {
      organizationId: orgId, action: "project.logo.update", targetType: "project", targetId: projectId,
      outcome: "success", metadata: { sha256, sizeBytes: body.length },
    });
    return toProject(await load(orgId, projectId));
  });

  app.get("/organizations/:orgId/projects/:projectId/logo", {
    schema: {
      tags: ["Projects"], summary: "A project's logo image", params: ProjectParams,
      querystring: z.object({ v: z.string().max(64).optional() }),
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const { orgId, projectId } = req.params;
    demand(await orgSubject(sql, auth, orgId), "project.read");
    const [logo] = await sql<{ content_type: string; sha256: string; content: Buffer }[]>`
      SELECT l.content_type, l.sha256, l.content FROM project_logos l JOIN projects p ON p.id = l.project_id
      WHERE p.id = ${projectId} AND p.organization_id = ${orgId} AND p.archived_at IS NULL`;
    if (!logo) throw notFound("Logo");
    const current = !!req.query.v && logo.sha256.startsWith(req.query.v);
    return reply.header("content-type", logo.content_type).header("x-content-type-options", "nosniff")
      .header("cache-control", current ? "private, max-age=31536000, immutable" : "no-store").send(logo.content);
  });

  app.delete("/organizations/:orgId/projects/:projectId/logo", {
    schema: { tags: ["Projects"], summary: "Remove a project's logo", params: ProjectParams, response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const { orgId, projectId } = req.params;
    demand(await orgSubject(sql, auth, orgId), "project.update");
    await load(orgId, projectId);
    const removed = await sql`DELETE FROM project_logos WHERE project_id = ${projectId} RETURNING project_id`;
    if (removed.length) {
      await audit(sql, req, { organizationId: orgId, action: "project.logo.remove", targetType: "project", targetId: projectId, outcome: "success", metadata: {} });
    }
    return noContent(reply);
  });

  app.delete(
    "/organizations/:orgId/projects/:projectId",
    {
      schema: {
        tags: ["Projects"],
        summary: "Archive a project. Requires typing the project slug to confirm.",
        params: ProjectParams,
        body: z.object({ confirmSlug: z.string() }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "project.delete");
      const p = await load(req.params.orgId, req.params.projectId);
      if (req.body.confirmSlug !== p.slug) {
        throw new ApiError(400, "confirmation_mismatch", `Type "${p.slug}" to confirm.`);
      }
      await sql`UPDATE projects SET archived_at = now(), updated_at = now() WHERE id = ${p.id}`;
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "project.archive", targetType: "project", targetId: p.id,
        outcome: "success", metadata: { name: p.name },
      });
      return noContent(reply);
    },
  );
};
