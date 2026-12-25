import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import type { Sql } from "../db.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { mcHelpers } from "./minecraft-common.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const Params = z.object({ orgId: Id, serverId: Id });
const ServiceParams = z.object({ orgId: Id, serviceId: Id, scheduleId: Id });

/** Enforces an SFTP permission on the server scope, allowing org-admins/platform through. */
async function requireMc(sql: Sql, auth: AuthContext, orgId: string, serverId: string, permission: string) {
  const s = await orgSubject(sql, auth, orgId);
  if ((s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes(permission))) return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_server", id: serverId }, permission })) return;
  throw forbidden(permission);
}

async function requireServiceSftp(sql: Sql, auth: AuthContext, orgId: string, serviceId: string, permission: string) {
  const s = await orgSubject(sql, auth, orgId);
  if ((s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes(permission))) return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "service", id: serviceId }, permission })) return;
  throw forbidden(permission);
}

const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

export const sftpRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const { load, queueOp, runOp } = mcHelpers(app);

  async function serviceStorageTarget(orgId: string, serviceId: string, scheduleId: string) {
    const [row] = await sql<{ id: string; node_id: string | null; node_ip: string | null; connected: boolean; facts: { sftpPort?: number; sftpFingerprint?: string } | null; schedule_name: string; persistent_mount_path: string | null }[]>`
      SELECT s.id, s.node_id, host(n.public_ip) AS node_ip, n.connection_state = 'connected' AS connected, n.facts,
             j.name AS schedule_name, j.persistent_mount_path
      FROM services s JOIN service_schedules j ON j.service_id = s.id
      LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ${serviceId} AND s.organization_id = ${orgId} AND s.deleted_at IS NULL AND j.id = ${scheduleId}`;
    if (!row) throw notFound("Scheduled workload");
    if (!row.persistent_mount_path) throw new ApiError(409, "persistent_storage_required", "This scheduled workload has no persistent data mount. Configure a persistent mount before using SFTP.");
    return row;
  }

  async function serviceVolumeTarget(orgId: string, serviceId: string) {
    const [row] = await sql<{ id: string; node_id: string | null; node_ip: string | null; connected: boolean | null; facts: { sftpPort?: number; sftpFingerprint?: string } | null; persistent_mount_path: string | null }[]>`
      SELECT s.id, s.node_id, host(n.public_ip) AS node_ip, n.connection_state = 'connected' AS connected, n.facts, s.persistent_mount_path
      FROM services s LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ${serviceId} AND s.organization_id = ${orgId} AND s.deleted_at IS NULL`;
    if (!row) throw notFound("Service");
    if (!row.persistent_mount_path) throw new ApiError(409, "persistent_storage_required", "This service has no persistent data volume. Configure persistent storage before using SFTP.");
    return row;
  }

  async function sftpOperation<T>(nodeId: string, kind: string, params: Record<string, unknown>, userId: string) {
    const opId = await queueOp(nodeId, kind, params, userId, 30);
    for (let i = 0; i < 200; i++) {
      const [operation] = await sql<{ status: string; result: T; error: string | null }[]>`SELECT status, result, error FROM operations WHERE id = ${opId}`;
      if (operation?.status === "succeeded") return operation.result;
      if (operation?.status === "failed" || operation?.status === "timed_out") throw new ApiError(409, "operation_failed", operation.error ?? "The node couldn't apply the SFTP change.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new ApiError(504, "operation_timeout", "The node didn't apply the SFTP change in time. Check its status before retrying.");
  }

  async function waitForOperation(operationId: string) {
    for (let i = 0; i < 200; i++) {
      const [operation] = await sql<{ status: string; error: string | null }[]>`SELECT status, error FROM operations WHERE id = ${operationId}`;
      if (operation?.status === "succeeded") return;
      if (operation?.status === "failed" || operation?.status === "timed_out") throw new ApiError(409, "sftp_sync_failed", operation.error ?? "The node couldn't apply the SFTP change.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new ApiError(504, "operation_timeout", "The node didn't apply the SFTP change in time. Check its status before retrying.");
  }

  async function serviceCredentialList(serviceId: string, scheduleId: string) {
    return sql<{ id: string; label: string; username: string; read_only: boolean; has_password: boolean; key_count: number; expires_at: Date | null; last_used_at: Date | null; created_at: Date }[]>`
      SELECT id, label, username, read_only, password_sha256 IS NOT NULL AS has_password,
             coalesce(array_length(public_keys, 1), 0) AS key_count, expires_at, last_used_at, created_at
      FROM service_sftp_credentials WHERE service_id = ${serviceId} AND schedule_id = ${scheduleId} AND revoked_at IS NULL ORDER BY created_at DESC`;
  }

  async function serviceVolumeCredentialList(serviceId: string) {
    return sql<{ id: string; label: string; username: string; read_only: boolean; has_password: boolean; key_count: number; expires_at: Date | null; last_used_at: Date | null; created_at: Date }[]>`
      SELECT id, label, username, read_only, password_sha256 IS NOT NULL AS has_password,
             coalesce(array_length(public_keys, 1), 0) AS key_count, expires_at, last_used_at, created_at
      FROM service_sftp_credentials WHERE service_id = ${serviceId} AND schedule_id IS NULL AND revoked_at IS NULL ORDER BY created_at DESC`;
  }

  /** Pushes the node's full active credential set to its SFTP gateway. */
  async function syncNode(nodeId: string, userId: string | null) {
    const creds = await sql<
      { username: string; password_sha256: string | null; public_keys: string[]; server_id: string; read_only: boolean; expires_at: Date | null }[]
    >`SELECT c.username, c.password_sha256, c.public_keys, c.server_id::text AS server_id, c.read_only, c.expires_at
      FROM sftp_credentials c JOIN minecraft_servers m ON m.id = c.server_id
      WHERE m.node_id = ${nodeId} AND c.revoked_at IS NULL AND m.deleted_at IS NULL
      UNION ALL
      SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text || ':' || c.schedule_id::text AS server_id, c.read_only, c.expires_at
      FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
      JOIN service_schedules j ON j.id = c.schedule_id AND j.service_id = c.service_id
      WHERE s.node_id = ${nodeId} AND s.deleted_at IS NULL AND j.persistent_mount_path IS NOT NULL AND c.revoked_at IS NULL
      UNION ALL
      SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text AS server_id, c.read_only, c.expires_at
      FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
      WHERE s.node_id = ${nodeId} AND s.deleted_at IS NULL AND s.persistent_mount_path IS NOT NULL AND c.schedule_id IS NULL AND c.revoked_at IS NULL`;
    return queueOp(nodeId, "sftp.sync", {
      credentials: creds.map((c) => ({
        username: c.username, passwordSha256: c.password_sha256, publicKeys: c.public_keys,
        serverId: c.server_id, readOnly: c.read_only, expiresUnixMs: c.expires_at ? c.expires_at.getTime() : null,
      })),
    }, userId, 30 * 24 * 60 * 60);
  }

  async function syncNodeNow(r: Awaited<ReturnType<typeof load>>, userId: string) {
    const creds = await sql<
      { username: string; password_sha256: string | null; public_keys: string[]; server_id: string; read_only: boolean; expires_at: Date | null }[]
    >`SELECT c.username, c.password_sha256, c.public_keys, c.server_id::text AS server_id, c.read_only, c.expires_at
      FROM sftp_credentials c JOIN minecraft_servers m ON m.id = c.server_id
      WHERE m.node_id = ${r.node_id} AND c.revoked_at IS NULL AND m.deleted_at IS NULL
      UNION ALL
      SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text || ':' || c.schedule_id::text AS server_id, c.read_only, c.expires_at
      FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
      JOIN service_schedules j ON j.id = c.schedule_id AND j.service_id = c.service_id
      WHERE s.node_id = ${r.node_id} AND s.deleted_at IS NULL AND j.persistent_mount_path IS NOT NULL AND c.revoked_at IS NULL
      UNION ALL
      SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text AS server_id, c.read_only, c.expires_at
      FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
      WHERE s.node_id = ${r.node_id} AND s.deleted_at IS NULL AND s.persistent_mount_path IS NOT NULL AND c.schedule_id IS NULL AND c.revoked_at IS NULL`;
    await runOp(r, "sftp.sync", {
      credentials: creds.map((c) => ({
        username: c.username, passwordSha256: c.password_sha256, publicKeys: c.public_keys,
        serverId: c.server_id, readOnly: c.read_only, expiresUnixMs: c.expires_at ? c.expires_at.getTime() : null,
      })),
    }, userId, { timeoutS: 20 });
  }

  const credList = (serverId: string) => sql<
    { id: string; label: string; username: string; read_only: boolean; has_password: boolean; key_count: number; expires_at: Date | null; last_used_at: Date | null; created_at: Date }[]
  >`SELECT id, label, username, read_only, password_sha256 IS NOT NULL AS has_password,
           coalesce(array_length(public_keys, 1), 0) AS key_count, expires_at, last_used_at, created_at
    FROM sftp_credentials WHERE server_id = ${serverId} AND revoked_at IS NULL ORDER BY created_at DESC`;

  app.get(
    "/organizations/:orgId/minecraft/:serverId/sftp",
    {
      schema: {
        tags: ["SFTP"],
        summary: "SFTP access details and credentials for a server",
        params: Params,
        response: {
          200: z.object({
            host: z.string().nullable(),
            port: z.number().nullable(),
            fingerprint: z.string().nullable(),
            nodeOnline: z.boolean(),
            credentials: z.array(z.object({
              id: Id, label: z.string(), username: z.string(), readOnly: z.boolean(),
              hasPassword: z.boolean(), keyCount: z.number(), expiresAt: z.string().nullable(),
              lastUsedAt: z.string().nullable(), createdAt: z.string(),
            })),
            sessions: z.array(z.object({ username: z.string(), remoteIp: z.string().nullable(), startedAt: z.string() })),
          }),
          403: ErrorBody, 404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireMc(sql, auth, req.params.orgId, req.params.serverId, "sftp.access");
      const r = await load(req.params.orgId, req.params.serverId);
      const facts = (r.node_id ? (await sql<{ facts: { sftpPort?: number; sftpFingerprint?: string } }[]>`SELECT facts FROM nodes WHERE id = ${r.node_id}`)[0]?.facts : null) ?? {};
      const creds = await credList(req.params.serverId);

      let sessions: { username: string; remoteIp: string | null; startedAt: string }[] = [];
      if (r.node_id && r.node_connected) {
        // Opening this page re-pushes the credential set (idempotent) and fetches live sessions.
        await syncNode(r.node_id, auth.userId).catch(() => {});
        try {
          const st = await runOp<{ sessions: { username: string; remoteIp: string | null; startedUnixMs: number }[] }>(r, "sftp.status", {}, auth.userId, { timeoutS: 8 });
          sessions = st.sessions.map((s) => ({ username: s.username, remoteIp: s.remoteIp, startedAt: new Date(s.startedUnixMs).toISOString() }));
        } catch {
          /* node busy or offline — show no live sessions */
        }
      }

      return {
        host: r.node_ip ?? null,
        port: facts.sftpPort && facts.sftpPort > 0 ? facts.sftpPort : null,
        fingerprint: facts.sftpFingerprint || null,
        nodeOnline: !!r.node_connected,
        credentials: creds.map((c) => ({
          id: c.id, label: c.label, username: c.username, readOnly: c.read_only, hasPassword: c.has_password,
          keyCount: Number(c.key_count), expiresAt: iso(c.expires_at), lastUsedAt: iso(c.last_used_at), createdAt: isoReq(c.created_at),
        })),
        sessions,
      };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/:serverId/sftp/credentials",
    {
      schema: {
        tags: ["SFTP"],
        summary: "Create an SFTP credential (password is returned once)",
        params: Params,
        body: z.object({
          label: z.string().max(80).default(""),
          readOnly: z.boolean().default(false),
          publicKeys: z.array(z.string().min(20).max(4000)).max(10).default([]),
          expiresInDays: z.number().int().min(1).max(365).optional(),
        }),
        response: { 201: z.object({ id: Id, username: z.string(), password: z.string() }), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireMc(sql, auth, req.params.orgId, req.params.serverId, "sftp.manage");
      const r = await load(req.params.orgId, req.params.serverId);

      const id = newId();
      const username = "ls-" + randomBytes(5).toString("hex");
      const password = randomBytes(18).toString("base64url");
      const expiresAt = req.body.expiresInDays ? new Date(Date.now() + req.body.expiresInDays * 86400_000) : null;
      await sql`INSERT INTO sftp_credentials (id, organization_id, server_id, label, username, password_sha256, public_keys, read_only, expires_at, created_by)
                VALUES (${id}, ${req.params.orgId}, ${req.params.serverId}, ${req.body.label}, ${username}, ${sha256hex(password)},
                        ${req.body.publicKeys}, ${req.body.readOnly}, ${expiresAt}, ${auth.userId})`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.create", targetType: "sftp_credential", targetId: id, outcome: "success", metadata: { username, readOnly: req.body.readOnly, serverId: req.params.serverId } });
      if (r.node_id && r.node_connected) await syncNode(r.node_id, auth.userId).catch(() => {});
      return reply.code(201).send({ id, username, password });
    },
  );

  app.delete(
    "/organizations/:orgId/minecraft/:serverId/sftp/credentials/:credId",
    {
      schema: { tags: ["SFTP"], summary: "Revoke an SFTP credential and close active sessions", params: Params.extend({ credId: Id }),
        response: { 202: z.object({ status: z.literal("revocation_pending"), operationId: Id }), 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireMc(sql, auth, req.params.orgId, req.params.serverId, "sftp.manage");
      const r = await load(req.params.orgId, req.params.serverId);
      const res = await sql`UPDATE sftp_credentials SET revoked_at = now()
        WHERE id = ${req.params.credId} AND server_id = ${req.params.serverId} AND revoked_at IS NULL RETURNING username`;
      if (!res.length) throw notFound("Credential");
      await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.revoke", targetType: "sftp_credential", targetId: req.params.credId, outcome: "success", metadata: { username: res[0]!.username } });
      if (r.node_id && r.node_connected) await syncNodeNow(r, auth.userId);
      else if (r.node_id) {
        const operationId = await syncNode(r.node_id, auth.userId);
        return reply.code(202).send({ status: "revocation_pending" as const, operationId });
      }
      return noContent(reply);
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/sftp-targets",
    { schema: { tags: ["SFTP"], summary: "List persistent service and scheduled-job directories available over SFTP", params: z.object({ orgId: Id, serviceId: Id }),
      response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string(), mountPath: z.string() })), persistentVolume: z.object({ mountPath: z.string() }).nullable() }), 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.access");
      const [service] = await sql<{ persistent_mount_path: string | null }[]>`SELECT persistent_mount_path FROM services WHERE id = ${req.params.serviceId} AND organization_id = ${req.params.orgId} AND deleted_at IS NULL`;
      if (!service) throw notFound("Service");
      const items = await sql<{ id: string; name: string; persistent_mount_path: string }[]>`SELECT id, name, persistent_mount_path FROM service_schedules WHERE service_id = ${req.params.serviceId} AND persistent_mount_path IS NOT NULL ORDER BY name`;
      return { items: items.map((item) => ({ id: item.id, name: item.name, mountPath: item.persistent_mount_path })), persistentVolume: service.persistent_mount_path ? { mountPath: service.persistent_mount_path } : null };
    },
  );

  app.get("/organizations/:orgId/services/:serviceId/sftp-volume", {
    schema: { tags: ["SFTP"], summary: "SFTP access details and credentials for a service's persistent volume", params: z.object({ orgId: Id, serviceId: Id }),
      response: { 200: z.object({ host: z.string().nullable(), port: z.number().nullable(), fingerprint: z.string().nullable(), nodeOnline: z.boolean(), mountPath: z.string(),
        credentials: z.array(z.object({ id: Id, label: z.string(), username: z.string(), readOnly: z.boolean(), hasPassword: z.boolean(), keyCount: z.number(), expiresAt: z.string().nullable(), lastUsedAt: z.string().nullable(), createdAt: z.string() })),
        sessions: z.array(z.object({ username: z.string(), remoteIp: z.string().nullable(), startedAt: z.string() })) }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.access");
    const target = await serviceVolumeTarget(req.params.orgId, req.params.serviceId);
    const credentials = await serviceVolumeCredentialList(req.params.serviceId);
    const targetKey = `service:${req.params.serviceId}`;
    let sessions: { username: string; remoteIp: string | null; startedAt: string }[] = [];
    if (target.node_id && target.connected) {
      await syncNode(target.node_id, auth.userId).catch(() => {});
      try {
        const status = await sftpOperation<{ sessions: { username: string; remoteIp: string | null; startedUnixMs: number }[] }>(target.node_id, "sftp.status", { serverId: targetKey }, auth.userId);
        sessions = status.sessions.map((session) => ({ username: session.username, remoteIp: session.remoteIp, startedAt: new Date(session.startedUnixMs).toISOString() }));
      } catch { /* a busy or reconnecting node can still show endpoint information */ }
    }
    const facts = target.facts ?? {};
    return { host: target.node_ip, port: facts.sftpPort && facts.sftpPort > 0 ? facts.sftpPort : null, fingerprint: facts.sftpFingerprint || null,
      nodeOnline: !!target.connected, mountPath: target.persistent_mount_path!,
      credentials: credentials.map((credential) => ({ id: credential.id, label: credential.label, username: credential.username, readOnly: credential.read_only,
        hasPassword: credential.has_password, keyCount: Number(credential.key_count), expiresAt: iso(credential.expires_at), lastUsedAt: iso(credential.last_used_at), createdAt: isoReq(credential.created_at) })),
      sessions };
  });

  app.post("/organizations/:orgId/services/:serviceId/sftp-volume/credentials", {
    schema: { tags: ["SFTP"], summary: "Create an SFTP credential for a service's persistent volume", params: z.object({ orgId: Id, serviceId: Id }),
      body: z.object({ label: z.string().max(80).default(""), readOnly: z.boolean().default(false), publicKeys: z.array(z.string().min(20).max(4000)).max(10).default([]), expiresInDays: z.number().int().min(1).max(365).optional() }),
      response: { 201: z.object({ id: Id, username: z.string(), password: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.manage");
    const target = await serviceVolumeTarget(req.params.orgId, req.params.serviceId);
    if (!target.node_id) throw new ApiError(409, "not_placed", "Deploy this service on a node before creating an SFTP credential.");
    const id = newId();
    const username = "ls-" + randomBytes(12).toString("hex");
    const password = randomBytes(18).toString("base64url");
    const expiresAt = req.body.expiresInDays ? new Date(Date.now() + req.body.expiresInDays * 86_400_000) : null;
    await sql`INSERT INTO service_sftp_credentials (id, organization_id, service_id, schedule_id, label, username, password_sha256, public_keys, read_only, expires_at, created_by)
      VALUES (${id}, ${req.params.orgId}, ${req.params.serviceId}, NULL, ${req.body.label}, ${username}, ${sha256hex(password)}, ${req.body.publicKeys}, ${req.body.readOnly}, ${expiresAt}, ${auth.userId})`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.create", targetType: "service_sftp_credential", targetId: id, outcome: "success", metadata: { username, readOnly: req.body.readOnly, serviceId: req.params.serviceId, scope: "persistent_volume" } });
    if (target.connected) {
      try {
        const operationId = await syncNode(target.node_id, auth.userId);
        await waitForOperation(operationId);
      } catch (error) {
        await sql`UPDATE service_sftp_credentials SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL`;
        await syncNode(target.node_id, auth.userId).catch(() => {});
        throw error;
      }
    } else await syncNode(target.node_id, auth.userId);
    return reply.code(201).send({ id, username, password });
  });

  app.delete("/organizations/:orgId/services/:serviceId/sftp-volume/credentials/:credId", {
    schema: { tags: ["SFTP"], summary: "Revoke a service-volume SFTP credential and close active sessions", params: z.object({ orgId: Id, serviceId: Id, credId: Id }),
      response: { 202: z.object({ status: z.literal("revocation_pending"), operationId: Id }), 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.manage");
    const target = await serviceVolumeTarget(req.params.orgId, req.params.serviceId);
    const revoked = await sql`UPDATE service_sftp_credentials SET revoked_at = now() WHERE id = ${req.params.credId} AND service_id = ${req.params.serviceId} AND schedule_id IS NULL AND revoked_at IS NULL RETURNING username`;
    if (!revoked.length) throw notFound("Credential");
    await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.revoke", targetType: "service_sftp_credential", targetId: req.params.credId, outcome: "success", metadata: { username: revoked[0]!.username, scope: "persistent_volume" } });
    if (target.node_id && target.connected) {
      const operationId = await syncNode(target.node_id, auth.userId);
      try { await waitForOperation(operationId); }
      catch {
        const retryOperationId = await syncNode(target.node_id, auth.userId);
        return reply.code(202).send({ status: "revocation_pending" as const, operationId: retryOperationId });
      }
    } else if (target.node_id) {
      const operationId = await syncNode(target.node_id, auth.userId);
      return reply.code(202).send({ status: "revocation_pending" as const, operationId });
    }
    return noContent(reply);
  });

  app.get(
    "/organizations/:orgId/services/:serviceId/schedules/:scheduleId/sftp",
    {
      schema: { tags: ["SFTP"], summary: "SFTP access to a scheduled workload's persistent data", params: ServiceParams,
        response: { 200: z.object({ host: z.string().nullable(), port: z.number().nullable(), fingerprint: z.string().nullable(), nodeOnline: z.boolean(),
          mountPath: z.string(), scheduleName: z.string(), credentials: z.array(z.object({ id: Id, label: z.string(), username: z.string(), readOnly: z.boolean(), hasPassword: z.boolean(), keyCount: z.number(), expiresAt: z.string().nullable(), lastUsedAt: z.string().nullable(), createdAt: z.string() })),
          sessions: z.array(z.object({ username: z.string(), remoteIp: z.string().nullable(), startedAt: z.string() })) }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.access");
      const target = await serviceStorageTarget(req.params.orgId, req.params.serviceId, req.params.scheduleId);
      const credentials = await serviceCredentialList(req.params.serviceId, req.params.scheduleId);
      const targetKey = `service:${req.params.serviceId}:${req.params.scheduleId}`;
      let sessions: { username: string; remoteIp: string | null; startedAt: string }[] = [];
      if (target.node_id && target.connected) {
        await syncNode(target.node_id, auth.userId).catch(() => {});
        try {
          const status = await sftpOperation<{ sessions: { username: string; remoteIp: string | null; startedUnixMs: number }[] }>(target.node_id, "sftp.status", { serverId: targetKey }, auth.userId);
          sessions = status.sessions.map((session) => ({ username: session.username, remoteIp: session.remoteIp, startedAt: new Date(session.startedUnixMs).toISOString() }));
        } catch { /* a busy or reconnecting node can still show credentials and endpoint information */ }
      }
      const facts = target.facts ?? {};
      return {
        host: target.node_ip, port: facts.sftpPort && facts.sftpPort > 0 ? facts.sftpPort : null, fingerprint: facts.sftpFingerprint || null,
        nodeOnline: !!target.connected, mountPath: target.persistent_mount_path!, scheduleName: target.schedule_name,
        credentials: credentials.map((credential) => ({ id: credential.id, label: credential.label, username: credential.username, readOnly: credential.read_only,
          hasPassword: credential.has_password, keyCount: Number(credential.key_count), expiresAt: iso(credential.expires_at), lastUsedAt: iso(credential.last_used_at), createdAt: isoReq(credential.created_at) })),
        sessions,
      };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/schedules/:scheduleId/sftp/credentials",
    { schema: { tags: ["SFTP"], summary: "Create an SFTP credential for scheduled workload data", params: ServiceParams,
      body: z.object({ label: z.string().max(80).default(""), readOnly: z.boolean().default(false), publicKeys: z.array(z.string().min(20).max(4000)).max(10).default([]), expiresInDays: z.number().int().min(1).max(365).optional() }),
      response: { 201: z.object({ id: Id, username: z.string(), password: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.manage");
      const target = await serviceStorageTarget(req.params.orgId, req.params.serviceId, req.params.scheduleId);
      if (!target.node_id) throw new ApiError(409, "not_placed", "Deploy or run this scheduled workload on a node before creating an SFTP credential.");
      const id = newId();
      const username = "ls-" + randomBytes(12).toString("hex");
      const password = randomBytes(18).toString("base64url");
      const expiresAt = req.body.expiresInDays ? new Date(Date.now() + req.body.expiresInDays * 86_400_000) : null;
      await sql`INSERT INTO service_sftp_credentials (id, organization_id, service_id, schedule_id, label, username, password_sha256, public_keys, read_only, expires_at, created_by)
        VALUES (${id}, ${req.params.orgId}, ${req.params.serviceId}, ${req.params.scheduleId}, ${req.body.label}, ${username}, ${sha256hex(password)}, ${req.body.publicKeys}, ${req.body.readOnly}, ${expiresAt}, ${auth.userId})`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.create", targetType: "service_sftp_credential", targetId: id, outcome: "success", metadata: { username, readOnly: req.body.readOnly, serviceId: req.params.serviceId, scheduleId: req.params.scheduleId } });
      if (target.connected) {
        try {
          const operationId = await syncNode(target.node_id, auth.userId);
          await waitForOperation(operationId);
        } catch (error) {
          await sql`UPDATE service_sftp_credentials SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL`;
          await syncNode(target.node_id, auth.userId).catch(() => {});
          throw error;
        }
      } else await syncNode(target.node_id, auth.userId);
      return reply.code(201).send({ id, username, password });
    },
  );

  app.delete(
    "/organizations/:orgId/services/:serviceId/schedules/:scheduleId/sftp/credentials/:credId",
    { schema: { tags: ["SFTP"], summary: "Revoke a scheduled workload SFTP credential and close active sessions", params: ServiceParams.extend({ credId: Id }),
      response: { 202: z.object({ status: z.literal("revocation_pending"), operationId: Id }), 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireServiceSftp(sql, auth, req.params.orgId, req.params.serviceId, "sftp.manage");
      const target = await serviceStorageTarget(req.params.orgId, req.params.serviceId, req.params.scheduleId);
      const revoked = await sql`UPDATE service_sftp_credentials SET revoked_at = now() WHERE id = ${req.params.credId} AND service_id = ${req.params.serviceId} AND schedule_id = ${req.params.scheduleId} AND revoked_at IS NULL RETURNING username`;
      if (!revoked.length) throw notFound("Credential");
      await audit(sql, req, { organizationId: req.params.orgId, action: "sftp.credential.revoke", targetType: "service_sftp_credential", targetId: req.params.credId, outcome: "success", metadata: { username: revoked[0]!.username } });
      if (target.node_id && target.connected) {
        const operationId = await syncNode(target.node_id, auth.userId);
        try { await waitForOperation(operationId); }
        catch {
          const retryOperationId = await syncNode(target.node_id, auth.userId);
          return reply.code(202).send({ status: "revocation_pending" as const, operationId: retryOperationId });
        }
      } else if (target.node_id) {
        const operationId = await syncNode(target.node_id, auth.userId);
        return reply.code(202).send({ status: "revocation_pending" as const, operationId });
      }
      return noContent(reply);
    },
  );
};
