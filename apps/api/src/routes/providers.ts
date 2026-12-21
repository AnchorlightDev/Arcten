import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  PROVIDER_TYPES,
  PROVIDER_CONNECTION_STATUSES,
  EXTERNAL_SERVER_STATUSES,
  PROVIDER_REGISTRY,
  defaultCapabilities,
  type ProviderType,
} from "@arcten/core";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, Timestamp } from "../schemas.js";
import { newId } from "../security.js";
import { encrypt, decrypt } from "../secrets.js";
import { ShockbyteAdapter } from "../providers/shockbyte.js";
import { ProviderError } from "../providers/types.js";

const OrgParams = z.object({ orgId: Id });
const ConnParams = z.object({ orgId: Id, connectionId: Id });
const BindingParams = z.object({ orgId: Id, bindingId: Id });

const ProviderConnectionOut = z.object({
  id: Id,
  providerType: z.enum(PROVIDER_TYPES),
  label: z.string(),
  status: z.enum(PROVIDER_CONNECTION_STATUSES),
  accountId: z.string().nullable(),
  accountName: z.string().nullable(),
  capabilities: z.record(z.string(), z.unknown()),
  lastSyncAt: z.string().nullable(),
  lastSyncError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ExternalServerOut = z.object({
  id: Id,
  connectionId: Id,
  externalId: z.string(),
  name: z.string(),
  gameType: z.string(),
  edition: z.enum(["java", "bedrock", "unknown"]),
  software: z.string().nullable(),
  version: z.string().nullable(),
  status: z.enum(EXTERNAL_SERVER_STATUSES),
  address: z.string().nullable(),
  port: z.number().nullable(),
  location: z.string().nullable(),
  allocatedMemoryMb: z.number().nullable(),
  arctenServerId: z.string().nullable(),
  importedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
});

function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

let _configureAdapter: ((a: ShockbyteAdapter) => void) | null = null;

function getAdapter(providerType: ProviderType): ShockbyteAdapter {
  if (providerType === "shockbyte") {
    const a = new ShockbyteAdapter();
    _configureAdapter?.(a);
    return a;
  }
  throw new ApiError(400, "unsupported_provider", `Provider type "${providerType}" is not supported`);
}

function buildConnectionContext(authData: Record<string, unknown>): import("../providers/shockbyte.js").ConnectionContext {
  if ((authData.authMethod === "oauth" || authData.authMethod === "api_key") && typeof authData.accessToken === "string") {
    return {
      mode: "api",
      accessToken: authData.accessToken,
      refreshToken: typeof authData.refreshToken === "string" ? authData.refreshToken : undefined,
      expiresAt: typeof authData.expiresAt === "string" ? authData.expiresAt : undefined,
      keycloakTokenUrl: typeof authData.keycloakTokenUrl === "string" ? authData.keycloakTokenUrl : undefined,
      keycloakClientId: typeof authData.keycloakClientId === "string" ? authData.keycloakClientId : undefined,
    };
  }
  return { mode: "cli", cliPath: (authData.cliPath as string) ?? "panel" };
}

export const providerRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk, eventBus, config } = app.deps;

  _configureAdapter = configureAdapter;

  function configureAdapter(adapter: ShockbyteAdapter): void {
    adapter.setOAuthConfig(app.deps.config.shockbyteClientId, app.deps.config.shockbyteClientSecret);
    adapter.setOnTokenRefresh(async (connectionId, tokens) => {
      const authPayload = JSON.stringify({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        authMethod: "oauth",
      });
      const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${connectionId}`);
      await sql`
        UPDATE hosting_provider_connections
        SET encrypted_auth = ${encAuth}, auth_key_version = ${mk.version}, updated_at = now()
        WHERE id = ${connectionId}`;
    });
  }

  // --- Provider metadata ---

  app.get("/providers/types", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List available provider types and their metadata",
      response: { 200: z.array(z.object({ type: z.string(), name: z.string(), website: z.string(), logoUrl: z.string().nullable(), description: z.string() })) },
    },
  }, async () => {
    return Object.entries(PROVIDER_REGISTRY).map(([type, meta]) => ({
      type,
      name: meta.displayName,
      website: meta.documentationUrl,
      logoUrl: null,
      description: meta.description,
    }));
  });

  app.get("/providers/types/:providerType/capabilities", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get default capabilities for a provider type",
      params: z.object({ providerType: z.enum(PROVIDER_TYPES) }),
      response: { 200: z.record(z.string(), z.unknown()) },
    },
  }, async (req) => {
    return defaultCapabilities() as unknown as Record<string, unknown>;
  });

  // --- Connections CRUD ---

  app.get("/organizations/:orgId/providers/connections", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List provider connections for an organization",
      params: OrgParams,
      response: { 200: z.array(ProviderConnectionOut), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");
    const rows = await sql<any[]>`
      SELECT id, provider_type, label, status, account_id, account_name,
             capabilities, last_sync_at, last_sync_error, created_at, updated_at
      FROM hosting_provider_connections
      WHERE organization_id = ${req.params.orgId}
      ORDER BY created_at DESC`;
    return rows.map((r) => ({
      id: r.id,
      providerType: r.provider_type,
      label: r.label,
      status: r.status,
      accountId: r.account_id,
      accountName: r.account_name,
      capabilities: r.capabilities ?? {},
      lastSyncAt: isoOrNull(r.last_sync_at),
      lastSyncError: r.last_sync_error,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
  });

  app.post("/organizations/:orgId/providers/connections", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a new provider connection",
      params: OrgParams,
      body: z.object({
        providerType: z.enum(PROVIDER_TYPES),
        label: z.string().min(1).max(100),
        cliPath: z.string().min(1).max(500).optional(),
      }),
      response: { 201: ProviderConnectionOut, 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const id = newId();
    const capabilities = defaultCapabilities();
    const authPayload = JSON.stringify({ cliPath: req.body.cliPath ?? "panel" });
    const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${id}`);

    await sql`
      INSERT INTO hosting_provider_connections (id, organization_id, provider_type, label, status, capabilities, encrypted_auth, auth_key_version)
      VALUES (${id}, ${req.params.orgId}, ${req.body.providerType}, ${req.body.label}, 'pending', ${sql.json(capabilities as any)}, ${encAuth}, ${mk.version})`;

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.connection.create",
      targetType: "hosting_provider_connection",
      targetId: id,
      outcome: "success",
      metadata: { providerType: req.body.providerType, label: req.body.label },
    });

    eventBus.emit({
      type: "provider.connected",
      organizationId: req.params.orgId,
      data: { connectionId: id, providerType: req.body.providerType },
    });

    reply.code(201);
    return {
      id,
      providerType: req.body.providerType,
      label: req.body.label,
      status: "pending" as const,
      accountId: null,
      accountName: null,
      capabilities: capabilities as unknown as Record<string, unknown>,
      lastSyncAt: null,
      lastSyncError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });

  app.get("/organizations/:orgId/providers/connections/:connectionId", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get a provider connection",
      params: ConnParams,
      response: { 200: ProviderConnectionOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");
    const [r] = await sql<any[]>`
      SELECT id, provider_type, label, status, account_id, account_name,
             capabilities, last_sync_at, last_sync_error, created_at, updated_at
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!r) throw notFound("Provider connection");
    return {
      id: r.id,
      providerType: r.provider_type,
      label: r.label,
      status: r.status,
      accountId: r.account_id,
      accountName: r.account_name,
      capabilities: r.capabilities ?? {},
      lastSyncAt: isoOrNull(r.last_sync_at),
      lastSyncError: r.last_sync_error,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  });

  app.put("/organizations/:orgId/providers/connections/:connectionId/auth", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Set API key for a provider connection",
      params: ConnParams,
      body: z.object({ apiKey: z.string().min(1).max(500) }),
      response: { 200: z.object({ ok: z.boolean() }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string }[]>`
      SELECT id FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const authPayload = JSON.stringify({ authMethod: "api_key", accessToken: req.body.apiKey });
    const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${conn.id}`);

    await sql`
      UPDATE hosting_provider_connections
      SET encrypted_auth = ${encAuth}, auth_key_version = ${mk.version},
          status = 'pending', updated_at = now()
      WHERE id = ${conn.id}`;

    return { ok: true };
  });

  // OAuth PKCE flow: Step 1 - generate auth URL
  app.post("/organizations/:orgId/providers/connections/:connectionId/auth/oauth/start", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Start OAuth PKCE login flow for Shockbyte panel",
      params: ConnParams,
      response: {
        200: z.object({ authUrl: z.string() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string; provider_type: string }[]>`
      SELECT id, provider_type FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const { randomBytes, createHash } = await import("node:crypto");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");

    const KC_AUTH_URL = "https://auth.shockbyte.com/realms/shockbyte/protocol/openid-connect/auth";
    const KC_CLIENT_ID = "panel-cli";
    const callbackUrl = `${config.publicUrl}/api/v1/providers/oauth/callback`;

    // Store PKCE verifier and state for the callback (expires in 10 minutes)
    await sql`
      INSERT INTO provider_oauth_states (id, connection_id, organization_id, code_verifier, created_at)
      VALUES (${state}, ${conn.id}, ${req.params.orgId}, ${codeVerifier}, now())`;

    const params = new URLSearchParams({
      client_id: KC_CLIENT_ID,
      response_type: "code",
      redirect_uri: callbackUrl,
      scope: "openid offline_access",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
    });

    return { authUrl: `${KC_AUTH_URL}?${params}` };
  });

  // OAuth PKCE flow: Step 2 - handle callback (browser lands here)
  app.get("/providers/oauth/callback", {
    schema: {
      tags: ["Hosting Providers"],
      querystring: z.object({
        code: z.string().optional(),
        state: z.string().optional(),
        error: z.string().optional(),
        error_description: z.string().optional(),
      }),
    },
  }, async (req, reply) => {
    const { code, state, error, error_description } = req.query as {
      code?: string; state?: string; error?: string; error_description?: string;
    };

    const html = (title: string, message: string) =>
      `<!DOCTYPE html><html><head><title>${title}</title></head><body>` +
      `<h1>${title}</h1><p>${message}</p>` +
      `<script>window.opener?.postMessage({type:"arcten-oauth-done"},"*");setTimeout(()=>window.close(),2000)</script>` +
      `</body></html>`;

    if (error || !code || !state) {
      reply.type("text/html").send(html("Login failed", error_description || error || "Missing authorization code."));
      return;
    }

    // Look up the PKCE state (valid for 10 minutes)
    const [oauthState] = await sql<{ connection_id: string; organization_id: string; code_verifier: string; created_at: Date }[]>`
      DELETE FROM provider_oauth_states WHERE id = ${state}
      AND created_at > now() - interval '10 minutes'
      RETURNING connection_id, organization_id, code_verifier, created_at`;

    if (!oauthState) {
      reply.type("text/html").send(html("Login failed", "Session expired or invalid. Please try again."));
      return;
    }

    const KC_TOKEN_URL = "https://auth.shockbyte.com/realms/shockbyte/protocol/openid-connect/token";
    const KC_CLIENT_ID = "panel-cli";
    const callbackUrl = `${config.publicUrl}/api/v1/providers/oauth/callback`;
    const PANEL_BASE = "https://panel.shockbyte.com";

    // Exchange authorization code for tokens
    const tokenRes = await fetch(KC_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: KC_CLIENT_ID,
        code,
        redirect_uri: callbackUrl,
        code_verifier: oauthState.code_verifier,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.json().catch(() => ({})) as { error_description?: string };
      req.log.warn({ status: tokenRes.status, err }, "Keycloak token exchange failed");
      reply.type("text/html").send(html("Login failed", err.error_description || "Token exchange failed."));
      return;
    }

    const tokens = await tokenRes.json() as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    // Fetch account info
    let accountName: string | null = null;
    try {
      const accountRes = await fetch(`${PANEL_BASE}/api/client/account`, {
        headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (accountRes.ok) {
        const acct = await accountRes.json() as { attributes?: { email?: string; first_name?: string; last_name?: string } };
        const a = acct.attributes;
        accountName = a ? [a.first_name, a.last_name].filter(Boolean).join(" ") || a.email || null : null;
      }
    } catch {
      // Not critical
    }

    // Store tokens encrypted
    const authPayload = JSON.stringify({
      authMethod: "oauth",
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      expiresAt: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null,
      keycloakTokenUrl: KC_TOKEN_URL,
      keycloakClientId: KC_CLIENT_ID,
    });
    const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${oauthState.connection_id}`);

    await sql`
      UPDATE hosting_provider_connections
      SET encrypted_auth = ${encAuth}, auth_key_version = ${mk.version},
          status = 'connected', account_name = ${accountName}, updated_at = now()
      WHERE id = ${oauthState.connection_id} AND organization_id = ${oauthState.organization_id}`;

    reply.type("text/html").send(html("Connected", "Shockbyte account connected successfully. This window will close automatically."));
  });

  app.delete("/organizations/:orgId/providers/connections/:connectionId", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Remove a provider connection",
      params: ConnParams,
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [r] = await sql<{ id: string; provider_type: string }[]>`
      DELETE FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}
      RETURNING id, provider_type`;
    if (!r) throw notFound("Provider connection");

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.connection.delete",
      targetType: "hosting_provider_connection",
      targetId: r.id,
      outcome: "success",
    });

    eventBus.emit({
      type: "provider.disconnected",
      organizationId: req.params.orgId,
      data: { connectionId: r.id, providerType: r.provider_type },
    });

    return noContent(reply);
  });

  // --- OAuth authentication ---

  const SHOCKBYTE_AUTH_URL = "https://panel.shockbyte.com/oauth/authorize";
  const SHOCKBYTE_TOKEN_URL = "https://panel.shockbyte.com/oauth/token";
  const SHOCKBYTE_USERINFO_URL = "https://panel.shockbyte.com/api/account";

  app.post("/organizations/:orgId/providers/connections/:connectionId/auth/initiate", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Start OAuth flow for a provider connection",
      params: ConnParams,
      response: {
        200: z.object({ authUrl: z.string(), state: z.string() }),
        403: ErrorBody, 404: ErrorBody, 400: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const clientId = app.deps.config.shockbyteClientId;
    if (!clientId) throw new ApiError(400, "oauth_not_configured", "Shockbyte OAuth is not configured. Set ARCTEN_SHOCKBYTE_CLIENT_ID.");

    const [conn] = await sql<{ id: string; provider_type: string }[]>`
      SELECT id, provider_type FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const { randomBytes, createHash } = await import("node:crypto");
    const state = randomBytes(32).toString("hex");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

    const oauthState = JSON.stringify({ state, codeVerifier, connectionId: conn.id, orgId: req.params.orgId });
    const encState = encrypt(mk, Buffer.from(oauthState, "utf8"), `oauth:${conn.id}`);
    await sql`
      UPDATE hosting_provider_connections
      SET encrypted_auth = ${encState}, auth_key_version = ${mk.version}, updated_at = now()
      WHERE id = ${conn.id}`;

    const redirectUri = `${app.deps.config.publicUrl}/api/v1/providers/oauth/callback`;
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "servers:read servers:write account:read",
    });

    return { authUrl: `${SHOCKBYTE_AUTH_URL}?${params}`, state };
  });

  app.get("/providers/oauth/callback", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "OAuth callback from Shockbyte",
      querystring: z.object({ code: z.string(), state: z.string() }),
    },
  }, async (req, reply) => {
    const { code, state } = req.query;

    const connections = await sql<{ id: string; organization_id: string; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, organization_id, encrypted_auth, auth_key_version
      FROM hosting_provider_connections
      WHERE status IN ('pending', 'authentication_required')`;

    let matched: typeof connections[0] | undefined;
    let oauthData: { state: string; codeVerifier: string; connectionId: string; orgId: string } | undefined;

    for (const c of connections) {
      try {
        const dec = decrypt(mk, c.encrypted_auth, `oauth:${c.id}`).toString("utf8");
        const parsed = JSON.parse(dec);
        if (parsed.state === state) {
          matched = c;
          oauthData = parsed;
          break;
        }
      } catch {
        // Not an OAuth state, skip
      }
    }

    if (!matched || !oauthData) {
      return reply.redirect(`${app.deps.config.publicUrl}/providers?error=invalid_state`);
    }

    const clientId = app.deps.config.shockbyteClientId ?? "";
    const clientSecret = app.deps.config.shockbyteClientSecret ?? "";
    const redirectUri = `${app.deps.config.publicUrl}/api/v1/providers/oauth/callback`;

    if (!clientId) {
      return reply.redirect(`${app.deps.config.publicUrl}/providers?error=oauth_not_configured`);
    }

    try {
      const tokenRes = await fetch(SHOCKBYTE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: oauthData.codeVerifier,
        }),
      });

      if (!tokenRes.ok) {
        return reply.redirect(`${app.deps.config.publicUrl}/providers?error=token_exchange_failed`);
      }

      const tokens = await tokenRes.json() as { access_token: string; refresh_token?: string; expires_in?: number };

      const authPayload = JSON.stringify({
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? null,
        expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
        authMethod: "oauth",
      });
      const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${matched.id}`);

      let accountId: string | null = null;
      let accountName: string | null = null;
      try {
        const userRes = await fetch(SHOCKBYTE_USERINFO_URL, {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        if (userRes.ok) {
          const user = await userRes.json() as { id?: string; email?: string; name?: string };
          accountId = user.id?.toString() ?? user.email ?? null;
          accountName = user.name ?? user.email ?? null;
        }
      } catch {
        // Non-critical
      }

      await sql`
        UPDATE hosting_provider_connections
        SET encrypted_auth = ${encAuth}, auth_key_version = ${mk.version},
            status = 'connected', account_id = ${accountId}, account_name = ${accountName},
            updated_at = now()
        WHERE id = ${matched.id}`;

      eventBus.emit({
        type: "provider.connected",
        organizationId: matched.organization_id,
        data: { connectionId: matched.id, providerType: "shockbyte" },
      });

      return reply.redirect(`${app.deps.config.publicUrl}/providers?connected=${matched.id}`);
    } catch {
      return reply.redirect(`${app.deps.config.publicUrl}/providers?error=oauth_failed`);
    }
  });

  // --- Connection health check ---

  app.post("/organizations/:orgId/providers/connections/:connectionId/validate", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Validate a provider connection and update its status",
      params: ConnParams,
      response: {
        200: z.object({ valid: z.boolean(), accountId: z.string().nullable(), accountName: z.string().nullable(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    try {
      const result = await adapter.validateConnection(conn.id);
      const newStatus = result.valid ? "connected" : "authentication_required";
      await sql`
        UPDATE hosting_provider_connections
        SET status = ${newStatus}, account_id = ${result.accountId}, account_name = ${result.accountName},
            last_sync_error = ${result.error}, updated_at = now()
        WHERE id = ${conn.id}`;
      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Server discovery ---

  app.post("/organizations/:orgId/providers/connections/:connectionId/discover", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Discover servers from a provider connection",
      params: ConnParams,
      response: { 200: z.array(ExternalServerOut), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number; status: string }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version, status
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");
    if (conn.status !== "connected") throw new ApiError(409, "connection_not_ready", "Connection must be validated before discovery");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    try {
      const servers = await adapter.listServers(conn.id);
      const MiB = 1024 * 1024;

      const results = [];
      for (const s of servers) {
        const existing = await sql<{ id: string }[]>`
          SELECT id FROM external_server_bindings
          WHERE connection_id = ${conn.id} AND external_server_id = ${s.externalId}`;

        if (existing.length > 0) {
          await sql`
            UPDATE external_server_bindings
            SET external_name = ${s.name}, external_status = ${s.status},
                external_address = ${s.address}, external_port = ${s.port},
                external_edition = ${s.edition}, external_software = ${s.software},
                external_version = ${s.version}, external_metadata = ${sql.json(s.metadata as any)},
                last_seen_at = now(), updated_at = now()
            WHERE id = ${existing[0]!.id}`;
          results.push({
            id: existing[0]!.id,
            connectionId: conn.id,
            externalId: s.externalId,
            name: s.name,
            gameType: s.gameType,
            edition: s.edition,
            software: s.software,
            version: s.version,
            status: s.status,
            address: s.address,
            port: s.port,
            location: s.location,
            allocatedMemoryMb: s.allocatedMemoryBytes ? Math.round(s.allocatedMemoryBytes / MiB) : null,
            arctenServerId: null,
            importedAt: null,
            lastSeenAt: new Date().toISOString(),
          });
        } else {
          const bindingId = newId();
          await sql`
            INSERT INTO external_server_bindings (id, organization_id, connection_id, external_server_id,
              external_name, external_status, external_address, external_port, external_edition,
              external_software, external_version, external_metadata, last_seen_at)
            VALUES (${bindingId}, ${req.params.orgId}, ${conn.id}, ${s.externalId},
              ${s.name}, ${s.status}, ${s.address}, ${s.port}, ${s.edition},
              ${s.software}, ${s.version}, ${sql.json(s.metadata as any)}, now())`;
          results.push({
            id: bindingId,
            connectionId: conn.id,
            externalId: s.externalId,
            name: s.name,
            gameType: s.gameType,
            edition: s.edition,
            software: s.software,
            version: s.version,
            status: s.status,
            address: s.address,
            port: s.port,
            location: s.location,
            allocatedMemoryMb: s.allocatedMemoryBytes ? Math.round(s.allocatedMemoryBytes / MiB) : null,
            arctenServerId: null,
            importedAt: null,
            lastSeenAt: new Date().toISOString(),
          });
        }
      }

      await sql`
        UPDATE hosting_provider_connections
        SET last_sync_at = now(), last_sync_error = NULL, updated_at = now()
        WHERE id = ${conn.id}`;

      eventBus.emit({
        type: "provider.sync",
        organizationId: req.params.orgId,
        data: { connectionId: conn.id, serversFound: servers.length },
      });

      return results;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- External server bindings ---

  app.get("/organizations/:orgId/providers/servers", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List all discovered external servers",
      params: OrgParams,
      querystring: z.object({ connectionId: Id.optional() }),
      response: { 200: z.array(ExternalServerOut), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const filter = req.query.connectionId;
    const rows = await sql<any[]>`
      SELECT b.id, b.connection_id, b.external_server_id, b.external_name, b.external_status,
             b.external_address, b.external_port, b.external_edition, b.external_software,
             b.external_version, b.minecraft_server_id, b.imported_at, b.last_seen_at,
             b.external_metadata
      FROM external_server_bindings b
      WHERE b.organization_id = ${req.params.orgId}
        ${filter ? sql`AND b.connection_id = ${filter}` : sql``}
      ORDER BY b.external_name`;
    const MiB = 1024 * 1024;
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      externalId: r.external_server_id,
      name: r.external_name,
      gameType: r.external_metadata?.gameType ?? "minecraft",
      edition: r.external_edition ?? "unknown",
      software: r.external_software,
      version: r.external_version,
      status: r.external_status ?? "unknown",
      address: r.external_address,
      port: r.external_port,
      location: r.external_metadata?.location ?? null,
      allocatedMemoryMb: r.external_metadata?.allocatedMemoryBytes ? Math.round(r.external_metadata.allocatedMemoryBytes / MiB) : null,
      arctenServerId: r.minecraft_server_id,
      importedAt: isoOrNull(r.imported_at),
      lastSeenAt: isoOrNull(r.last_seen_at),
    }));
  });

  // --- Power management for external servers ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/power", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Send a power action to an external server",
      params: BindingParams,
      body: z.object({ action: z.enum(["start", "stop", "restart"]) }),
      response: {
        200: z.object({ success: z.boolean(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    try {
      const { action } = req.body;
      const fn = action === "start" ? adapter.startServer : action === "stop" ? adapter.stopServer : adapter.restartServer;
      const result = await fn.call(adapter, conn.id, binding.external_server_id);

      await audit(sql, req, {
        organizationId: req.params.orgId,
        action: `provider.server.${action}`,
        targetType: "external_server_binding",
        targetId: binding.id,
        outcome: result.success ? "success" : "failure",
        metadata: { externalServerId: binding.external_server_id, error: result.error },
      });

      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Console ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/console/send", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Send a console command to an external server",
      params: BindingParams,
      body: z.object({ command: z.string().min(1).max(1000) }),
      response: {
        200: z.object({ success: z.boolean(), output: z.string().nullable(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    try {
      return await adapter.sendConsoleCommand(conn.id, binding.external_server_id, req.body.command);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/console/history", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get console history for an external server",
      params: BindingParams,
      response: {
        200: z.object({ lines: z.array(z.string()), timestamp: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    try {
      return await adapter.getConsoleHistory(conn.id, binding.external_server_id);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Files ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List files on an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().default("/") }),
      response: {
        200: z.array(z.object({ name: z.string(), path: z.string(), isDirectory: z.boolean(), size: z.number().nullable(), modifiedAt: z.string().nullable() })),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      return await adapter.listFiles(conn.id, binding.external_server_id, req.query.path);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Backups ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/backups", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List backups for an external server",
      params: BindingParams,
      response: {
        200: z.array(z.object({ id: z.string(), name: z.string(), resourceType: z.string(), status: z.string(), size: z.number().nullable(), createdAt: z.string(), completedAt: z.string().nullable() })),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      return await adapter.listBackups(conn.id, binding.external_server_id);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/backups", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a backup for an external server",
      params: BindingParams,
      body: z.object({ name: z.string().min(1).max(80) }),
      response: {
        201: z.object({ id: z.string(), status: z.string() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      const result = await adapter.createBackup(conn.id, binding.external_server_id, req.body.name);
      reply.code(201);
      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Import: link an external server to an Arcten minecraft_server record ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/import", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Import an external server into Arcten as a managed minecraft_server",
      params: BindingParams,
      body: z.object({ projectId: Id }),
      response: {
        200: z.object({ serverId: Id, bindingId: Id }),
        403: ErrorBody,
        404: ErrorBody,
        409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.import");

    const [binding] = await sql<{
      id: string; connection_id: string; external_server_id: string;
      external_name: string; external_edition: string; external_software: string | null;
      external_version: string | null; external_address: string | null;
      external_port: number | null; external_status: string;
      minecraft_server_id: string | null; external_metadata: Record<string, unknown>;
    }[]>`
      SELECT id, connection_id, external_server_id, external_name, external_edition,
             external_software, external_version, external_address, external_port,
             external_status, minecraft_server_id, external_metadata
      FROM external_server_bindings
      WHERE id = ${req.params.bindingId} AND organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");
    if (binding.minecraft_server_id) throw new ApiError(409, "already_imported", "This external server is already linked to an Arcten server");

    const [project] = await sql<{ id: string }[]>`
      SELECT id FROM projects WHERE id = ${req.body.projectId} AND organization_id = ${req.params.orgId}`;
    if (!project) throw notFound("Project");

    const [conn] = await sql<{ id: string; provider_type: string }[]>`
      SELECT id, provider_type FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const serverId = newId();
    const slug = binding.external_name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || `ext-${serverId.slice(0, 8)}`;
    const edition = binding.external_edition === "bedrock" ? "bedrock" : "java";
    const software = binding.external_software ?? (edition === "bedrock" ? "bedrock" : "paper");
    const version = binding.external_version ?? "1.21";
    const memoryBytes = binding.external_metadata?.allocatedMemoryBytes as number | undefined;

    await sql`
      INSERT INTO minecraft_servers (
        id, project_id, organization_id, name, slug, kind, edition,
        software, mc_version, hosting_provider, external_binding_id,
        memory_bytes, cpu_millis, disk_bytes,
        jar_url, jar_checksum, port,
        jvm_preset, jvm_extra_args, properties,
        observed_state, desired_state,
        eula_accepted_at, created_by
      ) VALUES (
        ${serverId}, ${req.body.projectId}, ${req.params.orgId}, ${binding.external_name}, ${slug},
        'server', ${edition}, ${software}, ${version},
        ${conn.provider_type}, ${binding.id},
        ${memoryBytes ?? 2147483648}, ${1000}, ${10737418240},
        'external', 'external:none', ${binding.external_port},
        'none', '', '{}',
        ${binding.external_status === "online" ? "running" : "stopped"},
        ${binding.external_status === "online" ? "running" : "stopped"},
        now(), ${auth.userId}
      )`;

    await sql`
      UPDATE external_server_bindings
      SET minecraft_server_id = ${serverId}, imported_at = now(), updated_at = now()
      WHERE id = ${binding.id}`;

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.server.import",
      targetType: "external_server_binding",
      targetId: binding.id,
      outcome: "success",
      metadata: { serverId, externalServerId: binding.external_server_id, projectId: req.body.projectId },
    });

    eventBus.emit({
      type: "external_server.imported",
      organizationId: req.params.orgId,
      data: { bindingId: binding.id, serverId, providerType: conn.provider_type },
    });

    return { serverId, bindingId: binding.id };
  });

  // --- Server detail for external servers ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/details", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get detailed information about an external server",
      params: BindingParams,
      response: {
        200: z.object({
          id: z.string(), name: z.string(), status: z.string(),
          edition: z.string(), software: z.string().nullable(), version: z.string().nullable(),
          address: z.string().nullable(), port: z.number().nullable(),
          uptimeSeconds: z.number().nullable(),
          cpuPercent: z.number().nullable(), memoryUsedBytes: z.number().nullable(), diskUsedBytes: z.number().nullable(),
          playersOnline: z.number().nullable(), playersMax: z.number().nullable(),
        }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      const details = await adapter.getServer(conn.id, binding.external_server_id);
      if (!details) throw notFound("Server not reachable at provider");
      return {
        id: details.externalId, name: details.name, status: details.status,
        edition: details.edition, software: details.software, version: details.version,
        address: details.address, port: details.port,
        uptimeSeconds: details.uptimeSeconds,
        cpuPercent: details.cpuPercent, memoryUsedBytes: details.memoryUsedBytes, diskUsedBytes: details.diskUsedBytes,
        playersOnline: details.playersOnline, playersMax: details.playersMax,
      };
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- File read/write/delete/mkdir/rename ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/files/read", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Read a file from an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().min(1).max(500) }),
      response: { 200: z.object({ content: z.string() }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      const content = await adapter.readFile(conn.id, binding.external_server_id, req.query.path);
      return { content };
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.put("/organizations/:orgId/providers/servers/:bindingId/files/write", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Write a file on an external server",
      params: BindingParams,
      body: z.object({ path: z.string().min(1).max(500), content: z.string().max(10 * 1024 * 1024) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      await adapter.writeFile(conn.id, binding.external_server_id, req.body.path, req.body.content);
      return noContent(reply);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Delete a file on an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      await adapter.deleteFile(conn.id, binding.external_server_id, req.query.path);
      return noContent(reply);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/mkdir", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a directory on an external server",
      params: BindingParams,
      body: z.object({ path: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      await adapter.createDirectory(conn.id, binding.external_server_id, req.body.path);
      return noContent(reply);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/rename", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Rename/move a file on an external server",
      params: BindingParams,
      body: z.object({ oldPath: z.string().min(1).max(500), newPath: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      await adapter.renameFile(conn.id, binding.external_server_id, req.body.oldPath, req.body.newPath);
      return noContent(reply);
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  // --- Backup restore and download ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/backups/:backupId/restore", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Restore a backup on an external server",
      params: z.object({ orgId: Id, bindingId: Id, backupId: z.string().min(1).max(64) }),
      response: {
        200: z.object({ success: z.boolean(), error: z.string().nullable() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      const result = await adapter.restoreBackup(conn.id, binding.external_server_id, req.params.backupId);
      await audit(sql, req, {
        organizationId: req.params.orgId,
        action: "provider.backup.restore",
        targetType: "external_server_binding",
        targetId: binding.id,
        outcome: result.success ? "success" : "failure",
        metadata: { backupId: req.params.backupId, error: result.error },
      });
      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/backups/:backupId/download", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get a download URL for a backup",
      params: z.object({ orgId: Id, bindingId: Id, backupId: z.string().min(1).max(64) }),
      response: {
        200: z.object({ url: z.string().nullable() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    try {
      const url = await adapter.downloadBackupUrl(conn.id, binding.external_server_id, req.params.backupId);
      return { url };
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  async function resolveBinding(orgId: string, bindingId: string) {
    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${bindingId} AND b.organization_id = ${orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, buildConnectionContext(authData));

    return { adapter, conn, binding };
  }
};
