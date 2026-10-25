import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import type { Sql } from "../db.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { mcHelpers } from "./minecraft-common.js";
import { Id, isoReq } from "../schemas.js";
import { newId } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict, reachableFreePort } from "../port-finder.js";

const Params = z.object({ orgId: Id, serverId: Id });
const Protocol = z.enum(["tcp", "udp"]);
const Exposure = z.enum(["public", "private"]);

// Default pool for automatic assignment, kept clear of the Minecraft game-port range.
const AUTO_MIN = 30000;
const AUTO_MAX = 40000;
const MAX_PER_SERVER = 10;

async function requireManage(sql: Sql, auth: AuthContext, orgId: string, serverId: string) {
  const s = await orgSubject(sql, auth, orgId);
  if ((s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes("ports.allocate"))) return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_server", id: serverId }, permission: "ports.allocate" })) return;
  throw forbidden("ports.allocate");
}

const restartRequired = (r: { config_changed_at: Date | null; applied_at: Date | null }) =>
  !!(r.config_changed_at && (!r.applied_at || r.config_changed_at > r.applied_at));

export const mcPortRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const { load } = mcHelpers(app);

  const list = (serverId: string) => sql<
    { id: string; label: string; protocol: "tcp" | "udp"; port: number; container_port: number | null; exposure: "public" | "private"; created_at: Date }[]
  >`SELECT id, label, protocol, port, container_port, exposure, created_at FROM port_allocations
    WHERE owner_type = 'mc_extra' AND owner_id = ${serverId} ORDER BY port`;

  app.get(
    "/organizations/:orgId/minecraft/:serverId/ports",
    {
      schema: {
        tags: ["Ports"],
        summary: "Additional ports allocated to a server",
        params: Params,
        response: {
          200: z.object({
            host: z.string().nullable(),
            restartRequired: z.boolean(),
            ports: z.array(z.object({ id: Id, label: z.string(), protocol: Protocol, hostPort: z.number(), containerPort: z.number().nullable(), exposure: Exposure, createdAt: z.string() })),
          }),
          403: ErrorBody, 404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId); // membership / 404 semantics
      const r = await load(req.params.orgId, req.params.serverId);
      const rows = await list(req.params.serverId);
      return {
        host: r.node_ip ?? null,
        restartRequired: restartRequired(r),
        ports: rows.map((p) => ({ id: p.id, label: p.label, protocol: p.protocol, hostPort: p.port, containerPort: p.container_port, exposure: p.exposure, createdAt: isoReq(p.created_at) })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/:serverId/ports",
    {
      schema: {
        tags: ["Ports"],
        summary: "Allocate an additional port (takes effect on the next restart)",
        params: Params,
        body: z.object({
          protocol: Protocol,
          port: z.number().int().min(1024).max(65535).optional(),
          containerPort: z.number().int().min(1).max(65535),
          exposure: Exposure.default("public"),
          label: z.string().max(80).default(""),
        }),
        response: { 201: z.object({ id: Id, hostPort: z.number(), restartRequired: z.boolean() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      const r = await load(req.params.orgId, req.params.serverId);
      if (!r.node_id) throw new ApiError(409, "not_placed", "This server isn't placed on a node yet.");
      const nodeId = r.node_id;
      const b = req.body;
      if (r.network_id && b.exposure === "public") throw new ApiError(409, "network_backend_public_port", "Additional ports on a Velocity backend must be private so players cannot bypass proxy authentication.");

      const id = newId();
      const live = await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId);
      let preferred = 0;
      if (!b.port && b.protocol === "tcp" && b.exposure === "public") {
        const allocated = new Set((await sql<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp'`).map((x) => x.port));
        preferred = (await reachableFreePort(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId, AUTO_MIN, AUTO_MAX, allocated, live)).port ?? 0;
      }
      const hostPort = await sql.begin(async (tx) => {
        const count = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM port_allocations WHERE owner_type = 'mc_extra' AND owner_id = ${req.params.serverId}`;
        if ((count[0]?.n ?? 0) >= MAX_PER_SERVER) throw new ApiError(409, "port_quota", `A server may have at most ${MAX_PER_SERVER} additional ports.`);

        const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = ${b.protocol} FOR UPDATE`).map((x) => x.port));
        let port = b.port ?? 0;
        if (port) {
          const conflict = portConflict(port, b.protocol, used, live, r.node_name ?? "the node");
          if (conflict) throw new ApiError(409, "port_in_use", conflict);
        } else {
          port = preferred && !used.has(preferred) ? preferred : firstFreePort(AUTO_MIN, AUTO_MAX, b.protocol, used, live) ?? 0;
          if (!port) throw new ApiError(409, "no_port", "No free port in the automatic range on that node.");
        }
        try {
          await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id, label, container_port, exposure)
                   VALUES (${id}, ${nodeId}, ${port}, ${b.protocol}, 'mc_extra', ${req.params.serverId}, ${b.label}, ${b.containerPort}, ${b.exposure})`;
        } catch (err) {
          if ((err as { code?: string }).code === "23505") throw new ApiError(409, "port_in_use", `${b.protocol.toUpperCase()} port ${port} is already allocated on that node.`);
          throw err;
        }
        // Signal that the container must be recreated to publish the new mapping.
        await tx`UPDATE minecraft_servers SET config_changed_at = now(), updated_at = now() WHERE id = ${req.params.serverId}`;
        await audit(tx, req, { organizationId: req.params.orgId, action: "port.allocate", targetType: "port_allocation", targetId: id, outcome: "success", metadata: { protocol: b.protocol, port, containerPort: b.containerPort, serverId: req.params.serverId } });
        return port;
      });

      return reply.code(201).send({ id, hostPort, restartRequired: true });
    },
  );

  app.delete(
    "/organizations/:orgId/minecraft/:serverId/ports/:portId",
    {
      schema: { tags: ["Ports"], summary: "Release an additional port (takes effect on the next restart)", params: Params.extend({ portId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManage(sql, auth, req.params.orgId, req.params.serverId);
      await load(req.params.orgId, req.params.serverId);
      const res = await sql`DELETE FROM port_allocations
        WHERE id = ${req.params.portId} AND owner_type = 'mc_extra' AND owner_id = ${req.params.serverId} RETURNING port, protocol`;
      if (!res.length) throw notFound("Port allocation");
      await sql`UPDATE minecraft_servers SET config_changed_at = now(), updated_at = now() WHERE id = ${req.params.serverId}`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "port.release", targetType: "port_allocation", targetId: req.params.portId, outcome: "success", metadata: { port: res[0]!.port, protocol: res[0]!.protocol } });
      return noContent(reply);
    },
  );
};
