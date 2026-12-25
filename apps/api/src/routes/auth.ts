import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ACCESS_PERMISSION_KEYS, isValidPermission } from "../access.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { PERMISSIONS, permissionsOf, type OrgRole, type Permission, type PlatformRole } from "../rbac.js";
import { Email, Id, Organization, Password, Session, User, iso, isoReq } from "../schemas.js";
import { burnVerify, hashPassword, hashToken, newId, newToken, verifyPassword } from "../security.js";
import { sealValue } from "../secrets.js";
import { clearSessionCookie, rateLimit, startSession } from "../sessions.js";
import { verifyStepUp } from "../step-up.js";
import { hasConfirmedMfa, verifySecondFactor } from "./mfa.js";

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, redis, mk } = app.deps;
  const validTokenScope = (value: string) =>
    (isValidPermission(value) || PERMISSIONS.includes(value as Permission))
    && !["node.manage", "nodes.manage", "firewall.manage", "protection.manage"].includes(value);
  const defaultCliScopes = ["org.read", "project.read", "service.view", "service.metrics.view", "service.logs.view"];

  app.post(
    "/auth/password-reset",
    { schema: {
      tags: ["Authentication"], summary: "Request a password-reset email", security: [],
      body: z.object({ email: Email }),
      response: { 202: z.object({ message: z.string() }), 429: ErrorBody },
    } },
    async (req, reply) => {
      await rateLimit(redis, req, "password-reset-request", Math.min(config.loginRateLimit, 5));
      const [user] = await sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${req.body.email} AND disabled_at IS NULL`;
      const id = newId();
      const token = newToken("lsr_");
      const encrypted = sealValue(mk, token.raw, `password-reset:${id}`);
      const [queued] = await sql.begin(async (tx) => {
        if (!user) return [];
        const [activeUser] = await tx<{ id: string }[]>`SELECT id FROM users WHERE id = ${user.id} AND disabled_at IS NULL FOR UPDATE`;
        if (!activeUser) return [];
        await tx`UPDATE password_reset_requests SET status = 'cancelled', token_cipher = NULL
          WHERE user_id = ${user.id} AND status IN ('pending', 'delivered')`;
        return tx<{ id: string }[]>`INSERT INTO password_reset_requests
          (id, user_id, token_hash, token_cipher, key_version, expires_at)
          VALUES (${id}, ${user.id}, ${token.hash}, ${encrypted.cipher}, ${encrypted.version}, now() + interval '1 hour')
          RETURNING id`;
      });
      if (queued && user) await audit(sql, req, { action: "auth.password_reset.request", targetType: "user", targetId: user.id, outcome: "success" });
      return reply.code(202).send({ message: "If an account exists for that email, a password-reset link will be sent shortly." });
    },
  );

  app.post(
    "/auth/password-reset/complete",
    { schema: {
      tags: ["Authentication"], summary: "Set a new password using a one-time reset token", security: [],
      body: z.object({ token: z.string().min(16).max(256), password: Password }),
      response: { 204: z.null(), 400: ErrorBody, 429: ErrorBody },
    } },
    async (req, reply) => {
      await rateLimit(redis, req, "password-reset-complete", Math.min(config.loginRateLimit, 5));
      const tokenHash = hashToken(req.body.token);
      const [candidate] = await sql<{ id: string; user_id: string }[]>`
        SELECT id, user_id FROM password_reset_requests WHERE token_hash = ${tokenHash}
          AND status = 'delivered' AND expires_at > now()`;
      if (!candidate) {
        await burnVerify(req.body.password);
        throw new ApiError(400, "invalid_reset_token", "This password-reset link is invalid or expired. Request a new one.");
      }
      const passwordHash = await hashPassword(req.body.password);
      const changed = await sql.begin(async (tx) => {
        const [user] = await tx<{ id: string; disabled_at: Date | null }[]>`
          SELECT id, disabled_at FROM users WHERE id = ${candidate.user_id} FOR UPDATE`;
        if (!user || user.disabled_at) return false;
        const [reset] = await tx<{ id: string }[]>`
          SELECT id FROM password_reset_requests WHERE id = ${candidate.id} AND user_id = ${user.id}
            AND token_hash = ${tokenHash} AND status = 'delivered' AND expires_at > now() FOR UPDATE`;
        if (!reset) return false;
        await tx`UPDATE users SET password_hash = ${passwordHash}, failed_login_count = 0, locked_until = NULL WHERE id = ${user.id}`;
        await tx`UPDATE sessions SET revoked_at = now() WHERE user_id = ${user.id} AND revoked_at IS NULL`;
        await tx`UPDATE api_tokens SET revoked_at = now() WHERE user_id = ${user.id} AND revoked_at IS NULL`;
        await tx`UPDATE oauth_grants SET revoked_at = now() WHERE user_id = ${user.id} AND revoked_at IS NULL`;
        await tx`UPDATE password_reset_requests SET status = 'cancelled', token_cipher = NULL
          WHERE user_id = ${user.id} AND id <> ${reset.id} AND status IN ('pending', 'delivered')`;
        await tx`UPDATE password_reset_requests SET status = 'consumed', token_cipher = NULL WHERE id = ${reset.id}`;
        return true;
      });
      if (!changed) throw new ApiError(400, "invalid_reset_token", "This password-reset link is invalid or expired. Request a new one.");
      await audit(sql, req, { action: "auth.password_reset.complete", targetType: "user", targetId: candidate.user_id, outcome: "success" });
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/auth/cli-token",
    {
      schema: {
        tags: ["Authentication"], summary: "Authenticate a CLI client and issue a one-time API token", security: [],
        body: z.object({ email: Email, password: z.string().min(1).max(256), totp: z.string().min(6).max(20).optional(), name: z.string().trim().min(1).max(80).default("Arcten CLI"), organization: z.string().trim().min(1).max(200), scopes: z.array(z.string().refine(validTokenScope, "Unknown permission scope.")).min(1).max(64).default(defaultCliScopes) })
          .refine((body) => body.scopes.includes("org.read"), { path: ["scopes"], message: "Include org.read so the token can access its organisation." }),
        response: { 201: z.object({ id: Id, token: z.string(), expiresAt: z.string() }), 401: ErrorBody, 403: ErrorBody, 409: ErrorBody, 423: ErrorBody, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "login", config.loginRateLimit);
      const { email, password, totp, name, organization, scopes } = req.body;
      const [user] = await sql<{ id: string; password_hash: string; locked: boolean; disabled: boolean }[]>`
        SELECT id, password_hash, coalesce(locked_until > now(), false) AS locked, disabled_at IS NOT NULL AS disabled
        FROM users WHERE email = ${email}`;
      const fail = async (reason: string) => {
        await audit(sql, req, { action: "auth.cli_token", targetType: "user", targetId: user?.id ?? null, outcome: "failure", actorLabel: email, metadata: { reason } });
        return new ApiError(401, "invalid_credentials", "Email or password is incorrect.");
      };
      if (!user) { await burnVerify(password); throw await fail("unknown_user"); }
      if (user.locked) {
        await audit(sql, req, { action: "auth.cli_token", targetType: "user", targetId: user.id, outcome: "denied", actorLabel: email, metadata: { reason: "locked" } });
        throw new ApiError(423, "account_locked", "This account is temporarily locked after repeated failed sign-ins. Try again later.");
      }
      if (user.disabled || !(await verifyPassword(user.password_hash, password))) {
        await sql`UPDATE users SET failed_login_count = failed_login_count + 1,
          locked_until = CASE WHEN failed_login_count + 1 >= ${config.lockoutAttempts}
            THEN now() + ${config.lockoutMs + " milliseconds"}::interval ELSE locked_until END WHERE id = ${user.id}`;
        throw await fail(user.disabled ? "disabled" : "bad_password");
      }
      if (await hasConfirmedMfa(sql, user.id)) {
        if (!totp) {
          await audit(sql, req, { action: "auth.cli_token", targetType: "user", targetId: user.id, outcome: "denied", actorLabel: email, metadata: { reason: "mfa_required" } });
          throw new ApiError(403, "mfa_required", "Enter your authenticator code to sign in to the CLI.");
        }
        if (!(await verifySecondFactor(sql, mk, user.id, totp))) {
          await sql`UPDATE users SET failed_login_count = failed_login_count + 1 WHERE id = ${user.id}`;
          throw await fail("bad_totp");
        }
      }

      const [organizationRow] = await sql<{ id: string }[]>`
        SELECT o.id FROM organizations o JOIN organization_memberships m ON m.organization_id = o.id
        WHERE m.user_id = ${user.id} AND (o.id::text = ${organization} OR o.slug = ${organization})`;
      if (!organizationRow) throw new ApiError(403, "organization_access_denied", "Choose an organisation you belong to.");

      const id = newId();
      const token = newToken("lsat_");
      const [created] = await sql.begin(async (tx) => {
        await tx`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
        const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM api_tokens WHERE user_id = ${user.id} AND revoked_at IS NULL AND expires_at > now() AND oauth_grant_id IS NULL`;
        if ((count?.n ?? 0) >= 20) throw new ApiError(409, "api_token_limit", "Revoke an unused API token before creating another.");
        const rows = await tx<{ expires_at: Date }[]>`INSERT INTO api_tokens (id, user_id, organization_id, name, token_hash, scopes, expires_at)
          VALUES (${id}, ${user.id}, ${organizationRow.id}, ${name}, ${token.hash}, ${scopes}, now() + interval '90 days') RETURNING expires_at`;
        await tx`UPDATE users SET last_login_at = now(), failed_login_count = 0, locked_until = NULL WHERE id = ${user.id}`;
        return rows;
      });
      await audit(sql, req, { action: "auth.cli_token", targetType: "api_token", targetId: id, outcome: "success", actorLabel: email, metadata: { name, organizationId: organizationRow.id, scopes } });
      return reply.code(201).send({ id, token: token.raw, expiresAt: isoReq(created!.expires_at) });
    },
  );

  app.get(
    "/auth/api-tokens",
    {
      schema: {
        tags: ["Authentication"], summary: "List your active API tokens",
        response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string(), organizationId: Id.nullable(), organizationName: z.string().nullable(), scopes: z.array(z.string()), createdAt: z.string(), lastUsedAt: z.string().nullable(), expiresAt: z.string() })) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("api.token.manage");
      const rows = await sql<{ id: string; name: string; organization_id: string | null; organization_name: string | null; scopes: string[]; created_at: Date; last_used_at: Date | null; expires_at: Date }[]>`
        SELECT t.id, t.name, t.organization_id, o.name AS organization_name, t.scopes, t.created_at, t.last_used_at, t.expires_at
        FROM api_tokens t LEFT JOIN organizations o ON o.id = t.organization_id
        WHERE t.user_id = ${auth.userId} AND t.revoked_at IS NULL AND t.oauth_grant_id IS NULL ORDER BY t.created_at DESC`;
      return { items: rows.map((r) => ({ id: r.id, name: r.name, organizationId: r.organization_id, organizationName: r.organization_name, scopes: r.scopes, createdAt: isoReq(r.created_at), lastUsedAt: iso(r.last_used_at), expiresAt: isoReq(r.expires_at) })) };
    },
  );

  app.post(
    "/auth/api-tokens",
    {
      schema: {
        tags: ["Authentication"], summary: "Create a one-time, organisation-bound API token with permission scopes",
        body: z.object({
          organizationId: Id, name: z.string().trim().min(1).max(80), scopes: z.array(z.string().refine(validTokenScope, "Unknown permission scope.")).min(1).max(64).refine((items) => new Set(items).size === items.length, "Remove duplicate scopes."),
          password: z.string().min(1).max(256), totp: z.string().min(6).max(20).optional(),
        }).refine((body) => body.scopes.includes("org.read"), { path: ["scopes"], message: "Include org.read so the token can access its organisation." }),
        response: { 201: z.object({ id: Id, token: z.string(), expiresAt: z.string() }), 400: ErrorBody, 403: ErrorBody, 409: ErrorBody, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await rateLimit(redis, req, "api-token-create", Math.min(config.loginRateLimit, 5));
      if (auth.apiTokenId) throw forbidden("api.token.manage");
      if (auth.tokenOrganizationId && auth.tokenOrganizationId !== req.body.organizationId) throw notFound("Organisation");
      await orgSubject(sql, auth, req.body.organizationId);
      const [membership] = await sql`SELECT 1 FROM organization_memberships WHERE organization_id = ${req.body.organizationId} AND user_id = ${auth.userId}`;
      if (!membership) throw new ApiError(403, "organization_access_denied", "Scoped API tokens require organisation membership.");
      if (auth.tokenScopes?.length && req.body.scopes.some((scope) => !auth.tokenScopes!.includes(scope))) {
        throw new ApiError(403, "token_scope_escalation", "A token can only create tokens with scopes it already holds.");
      }
      const [user] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${auth.userId} AND disabled_at IS NULL`;
      if (!user || !(await verifyPassword(user.password_hash, req.body.password))) {
        await burnVerify(req.body.password);
        throw new ApiError(403, "reauthentication_failed", "Confirm your password before creating an API token.");
      }
      if (await hasConfirmedMfa(sql, auth.userId)) {
        if (!req.body.totp || !(await verifySecondFactor(sql, mk, auth.userId, req.body.totp))) {
          throw new ApiError(403, "mfa_required", "Enter a valid authenticator or recovery code before creating an API token.");
        }
      }
      const id = newId();
      const token = newToken("lsat_");
      const [created] = await sql.begin(async (tx) => {
        await tx`SELECT id FROM users WHERE id = ${auth.userId} FOR UPDATE`;
        const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM api_tokens
          WHERE user_id = ${auth.userId} AND revoked_at IS NULL AND expires_at > now() AND oauth_grant_id IS NULL`;
        if ((count?.n ?? 0) >= 20) throw new ApiError(409, "api_token_limit", "Revoke an unused API token before creating another.");
        return tx<{ expires_at: Date }[]>`INSERT INTO api_tokens (id, user_id, organization_id, name, token_hash, scopes, expires_at)
          VALUES (${id}, ${auth.userId}, ${req.body.organizationId}, ${req.body.name}, ${token.hash}, ${req.body.scopes}, now() + interval '90 days')
          RETURNING expires_at`;
      });
      await audit(sql, req, { action: "auth.api_token.create", targetType: "api_token", targetId: id, outcome: "success", metadata: { name: req.body.name, organizationId: req.body.organizationId, scopes: req.body.scopes } });
      return reply.code(201).send({ id, token: token.raw, expiresAt: isoReq(created!.expires_at) });
    },
  );

  app.delete(
    "/auth/api-tokens/:tokenId",
    { schema: { tags: ["Authentication"], summary: "Revoke one of your API tokens", params: z.object({ tokenId: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("api.token.manage");
      const rows = await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${req.params.tokenId} AND user_id = ${auth.userId} AND revoked_at IS NULL RETURNING id`;
      if (!rows.length) throw notFound("API token");
      await audit(sql, req, { action: "auth.api_token.revoke", targetType: "api_token", targetId: req.params.tokenId, outcome: "success" });
      return noContent(reply);
    },
  );

  app.post(
    "/auth/login",
    {
      schema: {
        tags: ["Authentication"],
        summary: "Sign in with email and password",
        security: [],
        body: z.object({ email: Email, password: z.string().min(1).max(256), totp: z.string().min(6).max(20).optional() }),
        response: { 204: z.null(), 401: ErrorBody, 403: ErrorBody, 423: ErrorBody, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "login", config.loginRateLimit);
      const { email, password } = req.body;
      const [user] = await sql<
        { id: string; password_hash: string; locked: boolean; disabled: boolean }[]
      >`SELECT id, password_hash, coalesce(locked_until > now(), false) AS locked, disabled_at IS NOT NULL AS disabled
        FROM users WHERE email = ${email}`;

      const fail = async (reason: string) => {
        await audit(sql, req, { action: "auth.login", targetType: "user", targetId: user?.id ?? null, outcome: "failure", actorLabel: email, metadata: { reason } });
        return new ApiError(401, "invalid_credentials", "Email or password is incorrect.");
      };

      if (!user) {
        await burnVerify(password);
        throw await fail("unknown_user");
      }
      if (user.locked) {
        await audit(sql, req, { action: "auth.login", targetType: "user", targetId: user.id, outcome: "denied", actorLabel: email, metadata: { reason: "locked" } });
        throw new ApiError(423, "account_locked", "This account is temporarily locked after repeated failed sign-ins. Try again later.");
      }
      if (user.disabled || !(await verifyPassword(user.password_hash, password))) {
        await sql`
          UPDATE users SET failed_login_count = failed_login_count + 1,
            locked_until = CASE WHEN failed_login_count + 1 >= ${config.lockoutAttempts}
                                THEN now() + ${config.lockoutMs + " milliseconds"}::interval ELSE locked_until END
          WHERE id = ${user.id}`;
        throw await fail(user.disabled ? "disabled" : "bad_password");
      }

      // Second factor, if the account has confirmed TOTP.
      if (await hasConfirmedMfa(sql, user.id)) {
        if (!req.body.totp) {
          await audit(sql, req, { action: "auth.login", targetType: "user", targetId: user.id, outcome: "denied", metadata: { reason: "mfa_required" } });
          throw new ApiError(403, "mfa_required", "Enter your authenticator code to finish signing in.");
        }
        if (!(await verifySecondFactor(sql, mk, user.id, req.body.totp))) {
          await sql`UPDATE users SET failed_login_count = failed_login_count + 1 WHERE id = ${user.id}`;
          throw await fail("bad_totp");
        }
      }

      await startSession(sql, config, req, reply, user.id);
      req.auth = { userId: user.id, sessionId: "", email, displayName: "", platformRole: "none" };
      await audit(sql, req, { action: "auth.login", targetType: "user", targetId: user.id, outcome: "success" });
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/auth/logout",
    { schema: { tags: ["Authentication"], summary: "Sign out of the current session", response: { 204: z.null() } } },
    async (req, reply) => {
      if (req.auth) {
        if (req.auth.apiTokenId) {
          await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${req.auth.apiTokenId} AND revoked_at IS NULL`;
          await audit(sql, req, { action: "auth.logout", targetType: "api_token", targetId: req.auth.apiTokenId, outcome: "success" });
        } else {
          await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${req.auth.sessionId}`;
          await audit(sql, req, { action: "auth.logout", targetType: "session", targetId: req.auth.sessionId, outcome: "success" });
        }
      }
      clearSessionCookie(reply, config);
      return reply.code(204).send(null);
    },
  );

  app.get(
    "/auth/me",
    {
      schema: {
        tags: ["Authentication"],
        summary: "The signed-in user and their organisations",
        response: { 200: z.object({ user: User, organizations: z.array(Organization) }), 401: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const orgs = await sql<{ id: string; slug: string; name: string; role: OrgRole | null; brand_color: string | null; logo_url: string | null; created_at: Date }[]>`
        SELECT o.id, o.slug, o.name, m.role, o.brand_color, o.logo_url, o.created_at
        FROM organizations o
        LEFT JOIN organization_memberships m ON m.organization_id = o.id AND m.user_id = ${auth.userId}
        WHERE (m.user_id IS NOT NULL OR ${auth.platformRole !== "none"})
          AND (${auth.tokenOrganizationId ?? null}::uuid IS NULL OR o.id = ${auth.tokenOrganizationId ?? null}::uuid)
        ORDER BY o.name`;
      return {
        user: { id: auth.userId, email: auth.email, displayName: auth.displayName, platformRole: auth.platformRole as PlatformRole },
        organizations: orgs.map((o) => ({
          id: o.id,
          slug: o.slug,
          name: o.name,
          role: o.role,
          permissions: permissionsOf({ platformRole: auth.platformRole, orgRole: o.role })
            .filter((permission) => !auth.tokenScopes?.length || auth.tokenScopes.includes(permission)),
          brandColor: o.brand_color,
          logoUrl: o.logo_url,
          createdAt: isoReq(o.created_at),
        })),
      };
    },
  );

  app.get(
    "/auth/sessions",
    {
      schema: { tags: ["Authentication"], summary: "Your active sessions", response: { 200: z.object({ items: z.array(Session) }) } },
    },
    async (req) => {
      const auth = requireAuth(req);
      const rows = await sql<
        { id: string; ip_address: string | null; user_agent: string | null; created_at: Date; last_seen_at: Date; expires_at: Date }[]
      >`SELECT id, host(ip_address) AS ip_address, user_agent, created_at, last_seen_at, expires_at FROM sessions
        WHERE user_id = ${auth.userId} AND revoked_at IS NULL AND expires_at > now()
        ORDER BY last_seen_at DESC LIMIT 50`;
      return {
        items: rows.map((r) => ({
          id: r.id,
          current: r.id === auth.sessionId,
          ipAddress: r.ip_address,
          userAgent: r.user_agent,
          createdAt: isoReq(r.created_at),
          lastSeenAt: isoReq(r.last_seen_at),
          expiresAt: iso(r.expires_at)!,
        })),
      };
    },
  );

  app.delete(
    "/auth/sessions/:sessionId",
    {
      schema: {
        tags: ["Authentication"],
        summary: "Revoke one of your sessions",
        params: z.object({ sessionId: Id }),
        response: { 204: z.null(), 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const res = await sql`UPDATE sessions SET revoked_at = now()
        WHERE id = ${req.params.sessionId} AND user_id = ${auth.userId} AND revoked_at IS NULL RETURNING id`;
      if (res.length === 0) throw notFound("Session");
      await audit(sql, req, { action: "auth.session.revoke", targetType: "session", targetId: req.params.sessionId, outcome: "success" });
      if (req.params.sessionId === auth.sessionId) clearSessionCookie(reply, config);
      return noContent(reply);
    },
  );

  app.patch(
    "/auth/profile",
    {
      schema: {
        tags: ["Authentication"], summary: "Update your display name",
        body: z.object({ displayName: z.string().trim().min(1).max(100) }),
        response: { 200: z.object({ displayName: z.string() }), 401: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const { displayName } = req.body;
      await sql`UPDATE users SET display_name = ${displayName}, updated_at = now() WHERE id = ${auth.userId}`;
      await audit(sql, req, { action: "auth.profile.update", targetType: "user", targetId: auth.userId, outcome: "success", metadata: { displayName } });
      return { displayName };
    },
  );

  app.post(
    "/auth/change-password",
    {
      schema: {
        tags: ["Authentication"], summary: "Change your password",
        body: z.object({ currentPassword: z.string().min(1).max(256), newPassword: Password }),
        response: { 204: z.null(), 400: ErrorBody, 401: ErrorBody, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await rateLimit(redis, req, "change-password", Math.min(config.loginRateLimit, 5));
      const [user] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${auth.userId}`;
      if (!user || !(await verifyPassword(req.body.currentPassword, user.password_hash))) {
        throw new ApiError(400, "wrong_password", "Current password is incorrect.");
      }
      const hash = await hashPassword(req.body.newPassword);
      await sql`UPDATE users SET password_hash = ${hash}, updated_at = now() WHERE id = ${auth.userId}`;
      await audit(sql, req, { action: "auth.password.change", targetType: "user", targetId: auth.userId, outcome: "success" });
      return noContent(reply);
    },
  );

  app.post(
    "/auth/step-up",
    {
      schema: {
        tags: ["Authentication"],
        summary: "Verify MFA for a sensitive action (valid for 15 minutes)",
        body: z.object({ code: z.string().min(6).max(20) }),
        response: { 204: z.null(), 400: ErrorBody, 401: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await rateLimit(redis, req, "step-up", config.loginRateLimit);
      await verifyStepUp(sql, mk, redis, req, req.body.code);
      await audit(sql, req, { action: "auth.step_up", targetType: "user", targetId: auth.userId, outcome: "success" });
      return noContent(reply);
    },
  );
};
