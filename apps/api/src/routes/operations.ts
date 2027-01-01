import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess, type Scope } from "../access.js";
import { ErrorBody, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";

/**
 * How work that was queued on a node is going, for anyone who may see what it was done to. Starting a
 * service, for example, answers with an operation ID to follow here.
 *
 * Parameters and results stay out of the answer: they are for the node's agent and hold internal
 * details. Platform administrators can see those under /operations/:operationId.
 */
const OperationProgress = z.object({
  id: Id,
  kind: z.string(),
  status: z.enum(["queued", "dispatched", "succeeded", "failed", "timed_out", "cancelled"]),
  targetType: z.enum(["service", "database", "minecraft_server"]),
  targetId: Id,
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});

type Row = {
  id: string; kind: string; status: z.infer<typeof OperationProgress>["status"]; error: string | null; created_at: Date; finished_at: Date | null;
  service_id: string | null; database_id: string | null; database_project_id: string | null; server_id: string | null;
};

export const operationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  app.get("/organizations/:orgId/operations/:operationId", {
    schema: {
      tags: ["Operations"], summary: "How a queued action on a service, database or Minecraft server is going",
      params: z.object({ orgId: Id, operationId: Id }),
      response: { 200: OperationProgress, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const { orgId, operationId } = req.params;
    const subject = await orgSubject(sql, auth, orgId);
    // Joining on the organisation means an operation of another one, or on a node itself, isn't found.
    const [row] = await sql<Row[]>`
      SELECT o.id, o.kind, o.status, o.error, o.created_at, o.finished_at,
        s.id AS service_id, d.id AS database_id, d.project_id AS database_project_id, m.id AS server_id
      FROM operations o
      LEFT JOIN services s ON s.id::text = o.params->>'serviceId' AND s.organization_id = ${orgId} AND s.deleted_at IS NULL
      LEFT JOIN managed_databases d ON d.id::text = o.params->>'databaseId' AND d.organization_id = ${orgId} AND d.deleted_at IS NULL
      LEFT JOIN minecraft_servers m ON m.id::text = o.params->>'serverId' AND m.organization_id = ${orgId} AND m.deleted_at IS NULL
      WHERE o.id = ${operationId}`;

    // A database is seen by whoever may see its project.
    const target: { type: z.infer<typeof OperationProgress>["targetType"]; id: string; scope: Scope } | null =
      row?.service_id ? { type: "service", id: row.service_id, scope: { type: "service", id: row.service_id } }
        : row?.database_id ? { type: "database", id: row.database_id, scope: { type: "project", id: row.database_project_id! } }
          : row?.server_id ? { type: "minecraft_server", id: row.server_id, scope: { type: "minecraft_server", id: row.server_id } }
            : null;
    if (!row || !target) throw notFound("Operation");

    const permission = "service.view";
    const admin = (subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission));
    const allowed = admin || await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
      tokenOrganizationId: auth.tokenOrganizationId, orgId, target: target.scope, permission });
    if (!allowed) throw notFound("Operation");

    return {
      id: row.id, kind: row.kind, status: row.status, targetType: target.type, targetId: target.id,
      error: row.error, createdAt: isoReq(row.created_at), finishedAt: iso(row.finished_at),
    };
  });
};
