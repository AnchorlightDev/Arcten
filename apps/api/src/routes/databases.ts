import { randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { sealValue } from "../secrets.js";
import { toCapacity } from "./nodes.js";

const MiB = 1024 * 1024;
const ENGINES = ["postgres", "mysql", "mariadb", "redis"] as const;
type Engine = (typeof ENGINES)[number];

const ENGINE_INFO: Record<Engine, { name: string; repo: string; versions: string[]; port: number }> = {
  postgres: { name: "PostgreSQL", repo: "postgres", versions: ["17", "16", "15"], port: 5432 },
  mysql: { name: "MySQL", repo: "mysql", versions: ["8.4", "8.0"], port: 3306 },
  mariadb: { name: "MariaDB", repo: "mariadb", versions: ["11", "10.11"], port: 3306 },
  redis: { name: "Redis", repo: "redis", versions: ["7", "7.2"], port: 6379 },
};

const VERSION = /^[0-9][0-9A-Za-z.\-_]{0,30}$/;
const Identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/i, "Letters, numbers and underscores");

export const DatabaseOut = z.object({
  id: Id, projectId: Id, projectName: z.string(), organizationId: Id, name: z.string(), slug: z.string(),
  engine: z.enum(ENGINES), engineName: z.string(), version: z.string(),
  status: z.enum(["provisioning", "running", "starting", "stopping", "stopped", "failed", "node_offline", "unknown"]),
  desiredState: z.enum(["running", "stopped"]), pendingAction: z.string().nullable(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean(), publicIp: z.string().nullable() }).nullable(),
  port: z.number(), address: z.string().nullable(), dbName: z.string(), username: z.string(),
  cpuMillis: z.number(), memoryBytes: z.number(),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

type Row = {
  id: string; project_id: string; project_name: string; organization_id: string; name: string; slug: string;
  engine: Engine; version: string; image: string; db_name: string; username: string; port: number;
  cpu_millis: number; memory_bytes: string; desired_state: "running" | "stopped"; observed_state: string;
  pending_action: string | null; last_error: string | null;
  node_id: string | null; node_name: string | null; node_connected: boolean | null; node_ip: string | null;
  resource_version: string; created_at: Date; updated_at: Date;
};

function statusOf(r: Row): z.infer<typeof DatabaseOut>["status"] {
  if (r.node_id && r.node_connected === false) return "node_offline";
  const s = r.observed_state;
  return (["provisioning", "running", "starting", "stopping", "stopped", "failed"] as const).includes(s as never) ? (s as "running") : "unknown";
}

function toOut(r: Row): z.infer<typeof DatabaseOut> {
  return {
    id: r.id, projectId: r.project_id, projectName: r.project_name, organizationId: r.organization_id, name: r.name, slug: r.slug,
    engine: r.engine, engineName: ENGINE_INFO[r.engine].name, version: r.version,
    status: statusOf(r), desiredState: r.desired_state, pendingAction: r.pending_action,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected, publicIp: r.node_ip } : null,
    port: r.port, address: r.node_ip ? `${r.node_ip}:${r.port}` : null, dbName: r.db_name, username: r.username,
    cpuMillis: r.cpu_millis, memoryBytes: Number(r.memory_bytes),
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

function connectionString(engine: Engine, host: string, port: number, user: string, pw: string, db: string): string {
  const enc = encodeURIComponent(pw);
  if (engine === "redis") return `redis://default:${enc}@${host}:${port}`;
  const scheme = engine === "postgres" ? "postgresql" : "mysql";
  return `${scheme}://${encodeURIComponent(user)}:${enc}@${host}:${port}/${db}`;
}

const OrgParams = z.object({ orgId: Id });
const DbParams = z.object({ orgId: Id, dbId: Id });

export const databaseRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const bus = () => app.agent.bus;

  const select = (where: ReturnType<typeof sql>) => sql<Row[]>`
    SELECT d.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip
    FROM managed_databases d JOIN projects p ON p.id = d.project_id LEFT JOIN nodes n ON n.id = d.node_id
    WHERE d.deleted_at IS NULL AND ${where} ORDER BY p.name, d.name`;

  async function load(orgId: string, dbId: string) {
    const [r] = await select(sql`d.id = ${dbId} AND d.organization_id = ${orgId}`);
    if (!r) throw notFound("Database");
    return r;
  }

  async function queueOp(nodeId: string, kind: string, params: Record<string, unknown>, userId: string | null, deadlineS = 120) {
    const id = newId();
    await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${id}, ${nodeId}, ${kind}, ${sql.json(params as never)}, ${userId}, now() + ${deadlineS + " seconds"}::interval)`;
    await bus().publish(nodeId, { type: "dispatch" });
    return id;
  }

  async function runOp<T>(r: Row, kind: string, params: Record<string, unknown>, userId: string, timeoutS = 15): Promise<T> {
    if (!r.node_id) throw new ApiError(409, "not_placed", "This database isn't placed on a node.");
    if (!r.node_connected) throw new ApiError(409, "node_offline", `${r.node_name ?? "The node"} is offline. Try again when it reconnects.`);
    const opId = await queueOp(r.node_id, kind, { databaseId: r.id, ...params }, userId, timeoutS + 10);
    for (let i = 0; i < timeoutS * 10; i++) {
      const [o] = await sql<{ status: string; result: T; error: string | null }[]>`SELECT status, result, error FROM operations WHERE id = ${opId}`;
      if (o?.status === "succeeded") return o.result;
      if (o?.status === "failed" || o?.status === "timed_out") throw new ApiError(409, "operation_failed", o.error ?? "The node couldn't complete that.");
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new ApiError(504, "operation_timeout", "The node didn't answer in time.");
  }

  // ── Catalogue ─────────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/databases/engines",
    { schema: { tags: ["Databases"], summary: "Database engines Lodestar can run", params: OrgParams, response: { 200: z.object({ engines: z.array(z.object({ id: z.enum(ENGINES), name: z.string(), versions: z.array(z.string()) })) }), 404: ErrorBody } } },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      return { engines: ENGINES.map((e) => ({ id: e, name: ENGINE_INFO[e].name, versions: ENGINE_INFO[e].versions })) };
    },
  );

  app.get(
    "/organizations/:orgId/databases",
    { schema: { tags: ["Databases"], summary: "List managed databases", params: OrgParams, querystring: z.object({ projectId: Id.optional() }), response: { 200: z.object({ items: z.array(DatabaseOut) }), 404: ErrorBody } } },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      const rows = await select(req.query.projectId ? sql`d.organization_id = ${req.params.orgId} AND d.project_id = ${req.query.projectId}` : sql`d.organization_id = ${req.params.orgId}`);
      return { items: rows.map(toOut) };
    },
  );

  app.get(
    "/organizations/:orgId/databases/:dbId",
    { schema: { tags: ["Databases"], summary: "Get a database (refreshes live state when the node is online)", params: DbParams, response: { 200: DatabaseOut, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "project.read");
      const r = await load(req.params.orgId, req.params.dbId);
      if (r.node_id && r.node_connected && !r.pending_action) {
        try {
          const st = await runOp<{ state: string }>(r, "db.status", {}, auth.userId, 8);
          const observed = st.state === "running" ? "running" : st.state === "exited" || st.state === "created" ? "stopped" : st.state === "absent" ? "unknown" : st.state;
          if (observed !== r.observed_state) {
            await sql`UPDATE managed_databases SET observed_state = ${observed}, observed_at = now() WHERE id = ${r.id}`;
            r.observed_state = observed;
          }
        } catch { /* node busy — show stored state */ }
      }
      return toOut(r);
    },
  );

  app.post(
    "/organizations/:orgId/projects/:projectId/databases",
    {
      schema: {
        tags: ["Databases"],
        summary: "Create a managed database (places it, provisions it, starts it)",
        params: z.object({ orgId: Id, projectId: Id }),
        body: z.object({
          name: z.string().trim().min(1).max(60),
          engine: z.enum(ENGINES),
          version: z.string().trim().min(1).max(32).optional(),
          dbName: Identifier.default("app"),
          username: Identifier.default("app"),
          cpuMillis: z.number().int().min(100).max(32000).default(500),
          memoryBytes: z.number().int().min(64 * MiB).max(64 * 1024 * MiB).default(512 * MiB),
          nodeId: Id.optional(),
        }),
        response: { 201: DatabaseOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
      const b = req.body;
      const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
      if (!project) throw notFound("Project");
      const slug = slugify(b.name).slice(0, 40).replace(/-$/, "");
      if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");
      const info = ENGINE_INFO[b.engine];
      const version = b.version ?? info.versions[0]!;
      if (!VERSION.test(version)) throw new ApiError(400, "validation_failed", "Invalid version.");
      const image = `${info.repo}:${version}`;

      const nodes = (await sql`
        SELECT n.*, host(n.public_ip) AS public_ip,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
          (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
        FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
      const placement = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: 0, ports: [], preferredRoles: ["database", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined }, nodes);
      if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
      const nodeId = placement.chosen.nodeId;

      const id = newId();
      const password = randomBytes(18).toString("base64url");
      const sealed = sealValue(mk, password, `db-password:${id}`);
      let port = 0;
      try {
        await sql.begin(async (tx) => {
          const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp' FOR UPDATE`).map((p) => p.port));
          for (let p = 15000; p <= 25000; p++) if (!used.has(p)) { port = p; break; }
          if (!port) throw new ApiError(409, "no_port", "No free port on that node.");
          await tx`INSERT INTO managed_databases (id, project_id, organization_id, name, slug, node_id, engine, version, image, db_name, username,
                     password_cipher, password_key_version, port, cpu_millis, memory_bytes, observed_state, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, ${b.engine}, ${version}, ${image}, ${b.dbName}, ${b.username},
                     ${sealed.cipher}, ${sealed.version}, ${port}, ${b.cpuMillis}, ${b.memoryBytes}, 'provisioning', ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes) VALUES (${newId()}, ${nodeId}, 'database', ${id}, ${b.cpuMillis}, ${b.memoryBytes})`;
          await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${nodeId}, ${port}, 'tcp', 'database', ${id})`;
          await audit(tx, req, { organizationId: req.params.orgId, action: "database.create", targetType: "managed_database", targetId: id, outcome: "success", metadata: { name: b.name, engine: b.engine, version, node: placement.chosen!.nodeName, port } });
        });
      } catch (err) {
        const e = err as { code?: string; constraint_name?: string };
        if (e.code === "23505") throw e.constraint_name?.startsWith("port_allocations") ? new ApiError(409, "port_taken", `Port ${port} is already used.`) : new ApiError(409, "slug_taken", `A database called "${slug}" already exists in this project.`);
        throw err;
      }

      const opId = await queueOp(nodeId, "db.provision", {
        databaseId: id, slug, engine: b.engine, image, dbName: b.dbName, username: b.username,
        hostPort: port, cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, start: true,
        $inject: { dbSecret: { databaseId: id } },
      }, auth.userId, 900);
      await sql`UPDATE managed_databases SET pending_operation_id = ${opId}, pending_action = 'provision' WHERE id = ${id}`;
      return reply.code(201).send(toOut(await load(req.params.orgId, id)));
    },
  );

  app.post(
    "/organizations/:orgId/databases/:dbId/actions/:action",
    { schema: { tags: ["Databases"], summary: "Start, stop or restart a database", params: DbParams.extend({ action: z.enum(["start", "stop", "restart"]) }), response: { 202: z.object({ operationId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
      const r = await load(req.params.orgId, req.params.dbId);
      if (!r.node_id) throw new ApiError(409, "not_placed", "This database isn't on a node.");
      const a = req.params.action;
      const opId = await queueOp(r.node_id, `db.${a}`, { databaseId: r.id }, auth.userId, 120);
      await sql`UPDATE managed_databases SET desired_state = ${a === "stop" ? "stopped" : "running"},
                observed_state = ${a === "stop" ? "stopping" : "starting"}, pending_operation_id = ${opId}, pending_action = ${a}, last_error = NULL, updated_at = now() WHERE id = ${r.id}`;
      await audit(sql, req, { organizationId: req.params.orgId, action: `database.${a}`, targetType: "managed_database", targetId: r.id, outcome: "success" });
      return reply.code(202).send({ operationId: opId });
    },
  );

  app.get(
    "/organizations/:orgId/databases/:dbId/connection",
    { schema: { tags: ["Databases"], summary: "Reveal connection details (audited)", params: DbParams, response: { 200: z.object({ host: z.string().nullable(), port: z.number(), username: z.string(), password: z.string(), database: z.string(), connectionString: z.string() }), 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "secret.reveal");
      const r = await load(req.params.orgId, req.params.dbId);
      const { openValue } = await import("../secrets.js");
      const [row] = await sql<{ password_cipher: Buffer; password_key_version: number }[]>`SELECT password_cipher, password_key_version FROM managed_databases WHERE id = ${r.id}`;
      const password = openValue(mk, row!.password_cipher, row!.password_key_version, `db-password:${r.id}`);
      const host = r.node_ip ?? "<node-ip>";
      await audit(sql, req, { organizationId: req.params.orgId, action: "database.connection.reveal", targetType: "managed_database", targetId: r.id, outcome: "success" });
      return { host: r.node_ip, port: r.port, username: r.username, password, database: r.db_name, connectionString: connectionString(r.engine, host, r.port, r.username, password, r.db_name) };
    },
  );

  app.delete(
    "/organizations/:orgId/databases/:dbId",
    { schema: { tags: ["Databases"], summary: "Delete a database and its data", params: DbParams, body: z.object({ confirmSlug: z.string() }), response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "database.delete");
      const r = await load(req.params.orgId, req.params.dbId);
      if (req.body.confirmSlug !== r.slug) throw new ApiError(400, "confirmation_mismatch", `Type ${r.slug} to confirm.`);
      await sql.begin(async (tx) => {
        await tx`UPDATE managed_databases SET deleted_at = now(), desired_state = 'stopped', updated_at = now() WHERE id = ${r.id}`;
        await tx`DELETE FROM resource_reservations WHERE owner_type = 'database' AND owner_id = ${r.id}`;
        await tx`DELETE FROM port_allocations WHERE owner_type = 'database' AND owner_id = ${r.id}`;
        await audit(tx, req, { organizationId: req.params.orgId, action: "database.delete", targetType: "managed_database", targetId: r.id, outcome: "success", metadata: { name: r.name } });
      });
      if (r.node_id) await queueOp(r.node_id, "db.remove", { databaseId: r.id, deleteData: true }, auth.userId, 86_400);
      return noContent(reply);
    },
  );
};
