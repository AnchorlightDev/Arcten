import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, noContent, notFound, requireAuth } from "../http.js";
import { permissionsOf, type OrgRole, type PlatformRole } from "../rbac.js";
import { Email, Id, Organization, Session, User, iso, isoReq } from "../schemas.js";
import { burnVerify, newId, newToken, verifyPassword } from "../security.js";
import { clearSessionCookie, rateLimit, startSession } from "../sessions.js";
import { hasConfirmedMfa, verifySecondFactor } from "./mfa.js";

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, redis, mk } = app.deps;

  app.post(
    "/auth/cli-token",
    {
      schema: {
        tags: ["Authentication"], summary: "Authenticate a CLI client and issue a one-time API token", security: [],
        body: z.object({ email: Email, password: z.string().min(1).max(256), totp: z.string().min(6).max(20).optional(), name: z.string().trim().min(1).max(80).default("Lodestar CLI") }),
        response: { 201: z.object({ id: Id, token: z.string(), expiresAt: z.string() }), 401: ErrorBody, 403: ErrorBody, 409: ErrorBody, 423: ErrorBody, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "login", config.loginRateLimit);
      const { email, password, totp, name } = req.body;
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

      const id = newId();
      const token = newToken("lsat_");
      const [created] = await sql.begin(async (tx) => {
        await tx`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
        const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM api_tokens WHERE user_id = ${user.id} AND revoked_at IS NULL AND expires_at > now()`;
        if ((count?.n ?? 0) >= 20) throw new ApiError(409, "api_token_limit", "Revoke an unused API token before creating another.");
        const rows = await tx<{ expires_at: Date }[]>`INSERT INTO api_tokens (id, user_id, name, token_hash, expires_at)
          VALUES (${id}, ${user.id}, ${name}, ${token.hash}, now() + interval '90 days') RETURNING expires_at`;
        await tx`UPDATE users SET last_login_at = now(), failed_login_count = 0, locked_until = NULL WHERE id = ${user.id}`;
        return rows;
      });
      await audit(sql, req, { action: "auth.cli_token", targetType: "api_token", targetId: id, outcome: "success", actorLabel: email, metadata: { name } });
      return reply.code(201).send({ id, token: token.raw, expiresAt: isoReq(created!.expires_at) });
    },
  );

  app.get(
    "/auth/api-tokens",
    {
      schema: {
        tags: ["Authentication"], summary: "List your active API tokens",
        response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string(), createdAt: z.string(), lastUsedAt: z.string().nullable(), expiresAt: z.string() })) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const rows = await sql<{ id: string; name: string; created_at: Date; last_used_at: Date | null; expires_at: Date }[]>`
        SELECT id, name, created_at, last_used_at, expires_at FROM api_tokens
        WHERE user_id = ${auth.userId} AND revoked_at IS NULL ORDER BY created_at DESC`;
      return { items: rows.map((r) => ({ id: r.id, name: r.name, createdAt: isoReq(r.created_at), lastUsedAt: iso(r.last_used_at), expiresAt: isoReq(r.expires_at) })) };
    },
  );

  app.delete(
    "/auth/api-tokens/:tokenId",
    { schema: { tags: ["Authentication"], summary: "Revoke one of your API tokens", params: z.object({ tokenId: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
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
        WHERE m.user_id IS NOT NULL OR ${auth.platformRole !== "none"}
        ORDER BY o.name`;
      return {
        user: { id: auth.userId, email: auth.email, displayName: auth.displayName, platformRole: auth.platformRole as PlatformRole },
        organizations: orgs.map((o) => ({
          id: o.id,
          slug: o.slug,
          name: o.name,
          role: o.role,
          permissions: permissionsOf({ platformRole: auth.platformRole, orgRole: o.role }),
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
};
