import { randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, requireProductionConfirmation, type AuthContext } from "../http.js";
import { allocatable, diskSafetyReserveBytes, place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict } from "../port-finder.js";
import { openValue, sealValue } from "../secrets.js";
import { getBackupStorage } from "../backup-storage.js";
import { emitDatabaseUpdate } from "../event-bus.js";
import { lockMovingServices, moveServiceToOrganization, type MovingService } from "../organization-transfer.js";
import { requireStepUp } from "../step-up.js";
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
  storageQuotaState: z.enum(["enforced", "pending", "unavailable"]), storageQuotaError: z.string().nullable(),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

type Row = {
  id: string; project_id: string; project_name: string; organization_id: string; name: string; slug: string;
  engine: Engine; version: string; image: string; db_name: string; username: string; port: number; server_id: string | null; server_mode: "shared" | "dedicated" | null;
  server_port: number | null; server_cpu_millis: number | null; server_memory_bytes: string | null; server_bind_ip: string | null;
  cpu_millis: number; memory_bytes: string; disk_bytes: string; desired_state: "running" | "stopped"; observed_state: string;
  pending_action: string | null; last_error: string | null;
  node_id: string | null; node_name: string | null; node_connected: boolean | null; node_ip: string | null;
  resource_version: string; created_at: Date; updated_at: Date;
  volume_quota_applied_at: Date | null; volume_quota_last_error: string | null;
  server_volume_quota_applied_at: Date | null; server_volume_quota_last_error: string | null;
  node_facts: { databaseVolumeQuotaSupported?: boolean } | null;
};

function statusOf(r: Row): z.infer<typeof DatabaseOut>["status"] {
  if (r.node_id && r.node_connected === false) return "node_offline";
  const s = r.observed_state;
  return (["provisioning", "running", "starting", "stopping", "stopped", "failed"] as const).includes(s as never) ? (s as "running") : "unknown";
}

