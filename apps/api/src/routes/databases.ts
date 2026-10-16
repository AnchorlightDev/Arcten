import { randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { sealValue } from "../secrets.js";
import { getBackupStorage } from "../backup-storage.js";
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
  serverMode: z.enum(["shared", "dedicated"]),
  status: z.enum(["provisioning", "running", "starting", "stopping", "stopped", "failed", "node_offline", "unknown"]),
  desiredState: z.enum(["running", "stopped"]), pendingAction: z.string().nullable(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean(), publicIp: z.string().nullable() }).nullable(),
  port: z.number(), address: z.string().nullable(), dbName: z.string(), username: z.string(), keyPrefix: z.string().nullable(),
  cpuMillis: z.number(), memoryBytes: z.number(), diskBytes: z.number(),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

type Row = {
  id: string; project_id: string; project_name: string; organization_id: string; name: string; slug: string;
  engine: Engine; version: string; image: string; db_name: string; username: string; port: number; server_id: string | null; server_mode: "shared" | "dedicated" | null;
  server_port: number | null; server_cpu_millis: number | null; server_memory_bytes: string | null;
  cpu_millis: number; memory_bytes: string; disk_bytes: string; desired_state: "running" | "stopped"; observed_state: string;
  pending_action: string | null; last_error: string | null;
  node_id: string | null; node_name: string | null; node_connected: boolean | null; node_ip: string | null; node_facts?: { internalIps?: string[] } | null;
  resource_version: string; created_at: Date; updated_at: Date;
};

function statusOf(r: Row): z.infer<typeof DatabaseOut>["status"] {
  if (r.node_id && r.node_connected === false) return "node_offline";
  const s = r.observed_state;
  return (["provisioning", "running", "starting", "stopping", "stopped", "failed"] as const).includes(s as never) ? (s as "running") : "unknown";
}

