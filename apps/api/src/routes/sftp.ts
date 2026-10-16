import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import type { Sql } from "../db.js";
import { ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { mcHelpers } from "./minecraft-common.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const Params = z.object({ orgId: Id, serverId: Id });

/** Enforces an SFTP permission on the server scope, allowing org-admins/platform through. */
async function requireMc(sql: Sql, auth: AuthContext, orgId: string, serverId: string, permission: string) {
  const s = await orgSubject(sql, auth, orgId);
  if (s.platformRole !== "none" || s.orgRole === "org_admin") return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId, target: { type: "minecraft_server", id: serverId }, permission })) return;
  throw forbidden(permission);
}

const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

export const sftpRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const { load, queueOp, runOp } = mcHelpers(app);

  /** Pushes the node's full active credential set to its SFTP gateway. */
  async function syncNode(nodeId: string, userId: string | null) {
    const creds = await sql<
      { username: string; password_sha256: string | null; public_keys: string[]; server_id: string; read_only: boolean; expires_at: Date | null }[]
    >`SELECT c.username, c.password_sha256, c.public_keys, c.server_id, c.read_only, c.expires_at
      FROM sftp_credentials c JOIN minecraft_servers m ON m.id = c.server_id
      WHERE m.node_id = ${nodeId} AND c.revoked_at IS NULL AND m.deleted_at IS NULL`;
    await queueOp(nodeId, "sftp.sync", {
      credentials: creds.map((c) => ({
        username: c.username, passwordSha256: c.password_sha256, publicKeys: c.public_keys,
        serverId: c.server_id, readOnly: c.read_only, expiresUnixMs: c.expires_at ? c.expires_at.getTime() : null,
      })),
    }, userId);
  }

  async function syncNodeNow(r: Awaited<ReturnType<typeof load>>, userId: string) {
    const creds = await sql<
      { username: string; password_sha256: string | null; public_keys: string[]; server_id: string; read_only: boolean; expires_at: Date | null }[]
    >`SELECT c.username, c.password_sha256, c.public_keys, c.server_id, c.read_only, c.expires_at
      FROM sftp_credentials c JOIN minecraft_servers m ON m.id = c.server_id
      WHERE m.node_id = ${r.node_id} AND c.revoked_at IS NULL AND m.deleted_at IS NULL`;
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
};
