import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { ErrorBody, orgSubject, requireAuth } from "../http.js";
import { Id } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });
const SearchResult = z.object({
  id: Id,
  type: z.enum(["project", "service", "minecraft", "network", "database"]),
  name: z.string(),
  subtitle: z.string(),
  href: z.string(),
});

type Candidate = { id: string; project_id: string; name: string; slug: string; project_name: string };

export const searchRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  app.get("/organizations/:orgId/search", {
    schema: {
      tags: ["Search"],
      summary: "Search visible projects and workloads in an organisation",
      params: OrgParams,
      querystring: z.object({ q: z.string().trim().min(2).max(80) }),
      response: { 200: z.object({ items: z.array(SearchResult) }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const { q } = req.query;
    const [projects, services, minecraft, networks, databases] = await Promise.all([
      sql<Candidate[]>`SELECT p.id, p.id AS project_id, p.name, p.slug, p.name AS project_name
        FROM projects p WHERE p.organization_id = ${req.params.orgId} AND p.archived_at IS NULL AND NOT p.is_default
          AND (position(lower(${q}) in lower(p.name)) > 0 OR position(lower(${q}) in lower(p.slug)) > 0)
        ORDER BY lower(p.name), p.id LIMIT 6`,
      sql<Candidate[]>`SELECT s.id, s.project_id, s.name, s.slug, p.name AS project_name FROM services s
        JOIN projects p ON p.id = s.project_id WHERE s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL AND p.archived_at IS NULL
          AND (position(lower(${q}) in lower(s.name)) > 0 OR position(lower(${q}) in lower(s.slug)) > 0)
        ORDER BY lower(s.name), s.id LIMIT 6`,
      sql<Candidate[]>`SELECT m.id, m.project_id, m.name, m.slug, p.name AS project_name FROM minecraft_servers m
        JOIN projects p ON p.id = m.project_id WHERE m.organization_id = ${req.params.orgId} AND m.deleted_at IS NULL AND p.archived_at IS NULL
          AND (position(lower(${q}) in lower(m.name)) > 0 OR position(lower(${q}) in lower(m.slug)) > 0)
        ORDER BY lower(m.name), m.id LIMIT 6`,
      sql<Candidate[]>`SELECT n.id, n.project_id, n.name, n.slug, p.name AS project_name FROM minecraft_networks n
        JOIN projects p ON p.id = n.project_id WHERE n.organization_id = ${req.params.orgId} AND n.deleted_at IS NULL AND p.archived_at IS NULL
          AND (position(lower(${q}) in lower(n.name)) > 0 OR position(lower(${q}) in lower(n.slug)) > 0)
        ORDER BY lower(n.name), n.id LIMIT 6`,
      sql<Candidate[]>`SELECT d.id, d.project_id, d.name, d.slug, p.name AS project_name FROM managed_databases d
        JOIN projects p ON p.id = d.project_id WHERE d.organization_id = ${req.params.orgId} AND d.deleted_at IS NULL AND p.archived_at IS NULL
          AND (position(lower(${q}) in lower(d.name)) > 0 OR position(lower(${q}) in lower(d.slug)) > 0)
        ORDER BY lower(d.name), d.id LIMIT 6`,
    ]);

    const items: z.infer<typeof SearchResult>[] = [];
    const add = async (rows: Candidate[], type: z.infer<typeof SearchResult>["type"], targetType: "project" | "service" | "minecraft_server" | "minecraft_network") => {
      for (const row of rows) {
        const resource = targetType === "project" ? row.project_id : row.id;
        if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId: req.params.orgId,
          target: { type: targetType, id: resource }, permission: "service.view" })) continue;
        const href = type === "project" ? `/projects/${row.id}`
          : type === "service" ? `/services/${row.id}`
          : type === "minecraft" ? `/minecraft/${row.id}`
          : type === "network" ? `/networks/${row.id}` : `/databases/${row.id}`;
        items.push({ id: row.id, type, name: row.name, subtitle: type === "project" ? row.slug : `${row.project_name} · ${type === "minecraft" ? "Minecraft server" : type}`, href });
      }
    };
    await Promise.all([
      add(projects, "project", "project"), add(services, "service", "service"),
      add(minecraft, "minecraft", "minecraft_server"), add(networks, "network", "minecraft_network"),
      add(databases, "database", "project"),
    ]);
    return { items: items.slice(0, 20) };
  });
};