function toOut(r: Row): z.infer<typeof DatabaseOut> {
  const connectionIp = r.server_bind_ip ? privateNodeIp([r.server_bind_ip]) : null;
  const quotaAppliedAt = r.server_mode === "shared" ? r.server_volume_quota_applied_at : r.volume_quota_applied_at;
  const quotaError = r.server_mode === "shared" ? r.server_volume_quota_last_error : r.volume_quota_last_error;
  return {
    id: r.id, projectId: r.project_id, projectName: r.project_name, organizationId: r.organization_id, name: r.name, slug: r.slug,
  engine: r.engine, engineName: ENGINE_INFO[r.engine].name, version: r.version, serverMode: r.server_mode ?? "dedicated",
    status: statusOf(r), desiredState: r.desired_state, pendingAction: r.pending_action,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected, publicIp: connectionIp } : null,
    port: r.port, address: connectionIp ? `${connectionIp}:${r.port}` : null, dbName: r.db_name, username: r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username,
    keyPrefix: r.engine === "redis" && r.server_mode === "shared" ? `${r.db_name}:` : null,
    cpuMillis: r.server_cpu_millis ?? r.cpu_millis, memoryBytes: Number(r.server_memory_bytes ?? r.memory_bytes), diskBytes: Number(r.disk_bytes),
    storageQuotaState: quotaAppliedAt ? "enforced" : r.node_facts?.databaseVolumeQuotaSupported === true ? "pending" : "unavailable",
    storageQuotaError: quotaError,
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

interface ParsedUri { host: string; port: number; dbName: string; username: string; password: string; ssl: boolean }

function parseExternalUri(uri: string, engine: Engine): ParsedUri {
  if (engine === "redis") {
    const m = /^rediss?:\/\/(?:([^:@]*):)?([^@]*)@([^:/]+):?(\d+)?\/?(\d+)?$/i.exec(uri);
    if (!m) throw new ApiError(400, "invalid_connection_string", "Provide a Redis URI: redis://[:password]@host[:port][/db]");
    return { host: m[3]!, port: Number(m[4] ?? 6379), dbName: m[5] ?? "0", username: m[1] || "default", password: m[2] ?? "", ssl: uri.startsWith("rediss://") };
  }
  let url: URL;
  try { url = new URL(uri); } catch { throw new ApiError(400, "invalid_connection_string", `Provide a valid ${ENGINE_INFO[engine].name} connection URI.`); }
  const host = url.hostname;
  if (!host) throw new ApiError(400, "invalid_connection_string", "The connection string must include a hostname.");
  const defaultPort = ENGINE_INFO[engine].port;
  const port = url.port ? Number(url.port) : defaultPort;
  const dbName = url.pathname.replace(/^\//, "") || "app";
  const ssl = url.searchParams.get("sslmode") !== "disable" && url.searchParams.get("ssl") !== "false";
  return { host, port, dbName, username: decodeURIComponent(url.username || (engine === "postgres" ? "postgres" : "root")), password: decodeURIComponent(url.password || ""), ssl };
}

export const databaseRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const bus = () => app.agent.bus;

  const select = (where: ReturnType<typeof sql>) => sql<Row[]>`
    SELECT d.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip, n.facts AS node_facts,
      s.mode AS server_mode, s.port AS server_port, s.cpu_millis AS server_cpu_millis, s.memory_bytes AS server_memory_bytes, host(s.bind_ip) AS server_bind_ip,
      s.volume_quota_applied_at AS server_volume_quota_applied_at, s.volume_quota_last_error AS server_volume_quota_last_error
    FROM managed_databases d JOIN projects p ON p.id = d.project_id LEFT JOIN nodes n ON n.id = d.node_id
    LEFT JOIN database_servers s ON s.id = d.server_id
    WHERE d.deleted_at IS NULL AND ${where} ORDER BY p.name, d.name`;

  async function load(orgId: string, dbId: string) {
    const [r] = await select(sql`d.id = ${dbId} AND d.organization_id = ${orgId}`);
    if (!r) throw notFound("Database");
    return r;
  }

  async function canProjectAccess(auth: AuthContext, orgId: string, projectId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "project", id: projectId }, permission });
  }

  async function requireProjectAccess(auth: AuthContext, orgId: string, projectId: string, permission: string) {
    if (await canProjectAccess(auth, orgId, projectId, permission)) return;
    throw forbidden(permission);
  }

  async function requireDatabaseAccess(auth: AuthContext, orgId: string, database: Pick<Row, "project_id">, permission: string) {
    await requireProjectAccess(auth, orgId, database.project_id, permission);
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
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);
      const rows = await select(req.query.projectId ? sql`d.organization_id = ${req.params.orgId} AND d.project_id = ${req.query.projectId}` : sql`d.organization_id = ${req.params.orgId}`);
      const visible = (await Promise.all(rows.map(async (row) => await canProjectAccess(auth, req.params.orgId, row.project_id, "service.view") ? row : null)))
        .filter((row): row is Row => row !== null);
      return { items: visible.map(toOut) };
    },
  );

  app.get(
    "/organizations/:orgId/databases/:dbId",
    { schema: { tags: ["Databases"], summary: "Get a database (refreshes live state when the node is online)", params: DbParams, response: { 200: DatabaseOut, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const r = await load(req.params.orgId, req.params.dbId);
      await requireDatabaseAccess(auth, req.params.orgId, r, "service.view");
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

  app.post("/organizations/:orgId/databases/:dbId/replicas", {
    schema: { tags: ["Databases"], summary: "Create a physical PostgreSQL standby on another WireGuard node", params: DbParams,
      body: z.object({ targetNodeId: Id }), response: { 202: z.object({ replicationId: Id, operationId: Id, status: z.literal("preparing") }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.deploy");
    if (database.engine !== "postgres" || database.server_mode !== "shared" || !database.server_id || !database.node_id) {
      throw new ApiError(409, "replication_unsupported", "Physical replication is currently supported for shared PostgreSQL servers.");
    }
    const [source] = await sql<{
      id: string; node_id: string; port: number; version: string; image: string; cpu_millis: number; memory_bytes: string;
      admin_username: string; admin_password_cipher: Buffer; admin_key_version: number; bind_ip: string | null;
      source_address: string | null; source_configured: boolean; source_routing: boolean; source_connected: boolean;
    }[]>`
      SELECT s.id, s.node_id, s.port, s.version, s.image, s.cpu_millis, s.memory_bytes, s.admin_username,
             s.admin_password_cipher, s.admin_key_version, host(s.bind_ip) AS bind_ip,
             host(n.wireguard_address) AS source_address,
             coalesce((n.facts->>'wireguardConfigured')::boolean, false) AS source_configured,
             coalesce((n.facts->>'wireguardRoutingConfigured')::boolean, false) AS source_routing,
             n.connection_state = 'connected' AS source_connected
      FROM database_servers s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ${database.server_id} AND s.mode = 'shared' AND s.engine = 'postgres' AND s.replication_role = 'primary' AND s.deleted_at IS NULL`;
    if (!source) throw new ApiError(409, "replication_source_missing", "The shared PostgreSQL primary is no longer available.");
    if (!source.source_connected || !source.source_configured || !source.source_routing || source.bind_ip !== source.source_address) {
      throw new ApiError(409, "replication_overlay_required", "Both database nodes need active WireGuard workload routing, and the primary server must already be bound to its WireGuard address.");
    }
    const [pending] = await sql`SELECT 1 FROM managed_databases WHERE server_id = ${source.id} AND deleted_at IS NULL AND pending_action IS NOT NULL LIMIT 1`;
    if (pending) throw new ApiError(409, "database_operation_pending", "Wait for current database operations on the shared server to finish before creating a replica.");
    const [backup] = await sql`SELECT 1 FROM database_backups b JOIN managed_databases d ON d.id = b.database_id WHERE d.server_id = ${source.id} AND b.status IN ('pending', 'running', 'deleting') LIMIT 1`;
    if (backup) throw new ApiError(409, "database_backup_pending", "Wait for shared-server backups to finish before creating a physical replica.");
    const size = await runOp<{ serverId: string; sizeBytes: number }>(database, "db.shared.size", {
      serverId: source.id, adminUsername: source.admin_username, $inject: { dbServerSecret: { serverId: source.id } },
    }, auth.userId, 30);
    if (!Number.isSafeInteger(size.sizeBytes) || size.sizeBytes < 0) throw new ApiError(409, "replication_size_unavailable", "Couldn't measure PostgreSQL data size before reserving standby capacity.");

    const [target] = await sql<{
      name: string; connected: boolean; address: string | null; configured: boolean; routing: boolean; facts: { cpuCores?: number; memoryTotalBytes?: number; diskTotalBytes?: number; databaseVolumeQuotaSupported?: boolean } | null;
      free_bytes: string | null; reserved_cpu: string; reserved_memory: string; unused_disk: string;
    }[]>`
      SELECT n.name, n.connection_state = 'connected' AS connected, host(n.wireguard_address) AS address,
             coalesce((n.facts->>'wireguardConfigured')::boolean, false) AS configured,
             coalesce((n.facts->>'wireguardRoutingConfigured')::boolean, false) AS routing, n.facts,
             (SELECT disk_free_bytes FROM node_metrics WHERE node_id = n.id ORDER BY sampled_at DESC LIMIT 1)::text AS free_bytes,
             coalesce((SELECT sum(cpu_millis) FROM resource_reservations WHERE node_id = n.id), 0)::text AS reserved_cpu,
             coalesce((SELECT sum(memory_bytes) FROM resource_reservations WHERE node_id = n.id), 0)::text AS reserved_memory,
             node_unused_disk_reservations(n.id)::text AS unused_disk
      FROM nodes n WHERE n.id = ${req.body.targetNodeId} AND n.removed_at IS NULL`;
    if (!target || req.body.targetNodeId === source.node_id) throw new ApiError(409, "replication_target_invalid", "Choose a different active node for the standby.");
    if (!target.connected || !target.configured || !target.routing || !target.address) throw new ApiError(409, "replication_target_overlay_required", "The standby node must be connected with WireGuard workload routing active.");
    if (target.facts?.databaseVolumeQuotaSupported !== true) throw new ApiError(409, "replication_target_storage_quota", "The standby node must support database-volume byte and inode quotas. Configure Docker data storage on XFS with project quotas and update the node installer.");
    const [targetPool] = await sql`SELECT 1 FROM database_servers WHERE node_id = ${req.body.targetNodeId} AND engine = 'postgres' AND mode = 'shared' AND deleted_at IS NULL`;
    if (targetPool) throw new ApiError(409, "replication_target_pool_exists", "The target node already has a shared PostgreSQL server. Use a node reserved for this standby.");

    const [sourceSize] = await sql<{ database_id: string }[]>`SELECT min(d.id::text)::uuid::text AS database_id FROM managed_databases d WHERE d.server_id = ${source.id} AND d.deleted_at IS NULL`;
    const [logicalDisk] = await sql<{ bytes: string }[]>`
      SELECT coalesce(sum(rr.disk_bytes), 0)::text AS bytes FROM resource_reservations rr
      JOIN managed_databases d ON d.id = rr.owner_id
      WHERE rr.owner_type = 'database' AND d.server_id = ${source.id} AND d.deleted_at IS NULL`;
    const logicalDiskBytes = Number(logicalDisk?.bytes ?? 0);
    const diskBytes = size.sizeBytes + Math.max(1024 * MiB, Math.ceil(size.sizeBytes / 2)) + logicalDiskBytes;
    if (!Number.isSafeInteger(diskBytes) || diskBytes <= 0) throw new ApiError(409, "replication_size_unavailable", "The standby's combined data and workload reservations exceed the supported capacity range.");
    // CPU is a cap, not a reservation: only the node's physical core count limits it.
    const availableCpu = Number(target.facts?.cpuCores ?? 0) * 1000;
    const availableMemory = Number(target.facts?.memoryTotalBytes ?? 0) - Number(target.reserved_memory);
    const availableDisk = (target.free_bytes == null ? 0 : Number(target.free_bytes)) - Number(target.unused_disk) - diskSafetyReserveBytes(target.facts?.diskTotalBytes);
    if (target.free_bytes == null || source.cpu_millis > availableCpu || Number(source.memory_bytes) > availableMemory || diskBytes > availableDisk) {
      throw new ApiError(409, "replication_target_capacity", "The target node lacks reported CPU, memory, or disk capacity for a full shared-server standby.");
    }

    const replicationId = newId();
    const operationId = newId();
    const targetServerId = newId();
    const replicationPassword = randomBytes(32).toString("base64url");
    const replicationUsername = `arcten_repl_${replicationId.replaceAll("-", "").slice(0, 12)}`;
    const slotName = `arcten_${replicationId.replaceAll("-", "").slice(0, 20)}`;
    const adminPassword = openValue(mk, source.admin_password_cipher, source.admin_key_version, `db-server-password:${source.id}`);
    const targetAdmin = sealValue(mk, adminPassword, `db-server-password:${targetServerId}`);
    const replicationSecret = sealValue(mk, replicationPassword, `db-replication-password:${replicationId}`);
    let targetPort = 0;
    const targetLive = await livePortsInUse(sql, (n) => bus().publish(n, { type: "dispatch" }), req.body.targetNodeId, auth.userId);
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-server:${req.body.targetNodeId}`}))`;
      const [used] = await tx`SELECT 1 FROM database_servers WHERE node_id = ${req.body.targetNodeId} AND engine = 'postgres' AND mode = 'shared' AND deleted_at IS NULL FOR UPDATE`;
      if (used) throw new ApiError(409, "replication_target_pool_exists", "The target node already has a shared PostgreSQL server.");
      const usedPorts = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${req.body.targetNodeId} AND protocol = 'tcp' FOR UPDATE`).map((row) => row.port));
      targetPort = firstFreePort(15000, 25000, "tcp", usedPorts, targetLive) ?? 0;
      if (!targetPort) throw new ApiError(409, "no_port", "No free TCP port on the standby node.");
      await tx`INSERT INTO database_servers (id, node_id, engine, version, image, mode, replication_role, port, bind_ip, cpu_millis, memory_bytes, admin_username, admin_password_cipher, admin_key_version, observed_state)
        VALUES (${targetServerId}, ${req.body.targetNodeId}, 'postgres', ${source.version}, ${source.image}, 'shared', 'standby', ${targetPort}, ${`${target.address}/32`}::inet, ${source.cpu_millis}, ${source.memory_bytes}, ${source.admin_username}, ${targetAdmin.cipher}, ${targetAdmin.version}, 'provisioning')`;
      await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
        VALUES (${newId()}, ${req.body.targetNodeId}, 'database_server', ${targetServerId}, ${source.cpu_millis}, ${source.memory_bytes}, ${diskBytes})`;
      await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id)
        VALUES (${newId()}, ${req.body.targetNodeId}, ${targetPort}, 'tcp', 'database_server', ${targetServerId})`;
      await tx`INSERT INTO database_server_replications (id, primary_server_id, replica_server_id, replication_username, replication_password_cipher, replication_key_version, slot_name, reserved_disk_bytes, status, prepare_operation_id, created_by)
        VALUES (${replicationId}, ${source.id}, ${targetServerId}, ${replicationUsername}, ${replicationSecret.cipher}, ${replicationSecret.version}, ${slotName}, ${diskBytes}, 'preparing', ${operationId}, ${auth.userId})`;
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${source.node_id}, 'db.shared.replication.prepare-primary', ${tx.json({
          databaseId: sourceSize?.database_id ?? database.id, serverId: source.id, adminUsername: source.admin_username, targetAddress: target.address,
          replicationUsername, slotName, replicationId,
          $inject: { dbServerSecret: { serverId: source.id }, dbReplicationSecret: { replicationId } },
        } as never)}, ${auth.userId}, now() + interval '10 minutes')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.replication.create", targetType: "database_server", targetId: source.id, outcome: "success", metadata: { replicationId, replicaNodeId: req.body.targetNodeId, replicaServerId: targetServerId } });
    });
    await bus().publish(source.node_id, { type: "dispatch" });
    return reply.code(202).send({ replicationId, operationId, status: "preparing" as const });
  });

  app.get("/organizations/:orgId/databases/:dbId/replica-targets", {
    schema: { tags: ["Databases"], summary: "List eligible nodes for a PostgreSQL standby", params: DbParams,
      response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string() })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.view");
    if (database.engine !== "postgres" || database.server_mode !== "shared" || !database.node_id) return { items: [] };
    const items = await sql<{ id: string; name: string }[]>`
      SELECT n.id, n.name
      FROM nodes n
      WHERE n.id <> ${database.node_id} AND n.removed_at IS NULL AND n.connection_state = 'connected'
        AND coalesce((n.facts->>'wireguardConfigured')::boolean, false)
        AND coalesce((n.facts->>'wireguardRoutingConfigured')::boolean, false)
        AND EXISTS (
          SELECT 1 FROM managed_databases d
          WHERE d.organization_id = ${req.params.orgId} AND d.node_id = n.id AND d.deleted_at IS NULL
          UNION ALL
          SELECT 1 FROM services s
          WHERE s.organization_id = ${req.params.orgId} AND s.node_id = n.id AND s.deleted_at IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM database_servers ds WHERE ds.node_id = n.id AND ds.engine = 'postgres' AND ds.mode = 'shared' AND ds.deleted_at IS NULL
        )
      ORDER BY n.name`;
    return { items };
  });

  app.get("/organizations/:orgId/databases/:dbId/replicas", {
    schema: { tags: ["Databases"], summary: "Read the physical PostgreSQL replication state", params: DbParams,
      response: { 200: z.object({ replica: z.object({ id: Id, status: z.string(), canDiscard: z.boolean(), autoFailoverEnabled: z.boolean(), autoFailoverState: z.enum(["disabled", "armed", "stopping_primary", "checking_standby", "restarting_primary", "promoting", "blocked", "completed"]), autoFailoverError: z.string().nullable(), primaryNodeId: Id, primaryNodeName: z.string(), primaryRetirementState: z.string(), primaryRetirementPending: z.boolean(), replicaNodeId: Id, replicaNodeName: z.string(), address: z.string().nullable(), port: z.number(), lagBytes: z.number().nullable(), lastError: z.string().nullable(), updatedAt: z.string() }).nullable() }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.view");
    const [replica] = await sql<{
      id: string; status: string; primary_node_id: string; primary_node_name: string; replica_node_id: string; replica_node_name: string;
      address: string | null; port: number; lag_bytes: string | null; last_error: string | null; updated_at: Date;
      can_discard: boolean; primary_retirement_state: string; primary_retirement_pending: boolean;
      auto_failover_enabled: boolean; auto_failover_state: "disabled" | "armed" | "stopping_primary" | "checking_standby" | "restarting_primary" | "promoting" | "blocked" | "completed"; auto_failover_error: string | null;
    }[]>`
      SELECT r.id, r.status, pn.id AS primary_node_id, pn.name AS primary_node_name, rn.id AS replica_node_id, rn.name AS replica_node_name,
             host(rs.bind_ip) AS address, rs.port, r.lag_bytes::text, r.last_error, r.updated_at,
             r.status = 'failed' AND r.promote_operation_id IS NULL AND ps.replication_role = 'primary' AND rs.replication_role = 'standby' AS can_discard,
             r.auto_failover_enabled, r.auto_failover_state, r.auto_failover_error,
             ps.observed_state AS primary_retirement_state, ps.retirement_operation_id IS NOT NULL AS primary_retirement_pending
      FROM database_server_replications r JOIN database_servers ps ON ps.id = r.primary_server_id JOIN nodes pn ON pn.id = ps.node_id
      JOIN database_servers rs ON rs.id = r.replica_server_id JOIN nodes rn ON rn.id = rs.node_id
      WHERE ${database.server_id ?? "00000000-0000-0000-0000-000000000000"}::uuid IN (r.primary_server_id, r.replica_server_id)
      ORDER BY r.created_at DESC LIMIT 1`;
    return { replica: replica ? { id: replica.id, status: replica.status, primaryNodeId: replica.primary_node_id, primaryNodeName: replica.primary_node_name,
      replicaNodeId: replica.replica_node_id, replicaNodeName: replica.replica_node_name, primaryRetirementState: replica.primary_retirement_state, primaryRetirementPending: replica.primary_retirement_pending, address: replica.address, port: replica.port,
      lagBytes: replica.lag_bytes == null ? null : Number(replica.lag_bytes), lastError: replica.last_error, updatedAt: isoReq(replica.updated_at), canDiscard: replica.can_discard,
      autoFailoverEnabled: replica.auto_failover_enabled, autoFailoverState: replica.auto_failover_state, autoFailoverError: replica.auto_failover_error } : null };
  });

  app.put("/organizations/:orgId/databases/:dbId/replicas/auto-failover", {
    schema: { tags: ["Databases"], summary: "Enable or disable safe automatic PostgreSQL standby promotion", params: DbParams,
      body: z.object({ enabled: z.boolean(), confirmPossibleDataLoss: z.literal(true).optional() }), response: { 200: z.object({ enabled: z.boolean(), state: z.string() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.deploy");
    if (!database.server_id || database.server_mode !== "shared" || database.engine !== "postgres") throw new ApiError(409, "replication_not_found", "Automatic failover is available only for shared PostgreSQL servers with a physical standby.");
    if (req.body.enabled && req.body.confirmPossibleDataLoss !== true) throw new ApiError(400, "possible_data_loss_ack_required", "Enabling asynchronous automatic failover requires acknowledging that transactions not received by the standby may be lost.");
    const [replica] = await sql<{
      id: string; status: string; state: string; active_operation: boolean; primary_connected: boolean; replica_connected: boolean;
      primary_role: string; replica_role: string;
    }[]>`
      SELECT r.id, r.status, r.auto_failover_state AS state, r.status_operation_id IS NOT NULL AS active_operation,
        pn.connection_state = 'connected' AS primary_connected, rn.connection_state = 'connected' AS replica_connected,
        ps.replication_role AS primary_role, rs.replication_role AS replica_role
      FROM database_server_replications r JOIN database_servers ps ON ps.id = r.primary_server_id JOIN nodes pn ON pn.id = ps.node_id
      JOIN database_servers rs ON rs.id = r.replica_server_id JOIN nodes rn ON rn.id = rs.node_id
      WHERE r.primary_server_id = ${database.server_id} OR r.replica_server_id = ${database.server_id}
      ORDER BY r.created_at DESC LIMIT 1`;
    if (!replica || !["streaming", "lagging"].includes(replica.status) || replica.primary_role !== "primary" || replica.replica_role !== "standby") throw new ApiError(409, "replica_not_ready", "Automatic failover requires a configured, unpromoted PostgreSQL standby.");
    if (["stopping_primary", "checking_standby", "restarting_primary", "promoting"].includes(replica.state) || replica.active_operation) throw new ApiError(409, "failover_in_progress", "Wait for the active replication or failover operation to finish.");
    if (req.body.enabled && (!replica.primary_connected || !replica.replica_connected)) throw new ApiError(409, "failover_nodes_offline", "Both nodes must be connected before automatic failover can be armed. An unreachable primary requires external fencing and manual promotion.");
    const state = req.body.enabled ? "armed" : "disabled";
    const changed = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-replication:${replica.id}`}))`;
      return tx`UPDATE database_server_replications SET auto_failover_enabled = ${req.body.enabled}, auto_failover_state = ${state},
        auto_failover_operation_id = NULL, auto_failover_error = NULL, consecutive_failures = 0, updated_at = now()
        WHERE id = ${replica.id} AND auto_failover_state NOT IN ('stopping_primary', 'checking_standby', 'restarting_primary', 'promoting') RETURNING id`;
    });
    if (!changed.length) throw new ApiError(409, "failover_in_progress", "The failover state changed while this policy was being updated.");
    await audit(sql, req, { organizationId: req.params.orgId, action: "database.replication.auto_failover.update", targetType: "database_server", targetId: database.server_id, outcome: "success", metadata: { enabled: req.body.enabled, possibleDataLossAcknowledged: req.body.confirmPossibleDataLoss === true } });
    return { enabled: req.body.enabled, state };
  });

  app.post("/organizations/:orgId/databases/:dbId/replicas/discard", {
    schema: { tags: ["Databases"], summary: "Remove a failed PostgreSQL standby and release its reserved node resources", params: DbParams,
      body: z.object({ confirm: z.literal(true) }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.deploy");
    if (!database.server_id || database.server_mode !== "shared" || database.engine !== "postgres") throw new ApiError(409, "replication_not_found", "This database isn't attached to a shared PostgreSQL server.");
    const [replica] = await sql<{
      id: string; status: string; primary_server_id: string; primary_node_id: string; primary_connected: boolean; primary_admin_username: string;
      target_address: string | null; replication_username: string; slot_name: string; replica_server_id: string; replica_node_id: string;
      replica_connected: boolean; replica_admin_username: string; promote_operation_id: string | null; primary_role: string; replica_role: string;
    }[]>`
      SELECT r.id, r.status, ps.id AS primary_server_id, ps.node_id AS primary_node_id, pn.connection_state = 'connected' AS primary_connected,
             ps.admin_username AS primary_admin_username, host(rn.wireguard_address) AS target_address,
             r.replication_username, r.slot_name, rs.id AS replica_server_id, rs.node_id AS replica_node_id,
             rn.connection_state = 'connected' AS replica_connected, rs.admin_username AS replica_admin_username,
             r.promote_operation_id, ps.replication_role AS primary_role, rs.replication_role AS replica_role
      FROM database_server_replications r JOIN database_servers ps ON ps.id = r.primary_server_id JOIN nodes pn ON pn.id = ps.node_id
      JOIN database_servers rs ON rs.id = r.replica_server_id JOIN nodes rn ON rn.id = rs.node_id
      WHERE ${database.server_id}::uuid = r.primary_server_id ORDER BY r.created_at DESC LIMIT 1`;
    if (!replica || replica.status !== "failed" || replica.promote_operation_id || replica.primary_role !== "primary" || replica.replica_role !== "standby") {
      throw new ApiError(409, "replica_not_discardable", "Only a failed standby that has never entered promotion can be discarded here.");
    }
    if (!replica.primary_connected) throw new ApiError(409, "primary_node_offline", "The primary must be reachable so Arcten can revoke its replication slot and account before discarding the standby.");
    if (!replica.replica_connected) throw new ApiError(409, "replica_node_offline", "The standby node must be reachable so Arcten can remove only its failed standby container and volume.");
    if (!replica.target_address) throw new ApiError(409, "replica_address_missing", "The standby's WireGuard address is unavailable, so its primary access rule cannot be safely revoked.");
    const [hasDatabases] = await sql`SELECT 1 FROM managed_databases WHERE server_id = ${replica.replica_server_id} AND deleted_at IS NULL LIMIT 1`;
    if (hasDatabases) throw new ApiError(409, "replica_has_databases", "The standby server is unexpectedly referenced by logical databases; refusing to discard its data.");

    const targetControl = { ...database, node_id: replica.replica_node_id, node_connected: true };
    await runOp(targetControl, "db.shared.replication.discard-standby", { serverId: replica.replica_server_id }, auth.userId, 90);
    await runOp(database, "db.shared.replication.remove-primary-config", {
      serverId: replica.primary_server_id, adminUsername: replica.primary_admin_username, targetAddress: replica.target_address,
      replicationUsername: replica.replication_username, slotName: replica.slot_name,
      $inject: { dbServerSecret: { serverId: replica.primary_server_id } },
    }, auth.userId, 45);
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-replication:${replica.id}`}))`;
      const [locked] = await tx<{ id: string }[]>`SELECT id FROM database_server_replications WHERE id = ${replica.id} AND status = 'failed' FOR UPDATE`;
      if (!locked) throw new ApiError(409, "replica_state_changed", "The replication state changed during cleanup; reload before retrying.");
      const [stillUsed] = await tx`SELECT 1 FROM managed_databases WHERE server_id = ${replica.replica_server_id} AND deleted_at IS NULL LIMIT 1`;
      if (stillUsed) throw new ApiError(409, "replica_has_databases", "The standby server became referenced by a database during cleanup; its data was retained.");
      await tx`UPDATE database_servers SET deleted_at = now(), replication_role = 'retired', observed_state = 'stopped', updated_at = now() WHERE id = ${replica.replica_server_id} AND replication_role = 'standby'`;
      await tx`DELETE FROM resource_reservations WHERE owner_type = 'database_server' AND owner_id = ${replica.replica_server_id}`;
      await tx`DELETE FROM port_allocations WHERE owner_type = 'database_server' AND owner_id = ${replica.replica_server_id}`;
      await tx`DELETE FROM database_server_replications WHERE id = ${replica.id} AND status = 'failed'`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.replication.discard_failed", targetType: "database_server", targetId: replica.replica_server_id, outcome: "success", metadata: { replicationId: replica.id, primaryServerId: replica.primary_server_id } });
    });
    return noContent(reply);
  });

  app.post("/organizations/:orgId/databases/:dbId/replicas/promote", {
    schema: { tags: ["Databases"], summary: "Fence the PostgreSQL primary and promote its standby", params: DbParams,
      body: z.object({ sourceFenced: z.literal(true), acceptPossibleDataLoss: z.literal(true) }), response: { 202: z.object({ replicationId: Id, operationId: Id, status: z.literal("promoting") }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const database = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, database, "service.deploy");
    if (!database.server_id) throw new ApiError(409, "replication_not_found", "This database isn't attached to a shared PostgreSQL server.");
    const [replica] = await sql<{
      id: string; status: string; primary_server_id: string; primary_node_id: string; primary_connected: boolean;
      primary_admin_username: string; replica_server_id: string; replica_node_id: string; replica_connected: boolean; admin_username: string; status_operation_id: string | null; auto_failover_state: string;
    }[]>`
      SELECT r.id, r.status, r.status_operation_id, r.auto_failover_state, ps.id AS primary_server_id, ps.node_id AS primary_node_id, ps.admin_username AS primary_admin_username,
             pn.connection_state = 'connected' AS primary_connected,
             rs.id AS replica_server_id, rs.node_id AS replica_node_id, rn.connection_state = 'connected' AS replica_connected, rs.admin_username
      FROM database_server_replications r JOIN database_servers ps ON ps.id = r.primary_server_id JOIN nodes pn ON pn.id = ps.node_id
      JOIN database_servers rs ON rs.id = r.replica_server_id JOIN nodes rn ON rn.id = rs.node_id
      WHERE ${database.server_id}::uuid IN (r.primary_server_id, r.replica_server_id) ORDER BY r.created_at DESC LIMIT 1`;
    if (!replica || !["streaming", "lagging"].includes(replica.status)) throw new ApiError(409, "replica_not_ready", "Only a configured physical standby can be promoted.");
    if (replica.status_operation_id) throw new ApiError(409, "replica_health_check_in_progress", "A replication health check is in progress. Retry promotion shortly.");
    if (["stopping_primary", "checking_standby", "restarting_primary", "promoting"].includes(replica.auto_failover_state)) throw new ApiError(409, "failover_in_progress", "Automatic failover is already in progress.");
    if (!replica.replica_connected) throw new ApiError(409, "replica_node_offline", "The standby node must be connected to promote it.");
    if (replica.primary_connected) {
      const stopped = await runOp<{ serverId: string; state: string; walLsn: string }>(database, "db.shared.replication.stop-primary", {
        serverId: replica.primary_server_id, adminUsername: replica.primary_admin_username,
        $inject: { dbServerSecret: { serverId: replica.primary_server_id } },
      }, auth.userId, 75);
      if (stopped.state !== "exited" && stopped.state !== "absent" && stopped.state !== "stopped") throw new ApiError(409, "primary_not_fenced", "The primary server did not confirm that it stopped; promotion was cancelled.");
      try {
        const replicaControl = { ...database, node_id: replica.replica_node_id, node_connected: true };
        const ready = await runOp<{ inRecovery: boolean; caughtUp: boolean }>(replicaControl, "db.shared.replication.check-ready", {
          serverId: replica.replica_server_id, adminUsername: replica.admin_username, expectedWalLsn: stopped.walLsn,
          $inject: { dbServerSecret: { serverId: replica.replica_server_id } },
        }, auth.userId, 20);
        if (!ready.inRecovery || !ready.caughtUp) throw new ApiError(409, "replica_not_caught_up", "The standby has not replayed the primary's final WAL checkpoint. The primary was stopped; retry promotion after the standby catches up or restart the primary.");
      } catch (error) {
        await runOp(database, "db.shared.start-server", { serverId: replica.primary_server_id }, auth.userId, 30).catch(() => {});
        throw error;
      }
    }
    const operationId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-replication:${replica.id}`}))`;
      const changed = await tx`UPDATE database_server_replications SET status = 'promoting', promote_operation_id = ${operationId}, updated_at = now()
        WHERE id = ${replica.id} AND status IN ('streaming', 'lagging') AND status_operation_id IS NULL
          AND auto_failover_state NOT IN ('stopping_primary', 'checking_standby', 'restarting_primary', 'promoting') RETURNING id`;
      if (!changed.length) throw new ApiError(409, "replica_not_ready", "Replication state changed while promotion was being prepared.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${replica.replica_node_id}, 'db.shared.replication.promote', ${tx.json({
          databaseId: replica.replica_server_id, serverId: replica.replica_server_id, adminUsername: replica.admin_username, replicationId: replica.id,
          sourceWasConnected: replica.primary_connected,
          $inject: { dbServerSecret: { serverId: replica.replica_server_id } },
        } as never)}, ${auth.userId}, now() + interval '5 minutes')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "database.replication.promote", targetType: "database_server", targetId: replica.replica_server_id, outcome: "success",
        metadata: { replicationId: replica.id, primaryNodeId: replica.primary_node_id, primaryWasConnected: replica.primary_connected, sourceFenced: req.body.sourceFenced, possibleDataLossAccepted: req.body.acceptPossibleDataLoss } });
    });
    await bus().publish(replica.replica_node_id, { type: "dispatch" });
    return reply.code(202).send({ replicationId: replica.id, operationId, status: "promoting" as const });
  });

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
      await requireProjectAccess(auth, req.params.orgId, req.params.projectId, "service.deploy");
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
      const pools = await sql<{ id: string; node_id: string; node_name: string; version: string; image: string; port: number; cpu_millis: number; memory_bytes: string; admin_username: string; bind_ip: string | null }[]>`
        SELECT s.id, s.node_id, n.name AS node_name, s.version, s.image, s.port, s.cpu_millis, s.memory_bytes, s.admin_username, host(s.bind_ip) AS bind_ip
        FROM database_servers s JOIN nodes n ON n.id = s.node_id
        WHERE s.engine = ${b.engine} AND s.mode = 'shared' AND s.replication_role = 'primary' AND s.deleted_at IS NULL AND s.version = ${version}
          AND n.removed_at IS NULL AND n.connection_state = 'connected'
          AND coalesce((n.facts->>'databaseVolumeQuotaSupported')::boolean, false)
          AND (${b.nodeId ?? null}::uuid IS NULL OR s.node_id = ${b.nodeId ?? null}::uuid)
        ORDER BY s.created_at, s.id LIMIT 1`;
      let nodeId = pools[0]?.node_id ?? "";
      let placement: ReturnType<typeof place> | null = null;
      if (!nodeId) {
        const nodes = (await sql`
          SELECT n.*, host(n.public_ip) AS public_ip,
            coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
            coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
            node_unused_disk_reservations(n.id) AS unused_disk,
            (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
          FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
        const incompatible = await sql<{ node_id: string }[]>`SELECT node_id FROM database_servers WHERE engine = ${b.engine} AND mode = 'shared' AND deleted_at IS NULL`;
        const incompatibleIds = new Set(incompatible.map((row) => row.node_id));
        const candidates = nodes.filter((node) => !incompatibleIds.has(node.id));
        placement = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes + 1024 * MiB, ports: [], preferredRoles: ["database", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined, requiresDatabaseVolumeQuota: true }, candidates);
        if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
        nodeId = placement.chosen.nodeId;
      }

      let serverId = "";
      let serverPort = 0;
      let serverCpu = b.cpuMillis;
      let serverMemory = b.memoryBytes;
      let serverBindIp = pools[0]?.bind_ip ?? null;
      let createServer = false;
      const proposedServerId = newId();
      let serverImage = pools[0]?.image ?? image;
      let adminUsername = pools[0]?.admin_username ?? (b.engine === "postgres" ? "arcten_admin" : b.engine === "redis" ? "default" : "root");
      const adminPassword = randomBytes(32).toString("base64url");
      const sealedAdmin = sealValue(mk, adminPassword, `db-server-password:${proposedServerId}`);
      let nodeName = pools[0]?.node_name ?? placement?.chosen?.nodeName ?? "";
      // Only needed when this creates the node's shared server (and so picks its host port).
      const live = pools.length ? null : await livePortsInUse(sql, (n) => bus().publish(n, { type: "dispatch" }), nodeId, auth.userId);
      let opId = "";
      try {
        await sql.begin(async (tx) => {
          // A node-wide lock protects both one-pool-per-engine creation and
          // host-port allocation across different engines.
          await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-server:${nodeId}`}))`;
          const [pool] = await tx<{ id: string; version: string; image: string; port: number; cpu_millis: number; memory_bytes: string; admin_username: string; bind_ip: string | null }[]>`
            SELECT id, version, image, port, cpu_millis, memory_bytes, admin_username, host(bind_ip) AS bind_ip FROM database_servers
            WHERE node_id = ${nodeId} AND engine = ${b.engine} AND mode = 'shared' AND deleted_at IS NULL FOR UPDATE`;
          if (pool) {
            if (pool.version !== version) throw new ApiError(409, "database_pool_version", `This node already has a shared ${b.engine} ${pool.version} server. Choose that version or another node.`);
            serverId = pool.id; serverPort = pool.port; serverCpu = pool.cpu_millis; serverMemory = Number(pool.memory_bytes); serverImage = pool.image; adminUsername = pool.admin_username ?? adminUsername; serverBindIp = pool.bind_ip;
          } else {
            const [node] = await tx<{ facts: { wireguardConfigured?: boolean } | null; wireguard_address: string | null }[]>`
              SELECT facts, host(wireguard_address) AS wireguard_address FROM nodes WHERE id = ${nodeId} AND removed_at IS NULL`;
            if (node?.facts?.wireguardConfigured && node.wireguard_address) serverBindIp = node.wireguard_address;
            const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp' FOR UPDATE`).map((p) => p.port));
            serverPort = firstFreePort(15000, 25000, "tcp", used, live) ?? 0;
            if (!serverPort) throw new ApiError(409, "no_port", "No free port on that node.");
            serverId = proposedServerId; createServer = true;
            await tx`INSERT INTO database_servers (id, node_id, engine, version, image, mode, port, bind_ip, cpu_millis, memory_bytes, admin_username, admin_password_cipher, admin_key_version)
                     VALUES (${serverId}, ${nodeId}, ${b.engine}, ${version}, ${image}, 'shared', ${serverPort}, ${serverBindIp ? `${serverBindIp}/32` : null}::inet, ${b.cpuMillis}, ${b.memoryBytes}, ${adminUsername}, ${sealedAdmin.cipher}, ${sealedAdmin.version})`;
            await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes) VALUES (${newId()}, ${nodeId}, 'database_server', ${serverId}, ${b.cpuMillis}, ${b.memoryBytes}, ${1024 * MiB})`;
            await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${nodeId}, ${serverPort}, 'tcp', 'database_server', ${serverId})`;
          }
          const [storage] = await tx<{ free_bytes: string | null; unused_bytes: string; total_bytes: number | null }[]>`
            SELECT (SELECT disk_free_bytes FROM node_metrics WHERE node_id = ${nodeId} ORDER BY sampled_at DESC LIMIT 1)::text AS free_bytes,
                   node_unused_disk_reservations(${nodeId})::text AS unused_bytes,
                   (SELECT (facts->>'diskTotalBytes')::double precision FROM nodes WHERE id = ${nodeId}) AS total_bytes`;
          if (storage?.free_bytes == null) throw new ApiError(409, "storage_metrics_unavailable", "Wait for the node to report disk capacity before creating a database.");
          const availableDisk = Number(storage.free_bytes) - Number(storage.unused_bytes) - diskSafetyReserveBytes(storage.total_bytes);
          if (b.diskBytes > availableDisk) {
            throw new ApiError(409, "no_storage_capacity", `The node has ${Math.max(0, availableDisk)} bytes of disk capacity after reservations and its host safety reserve; this database needs ${b.diskBytes}.`);
          }
          await tx`INSERT INTO managed_databases (id, project_id, organization_id, name, slug, node_id, engine, version, image, db_name, username,
                     password_cipher, password_key_version, port, cpu_millis, memory_bytes, disk_bytes, server_id, observed_state, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, ${b.engine}, ${version}, ${image}, ${dbName}, ${username},
                     ${sealed.cipher}, ${sealed.version}, ${serverPort}, ${serverCpu}, ${serverMemory}, ${b.diskBytes}, ${serverId}, 'provisioning', ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${newId()}, ${nodeId}, 'database', ${id}, 0, 0, ${b.diskBytes})`;
          const [volumeQuota] = await tx<{ bytes: string }[]>`
            SELECT (coalesce((SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'database_server' AND owner_id = ${serverId}), 0)
              + coalesce((SELECT sum(r.disk_bytes) FROM resource_reservations r
                          JOIN managed_databases d ON d.id = r.owner_id
                          WHERE r.owner_type = 'database' AND d.server_id = ${serverId} AND d.deleted_at IS NULL), 0))::text AS bytes`;
          opId = newId();
          const params = {
            databaseId: id, serverId, engine: b.engine, dbName, username,
            serverSlug: `db-${b.engine}`, version, image: serverImage, adminUsername, hostPort: serverPort, cpuMillis: serverCpu, memoryBytes: serverMemory,
            volumeQuotaBytes: Number(volumeQuota?.bytes ?? 0),
            ...(serverBindIp ? { bindIp: serverBindIp } : {}),
            ...(b.engine === "redis" ? { sharedRedisAclVersion: 1 } : {}),
            $inject: { dbSecret: { databaseId: id }, dbServerSecret: { serverId } },
          };
          await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                   VALUES (${opId}, ${nodeId}, 'db.shared.provision', ${tx.json(params as never)}, ${auth.userId}, now() + interval '900 seconds')`;
          await tx`UPDATE database_servers SET volume_quota_operation_id = ${opId}, volume_quota_last_error = NULL, volume_quota_retry_at = NULL, updated_at = now() WHERE id = ${serverId}`;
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
      const r = await load(req.params.orgId, req.params.dbId);
      const permission = req.params.action === "start" ? "service.start" : req.params.action === "stop" ? "service.stop" : "service.restart";
      await requireDatabaseAccess(auth, req.params.orgId, r, permission);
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
      emitDatabaseUpdate(app.deps.eventBus, req.params.orgId, r.id, { action: a, desiredState: a === "stop" ? "stopped" : "running" });
      return reply.code(202).send({ operationId: opId });
    },
  );

  // A shared server holds the databases of every project on its node, so one busy app can use up the whole
  // limit. Docker applies new limits to the running container, so nothing is restarted or disconnected.
  app.put(
    "/organizations/:orgId/databases/:dbId/server-limits",
    {
      schema: {
        tags: ["Databases"],
        summary: "Change the CPU and memory limits of the shared server a database runs on (applied without a restart)",
        params: DbParams,
        body: z.object({
          cpuMillis: z.number().int().min(100).max(32000),
          memoryBytes: z.number().int().min(64 * MiB).max(64 * 1024 * MiB),
        }),
        response: { 200: DatabaseOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 504: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const r = await load(req.params.orgId, req.params.dbId);
      await requireDatabaseAccess(auth, req.params.orgId, r, "service.deploy");
      // The limits affect other projects' databases and the node's capacity, so they are a platform setting.
      if (auth.platformRole === "none") throw forbidden("node.manage");
      if (r.server_mode !== "shared" || !r.server_id) throw new ApiError(409, "not_shared_server", "Only a shared database server's limits can be changed here.");
      if (!r.node_id) throw new ApiError(409, "not_placed", "This database isn't placed on a node.");
      if (!r.node_connected) throw new ApiError(409, "node_offline", `${r.node_name ?? "The node"} is offline. Try again when it reconnects.`);
      const serverId = r.server_id;
      const nodeId = r.node_id;
      const next = { cpu: req.body.cpuMillis, memory: req.body.memoryBytes };
      let previous = next;
      const record = async (tx: typeof sql, limits: typeof next, expected?: typeof next) => {
        const changed = await tx`
          UPDATE database_servers SET cpu_millis = ${limits.cpu}, memory_bytes = ${limits.memory}, updated_at = now()
          WHERE id = ${serverId} AND deleted_at IS NULL
            AND (${expected?.cpu ?? null}::integer IS NULL OR (cpu_millis = ${expected?.cpu ?? null} AND memory_bytes = ${expected?.memory ?? null}))
          RETURNING id`;
        if (!changed.length) return;
        await tx`UPDATE resource_reservations SET cpu_millis = ${limits.cpu}, memory_bytes = ${limits.memory} WHERE owner_type = 'database_server' AND owner_id = ${serverId}`;
        await tx`UPDATE managed_databases SET cpu_millis = ${limits.cpu}, memory_bytes = ${limits.memory}, updated_at = now() WHERE server_id = ${serverId} AND deleted_at IS NULL`;
      };
      await sql.begin(async (tx) => {
        // The same lock as creating a database, so two changes can't both count the same spare capacity.
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-server:${nodeId}`}))`;
        const [server] = await tx<{ cpu_millis: number; memory_bytes: string }[]>`
          SELECT cpu_millis, memory_bytes FROM database_servers WHERE id = ${serverId} AND mode = 'shared' AND deleted_at IS NULL FOR UPDATE`;
        if (!server) throw notFound("Database server");
        previous = { cpu: server.cpu_millis, memory: Number(server.memory_bytes) };
        // Only a limit that is being raised has to fit. Lowering one is always allowed.
        if (next.cpu > previous.cpu || next.memory > previous.memory) {
          const [n] = await tx`
            SELECT n.*, host(n.public_ip) AS public_ip,
              coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${serverId}), 0) AS reserved_cpu,
              coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${serverId}), 0) AS reserved_mem,
              0 AS unused_disk, null AS ports
            FROM nodes n WHERE n.id = ${nodeId}`;
          const capacity = toCapacity(n as never);
          const free = allocatable(capacity);
          if (!free) throw new ApiError(409, "no_capacity", "The node has not reported its capacity yet.");
          // CPU is a cap, not a reservation: only a limit the node physically cannot run is refused.
          if (next.cpu > previous.cpu && capacity.cpuCores != null && next.cpu > capacity.cpuCores * 1000) {
            throw new ApiError(409, "no_capacity", `The node has ${capacity.cpuCores} vCPU, so the limit can't be ${next.cpu / 1000} vCPU.`);
          }
          if (next.memory > previous.memory && next.memory > free.memoryBytes) {
            throw new ApiError(409, "no_capacity", `The node can give this server up to ${Math.max(0, Math.floor(free.memoryBytes / MiB))} MiB of memory.`);
          }
        }
        await record(tx as unknown as typeof sql, next);
      });
      try {
        await runOp(r, "db.shared.resize", { serverId, cpuMillis: next.cpu, memoryBytes: next.memory }, auth.userId, 30);
      } catch (err) {
        // The container kept its old limits, so the records go back to match it. If the node applies the
        // change after this wait has ended, the gateway records the new limits when its answer arrives.
        await sql.begin(async (tx) => { await record(tx as unknown as typeof sql, previous, next); });
        if (err instanceof ApiError && /Unsupported operation/i.test(err.message)) {
          throw new ApiError(409, "agent_update_required", `Update the node agent on ${r.node_name ?? "this node"} before changing shared database limits.`);
        }
        throw err;
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "database.server.resize", targetType: "managed_database", targetId: r.id, outcome: "success",
        metadata: { serverId, node: r.node_name, cpuMillis: next.cpu, memoryBytes: next.memory, previousCpuMillis: previous.cpu, previousMemoryBytes: previous.memory } });
      return toOut(await load(req.params.orgId, r.id));
    },
  );

  app.get(
    "/organizations/:orgId/databases/:dbId/connection",
    { schema: { tags: ["Databases"], summary: "Reveal private connection details (audited)", params: DbParams, response: { 200: z.object({ host: z.string().nullable(), port: z.number(), username: z.string(), password: z.string(), database: z.string(), keyPrefix: z.string().nullable(), connectionString: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const r = await load(req.params.orgId, req.params.dbId);
      await requireDatabaseAccess(auth, req.params.orgId, r, "service.secrets.manage");
      let privateIp = r.server_bind_ip ? privateNodeIp([r.server_bind_ip]) : null;
      if (!privateIp) {
        if (!r.node_id || !r.node_connected || !r.server_id || !r.server_mode) {
          throw new ApiError(409, "private_address_unavailable", "This database server has no verified private bind address. Ensure its node is online and the database is available before revealing connection details.");
        }
        const inspected = await runOp<{ bindIp: string; hostPort: number }>(r, "db.binding.inspect", {
          ...(r.server_mode === "shared" ? { serverId: r.server_id } : {}),
          engine: r.engine,
          hostPort: r.server_port ?? r.port,
        }, auth.userId, 15);
        privateIp = privateNodeIp([inspected.bindIp]);
        if (!privateIp || inspected.hostPort !== (r.server_port ?? r.port)) {
          throw new ApiError(409, "private_address_unavailable", "The database container did not report a private binding that matches its configured port.");
        }
        const [updated] = await sql<{ id: string }[]>`
          UPDATE database_servers SET bind_ip = ${privateIp}::inet, updated_at = now()
          WHERE id = ${r.server_id} AND node_id = ${r.node_id} AND mode = ${r.server_mode}
            AND port = ${r.server_port ?? r.port} AND deleted_at IS NULL
          RETURNING id`;
        if (!updated) throw new ApiError(409, "database_binding_changed", "The database server changed while its private binding was being verified. Reload and try again.");
      }
      const { openValue } = await import("../secrets.js");
      const [row] = await sql<{ password_cipher: Buffer; password_key_version: number }[]>`SELECT password_cipher, password_key_version FROM managed_databases WHERE id = ${r.id}`;
      const password = openValue(mk, row!.password_cipher, row!.password_key_version, `db-password:${r.id}`);
      const host = privateIp;
      await audit(sql, req, { organizationId: req.params.orgId, action: "database.connection.reveal", targetType: "managed_database", targetId: r.id, outcome: "success" });
      const username = r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username;
      return { host: privateIp, port: r.port, username, password, database: r.db_name, keyPrefix: r.engine === "redis" && r.server_mode === "shared" ? `${r.db_name}:` : null, connectionString: connectionString(r.engine, host, r.port, username, password, r.db_name) };
    },
  );

  const BackupOut = z.object({ id: Id, status: z.enum(["running", "succeeded", "failed", "deleting", "deleted"]), sizeBytes: z.number().nullable(), sha256: z.string().nullable(), offsite: z.boolean(), protectedAt: z.string().nullable(), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() });
  const BackupSchedule = z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int(), nextRunAt: z.string().nullable() });
  app.get("/organizations/:orgId/database-backups", {
    schema: { tags: ["Database backups"], summary: "List off-node database backups available for recovery", params: OrgParams, response: { 200: z.object({ items: z.array(z.object({ backupId: Id, databaseId: Id, databaseName: z.string(), engine: z.enum(ENGINES), version: z.string(), nodeId: Id.nullable(), nodeName: z.string().nullable(), sizeBytes: z.number().nullable(), protectedAt: z.string().nullable(), createdAt: z.string() })) }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const rows = await sql<{ backup_id: string; database_id: string; database_name: string; project_id: string; engine: Engine; version: string; node_id: string | null; node_name: string | null; size_bytes: string | null; protected_at: Date | null; created_at: Date }[]>`
      SELECT b.id AS backup_id, d.id AS database_id, d.name AS database_name, d.project_id, d.engine, d.version, d.node_id, n.name AS node_name, b.size_bytes, b.protected_at, b.created_at
      FROM database_backups b JOIN managed_databases d ON d.id = b.database_id LEFT JOIN nodes n ON n.id = d.node_id
      WHERE d.organization_id = ${req.params.orgId} AND d.deleted_at IS NULL AND b.status = 'succeeded' AND b.storage_key IS NOT NULL
      ORDER BY b.created_at DESC LIMIT 200`;
    const visible = (await Promise.all(rows.map(async (row) => await canProjectAccess(auth, req.params.orgId, row.project_id, "service.view") ? row : null)))
      .filter((row): row is (typeof rows)[number] => row !== null);
    return { items: visible.map((x) => ({ backupId: x.backup_id, databaseId: x.database_id, databaseName: x.database_name, engine: x.engine, version: x.version, nodeId: x.node_id, nodeName: x.node_name, sizeBytes: x.size_bytes == null ? null : Number(x.size_bytes), protectedAt: iso(x.protected_at), createdAt: isoReq(x.created_at) })) };
  });
  app.get("/organizations/:orgId/databases/:dbId/backups", {
    schema: { tags: ["Database backups"], summary: "List encrypted off-node database backups", params: DbParams, response: { 200: z.object({ items: z.array(BackupOut), schedule: BackupSchedule.nullable(), lastRestore: z.object({ status: z.enum(["pending", "succeeded", "failed"]), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() }).nullable() }), 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "service.view");
    const items = await sql<{ id: string; status: "running" | "succeeded" | "failed" | "deleting" | "deleted"; size_bytes: string | null; sha256: string | null; storage_key: string | null; protected_at: Date | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT id, status, size_bytes, sha256, storage_key, protected_at, error, created_at, finished_at FROM database_backups WHERE database_id = ${r.id} AND status <> 'deleted' ORDER BY created_at DESC LIMIT 100`;
    const [restore] = await sql<{ status: "pending" | "succeeded" | "failed"; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT status, error, created_at, finished_at FROM database_restores WHERE database_id = ${r.id} ORDER BY created_at DESC LIMIT 1`;
    const [schedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null }[]>`SELECT enabled, interval_hours, retention_count, next_run_at FROM database_backup_schedules WHERE database_id = ${r.id}`;
    return { items: items.map((b) => ({ id: b.id, status: b.status, sizeBytes: b.size_bytes == null ? null : Number(b.size_bytes), sha256: b.sha256, offsite: !!b.storage_key, protectedAt: iso(b.protected_at), error: b.error, createdAt: isoReq(b.created_at), finishedAt: iso(b.finished_at) })), schedule: schedule ? { enabled: schedule.enabled, intervalHours: schedule.interval_hours as 24 | 168, retentionCount: schedule.retention_count, nextRunAt: iso(schedule.next_run_at) } : null, lastRestore: restore ? { status: restore.status, error: restore.error, createdAt: isoReq(restore.created_at), finishedAt: iso(restore.finished_at) } : null };
  });

  app.put("/organizations/:orgId/databases/:dbId/backup-schedule", {
    schema: { tags: ["Database backups"], summary: "Configure automatic database backups and retention", params: DbParams, body: z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int().min(1).max(100) }), response: { 200: BackupSchedule, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.manage");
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
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.manage");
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
    return reply.code(202).send({ id, status: "running", sizeBytes: null, sha256: null, offsite: true, protectedAt: null, error: null, createdAt: new Date().toISOString(), finishedAt: null });
  });

  app.post("/organizations/:orgId/databases/:dbId/backups/:backupId/restore", {
    schema: { tags: ["Database backups"], summary: "Restore a database from an off-node logical backup", params: DbParams.extend({ backupId: Id }), body: z.object({ confirm: z.literal(true), targetConsumersStopped: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.restore");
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
    const target = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, target, "backups.restore");
    if (!target.node_id || !target.node_connected || target.observed_state !== "running" || target.pending_action) throw new ApiError(409, "target_unavailable", "The recovery database must be running and idle on a connected node.");
    const [source] = await sql<{ id: string; database_id: string; engine: Engine; version: string; db_name: string; server_mode: "shared" | "dedicated" | null; node_id: string | null; node_connected: boolean | null; desired_state: string; observed_state: string; pending_action: string | null; sha256: string | null; storage_key: string | null; status: string }[]>`
      SELECT b.id, b.database_id, d.engine, d.version, d.db_name, ds.mode AS server_mode, d.node_id,
             n.connection_state = 'connected' AS node_connected, d.desired_state, d.observed_state, d.pending_action,
             b.sha256, b.storage_key, b.status
      FROM database_backups b JOIN managed_databases d ON d.id = b.database_id LEFT JOIN database_servers ds ON ds.id = d.server_id
      LEFT JOIN nodes n ON n.id = d.node_id
      WHERE b.id = ${req.body.sourceBackupId} AND d.organization_id = ${req.params.orgId} AND d.deleted_at IS NULL`;
    if (!source || source.status === "deleted") throw notFound("Source backup");
    const sourceDatabase = await load(req.params.orgId, source.database_id);
    await requireDatabaseAccess(auth, req.params.orgId, sourceDatabase, "backups.restore");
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
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.manage");
    let opId: string | null = null;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [b] = await tx<{ id: string; status: string; storage_key: string | null; protected_at: Date | null }[]>`
        SELECT id, status, storage_key, protected_at FROM database_backups WHERE id = ${req.params.backupId} AND database_id = ${r.id} FOR UPDATE`;
      if (!b || b.status === "deleted") throw notFound("Database backup");
      if (b.protected_at) throw new ApiError(409, "backup_protected", "Release this recovery point before deleting it.");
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

  app.put("/organizations/:orgId/databases/:dbId/backups/:backupId/protection", {
    schema: { tags: ["Database backups"], summary: "Protect or release an off-node database recovery point from automatic retention", params: DbParams.extend({ backupId: Id }), body: z.object({ protected: z.boolean() }), response: { 200: z.object({ protectedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.manage");
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [backup] = await tx<{ id: string; status: string; storage_key: string | null; protected_at: Date | null }[]>`
        SELECT id, status, storage_key, protected_at FROM database_backups WHERE id = ${req.params.backupId} AND database_id = ${r.id} FOR UPDATE`;
      if (!backup || backup.status === "deleted") throw notFound("Database backup");
      if (backup.status !== "succeeded") throw new ApiError(409, "backup_not_ready", "Only a completed backup can be protected.");
      if (req.body.protected && !backup.storage_key) throw new ApiError(409, "backup_not_offsite", "Copy this backup to off-node storage before protecting it as a recovery point.");
      const [updated] = await tx<{ protected_at: Date | null }[]>`
        UPDATE database_backups SET protected_at = CASE WHEN ${req.body.protected} THEN coalesce(protected_at, now()) ELSE NULL END,
          protected_by = CASE WHEN ${req.body.protected} THEN coalesce(protected_by, ${auth.userId}) ELSE NULL END
        WHERE id = ${backup.id} RETURNING protected_at`;
      await audit(tx, req, { organizationId: req.params.orgId, action: req.body.protected ? "database.backup.protect" : "database.backup.release", targetType: "database_backup", targetId: backup.id, outcome: "success", metadata: { databaseId: r.id } });
      return updated!.protected_at;
    });
    return { protectedAt: iso(result) };
  });

  // ── Import from external database ──────────────────────────────────────────

  const ImportOut = z.object({
    id: Id,
    databaseId: Id,
    status: z.enum(["running", "succeeded", "failed"]),
    engine: z.enum(ENGINES),
    sourceHost: z.string(),
    error: z.string().nullable().optional(),
    createdAt: z.string(),
    finishedAt: z.string().nullable().optional(),
  });

  app.post("/organizations/:orgId/databases/:dbId/import", {
    schema: {
      tags: ["Databases"],
      summary: "Import data from an external database into this managed database",
      params: DbParams,
      body: z.object({
        connectionString: z.string().min(10).max(2048).describe("Connection URI of the external database (e.g. postgresql://user:pass@host:5432/dbname)"),
        confirm: z.literal(true),
      }),
      response: { 202: ImportOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "backups.restore");
    if (!r.node_id || !r.node_connected) throw new ApiError(409, "node_offline", "The database node must be connected to run an import.");
    if (r.observed_state !== "running") throw new ApiError(409, "database_not_running", "Start the database before importing data.");

    const parsed = parseExternalUri(req.body.connectionString, r.engine);
    const id = newId();
    const opId = newId();
    const sealedSourcePassword = sealValue(mk, parsed.password, `db-import-source:${id}`);

    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [active] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!active) throw notFound("Database");
      if (active.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the current ${active.pending_action} operation to finish before importing.`);
      const [busyBackup] = await tx`SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status IN ('running', 'deleting') LIMIT 1`;
      if (busyBackup) throw new ApiError(409, "backup_in_progress", "A backup operation is already running for this database.");
      const [busyRestore] = await tx`SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (busyRestore) throw new ApiError(409, "restore_in_progress", "Wait for the active restore to finish before importing.");

      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${r.node_id!}, 'db.import', ${tx.json({
          databaseId: r.id,
          ...(r.server_mode === "shared" ? { serverId: r.server_id } : {}),
          engine: r.engine,
          targetDbName: r.db_name,
          targetUsername: r.engine === "redis" && r.server_mode !== "shared" ? "default" : r.username,
          ...(r.engine === "redis" && r.server_mode === "shared" ? { keyPrefix: `${r.db_name}:` } : {}),
          sourceHost: parsed.host,
          sourcePort: parsed.port,
          sourceDbName: parsed.dbName,
          sourceUsername: parsed.username,
          sourceSsl: parsed.ssl,
          $inject: { dbSecret: { databaseId: r.id }, dbImportSource: { importId: id } },
        } as never)}, ${auth.userId}, now() + interval '8 hours')`;

      await tx`INSERT INTO database_imports (id, database_id, operation_id, engine, source_host, source_password_cipher, source_password_key_version, requested_by, status)
        VALUES (${id}, ${r.id}, ${opId}, ${r.engine}, ${parsed.host}, ${sealedSourcePassword.cipher}, ${sealedSourcePassword.version}, ${auth.userId}, 'running')`;

      await audit(tx, req, {
        organizationId: req.params.orgId, action: "database.import", targetType: "managed_database", targetId: r.id,
        outcome: "success", metadata: { importId: id, engine: r.engine, sourceHost: parsed.host },
      });
    });
    await bus().publish(r.node_id, { type: "dispatch" });
    return reply.code(202).send({ id, databaseId: r.id, status: "running" as const, engine: r.engine, sourceHost: parsed.host, createdAt: new Date().toISOString() });
  });

  app.get("/organizations/:orgId/databases/:dbId/imports", {
    schema: {
      tags: ["Databases"],
      summary: "List database imports",
      params: DbParams,
      response: { 200: z.object({ items: z.array(ImportOut) }), 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    await requireDatabaseAccess(auth, req.params.orgId, r, "service.view");
    const rows = await sql<{ id: string; database_id: string; engine: Engine; source_host: string; status: string; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT i.id, i.database_id, i.engine, i.source_host,
        CASE WHEN o.status = 'succeeded' THEN 'succeeded' WHEN o.status IN ('failed', 'timed_out') THEN 'failed' ELSE i.status END AS status,
        COALESCE(i.error, o.error) AS error, i.created_at, i.finished_at
      FROM database_imports i LEFT JOIN operations o ON o.id = i.operation_id
      WHERE i.database_id = ${r.id} ORDER BY i.created_at DESC`;
    return { items: rows.map((row) => ({ id: row.id, databaseId: row.database_id, status: row.status as "running", engine: row.engine, sourceHost: row.source_host, error: row.error, createdAt: isoReq(row.created_at), finishedAt: iso(row.finished_at) })) };
  });

  // ── Transfer to another organisation ─────────────────────────────────────────
  const linkedServices = (db: typeof sql | import("postgres").TransactionSql, dbId: string) => db<(MovingService & { organization_id: string })[]>`
    SELECT s.id, s.name, s.slug, s.github_installation_id, s.organization_id FROM services s
    WHERE s.deleted_at IS NULL AND EXISTS (SELECT 1 FROM service_database_bindings b WHERE b.service_id = s.id AND b.database_id = ${dbId} AND b.enabled)
    ORDER BY s.name, s.id`;

  // Moving something out takes the permission to delete it.
  async function requireTransferOut(auth: AuthContext, orgId: string, r: Row, services: MovingService[]) {
    await requireDatabaseAccess(auth, orgId, r, "service.delete");
    for (const s of services) {
      const subject = await orgSubject(sql, auth, orgId);
      if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes("service.delete"))) continue;
      if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "service", id: s.id }, permission: "service.delete" })) throw forbidden("service.delete");
    }
  }

  app.get("/organizations/:orgId/databases/:dbId/transfer", {
    schema: { tags: ["Databases"], summary: "List the services that would move with a database", params: DbParams,
      response: { 200: z.object({ services: z.array(z.object({ id: Id, name: z.string() })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.dbId);
    const services = await linkedServices(sql, r.id);
    await requireTransferOut(auth, req.params.orgId, r, services);
    return { services: services.map((s) => ({ id: s.id, name: s.name })) };
  });

  app.post("/organizations/:orgId/databases/:dbId/transfer", {
    schema: {
      tags: ["Databases"],
      summary: "Move a database, and every service linked to it, to another organisation without copying data or restarting anything",
      params: DbParams,
      body: z.object({ targetOrganizationId: Id, targetProjectId: Id, confirmed: z.boolean().optional() }),
      response: { 200: z.object({ organizationId: Id, projectId: Id, databaseId: Id, services: z.array(z.object({ id: Id, name: z.string() })), removedGrants: z.number(), revokedSftpCredentials: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const { orgId } = req.params;
    const r = await load(orgId, req.params.dbId);
    const target = req.body.targetOrganizationId;
    if (target === orgId) throw new ApiError(400, "same_organization", "The database is already in that organisation.");
    const services = await linkedServices(sql, r.id);
    await requireTransferOut(auth, orgId, r, services);
    // Joining the target takes what creating a database there does, and for its services what moving one there does.
    await requireProjectAccess(auth, target, req.body.targetProjectId, "service.deploy");
    if (services.length) await requireProjectAccess(auth, target, req.body.targetProjectId, "service.settings.edit");
    const [project] = await sql<{ id: string; name: string; environment: string | null }[]>`
      SELECT id, name, environment FROM projects WHERE id = ${req.body.targetProjectId} AND organization_id = ${target} AND archived_at IS NULL`;
    if (!project) throw new ApiError(404, "not_found", "Project not found in the target organisation.");
    const moving = [r.name, ...services.map((s) => s.name)].join(", ");
    requireProductionConfirmation(project.environment, req.body.confirmed, `Move ${moving} into the production project ${project.name}?`);

    const result = await sql.begin(async (tx) => {
      await lockMovingServices(tx, services.map((s) => s.id));
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-db-backup:${r.id}`}))`;
      const [locked] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases WHERE id = ${r.id} AND organization_id = ${orgId} AND deleted_at IS NULL FOR UPDATE`;
      if (!locked) throw notFound("Database");
      if (locked.pending_action) throw new ApiError(409, "operation_in_progress", `Wait for the current ${locked.pending_action} operation to finish, then transfer.`);
      const [busy] = await tx`
        SELECT 1 FROM database_backups WHERE database_id = ${r.id} AND status IN ('running', 'deleting')
        UNION ALL SELECT 1 FROM database_restores WHERE database_id = ${r.id} AND status = 'pending'
        UNION ALL SELECT 1 FROM database_imports WHERE database_id = ${r.id} AND status = 'running' LIMIT 1`;
      if (busy) throw new ApiError(409, "operation_in_progress", "Wait for the running backup, restore or import to finish, then transfer.");
      // Only what was checked and locked above may move.
      const now = await linkedServices(tx, r.id);
      if (now.map((s) => s.id).join() !== services.map((s) => s.id).join()) throw new ApiError(409, "database_links_changed", "The services linked to this database changed a moment ago. Check them and try again.");
      const [clash] = await tx`SELECT 1 FROM managed_databases WHERE project_id = ${project.id} AND slug = ${r.slug} AND deleted_at IS NULL AND id <> ${r.id}`;
      if (clash) throw new ApiError(409, "slug_taken", `${project.name} already has a database called ${r.slug}. Choose another project.`);

      // The container, volume, port, password and backups all belong to the database itself, so they stay as they are.
      await tx`UPDATE managed_databases SET organization_id = ${target}, project_id = ${project.id}, resource_version = resource_version + 1, updated_at = now() WHERE id = ${r.id}`;
      const total = { removedGrants: 0, revokedSftpCredentials: 0 };
      const to = { fromOrganization: orgId, toOrganization: target, toProject: project.id };
      for (const s of now) {
        const moved = await moveServiceToOrganization(tx, s, orgId, { organizationId: target, project }, auth.userId);
        total.removedGrants += moved.removedGrants;
        total.revokedSftpCredentials += moved.revokedSftpCredentials;
        for (const [organizationId, action] of [[orgId, "service.transfer_out"], [target, "service.transfer_in"]] as const) {
          await audit(tx, req, { organizationId, action, targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, withDatabase: r.id, ...to, ...moved } });
        }
      }
      for (const [organizationId, action] of [[orgId, "database.transfer_out"], [target, "database.transfer_in"]] as const) {
        await audit(tx, req, { organizationId, action, targetType: "managed_database", targetId: r.id, outcome: "success", metadata: { name: r.name, services: now.map((s) => s.id), ...to } });
      }
      return total;
    });
    return { organizationId: target, projectId: project.id, databaseId: r.id, services: services.map((s) => ({ id: s.id, name: s.name })), ...result };
  });

  app.delete(
    "/organizations/:orgId/databases/:dbId",
    { schema: { tags: ["Databases"], summary: "Delete a database and its data", params: DbParams, body: z.object({ confirmSlug: z.string() }), response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const r = await load(req.params.orgId, req.params.dbId);
      await requireDatabaseAccess(auth, req.params.orgId, r, "service.delete");
      await requireStepUp(sql, app.deps.redis, req);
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
        const [serviceBinding] = await tx`SELECT 1 FROM service_database_bindings WHERE database_id = ${r.id} AND enabled LIMIT 1`;
        if (serviceBinding) throw new ApiError(409, "database_has_service_bindings", "Unbind this database from its services before deleting it.");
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
