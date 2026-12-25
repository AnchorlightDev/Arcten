import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { canAssignRole, type OrgRole, type PlatformRole } from "../rbac.js";
import { DisplayName, Email, Id, Invitation, Member, OrgRole as OrgRoleSchema, Password, iso, isoReq } from "../schemas.js";
import { hashPassword, hashToken, newId, newToken } from "../security.js";
import { sealValue } from "../secrets.js";
import { startSession } from "../sessions.js";
import { requireStepUp } from "../step-up.js";

const OrgParams = z.object({ orgId: Id });

export const memberRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, mk } = app.deps;

  app.get(
    "/organizations/:orgId/members",
    {
      schema: {
        tags: ["Members"],
        summary: "List organisation members and open invitations",
        params: OrgParams,
        response: { 200: z.object({ members: z.array(Member), invitations: z.array(Invitation) }), 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      const members = await sql<
        { user_id: string; email: string; display_name: string; role: OrgRole; platform_role: PlatformRole; created_at: Date; last_login_at: Date | null }[]
      >`SELECT m.user_id, u.email, u.display_name, m.role, u.platform_role, m.created_at, u.last_login_at
        FROM organization_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.organization_id = ${req.params.orgId} ORDER BY lower(u.display_name)`;
      const canManage = (s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes("org.members.manage"));
      const invites = canManage
        ? await sql<{ id: string; email: string; role: OrgRole; inviter: string | null; created_at: Date; expires_at: Date; email_status: string }[]>`
            SELECT i.id, i.email, i.role, u.display_name AS inviter, i.created_at, i.expires_at,
              coalesce(e.status, 'not_sent') AS email_status
            FROM invitations i LEFT JOIN users u ON u.id = i.invited_by
            LEFT JOIN invitation_email_outbox e ON e.invitation_id = i.id
            WHERE i.organization_id = ${req.params.orgId} AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
            ORDER BY i.created_at DESC`
        : [];
      return {
        members: members.map((m) => ({
          userId: m.user_id, email: m.email, displayName: m.display_name, role: m.role, platformRole: m.platform_role,
          joinedAt: isoReq(m.created_at), lastLoginAt: iso(m.last_login_at),
        })),
        invitations: invites.map((i) => ({
          id: i.id, email: i.email, role: i.role, invitedBy: i.inviter, createdAt: isoReq(i.created_at), expiresAt: isoReq(i.expires_at),
          emailStatus: i.email_status as "pending" | "delivered" | "failed" | "cancelled" | "expired" | "not_sent",
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/invitations",
    {
      schema: {
        tags: ["Members"],
        summary: "Email an organisation invitation and return its link once; Arcten stores the token hash and an encrypted delivery copy until email succeeds.",
        params: OrgParams,
        body: z.object({ email: Email, role: OrgRoleSchema }),
        response: { 201: z.object({ invitation: Invitation, inviteUrl: z.string().url() }), 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      if (!canAssignRole(s, req.body.role)) throw forbidden("org.members.manage");
      const { email, role } = req.body;

      const existing = await sql`SELECT 1 FROM organization_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.organization_id = ${req.params.orgId} AND u.email = ${email}`;
      if (existing.length) throw new ApiError(409, "already_member", `${email} is already a member.`);

      const { raw, hash } = newToken("lsi_");
      const id = newId();
      const encryptedToken = sealValue(mk, raw, `invitation-email:${id}`);
      try {
        await sql.begin(async (tx) => {
          const [invitation] = await tx<{ expires_at: Date }[]>`INSERT INTO invitations (id, organization_id, email, role, token_hash, invited_by, expires_at)
            VALUES (${id}, ${req.params.orgId}, ${email}, ${role}, ${hash}, ${auth.userId},
                    now() + ${config.inviteTtlMs + " milliseconds"}::interval)
            RETURNING expires_at`;
          await tx`INSERT INTO invitation_email_outbox (id, invitation_id, token_cipher, key_version, expires_at)
            VALUES (${newId()}, ${id}, ${encryptedToken.cipher}, ${encryptedToken.version}, ${invitation!.expires_at})`;
        });
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ApiError(409, "already_invited", `${email} already has an open invitation. Revoke it first to send a new one.`);
        }
        throw err;
      }
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "member.invite", targetType: "invitation", targetId: id,
        outcome: "success", metadata: { email, role },
      });
      const [i] = await sql<{ created_at: Date; expires_at: Date }[]>`
        SELECT created_at, expires_at FROM invitations WHERE id = ${id}`;
      return reply.code(201).send({
        invitation: { id, email, role, invitedBy: auth.displayName, createdAt: isoReq(i!.created_at), expiresAt: isoReq(i!.expires_at), emailStatus: "pending" as const },
        inviteUrl: `${config.publicUrl}/invite/${raw}`,
      });
    },
  );

  app.delete(
    "/organizations/:orgId/invitations/:invitationId",
    {
      schema: {
        tags: ["Members"],
        summary: "Revoke an open invitation",
        params: z.object({ orgId: Id, invitationId: Id }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      const res = await sql.begin(async (tx) => {
        const revoked = await tx`UPDATE invitations SET revoked_at = now()
          WHERE id = ${req.params.invitationId} AND organization_id = ${req.params.orgId}
            AND accepted_at IS NULL AND revoked_at IS NULL RETURNING email`;
        if (revoked.length) await tx`UPDATE invitation_email_outbox SET status = 'cancelled', token_cipher = NULL
          WHERE invitation_id = ${req.params.invitationId} AND status = 'pending'`;
        return revoked;
      });
      if (!res.length) throw notFound("Invitation");
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "member.invite.revoke", targetType: "invitation",
        targetId: req.params.invitationId, outcome: "success", metadata: { email: res[0]!.email },
      });
      return noContent(reply);
    },
  );

  app.patch(
    "/organizations/:orgId/members/:userId",
    {
      schema: {
        tags: ["Members"],
        summary: "Change a member's organisation role",
        params: z.object({ orgId: Id, userId: Id }),
        body: z.object({ role: OrgRoleSchema }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      if (!canAssignRole(s, req.body.role)) throw forbidden("org.members.manage");
      await sql.begin(async (tx) => {
        const [m] = await tx<{ role: OrgRole }[]>`SELECT role FROM organization_memberships
          WHERE organization_id = ${req.params.orgId} AND user_id = ${req.params.userId} FOR UPDATE`;
        if (!m) throw notFound("Member");
        if (m.role === "org_admin" && req.body.role !== "org_admin") await assertNotLastAdmin(tx, req.params.orgId);
        await tx`UPDATE organization_memberships SET role = ${req.body.role}
          WHERE organization_id = ${req.params.orgId} AND user_id = ${req.params.userId}`;
        await audit(tx, req, {
          organizationId: req.params.orgId, action: "member.role.change", targetType: "user", targetId: req.params.userId,
          outcome: "success", metadata: { from: m.role, to: req.body.role },
        });
      });
      return noContent(reply);
    },
  );

  app.delete(
    "/organizations/:orgId/members/:userId",
    {
      schema: {
        tags: ["Members"],
        summary: "Remove a member from the organisation",
        params: z.object({ orgId: Id, userId: Id }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await orgSubject(sql, auth, req.params.orgId);
      demand(s, "org.members.manage");
      await requireStepUp(sql, app.deps.redis, req);
      await sql.begin(async (tx) => {
        const [m] = await tx<{ role: OrgRole }[]>`SELECT role FROM organization_memberships
          WHERE organization_id = ${req.params.orgId} AND user_id = ${req.params.userId} FOR UPDATE`;
        if (!m) throw notFound("Member");
        if (m.role === "org_admin") await assertNotLastAdmin(tx, req.params.orgId);
        await tx`DELETE FROM organization_memberships WHERE organization_id = ${req.params.orgId} AND user_id = ${req.params.userId}`;
        await audit(tx, req, {
          organizationId: req.params.orgId, action: "member.remove", targetType: "user", targetId: req.params.userId, outcome: "success",
        });
      });
      return noContent(reply);
    },
  );

  // ── Public invitation endpoints ────────────────────────────────────────────

  app.get(
    "/invitations/:token",
    {
      schema: {
        tags: ["Members"],
        summary: "Preview an invitation by its token",
        security: [],
        params: z.object({ token: z.string().min(10).max(200) }),
        response: {
          200: z.object({ organizationName: z.string(), email: z.string(), role: OrgRoleSchema, existingAccount: z.boolean() }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      const [i] = await sql<{ org: string; email: string; role: OrgRole; existing: boolean }[]>`
        SELECT o.name AS org, i.email, i.role, EXISTS(SELECT 1 FROM users u WHERE u.email = i.email) AS existing
        FROM invitations i JOIN organizations o ON o.id = i.organization_id
        WHERE i.token_hash = ${hashToken(req.params.token)} AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`;
      if (!i) throw notFound("Invitation");
      return { organizationName: i.org, email: i.email, role: i.role, existingAccount: i.existing };
    },
  );

  app.post(
    "/invitations/accept",
    {
      schema: {
        tags: ["Members"],
        summary: "Accept an invitation. New users set a name and password; existing users must be signed in as the invited email.",
        security: [],
        body: z.object({ token: z.string().min(10).max(200), displayName: DisplayName.optional(), password: Password.optional() }),
        response: { 200: z.object({ organizationId: Id }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const { token, displayName, password } = req.body;
      const pwHash = password ? await hashPassword(password) : null;
      const result = await sql.begin(async (tx) => {
        const [i] = await tx<{ id: string; organization_id: string; email: string; role: OrgRole }[]>`
          SELECT id, organization_id, email, role FROM invitations
          WHERE token_hash = ${hashToken(token)} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          FOR UPDATE`;
        if (!i) throw notFound("Invitation");
        const [user] = await tx<{ id: string }[]>`SELECT id FROM users WHERE email = ${i.email}`;
        let userId: string;
        let created = false;
        if (user) {
          if (!req.auth || req.auth.userId !== user.id) {
            throw new ApiError(403, "sign_in_required", `Sign in as ${i.email} to accept this invitation.`);
          }
          userId = user.id;
        } else {
          if (!displayName || !pwHash) throw new ApiError(400, "validation_failed", "Enter your name and a password.");
          userId = newId();
          created = true;
          await tx`INSERT INTO users (id, email, display_name, password_hash) VALUES (${userId}, ${i.email}, ${displayName}, ${pwHash})`;
        }
        await tx`INSERT INTO organization_memberships (organization_id, user_id, role)
                 VALUES (${i.organization_id}, ${userId}, ${i.role}) ON CONFLICT DO NOTHING`;
        await tx`UPDATE invitations SET accepted_at = now() WHERE id = ${i.id}`;
        await tx`UPDATE invitation_email_outbox SET status = 'cancelled', token_cipher = NULL
          WHERE invitation_id = ${i.id} AND status = 'pending'`;
        return { orgId: i.organization_id, userId, email: i.email, created, invitationId: i.id };
      });
      if (result.created) await startSession(sql, config, req, reply, result.userId);
      req.auth ??= { userId: result.userId, sessionId: "", email: result.email, displayName: displayName ?? "", platformRole: "none" };
      await audit(sql, req, {
        organizationId: result.orgId, action: "member.join", targetType: "invitation", targetId: result.invitationId, outcome: "success",
      });
      return { organizationId: result.orgId };
    },
  );
};

async function assertNotLastAdmin(tx: import("postgres").TransactionSql, orgId: string) {
  const [r] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM organization_memberships
    WHERE organization_id = ${orgId} AND role = 'org_admin'`;
  if ((r?.n ?? 0) <= 1) {
    throw new ApiError(400, "last_admin", "An organisation must keep at least one Organisation Administrator.");
  }
}
