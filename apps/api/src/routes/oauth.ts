/**
 * OAuth 2.1 authorization server for MCP clients such as Claude.
 *
 * How a client connects:
 *   1. It reads the metadata (`/oauth/authorization-server`) and registers itself (`/oauth/register`).
 *   2. It sends the person to the panel's consent page, `/oauth/authorize`. The page calls
 *      `/oauth/authorize/details` and, when the person decides, `/oauth/authorize/decision`.
 *   3. It swaps the one-time code for tokens at `/oauth/token`, and later refreshes them there.
 *
 * Only public clients with PKCE (S256) are supported: there are no client secrets to leak.
 *
 * The access token is an ordinary Arcten API token that lasts an hour, with a fixed list of permission
 * scopes. It is for one organisation, or (with no organisation set) for every organisation the person
 * is a member of when it is used. It never carries platform administrator powers.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { audit, type AuditInput } from "../audit.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, requireAuth } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";
import { burnVerify, hashToken, newId, newToken, verifyPassword } from "../security.js";
import { rateLimit } from "../sessions.js";
import { hasConfirmedMfa, verifySecondFactor } from "./mfa.js";

declare module "fastify" {
  interface FastifyContextConfig {
    csrfExempt?: boolean;
  }
}

/** How long an access token works before the client has to refresh it. */
const ACCESS_TOKEN_SECONDS = 60 * 60;
/** A connection that isn't used for this long ends. Every refresh starts the count again. */
const GRANT_DAYS = 60;
/** How long the client has to swap its one-time code for tokens. */
const CODE_SECONDS = 120;
/** How many connected apps one person can have at a time. */
const MAX_GRANTS_PER_USER = 20;

export type OAuthAccess = "read" | "manage";

/** What a read-only connection may do: look, but change nothing. */
const READ_SCOPES = [
  "org.read", "org.audit.read", "project.read", "service.view", "service.metrics.view", "service.logs.view",
  "providers.view", "migrations.view",
];
/**
 * What a "manage" connection may do on top of reading: start, stop, restart, deploy, run console
 * commands, take backups, and restart and update servers at a hosting provider. Deleting, restoring backups, editing files, secrets and member
 * management are left out on purpose. Those stay in the panel.
 */
const MANAGE_SCOPES = [...READ_SCOPES, "service.start", "service.stop", "service.restart", "service.console", "service.deploy", "service.operate", "backups.manage", "providers.operate"];

export const OAUTH_SCOPES: Record<OAuthAccess, { name: string; permissions: string[] }> = {
  read: { name: "arcten:read", permissions: READ_SCOPES },
  manage: { name: "arcten:manage", permissions: MANAGE_SCOPES },
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes a redirect must never use: they would run code or read files in the person's browser. */
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "view-source:", "ws:", "wss:", "ftp:"]);

/**
 * Where a client may send the person back to: an https address, http on this computer (for desktop
 * apps), or an app's own scheme such as `cursor://`.
 */
export function validRedirectUri(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (value.length > 2000 || url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return !UNSAFE_SCHEMES.has(url.protocol);
}

/**
 * True when the address a client asks to be sent back to is one it registered. Desktop apps listen on
 * a different port every time, so for http on this computer the port is ignored.
 */
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let want: URL;
  try { want = new URL(requested); } catch { return false; }
  if (want.protocol !== "http:" || !LOOPBACK_HOSTS.has(want.hostname)) return false;
  return registered.some((candidate) => {
    const have = new URL(candidate);
    return have.protocol === "http:" && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
  });
}

/** PKCE: the code challenge is the SHA-256 of the verifier, in base64url. */
function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const expected = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const actual = Buffer.from(challenge);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** OAuth has its own error format (RFC 6749 section 5.2), which clients expect from these endpoints. */
const OAuthError = z.object({ error: z.string(), error_description: z.string().optional() });
function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  return reply.code(status).send({ error, error_description: description });
}

/** The parts of an authorization request, as the client put them in the consent page's address. */
const AuthorizeRequest = z.object({
  client_id: z.string().max(100),
  redirect_uri: z.string().max(2000),
  response_type: z.string().max(40).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(2000).optional(),
  state: z.string().max(2000).optional(),
});