function toOut(r: Row): z.infer<typeof DatabaseOut> {
  const connectionIp = privateNodeIp(r.node_facts?.internalIps);
  return {
    id: r.id, projectId: r.project_id, projectName: r.project_name, organizationId: r.organization_id, name: r.name, slug: r.slug,
  engine: r.engine, engineName: ENGINE_INFO[r.engine].name, version: r.version, serverMode: r.server_mode ?? "dedicated",
    status: statusOf(r), desiredState: r.desired_state, pendingAction: r.pending_action,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected, publicIp: connectionIp } : null,
    port: r.port, address: connectionIp ? `${connectionIp}:${r.port}` : null, dbName: r.db_name, username: r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username,
    keyPrefix: r.engine === "redis" && r.server_mode === "shared" ? `${r.db_name}:` : null,
    cpuMillis: r.server_cpu_millis ?? r.cpu_millis, memoryBytes: Number(r.server_memory_bytes ?? r.memory_bytes), diskBytes: Number(r.disk_bytes),
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

function connectionString(engine: Engine, host: string, port: number, user: string, pw: string, db: string): string {
  const enc = encodeURIComponent(pw);
  if (engine === "redis") return `redis://${encodeURIComponent(user)}:${enc}@${host}:${port}`;
  const scheme = engine === "postgres" ? "postgresql" : "mysql";
  return `${scheme}://${encodeURIComponent(user)}:${enc}@${host}:${port}/${db}`;
}

function privateNodeIp(addresses: string[] | undefined): string | null {
  return addresses?.find((address) => {
    const p = address.split(".").map(Number);
    return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
      (p[0] === 10 || p[0] === 192 && p[1] === 168 || p[0] === 172 && p[1]! >= 16 && p[1]! <= 31);
  }) ?? null;
}

const OrgParams = z.object({ orgId: Id });
const DbParams = z.object({ orgId: Id, dbId: Id });

export const databaseRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const bus = () => app.agent.bus;

  const select = (where: ReturnType<typeof sql>) => sql<Row[]>`
    SELECT d.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip, n.facts AS node_facts,
      s.mode AS server_mode, s.port AS server_port, s.cpu_millis AS server_cpu_millis, s.memory_bytes AS server_memory_bytes
    FROM managed_databases d JOIN projects p ON p.id = d.project_id LEFT JOIN nodes n ON n.id = d.node_id
    LEFT JOIN database_servers s ON s.id = d.server_id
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
    { schema: { tags: ["Databases"], summary: "Database engines Arcten can run", params: OrgParams, response: { 200: z.object({ engines: z.array(z.object({ id: z.enum(ENGINES), name: z.string(), versions: z.array(z.string()) })) }), 404: ErrorBody } } },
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
          const st = await runOp<{ state: string }>(r, r.server_mode === "shared" ? "db.shared.status" : "db.status", r.server_mode === "shared" ? { serverId: r.server_id } : {}, auth.userId, 8);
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
          diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).default(5 * 1024 * MiB),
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
      const id = newId();
      const password = randomBytes(18).toString("base64url");
      const sealed = sealValue(mk, password, `db-password:${id}`);
      const suffix = id.replace(/-/g, "").slice(0, 8);
      const dbName = `${b.dbName.slice(0, 54)}_${suffix}`;
      const username = `${b.username.slice(0, 54)}_${suffix}`;
      const pools = await sql<{ id: string; node_id: string; node_name: string; version: string; image: string; port: number; cpu_millis: number; memory_bytes: string; admin_username: string }[]>`
        SELECT s.id, s.node_id, n.name AS node_name, s.version, s.image, s.port, s.cpu_millis, s.memory_bytes, s.admin_username
        FROM database_servers s JOIN nodes n ON n.id = s.node_id
        WHERE s.engine = ${b.engine} AND s.mode = 'shared' AND s.deleted_at IS NULL AND s.version = ${version}
          AND n.removed_at IS NULL AND n.connection_state = 'connected'
          AND (${b.nodeId ?? null}::uuid IS NULL OR s.node_id = ${b.nodeId ?? null}::uuid)
        ORDER BY s.created_at, s.id LIMIT 1`;
      let nodeId = pools[0]?.node_id ?? "";
      let placement: ReturnType<typeof place> | null = null;
      if (!nodeId) {
        const nodes = (await sql`
          SELECT n.*, host(n.public_ip) AS public_ip,
            coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
            coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
            coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
            (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
          FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
        const incompatible = await sql<{ node_id: string }[]>`SELECT node_id FROM database_servers WHERE engine = ${b.engine} AND mode = 'shared' AND deleted_at IS NULL`;
        const incompatibleIds = new Set(incompatible.map((row) => row.node_id));
        const candidates = nodes.filter((node) => !incompatibleIds.has(node.id));
        placement = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes + 1024 * MiB, ports: [], preferredRoles: ["database", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined }, candidates);
        if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
        nodeId = placement.chosen.nodeId;
      }

      let serverId = "";
      let serverPort = 0;
      let serverCpu = b.cpuMillis;
      let serverMemory = b.memoryBytes;
      let createServer = false;
      const proposedServerId = newId();
      let serverImage = pools[0]?.image ?? image;
      let adminUsername = pools[0]?.admin_username ?? (b.engine === "postgres" ? "arcten_admin" : b.engine === "redis" ? "default" : "root");
      const adminPassword = randomBytes(32).toString("base64url");
      const sealedAdmin = sealValue(mk, adminPassword, `db-server-password:${proposedServerId}`);
      let nodeName = pools[0]?.node_name ?? placement?.chosen?.nodeName ?? "";
      let opId = "";
      try {
        await sql.begin(async (tx) => {
          // A node-wide lock protects both one-pool-per-engine creation and
          // host-port allocation across different engines.
          await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-server:${nodeId}`}))`;
          const [pool] = await tx<{ id: string; version: string; image: string; port: number; cpu_millis: number; memory_bytes: string; admin_username: string }[]>`
            SELECT id, version, image, port, cpu_millis, memory_bytes, admin_username FROM database_servers
            WHERE node_id = ${nodeId} AND engine = ${b.engine} AND mode = 'shared' AND deleted_at IS NULL FOR UPDATE`;
          if (pool) {
            if (pool.version !== version) throw new ApiError(409, "database_pool_version", `This node already has a shared ${b.engine} ${pool.version} server. Choose that version or another node.`);
            serverId = pool.id; serverPort = pool.port; serverCpu = pool.cpu_millis; serverMemory = Number(pool.memory_bytes); serverImage = pool.image; adminUsername = pool.admin_username ?? adminUsername;
          } else {
            const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp' FOR UPDATE`).map((p) => p.port));
            for (let candidate = 15000; candidate <= 25000; candidate++) if (!used.has(candidate)) { serverPort = candidate; break; }
            if (!serverPort) throw new ApiError(409, "no_port", "No free port on that node.");
            serverId = proposedServerId; createServer = true;
            await tx`INSERT INTO database_servers (id, node_id, engine, version, image, mode, port, cpu_millis, memory_bytes, admin_username, admin_password_cipher, admin_key_version)
                     VALUES (${serverId}, ${nodeId}, ${b.engine}, ${version}, ${image}, 'shared', ${serverPort}, ${b.cpuMillis}, ${b.memoryBytes}, ${adminUsername}, ${sealedAdmin.cipher}, ${sealedAdmin.version})`;
            await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes) VALUES (${newId()}, ${nodeId}, 'database_server', ${serverId}, ${b.cpuMillis}, ${b.memoryBytes}, ${1024 * MiB})`;
            await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${nodeId}, ${serverPort}, 'tcp', 'database_server', ${serverId})`;
          }
          const [storage] = await tx<{ free_bytes: string | null; reserved_bytes: string }[]>`
            SELECT (SELECT disk_free_bytes FROM node_metrics WHERE node_id = ${nodeId} ORDER BY sampled_at DESC LIMIT 1)::text AS free_bytes,
                   coalesce((SELECT sum(disk_bytes) FROM resource_reservations WHERE node_id = ${nodeId}), 0)::text AS reserved_bytes`;
          if (storage?.free_bytes == null) throw new ApiError(409, "storage_metrics_unavailable", "Wait for the node to report disk capacity before creating a database.");
          if (b.diskBytes > Number(storage.free_bytes) - Number(storage.reserved_bytes)) {
            throw new ApiError(409, "no_storage_capacity", `The node has ${Math.max(0, Number(storage.free_bytes) - Number(storage.reserved_bytes))} bytes of unreserved disk; this database needs ${b.diskBytes}.`);
          }
          await tx`INSERT INTO managed_databases (id, project_id, organization_id, name, slug, node_id, engine, version, image, db_name, username,
                     password_cipher, password_key_version, port, cpu_millis, memory_bytes, disk_bytes, server_id, observed_state, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, ${b.engine}, ${version}, ${image}, ${dbName}, ${username},
                     ${sealed.cipher}, ${sealed.version}, ${serverPort}, ${serverCpu}, ${serverMemory}, ${b.diskBytes}, ${serverId}, 'provisioning', ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${newId()}, ${nodeId}, 'database', ${id}, 0, 0, ${b.diskBytes})`;
          opId = newId();
          const params = {
            databaseId: id, serverId, engine: b.engine, dbName, username,
            serverSlug: `db-${b.engine}`, version, image: serverImage, adminUsername, hostPort: serverPort, cpuMillis: serverCpu, memoryBytes: serverMemory,
            ...(b.engine === "redis" ? { sharedRedisAclVersion: 1 } : {}),
            $inject: { dbSecret: { databaseId: id }, dbServerSecret: { serverId } },
          };
          await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                   VALUES (${opId}, ${nodeId}, 'db.shared.provision', ${tx.json(params as never)}, ${auth.userId}, now() + interval '900 seconds')`;
          await tx`UPDATE managed_databases SET pending_operation_id = ${opId}, pending_action = 'provision' WHERE id = ${id}`;
          nodeName ||= (await tx<{ name: string }[]>`SELECT name FROM nodes WHERE id = ${nodeId}`).at(0)?.name ?? "";
          await audit(tx, req, { organizationId: req.params.orgId, action: "database.create", targetType: "managed_database", targetId: id, outcome: "success", metadata: { name: b.name, engine: b.engine, version, node: nodeName, port: serverPort, serverMode: "shared", serverId } });
        });
      } catch (err) {
        const e = err as { code?: string; constraint_name?: string };
        if (e.code === "23505") throw e.constraint_name?.startsWith("port_allocations") ? new ApiError(409, "port_taken", `Port ${serverPort} is already used.`) : new ApiError(409, "slug_taken", `A database called "${slug}" already exists in this project.`);
        throw err;
      }
      await bus().publish(nodeId, { type: "dispatch" });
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
      if (r.server_mode === "shared") throw new ApiError(409, "shared_server_control", "This database shares its engine server with other app databases. Stop or restart controls are disabled to avoid interrupting them.");
      const opId = newId();
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
        const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
        if (!active) throw notFound("Database");
        if (active.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the current ${active.pending_action} operation to finish.`);
        const [backup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status IN ('running', 'deleting') LIMIT 1`;
        if (backup) throw new ApiError(409, "backup_in_progress", "Wait for the active backup operation to finish before changing database state.");
        const [restore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending' LIMIT 1`;
        if (restore) throw new ApiError(409, "restore_in_progress", "Wait for the active restore to finish before changing database state.");
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${opId}, ${r.node_id}, ${`db.${a}`}, ${tx.json({ databaseId: r.id })}, ${auth.userId}, now() + interval '130 seconds')`;
        await tx`UPDATE managed_databases SET desired_state = ${a === "stop" ? "stopped" : "running"},
          observed_state = ${a === "stop" ? "stopping" : "starting"}, pending_operation_id = ${opId}, pending_action = ${a}, last_error = NULL, updated_at = now() WHERE id = ${r.id}`;
        await audit(tx, req, { organizationId: req.params.orgId, action: `database.${a}`, targetType: "managed_database", targetId: r.id, outcome: "success" });
      });
      await bus().publish(r.node_id, { type: "dispatch" });
      return reply.code(202).send({ operationId: opId });
    },
  );

  app.get(
    "/organizations/:orgId/databases/:dbId/connection",
    { schema: { tags: ["Databases"], summary: "Reveal private connection details (audited)", params: DbParams, response: { 200: z.object({ host: z.string().nullable(), port: z.number(), username: z.string(), password: z.string(), database: z.string(), keyPrefix: z.string().nullable(), connectionString: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "secret.reveal");
      const r = await load(req.params.orgId, req.params.dbId);
      const privateIp = privateNodeIp(r.node_facts?.internalIps);
      if (!privateIp) throw new ApiError(409, "private_address_unavailable", "This node has no reported private IPv4 address. Configure a private database bind address and ensure application nodes can route to it before revealing connection details.");
      const { openValue } = await import("../secrets.js");
      const [row] = await sql<{ password_cipher: Buffer; password_key_version: number }[]>`SELECT password_cipher, password_key_version FROM managed_databases WHERE id = ${r.id}`;
      const password = openValue(mk, row!.password_cipher, row!.password_key_version, `db-password:${r.id}`);
      const host = privateIp;
      await audit(sql, req, { organizationId: req.params.orgId, action: "database.connection.reveal", targetType: "managed_database", targetId: r.id, outcome: "success" });
      const username = r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username;
      return { host: privateIp, port: r.port, username, password, database: r.db_name, keyPrefix: r.engine === "redis" && r.server_mode === "shared" ? `${r.db_name}:` : null, connectionString: connectionString(r.engine, host, r.port, username, password, r.db_name) };
    },
  );

  const BackupOut = z.object({ id: Id, status: z.enum(["running", "succeeded", "failed", "deleting", "deleted"]), sizeBytes: z.number().nullable(), sha256: z.string().nullable(), offsite: z.boolean(), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() });
  const BackupSchedule = z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int(), nextRunAt: z.string().nullable() });
  app.get("/organizations/:orgId/database-backups", {
    schema: { tags: ["Database backups"], summary: "List off-node database backups available for recovery", params: OrgParams, response: { 200: z.object({ items: z.array(z.object({ backupId: Id, databaseId: Id, databaseName: z.string(), engine: z.enum(ENGINES), version: z.string(), nodeId: Id.nullable(), nodeName: z.string().nullable(), sizeBytes: z.number().nullable(), createdAt: z.string() })) }) } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    const rows = await sql<{ backup_id: string; database_id: string; database_name: string; engine: Engine; version: string; node_id: string | null; node_name: string | null; size_bytes: string | null; created_at: Date }[]>`
      SELECT b.id AS backup_id, d.id AS database_id, d.name AS database_name, d.engine, d.version, d.node_id, n.name AS node_name, b.size_bytes, b.created_at
      FROM database_backups b JOIN managed_databases d ON d.id = b.database_id LEFT JOIN nodes n ON n.id = d.node_id
      WHERE d.organization_id = ${req.params.orgId} AND d.deleted_at IS NULL AND b.status = 'succeeded' AND b.storage_key IS NOT NULL
      ORDER BY b.created_at DESC LIMIT 200`;
    return { items: rows.map((x) => ({ backupId: x.backup_id, databaseId: x.database_id, databaseName: x.database_name, engine: x.engine, version: x.version, nodeId: x.node_id, nodeName: x.node_name, sizeBytes: x.size_bytes == null ? null : Number(x.size_bytes), createdAt: isoReq(x.created_at) })) };
  });
  app.get("/organizations/:orgId/databases/:dbId/backups", {
    schema: { tags: ["Database backups"], summary: "List encrypted off-node database backups", params: DbParams, response: { 200: z.object({ items: z.array(BackupOut), schedule: BackupSchedule.nullable(), lastRestore: z.object({ status: z.enum(["pending", "succeeded", "failed"]), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() }).nullable() }), 404: ErrorBody } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    const r = await load(req.params.orgId, req.params.dbId);
    const items = await sql<{ id: string; status: "running" | "succeeded" | "failed" | "deleting" | "deleted"; size_bytes: string | null; sha256: string | null; storage_key: string | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT id, status, size_bytes, sha256, storage_key, error, created_at, finished_at FROM database_backups WHERE database_id = ${r.id} AND status <> 'deleted' ORDER BY created_at DESC LIMIT 100`;
    const [restore] = await sql<{ status: "pending" | "succeeded" | "failed"; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT status, error, created_at, finished_at FROM database_restores WHERE database_id = ${r.id} ORDER BY created_at DESC LIMIT 1`;
    const [schedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null }[]>`SELECT enabled, interval_hours, retention_count, next_run_at FROM database_backup_schedules WHERE database_id = ${r.id}`;
    return { items: items.map((b) => ({ id: b.id, status: b.status, sizeBytes: b.size_bytes == null ? null : Number(b.size_bytes), sha256: b.sha256, offsite: !!b.storage_key, error: b.error, createdAt: isoReq(b.created_at), finishedAt: iso(b.finished_at) })), schedule: schedule ? { enabled: schedule.enabled, intervalHours: schedule.interval_hours as 24 | 168, retentionCount: schedule.retention_count, nextRunAt: iso(schedule.next_run_at) } : null, lastRestore: restore ? { status: restore.status, error: restore.error, createdAt: isoReq(restore.created_at), finishedAt: iso(restore.finished_at) } : null };
  });

  app.put("/organizations/:orgId/databases/:dbId/backup-schedule", {
    schema: { tags: ["Database backups"], summary: "Configure automatic database backups and retention", params: DbParams, body: z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int().min(1).max(100) }), response: { 200: BackupSchedule, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "backups.manage");
    const r = await load(req.params.orgId, req.params.dbId);
    if (req.body.enabled && !(await getBackupStorage(sql, mk))) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const [schedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null }[]>`
      INSERT INTO database_backup_schedules (database_id, enabled, interval_hours, retention_count, next_run_at, updated_by)
      VALUES (${r.id}, ${req.body.enabled}, ${req.body.intervalHours}, ${req.body.retentionCount},
        CASE WHEN ${req.body.enabled} THEN now() + ${req.body.intervalHours + " hours"}::interval ELSE NULL END, ${auth.userId})
      ON CONFLICT (database_id) DO UPDATE SET enabled = EXCLUDED.enabled, interval_hours = EXCLUDED.interval_hours,
        retention_count = EXCLUDED.retention_count, next_run_at = EXCLUDED.next_run_at, updated_by = EXCLUDED.updated_by, updated_at = now()
      RETURNING enabled, interval_hours, retention_count, next_run_at`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "database.backup.schedule.update", targetType: "managed_database", targetId: r.id, outcome: "success", metadata: req.body });
    return { enabled: schedule!.enabled, intervalHours: schedule!.interval_hours as 24 | 168, retentionCount: schedule!.retention_count, nextRunAt: iso(schedule!.next_run_at) };
  });

  app.post("/organizations/:orgId/databases/:dbId/backups", {
    schema: { tags: ["Database backups"], summary: "Create an off-node logical database backup", params: DbParams, response: { 202: BackupOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "backups.manage");
    const r = await load(req.params.orgId, req.params.dbId);
    if (!r.node_id || !r.node_connected) throw new ApiError(409, "node_offline", "The database node must be connected to create a backup.");
    if (!(await getBackupStorage(sql, mk))) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!active) throw notFound("Database");
      if (active.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the current ${active.pending_action} operation to finish before creating a backup.`);
      const [busyBackup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status IN ('running', 'deleting') LIMIT 1`;
      if (busyBackup) throw new ApiError(409, "backup_in_progress", "A backup operation is already running for this database.");
      const [busyRestore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (busyRestore) throw new ApiError(409, "restore_in_progress", "Wait for the active database restore to finish before creating a backup.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${r.node_id!}, 'db.backup', ${tx.json({ databaseId: r.id, ...(r.server_mode === "shared" ? { serverId: r.server_id } : {}), engine: r.engine, dbName: r.db_name, username: r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username, ...(r.engine === "redis" ? { keyPrefix: r.server_mode === "shared" ? `${r.db_name}:` : "" } : {}), backupId: id, $inject: { dbSecret: { databaseId: r.id }, backupStorage: { databaseId: r.id, backupId: id, action: "upload" } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO database_backups (id, database_id, operation_id, requested_by, status) VALUES (${id}, ${r.id}, ${opId}, ${auth.userId}, 'running')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.backup.create", targetType: "managed_database", targetId: r.id, outcome: "success", metadata: { backupId: id, engine: r.engine } });
    });
    await bus().publish(r.node_id, { type: "dispatch" });
    return reply.code(202).send({ id, status: "running", sizeBytes: null, sha256: null, offsite: true, error: null, createdAt: new Date().toISOString(), finishedAt: null });
  });

  app.post("/organizations/:orgId/databases/:dbId/backups/:backupId/restore", {
    schema: { tags: ["Database backups"], summary: "Restore a database from an off-node logical backup", params: DbParams.extend({ backupId: Id }), body: z.object({ confirm: z.literal(true), targetConsumersStopped: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "backups.manage");
    const r = await load(req.params.orgId, req.params.dbId);
    if (!r.node_id || !r.node_connected) throw new ApiError(409, "node_offline", "The target database node must be connected before restore.");
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!active) throw notFound("Database");
      if (active.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the current ${active.pending_action} operation to finish before restoring a backup.`);
      const [b] = await tx<{ id: string; status: string; sha256: string | null; storage_key: string | null }[]>`
        SELECT id, status, sha256, storage_key FROM database_backups WHERE id = ${req.params.backupId} AND database_id = ${r.id} FOR UPDATE`;
      if (!b || b.status === "deleted") throw notFound("Database backup");
      if (b.status !== "succeeded" || !b.sha256 || !b.storage_key) throw new ApiError(409, "backup_not_ready", "Only completed off-node backups can be restored.");
      const [busyBackup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status IN ('running', 'deleting') LIMIT 1`;
      if (busyBackup) throw new ApiError(409, "backup_in_progress", "Wait for the active database backup to finish before restoring.");
      const [busyRestore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (busyRestore) throw new ApiError(409, "restore_in_progress", "A restore is already running for this database.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${r.node_id!}, 'db.restore', ${tx.json({ databaseId: r.id, ...(r.server_mode === "shared" ? { serverId: r.server_id } : {}), engine: r.engine, dbName: r.db_name, username: r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username, ...(r.engine === "redis" ? { keyPrefix: r.server_mode === "shared" ? `${r.db_name}:` : "" } : {}), backupId: b.id, sha256: b.sha256, $inject: { dbSecret: { databaseId: r.id }, backupStorage: { databaseId: r.id, backupId: b.id, action: "download", storageKey: b.storage_key } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO database_restores (id, database_id, backup_id, operation_id) VALUES (${id}, ${r.id}, ${b.id}, ${opId})`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.backup.restore", targetType: "managed_database", targetId: r.id, outcome: "success", metadata: { backupId: b.id, restoreId: id, targetConsumersStopped: req.body.targetConsumersStopped } });
    });
    await bus().publish(r.node_id, { type: "dispatch" });
    return reply.code(202).send({ restoreId: id });
  });

  app.post("/organizations/:orgId/databases/:dbId/restore-from-backup", {
    schema: { tags: ["Database backups"], summary: "Recover a database backup onto a different node", params: DbParams, body: z.object({ sourceBackupId: Id, confirm: z.literal(true), targetConsumersStopped: z.literal(true), sourceFenced: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "backups.manage");
    const target = await load(req.params.orgId, req.params.dbId);
    if (!target.node_id || !target.node_connected || target.observed_state !== "running" || target.pending_action) throw new ApiError(409, "target_unavailable", "The recovery database must be running and idle on a connected node.");
    const [source] = await sql<{ id: string; database_id: string; engine: Engine; version: string; db_name: string; server_mode: "shared" | "dedicated" | null; node_id: string | null; node_connected: boolean | null; desired_state: string; observed_state: string; pending_action: string | null; sha256: string | null; storage_key: string | null; status: string }[]>`
      SELECT b.id, b.database_id, d.engine, d.version, d.db_name, ds.mode AS server_mode, d.node_id,
             n.connection_state = 'connected' AS node_connected, d.desired_state, d.observed_state, d.pending_action,
             b.sha256, b.storage_key, b.status
      FROM database_backups b JOIN managed_databases d ON d.id = b.database_id LEFT JOIN database_servers ds ON ds.id = d.server_id
      LEFT JOIN nodes n ON n.id = d.node_id
      WHERE b.id = ${req.body.sourceBackupId} AND d.organization_id = ${req.params.orgId} AND d.deleted_at IS NULL`;
    if (!source || source.status === "deleted") throw notFound("Source backup");
    if (source.status !== "succeeded" || !source.sha256 || !source.storage_key) throw new ApiError(409, "backup_not_ready", "Choose a completed off-node backup.");
    if (source.node_connected && (source.desired_state !== "stopped" || source.observed_state !== "stopped" || source.pending_action)) {
      throw new ApiError(409, "source_not_fenced", "Stop the source database and wait until Arcten reports it stopped before recovering. If its node is unreachable, fence the source host outside Arcten first.");
    }
    if (source.database_id === target.id || source.node_id === target.node_id) throw new ApiError(409, "same_node_recovery", "Choose a backup from a database on a different node.");
    if (source.engine !== target.engine || source.version !== target.version) throw new ApiError(409, "recovery_engine_mismatch", "Create the recovery database with the same engine and version as the source backup.");
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      for (const databaseId of [...new Set([target.id, source.database_id])].sort()) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${databaseId}`}))`;
      }
      const [activeTarget] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${target.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!activeTarget) throw notFound("Database");
      if (activeTarget.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the target's ${activeTarget.pending_action} operation to finish before recovery.`);
      const [liveSourceDatabase] = await tx<{ node_connected: boolean | null; desired_state: string; observed_state: string; pending_action: string | null }[]>`
        SELECT n.connection_state = 'connected' AS node_connected, d.desired_state, d.observed_state, d.pending_action
        FROM managed_databases d LEFT JOIN nodes n ON n.id = d.node_id WHERE d.id = ${source.database_id} AND d.deleted_at IS NULL FOR UPDATE OF d`;
      if (!liveSourceDatabase) throw new ApiError(409, "source_unavailable", "The source database was removed while recovery was being prepared.");
      if (liveSourceDatabase.pending_action) throw new ApiError(409, "source_operation_in_progress", "Wait for the source database operation to finish before recovery.");
      if (liveSourceDatabase.node_connected && (liveSourceDatabase.desired_state !== "stopped" || liveSourceDatabase.observed_state !== "stopped")) {
        throw new ApiError(409, "source_not_fenced", "Stop the source database and wait until Arcten reports it stopped before recovering. If its node is unreachable, fence the source host outside Arcten first.");
      }
      const [liveSource] = await tx<{ id: string; database_id: string; sha256: string | null; storage_key: string | null; status: string }[]>`
        SELECT id, database_id, sha256, storage_key, status FROM database_backups WHERE id = ${source.id} FOR UPDATE`;
      if (!liveSource || liveSource.status !== "succeeded" || !liveSource.sha256 || !liveSource.storage_key) throw new ApiError(409, "backup_not_ready", "The source backup is being changed; choose a completed off-node backup.");
      const [busyBackup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${target.id} AND status IN ('running', 'deleting') LIMIT 1`;
      if (busyBackup) throw new ApiError(409, "backup_in_progress", "Wait for the target database backup operation to finish before recovering onto it.");
      const [busyRestore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${target.id} AND status = 'pending' LIMIT 1`;
      if (busyRestore) throw new ApiError(409, "restore_in_progress", "A restore is already running for this database.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${target.node_id!}, 'db.restore', ${tx.json({ databaseId: target.id, ...(target.server_mode === "shared" ? { serverId: target.server_id } : {}), engine: target.engine, dbName: target.db_name, username: target.engine === "redis" && target.server_mode !== "shared" ? "default" : target.username, ...(target.engine === "redis" ? { keyPrefix: target.server_mode === "shared" ? `${target.db_name}:` : "", sourceKeyPrefix: source.server_mode === "shared" ? `${source.db_name}:` : "" } : {}), backupId: liveSource.id, sha256: liveSource.sha256, $inject: { dbSecret: { databaseId: target.id }, backupStorage: { databaseId: liveSource.database_id, backupId: liveSource.id, action: "download", storageKey: liveSource.storage_key } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO database_restores (id, database_id, backup_id, operation_id) VALUES (${id}, ${target.id}, ${source.id}, ${opId})`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.backup.restore.cross_node", targetType: "managed_database", targetId: target.id, outcome: "success", metadata: { sourceDatabaseId: source.database_id, sourceBackupId: source.id, targetNodeId: target.node_id, targetConsumersStopped: req.body.targetConsumersStopped, sourceFenced: req.body.sourceFenced } });
    });
    await bus().publish(target.node_id, { type: "dispatch" });
    return reply.code(202).send({ restoreId: id });
  });

  app.delete("/organizations/:orgId/databases/:dbId/backups/:backupId", {
    schema: { tags: ["Database backups"], summary: "Delete an off-node database backup", params: DbParams.extend({ backupId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "backups.manage");
    const r = await load(req.params.orgId, req.params.dbId);
    let opId: string | null = null;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [b] = await tx<{ id: string; status: string; storage_key: string | null }[]>`
        SELECT id, status, storage_key FROM database_backups WHERE id = ${req.params.backupId} AND database_id = ${r.id} FOR UPDATE`;
      if (!b || b.status === "deleted") throw notFound("Database backup");
      if (b.status === "running" || b.status === "deleting") throw new ApiError(409, "backup_in_progress", "Wait for the backup operation to finish.");
      const [restore] = await tx`SELECT 1 FROM database_restores WHERE backup_id = ${b.id} AND status = 'pending' LIMIT 1`;
      if (restore) throw new ApiError(409, "restore_in_progress", "This backup is currently being restored.");
      if (b.storage_key) {
        if (!r.node_id) throw new ApiError(409, "not_placed", "The database node must be available to remove its off-node backup.");
        opId = newId();
        await tx`UPDATE database_backups SET status = 'deleting', cleanup_operation_id = ${opId} WHERE id = ${b.id}`;
        await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
          VALUES (${opId}, ${r.node_id}, 'db.backup.delete', ${tx.json({ databaseId: r.id, backupId: b.id,
            $inject: { backupStorage: { databaseId: r.id, backupId: b.id, action: "delete", storageKey: b.storage_key } },
          } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      } else {
        await tx`UPDATE database_backups SET status = 'deleted', deleted_at = now(), finished_at = coalesce(finished_at, now()) WHERE id = ${b.id}`;
      }
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.backup.delete", targetType: "database_backup", targetId: b.id, outcome: "success", metadata: { queued: !!opId } });
    });
    if (opId && r.node_id) await bus().publish(r.node_id, { type: "dispatch" });
    return noContent(reply);
  });

  app.delete(
    "/organizations/:orgId/databases/:dbId",
    { schema: { tags: ["Databases"], summary: "Delete a database and its data", params: DbParams, body: z.object({ confirmSlug: z.string() }), response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "database.delete");
      const r = await load(req.params.orgId, req.params.dbId);
      if (req.body.confirmSlug !== r.slug) throw new ApiError(400, "confirmation_mismatch", `Type ${r.slug} to confirm.`);
      // Reserve deletion before touching the engine so backup, restore, and
      // lifecycle requests cannot race the destructive logical-database drop.
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
        const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
        if (!active) throw notFound("Database");
        if (active.pending_action && active.pending_action !== "delete") throw new ApiError(409, "operation_in_progress", `Wait for the current ${active.pending_action} operation to finish before deleting this database.`);
        const [restore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending' LIMIT 1`;
        if (restore) throw new ApiError(409, "restore_in_progress", "Wait for the active database restore to finish before deleting this database.");
        const [storedBackups] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status <> 'deleted' LIMIT 1`;
        if (storedBackups) throw new ApiError(409, "database_backups_exist", "Delete this database's off-node backups before deleting the database.");
        if (!active.pending_action) await tx`UPDATE managed_databases SET pending_action = 'delete', updated_at = now() WHERE id = ${r.id}`;
      });
      // A failed or timed-out drop retains the reservation. The drop operation
      // is idempotent, so retrying this request safely completes the deletion.
      if (r.server_mode === "shared" && r.node_id && r.server_id) {
        const timeoutSeconds = r.engine === "redis" ? 300 : 60;
        await runOp(r, "db.shared.drop", { serverId: r.server_id, engine: r.engine, dbName: r.db_name, username: r.username }, auth.userId, timeoutSeconds);
      }
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
        const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
        if (!active) throw notFound("Database");
        if (active.pending_action !== "delete") throw new ApiError(409, "operation_in_progress", "The database deletion reservation changed; retry the request after reloading.");
        await tx`UPDATE managed_databases SET deleted_at = now(), desired_state = 'stopped', pending_action = NULL, updated_at = now() WHERE id = ${r.id}`;
        await tx`UPDATE database_backup_schedules SET enabled = false, next_run_at = NULL, updated_at = now() WHERE database_id = ${r.id}`;
        await tx`DELETE FROM resource_reservations WHERE owner_type = 'database' AND owner_id = ${r.id}`;
        await tx`DELETE FROM port_allocations WHERE owner_type = 'database' AND owner_id = ${r.id}`;
        await audit(tx, req, { organizationId: req.params.orgId, action: "database.delete", targetType: "managed_database", targetId: r.id, outcome: "success", metadata: { name: r.name } });
      });
      if (r.node_id && r.server_mode !== "shared") await queueOp(r.node_id, "db.remove", { databaseId: r.id, deleteData: true }, auth.userId, 86_400);
      return noContent(reply);
    },
  );
};