const TokenResponse = z.object({
  access_token: z.string(), token_type: z.literal("Bearer"), expires_in: z.number(), refresh_token: z.string(), scope: z.string(),
});

export const oauthRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, redis, mk } = app.deps;
  const issuer = config.publicUrl;
  /** The one thing tokens are for. A client that names another resource is refused. */
  const mcpResource = `${issuer}/mcp`;

  // Token requests arrive as a web form, as OAuth requires.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  const invalidRequest = (message: string) => new ApiError(400, "oauth_invalid_request", message);

  /** Check an authorization request before showing or acting on it. Problems are shown to the person, never sent to the redirect address. */
  async function checkAuthorizeRequest(request: z.infer<typeof AuthorizeRequest>) {
    const [client] = z.string().uuid().safeParse(request.client_id).success
      ? await sql<{ id: string; name: string; redirect_uris: string[] }[]>`SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ${request.client_id}`
      : [];
    if (!client) throw invalidRequest("This app isn't registered with Arcten. Try connecting again from the app.");
    if (!redirectUriAllowed(client.redirect_uris, request.redirect_uri)) throw invalidRequest("The app asked to be sent back to an address it didn't register.");
    if (request.response_type !== "code") throw invalidRequest("The app asked for a kind of sign-in Arcten doesn't support.");
    if (request.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(request.code_challenge ?? "")) {
      throw invalidRequest("The app didn't send the security check (PKCE) that Arcten requires.");
    }
    if (request.resource && request.resource.replace(/\/$/, "") !== mcpResource) throw invalidRequest("The app asked for access to something other than this Arcten server.");
    const requested = new Set((request.scope ?? "").split(/\s+/).filter(Boolean));
    return {
      client,
      codeChallenge: request.code_challenge!,
      // What the app asked for. The person can still choose less, or more, on the consent page.
      requestedAccess: (requested.has(OAUTH_SCOPES.manage.name) ? "manage" : "read") as OAuthAccess,
    };
  }

  /** Write an audit event about a connection: in its organisation, or in each of the person's when it is for all of them. */
  async function auditConnection(req: FastifyRequest, userId: string, organizationId: string | null, event: Omit<AuditInput, "organizationId">) {
    const ids = organizationId
      ? [organizationId]
      : (await sql<{ id: string }[]>`SELECT organization_id AS id FROM organization_memberships WHERE user_id = ${userId}`).map((m) => m.id);
    for (const id of ids.length ? ids : [null]) await audit(sql, req, { ...event, organizationId: id });
  }

  /** Give a grant a fresh access token and retire its old ones. */
  async function issueAccessToken(tx: TransactionSql, grant: { id: string; userId: string; organizationId: string | null; scopes: string[]; clientName: string }) {
    const token = newToken("lsat_");
    await tx`UPDATE api_tokens SET revoked_at = now() WHERE oauth_grant_id = ${grant.id} AND revoked_at IS NULL`;
    await tx`INSERT INTO api_tokens (id, user_id, organization_id, name, token_hash, scopes, expires_at, oauth_grant_id)
      VALUES (${newId()}, ${grant.userId}, ${grant.organizationId}, ${`${grant.clientName} (connected app)`.slice(0, 80)}, ${token.hash},
        ${grant.scopes}, now() + ${`${ACCESS_TOKEN_SECONDS} seconds`}::interval, ${grant.id})`;
    return token.raw;
  }

  // ── Discovery and registration (no sign-in) ──────────────────────────────

  app.get(
    "/oauth/authorization-server",
    { schema: { tags: ["OAuth"], summary: "OAuth authorization server metadata (RFC 8414)", security: [], response: { 200: z.record(z.string(), z.unknown()) } } },
    async (_req, reply) => {
      reply.header("cache-control", "public, max-age=300");
      return {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/api/v1/oauth/token`,
        registration_endpoint: `${issuer}/api/v1/oauth/register`,
        revocation_endpoint: `${issuer}/api/v1/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [OAUTH_SCOPES.read.name, OAUTH_SCOPES.manage.name],
        authorization_response_iss_parameter_supported: true,
      };
    },
  );

  app.post(
    "/oauth/register",
    {
      config: { csrfExempt: true },
      schema: {
        tags: ["OAuth"], summary: "Register an OAuth client (RFC 7591). Public clients only.", security: [],
        body: z.object({
          client_name: z.string().trim().max(200).optional(),
          redirect_uris: z.array(z.string()).optional(),
          token_endpoint_auth_method: z.string().optional(),
          grant_types: z.array(z.string()).optional(),
          response_types: z.array(z.string()).optional(),
        }),
        response: { 201: z.record(z.string(), z.unknown()), 400: OAuthError, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "oauth-register", 10);
      const uris = req.body.redirect_uris ?? [];
      if (uris.length < 1 || uris.length > 10 || !uris.every(validRedirectUri)) {
        return oauthError(reply, 400, "invalid_redirect_uri", "Send 1 to 10 redirect_uris. Each must use https, http on localhost, or an app's own scheme.");
      }
      if (req.body.token_endpoint_auth_method && req.body.token_endpoint_auth_method !== "none") {
        return oauthError(reply, 400, "invalid_client_metadata", "Only public clients are supported: set token_endpoint_auth_method to none and use PKCE.");
      }
      // Control characters in a name could make the consent page misleading.
      const name = (req.body.client_name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80) || "Unnamed app";
      // Anyone can register, so clear out registrations nobody ever approved.
      await sql`DELETE FROM oauth_clients c WHERE c.created_at < now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id)`;
      const id = newId();
      const [row] = await sql<{ created_at: Date }[]>`INSERT INTO oauth_clients (id, name, redirect_uris) VALUES (${id}, ${name}, ${uris}) RETURNING created_at`;
      return reply.code(201).send({
        client_id: id, client_name: name, redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
        client_id_issued_at: Math.floor(row!.created_at.getTime() / 1000),
      });
    },
  );

  // ── Consent (the signed-in person, from the panel) ───────────────────────

  app.get(
    "/oauth/authorize/details",
    {
      schema: {
        tags: ["OAuth"], summary: "What the consent page shows for an authorization request",
        querystring: AuthorizeRequest,
        response: {
          200: z.object({
            client: z.object({ name: z.string(), redirectTo: z.string() }),
            organizations: z.array(z.object({ id: Id, name: z.string(), slug: z.string() })),
            requestedAccess: z.enum(["read", "manage"]),
            mfaRequired: z.boolean(),
          }),
          400: ErrorBody, 401: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("oauth.authorize");
      const { client, requestedAccess } = await checkAuthorizeRequest(req.query);
      const organizations = await sql<{ id: string; name: string; slug: string }[]>`
        SELECT o.id, o.name, o.slug FROM organizations o JOIN organization_memberships m ON m.organization_id = o.id
        WHERE m.user_id = ${auth.userId} ORDER BY o.name`;
      const target = new URL(req.query.redirect_uri);
      return {
        // Show where the person will be sent, so a look-alike app name can't pass for the real one.
        client: { name: client.name, redirectTo: target.protocol === "https:" || target.protocol === "http:" ? target.host : `${target.protocol}//${target.host}` },
        organizations, requestedAccess, mfaRequired: await hasConfirmedMfa(sql, auth.userId),
      };
    },
  );

  app.post(
    "/oauth/authorize/decision",
    {
      schema: {
        tags: ["OAuth"], summary: "Approve or refuse an authorization request. Approving needs your password, like creating an API token.",
        body: AuthorizeRequest.extend({
          approve: z.boolean(),
          organizationId: Id.optional(),
          /** Every organisation the person belongs to, now and later. Send this or `organizationId`. */
          allOrganizations: z.boolean().optional(),
          access: z.enum(["read", "manage"]).optional(),
          password: z.string().min(1).max(256).optional(),
          totp: z.string().min(6).max(20).optional(),
        }),
        response: { 200: z.object({ redirectTo: z.string() }), 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 409: ErrorBody, 429: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("oauth.authorize");
      await rateLimit(redis, req, "oauth-decision", Math.min(config.loginRateLimit, 5));
      const { client, codeChallenge } = await checkAuthorizeRequest(req.body);

      const back = new URL(req.body.redirect_uri);
      if (req.body.state) back.searchParams.set("state", req.body.state);
      back.searchParams.set("iss", issuer);
      if (!req.body.approve) {
        back.searchParams.set("error", "access_denied");
        return { redirectTo: back.toString() };
      }

      const { allOrganizations, access, password, totp } = req.body;
      // All organisations has to be asked for. A missing organisation alone is a mistake, not a wider choice.
      if (!!req.body.organizationId === !!allOrganizations || !access || !password) {
        throw invalidRequest("Choose one organisation or all of them, and an access level, and confirm your password.");
      }
      const organizationId = req.body.organizationId ?? null;
      const [membership] = await sql`SELECT 1 FROM organization_memberships
        WHERE user_id = ${auth.userId} AND (${organizationId}::uuid IS NULL OR organization_id = ${organizationId}::uuid) LIMIT 1`;
      if (!membership) throw new ApiError(403, "organization_access_denied", "Choose an organisation you belong to.");

      // Connecting an app hands out a token, so it needs the same proof as creating one by hand.
      const [user] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${auth.userId} AND disabled_at IS NULL`;
      if (!user || !(await verifyPassword(user.password_hash, password))) {
        await burnVerify(password);
        await auditConnection(req, auth.userId, organizationId, { action: "oauth.grant.create", targetType: "oauth_client", targetId: client.id, outcome: "denied", metadata: { reason: "bad_password", client: client.name } });
        throw new ApiError(403, "reauthentication_failed", "That password isn't right.");
      }
      if (await hasConfirmedMfa(sql, auth.userId)) {
        if (!totp || !(await verifySecondFactor(sql, mk, auth.userId, totp))) {
          throw new ApiError(403, "mfa_required", "Enter a valid authenticator or recovery code.");
        }
      }

      const code = newToken("lsac_");
      await sql`DELETE FROM oauth_authorization_codes WHERE expires_at < now()`;
      await sql`INSERT INTO oauth_authorization_codes (code_hash, client_id, user_id, organization_id, redirect_uri, code_challenge, access, expires_at)
        VALUES (${code.hash}, ${client.id}, ${auth.userId}, ${organizationId}, ${req.body.redirect_uri}, ${codeChallenge}, ${access},
          now() + ${`${CODE_SECONDS} seconds`}::interval)`;
      await auditConnection(req, auth.userId, organizationId, { action: "oauth.grant.create", targetType: "oauth_client", targetId: client.id, outcome: "success", metadata: { client: client.name, access, allOrganizations: !organizationId, redirectTo: back.host } });
      back.searchParams.set("code", code.raw);
      return { redirectTo: back.toString() };
    },
  );

  // ── Tokens (the client, with no sign-in of its own) ──────────────────────

  app.post(
    "/oauth/token",
    {
      config: { csrfExempt: true },
      schema: {
        tags: ["OAuth"], summary: "Swap an authorization code or a refresh token for tokens", security: [],
        body: z.object({
          grant_type: z.string().optional(), client_id: z.string().optional(), code: z.string().optional(), redirect_uri: z.string().optional(),
          code_verifier: z.string().optional(), refresh_token: z.string().optional(), resource: z.string().optional(),
        }),
        response: { 200: TokenResponse, 400: OAuthError, 429: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "oauth-token", 60);
      const body = req.body;
      const invalidGrant = (description: string) => oauthError(reply, 400, "invalid_grant", description);
      if (!body.client_id || !z.string().uuid().safeParse(body.client_id).success) return oauthError(reply, 400, "invalid_client", "Unknown client_id.");
      if (body.resource && body.resource.replace(/\/$/, "") !== mcpResource) return oauthError(reply, 400, "invalid_target", "Unknown resource.");

      if (body.grant_type === "authorization_code") {
        if (!body.code || !body.code_verifier || !body.redirect_uri) return oauthError(reply, 400, "invalid_request", "Send code, code_verifier and redirect_uri.");
        // Deleting the code as it is read means it can only ever be used once.
        const [code] = await sql<{ client_id: string; user_id: string; organization_id: string | null; redirect_uri: string; code_challenge: string; access: OAuthAccess; live: boolean }[]>`
          DELETE FROM oauth_authorization_codes WHERE code_hash = ${hashToken(body.code)}
          RETURNING client_id, user_id, organization_id, redirect_uri, code_challenge, access, expires_at > now() AS live`;
        if (!code || !code.live || code.client_id !== body.client_id || code.redirect_uri !== body.redirect_uri || !pkceMatches(body.code_verifier, code.code_challenge)) {
          return invalidGrant("The authorization code is wrong, was already used, or has expired.");
        }
        const refresh = newToken("lsrt_");
        const scopes = OAUTH_SCOPES[code.access].permissions;
        const accessToken = await sql.begin(async (tx) => {
          const [person] = await tx<{ id: string }[]>`SELECT u.id FROM users u WHERE u.id = ${code.user_id} AND u.disabled_at IS NULL
            AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.user_id = u.id
              AND (${code.organization_id}::uuid IS NULL OR m.organization_id = ${code.organization_id}::uuid)) FOR UPDATE OF u`;
          if (!person) return null;
          const [client] = await tx<{ name: string }[]>`SELECT name FROM oauth_clients WHERE id = ${code.client_id}`;
          // Reconnecting the same app to the same organisation replaces the old connection. So does going
          // from one organisation to all of them or back, so that choosing less really gives the app less.
          await tx`UPDATE oauth_grants SET revoked_at = now() WHERE user_id = ${code.user_id} AND client_id = ${code.client_id}
            AND (organization_id IS NULL OR ${code.organization_id}::uuid IS NULL OR organization_id = ${code.organization_id}::uuid) AND revoked_at IS NULL`;
          await tx`UPDATE api_tokens t SET revoked_at = now() FROM oauth_grants g
            WHERE t.oauth_grant_id = g.id AND g.user_id = ${code.user_id} AND g.revoked_at IS NOT NULL AND t.revoked_at IS NULL`;
          const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM oauth_grants WHERE user_id = ${code.user_id} AND revoked_at IS NULL AND expires_at > now()`;
          if ((count?.n ?? 0) >= MAX_GRANTS_PER_USER) return null;
          const grantId = newId();
          await tx`INSERT INTO oauth_grants (id, client_id, user_id, organization_id, access, scopes, refresh_token_hash, expires_at)
            VALUES (${grantId}, ${code.client_id}, ${code.user_id}, ${code.organization_id}, ${code.access}, ${scopes}, ${refresh.hash},
              now() + ${`${GRANT_DAYS} days`}::interval)`;
          return issueAccessToken(tx, { id: grantId, userId: code.user_id, organizationId: code.organization_id, scopes, clientName: client?.name ?? "App" });
        });
        if (!accessToken) return invalidGrant("This account can't connect another app. Disconnect one in Arcten under Settings, Security, then try again.");
        return { access_token: accessToken, token_type: "Bearer" as const, expires_in: ACCESS_TOKEN_SECONDS, refresh_token: refresh.raw, scope: OAUTH_SCOPES[code.access].name };
      }

      if (body.grant_type === "refresh_token") {
        if (!body.refresh_token) return oauthError(reply, 400, "invalid_request", "Send refresh_token.");
        const next = newToken("lsrt_");
        const result = await sql.begin(async (tx) => {
          // Checked again on every refresh: a disabled account or a lost membership ends the connection.
          const [grant] = await tx<{ id: string; user_id: string; organization_id: string | null; access: OAuthAccess; scopes: string[]; client_name: string }[]>`
            SELECT g.id, g.user_id, g.organization_id, g.access, g.scopes, c.name AS client_name
            FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id JOIN users u ON u.id = g.user_id
            WHERE g.refresh_token_hash = ${hashToken(body.refresh_token!)} AND g.client_id = ${body.client_id!}
              AND g.revoked_at IS NULL AND g.expires_at > now() AND u.disabled_at IS NULL
              AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.user_id = g.user_id
                AND (g.organization_id IS NULL OR m.organization_id = g.organization_id)) FOR UPDATE OF g`;
          if (!grant) return null;
          // A refresh token works once. The client gets a new one each time.
          await tx`UPDATE oauth_grants SET refresh_token_hash = ${next.hash}, last_used_at = now(), expires_at = now() + ${`${GRANT_DAYS} days`}::interval WHERE id = ${grant.id}`;
          const accessToken = await issueAccessToken(tx, { id: grant.id, userId: grant.user_id, organizationId: grant.organization_id, scopes: grant.scopes, clientName: grant.client_name });
          return { accessToken, access: grant.access };
        });
        if (!result) return invalidGrant("The refresh token is wrong, was already used, has expired, or the connection was removed.");
        return { access_token: result.accessToken, token_type: "Bearer" as const, expires_in: ACCESS_TOKEN_SECONDS, refresh_token: next.raw, scope: OAUTH_SCOPES[result.access].name };
      }

      return oauthError(reply, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    },
  );

  app.post(
    "/oauth/revoke",
    {
      config: { csrfExempt: true },
      schema: {
        tags: ["OAuth"], summary: "End a connection by handing back its refresh or access token (RFC 7009)", security: [],
        body: z.object({ token: z.string().optional() }),
        response: { 200: z.object({}), 429: ErrorBody },
      },
    },
    async (req) => {
      await rateLimit(redis, req, "oauth-token", 60);
      // The answer is the same whether or not the token was known, so this can't be used to test tokens.
      if (!req.body.token) return {};
      const hash = hashToken(req.body.token);
      await sql.begin(async (tx) => {
        const grants = await tx<{ id: string }[]>`UPDATE oauth_grants SET revoked_at = now()
          WHERE revoked_at IS NULL AND (refresh_token_hash = ${hash} OR id IN (SELECT oauth_grant_id FROM api_tokens WHERE token_hash = ${hash}))
          RETURNING id`;
        if (grants.length) await tx`UPDATE api_tokens SET revoked_at = now() WHERE oauth_grant_id = ANY(${grants.map((g) => g.id)}) AND revoked_at IS NULL`;
      });
      return {};
    },
  );

  // ── Connected apps (the signed-in person, from Settings) ─────────────────

  app.get(
    "/auth/oauth-grants",
    {
      schema: {
        tags: ["OAuth"], summary: "List the apps you have connected",
        response: { 200: z.object({ items: z.array(z.object({
          /** No organisation means the app is connected to all of yours. */
          id: Id, clientName: z.string(), organizationId: Id.nullable(), organizationName: z.string().nullable(), access: z.enum(["read", "manage"]),
          createdAt: z.string(), lastUsedAt: z.string().nullable(), expiresAt: z.string(),
        })) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("api.token.manage");
      const rows = await sql<{ id: string; client_name: string; organization_id: string | null; organization_name: string | null; access: OAuthAccess; created_at: Date; last_used_at: Date | null; expires_at: Date }[]>`
        SELECT g.id, c.name AS client_name, g.organization_id, o.name AS organization_name, g.access, g.created_at, g.last_used_at, g.expires_at
        FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id LEFT JOIN organizations o ON o.id = g.organization_id
        WHERE g.user_id = ${auth.userId} AND g.revoked_at IS NULL AND g.expires_at > now() ORDER BY g.created_at DESC`;
      return { items: rows.map((r) => ({
        id: r.id, clientName: r.client_name, organizationId: r.organization_id, organizationName: r.organization_name, access: r.access,
        createdAt: isoReq(r.created_at), lastUsedAt: iso(r.last_used_at), expiresAt: isoReq(r.expires_at),
      })) };
    },
  );

  app.delete(
    "/auth/oauth-grants/:grantId",
    { schema: { tags: ["OAuth"], summary: "Disconnect an app. Its tokens stop working straight away.", params: z.object({ grantId: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.apiTokenId) throw forbidden("api.token.manage");
      const revoked = await sql.begin(async (tx) => {
        const rows = await tx<{ organization_id: string | null }[]>`UPDATE oauth_grants SET revoked_at = now()
          WHERE id = ${req.params.grantId} AND user_id = ${auth.userId} AND revoked_at IS NULL RETURNING organization_id`;
        if (rows.length) await tx`UPDATE api_tokens SET revoked_at = now() WHERE oauth_grant_id = ${req.params.grantId} AND revoked_at IS NULL`;
        return rows[0];
      });
      if (!revoked) throw notFound("Connected app");
      await auditConnection(req, auth.userId, revoked.organization_id, { action: "oauth.grant.revoke", targetType: "oauth_grant", targetId: req.params.grantId, outcome: "success" });
      return noContent(reply);
    },
  );
};
