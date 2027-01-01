import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redirectUriAllowed, validRedirectUri } from "../src/routes/oauth.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

describe("OAuth redirect addresses", () => {
  it("accepts https, http on this computer and app schemes, and nothing that could run code", () => {
    expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(validRedirectUri("http://localhost:3334/callback")).toBe(true);
    expect(validRedirectUri("http://127.0.0.1/callback")).toBe(true);
    expect(validRedirectUri("cursor://anysphere.cursor-retrieval/oauth/callback")).toBe(true);
    expect(validRedirectUri("http://example.com/callback")).toBe(false);
    expect(validRedirectUri("javascript:alert(1)")).toBe(false);
    expect(validRedirectUri("data:text/html,hi")).toBe(false);
    expect(validRedirectUri("https://user:pw@example.com/cb")).toBe(false);
    expect(validRedirectUri("https://example.com/cb#fragment")).toBe(false);
    expect(validRedirectUri("not a url")).toBe(false);
  });

  it("matches exactly, except for the port of an address on this computer", () => {
    const registered = ["https://app.example/cb", "http://127.0.0.1/callback"];
    expect(redirectUriAllowed(registered, "https://app.example/cb")).toBe(true);
    expect(redirectUriAllowed(registered, "https://app.example/cb/other")).toBe(false);
    expect(redirectUriAllowed(registered, "https://app.example:8443/cb")).toBe(false);
    expect(redirectUriAllowed(registered, "http://127.0.0.1:51234/callback")).toBe(true);
    expect(redirectUriAllowed(registered, "http://127.0.0.1:51234/elsewhere")).toBe(false);
    expect(redirectUriAllowed(registered, "http://localhost:51234/callback")).toBe(false);
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let clientId: string;

const REDIRECT = "https://claude.example/callback";
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
/** What a client sends to the token endpoint: a web form, with no cookie and no CSRF header. */
const form = (url: string, fields: Record<string, string>) => t.app.inject({
  method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(fields).toString(),
});
const request = (challenge: string, extra: Record<string, string> = {}) => ({
  client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "xyz", ...extra,
});

/** Approve a request as the owner and return the one-time code the client would receive. */
async function approve(challenge: string, access: "read" | "manage" = "read") {
  const res = await owner.post("/api/v1/oauth/authorize/decision", { ...request(challenge), approve: true, organizationId: orgId, access, password: OWNER.password });
  expect(res.status).toBe(200);
  const back = new URL(res.body.redirectTo);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("xyz");
  expect(back.searchParams.get("iss")).toBe("http://panel.test");
  return back.searchParams.get("code")!;
}

async function connect(access: "read" | "manage" = "read") {
  const { verifier, challenge } = pkce();
  const code = await approve(challenge, access);
  const res = await form("/api/v1/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier });
  expect(res.statusCode).toBe(200);
  return res.json() as { access_token: string; refresh_token: string; expires_in: number; scope: string };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("OAuth sign-in for MCP clients", () => {
  beforeAll(async () => {
    t = await setupTestApp();
    owner = client(t.app);
    await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
    orgId = (await owner.get("/api/v1/auth/me")).body.organizations[0].id;
  });
  afterAll(() => t.close());

  it("describes itself", async () => {
    const res = await client(t.app).get("/api/v1/oauth/authorization-server");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      issuer: "http://panel.test",
      authorization_endpoint: "http://panel.test/oauth/authorize",
      token_endpoint: "http://panel.test/api/v1/oauth/token",
      registration_endpoint: "http://panel.test/api/v1/oauth/register",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("registers a public client, without a sign-in or a CSRF header", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/v1/oauth/register", payload: { client_name: "Claude", redirect_uris: [REDIRECT] } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    clientId = res.json().client_id;
  });

  it("refuses to register unsafe redirect addresses or clients with a secret", async () => {
    const register = (payload: object) => t.app.inject({ method: "POST", url: "/api/v1/oauth/register", payload });
    expect((await register({ client_name: "x", redirect_uris: ["javascript:alert(1)"] })).json().error).toBe("invalid_redirect_uri");
    expect((await register({ client_name: "x", redirect_uris: ["http://evil.example/cb"] })).json().error).toBe("invalid_redirect_uri");
    expect((await register({ client_name: "x" })).json().error).toBe("invalid_redirect_uri");
    expect((await register({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" })).json().error).toBe("invalid_client_metadata");
  });

  it("shows the consent page what it needs, only to a signed-in person", async () => {
    const query = new URLSearchParams(request(pkce().challenge, { scope: "arcten:manage" })).toString();
    expect((await client(t.app).get(`/api/v1/oauth/authorize/details?${query}`)).status).toBe(401);
    const res = await owner.get(`/api/v1/oauth/authorize/details?${query}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ client: { name: "Claude", redirectTo: "claude.example" }, requestedAccess: "manage", mfaRequired: false });
    expect(res.body.organizations.map((o: { id: string }) => o.id)).toEqual([orgId]);
  });

  it("refuses requests that are malformed or name another redirect address", async () => {
    const details = (fields: Record<string, string>) => owner.get(`/api/v1/oauth/authorize/details?${new URLSearchParams(fields)}`);
    const { challenge } = pkce();
    for (const bad of [
      { ...request(challenge), redirect_uri: "https://evil.example/callback" },
      { ...request(challenge), client_id: "00000000-0000-4000-8000-000000000000" },
      { ...request(challenge), response_type: "token" },
      { ...request(challenge), code_challenge_method: "plain" },
      { ...request(""), },
      { ...request(challenge), resource: "https://other.example/mcp" },
    ]) {
      const res = await details(bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("oauth_invalid_request");
    }
    expect((await details({ ...request(challenge), resource: "http://panel.test/mcp" })).status).toBe(200);
  });

  it("needs the password to approve, and sends a refusal back to the client", async () => {
    const { challenge } = pkce();
    const wrong = await owner.post("/api/v1/oauth/authorize/decision", { ...request(challenge), approve: true, organizationId: orgId, access: "read", password: "not the password" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("reauthentication_failed");

    const refused = await owner.post("/api/v1/oauth/authorize/decision", { ...request(challenge), approve: false });
    const back = new URL(refused.body.redirectTo);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();

    const stranger = await client(t.app).post("/api/v1/oauth/authorize/decision", { ...request(challenge), approve: true, organizationId: orgId, access: "read", password: OWNER.password });
    expect(stranger.status).toBe(401);
  });

  it("swaps a code for tokens once, and only with the right PKCE verifier", async () => {
    const { verifier, challenge } = pkce();
    const swap = (code: string, fields: Record<string, string> = {}) =>
      form("/api/v1/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier, ...fields });

    // A wrong verifier fails, and the code is spent by the attempt.
    const stolen = await approve(challenge);
    expect((await swap(stolen, { code_verifier: pkce().verifier })).json().error).toBe("invalid_grant");
    expect((await swap(stolen)).json().error).toBe("invalid_grant");

    const code = await approve(challenge);
    expect((await swap(code, { redirect_uri: "https://claude.example/other" })).json().error).toBe("invalid_grant");

    const good = await approve(challenge);
    const res = await swap(good);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "arcten:read" });
    expect(res.json().access_token).toMatch(/^lsat_/);
    expect((await swap(good)).json().error).toBe("invalid_grant");
  });

  it("gives a read-only connection read access and nothing more", async () => {
    const tokens = await connect("read");
    const api = client(t.app);
    const me = await api.get("/api/v1/auth/me", bearer(tokens.access_token));
    expect(me.status).toBe(200);
    expect(me.body.organizations.map((o: { id: string }) => o.id)).toEqual([orgId]);
    expect((await api.get(`/api/v1/organizations/${orgId}/projects`, bearer(tokens.access_token))).status).toBe(200);
    // Creating a project needs a permission the connection doesn't carry.
    const create = await api.post(`/api/v1/organizations/${orgId}/projects`, { name: "Nope", environment: "development" }, bearer(tokens.access_token));
    expect(create.status).toBe(403);
    // A connected app can't mint tokens or connect further apps.
    expect((await api.get("/api/v1/auth/api-tokens", bearer(tokens.access_token))).status).toBe(403);
    expect((await api.get("/api/v1/auth/oauth-grants", bearer(tokens.access_token))).status).toBe(403);
  });

  it("lets a manage connection run provider servers, but not open their files or the provider account", async () => {
    const api = client(t.app), base = `/api/v1/organizations/${orgId}/providers`, server = `${base}/servers/${randomUUID()}`;
    // Connecting the same app again ends its first connection, so one level at a time.
    const read = bearer((await connect("read")).access_token);
    // `server` doesn't exist, so 404 means the permission was there.
    const run: [string, object][] = [
      ["power", { action: "start" }], ["console/send", { command: "list" }], ["restart", { delayMinutes: 5 }], ["software/check", {}],
      ["software/update", { delayMinutes: 5 }], ["plugins/check", {}], ["lag-reports", {}],
    ];
    const connection = randomUUID(), real = randomUUID();
    await t.sql`INSERT INTO hosting_provider_connections (id, organization_id, provider_type, label, status) VALUES (${connection}, ${orgId}, 'shockbyte', 'Theirs', 'connected')`;
    await t.sql`INSERT INTO external_server_bindings (id, organization_id, connection_id, external_server_id, external_name, external_software) VALUES (${real}, ${orgId}, ${connection}, 's1', 'Real', 'Paper')`;
    for (const [path, body] of run) expect([path, (await api.post(`${base}/servers/${real}/${path}`, body, read)).status]).toEqual([path, 403]);
    await t.sql`DELETE FROM hosting_provider_connections WHERE id = ${connection}`;
    const manage = bearer((await connect("manage")).access_token);
    for (const [path, body] of run) expect([path, (await api.post(`${server}/${path}`, body, manage)).status]).toEqual([path, 404]);
    for (const path of ["files/read?path=/server.properties", "files/download?path=/server.properties"]) expect((await api.get(`${server}/${path}`, manage)).status).toBe(403);
    expect((await api.post(`${server}/files/mkdir`, { path: "/x" }, manage)).status).toBe(403);
    expect((await api.post(`${base}/connections`, { providerType: "shockbyte", label: "Mine" }, manage)).status).toBe(403);
    // An API token made before this permission existed.
    const old = await owner.post("/api/v1/auth/api-tokens", { organizationId: orgId, name: "old", scopes: ["org.read", "providers.view", "providers.manage"], password: OWNER.password });
    expect(old.status).toBe(201);
    expect((await api.post(`${server}/power`, { action: "start" }, bearer(old.body.token))).status).toBe(404);
    await t.sql`DELETE FROM api_tokens WHERE name = 'old'`;
  });

  it("refreshes: each refresh token works once and retires the old access token", async () => {
    const first = await connect("manage");
    expect(first.scope).toBe("arcten:manage");
    const refresh = (token: string, id = clientId) => form("/api/v1/oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: token });

    const other = await t.app.inject({ method: "POST", url: "/api/v1/oauth/register", payload: { client_name: "Other", redirect_uris: [REDIRECT] } });
    expect((await refresh(first.refresh_token, other.json().client_id)).json().error).toBe("invalid_grant");

    const second = (await refresh(first.refresh_token)).json();
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const api = client(t.app);
    expect((await api.get("/api/v1/auth/me", bearer(second.access_token))).status).toBe(200);
    expect((await api.get("/api/v1/auth/me", bearer(first.access_token))).status).toBe(401);
    expect((await refresh(first.refresh_token)).json().error).toBe("invalid_grant");
  });

  it("lists connected apps apart from API tokens, and disconnecting one ends its tokens", async () => {
    const tokens = await connect("read");
    const grants = await owner.get("/api/v1/auth/oauth-grants");
    // Reconnecting the same app to the same organisation replaces the earlier connection.
    expect(grants.body.items).toHaveLength(1);
    expect(grants.body.items[0]).toMatchObject({ clientName: "Claude", organizationId: orgId, access: "read" });
    expect((await owner.get("/api/v1/auth/api-tokens")).body.items).toEqual([]);

    expect((await owner.del(`/api/v1/auth/oauth-grants/${grants.body.items[0].id}`)).status).toBe(204);
    expect((await client(t.app).get("/api/v1/auth/me", bearer(tokens.access_token))).status).toBe(401);
    const refreshed = await form("/api/v1/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token });
    expect(refreshed.json().error).toBe("invalid_grant");
    expect((await owner.get("/api/v1/auth/oauth-grants")).body.items).toEqual([]);
  });

  it("connects to all organisations at once, and follows the person's memberships", async () => {
    const api = client(t.app);
    const second = await owner.post("/api/v1/organizations", { name: "Second" });
    expect(second.status).toBe(201);
    const connectTo = async (choice: object) => {
      const { verifier, challenge } = pkce();
      const res = await owner.post("/api/v1/oauth/authorize/decision", { ...request(challenge), approve: true, access: "read", password: OWNER.password, ...choice });
      expect(res.status).toBe(200);
      const code = new URL(res.body.redirectTo).searchParams.get("code")!;
      return (await form("/api/v1/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier })).json();
    };
    const visible = async (token: string) => (await api.get("/api/v1/auth/me", bearer(token))).body.organizations.map((o: { id: string }) => o.id).sort();
    const projects = async (org: string, token: string) => (await api.get(`/api/v1/organizations/${org}/projects`, bearer(token))).status;

    // All organisations has to be chosen: leaving the organisation out, or sending both, is refused.
    for (const choice of [{}, { allOrganizations: false }, { allOrganizations: true, organizationId: orgId }]) {
      const res = await owner.post("/api/v1/oauth/authorize/decision", { ...request(pkce().challenge), approve: true, access: "read", password: OWNER.password, ...choice });
      expect([res.status, res.body.error.code]).toEqual([400, "oauth_invalid_request"]);
    }

    const one = await connectTo({ organizationId: orgId });
    const all = await connectTo({ allOrganizations: true });
    // The wider connection replaces the one for a single organisation.
    expect((await api.get("/api/v1/auth/me", bearer(one.access_token))).status).toBe(401);
    expect(await visible(all.access_token)).toEqual([orgId, second.body.id].sort());
    expect(await projects(second.body.id, all.access_token)).toBe(200);
    const grants = (await owner.get("/api/v1/auth/oauth-grants")).body.items;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ organizationId: null, organizationName: null });
    const [audited] = await t.sql`SELECT count(DISTINCT organization_id)::int AS n FROM audit_events WHERE action = 'oauth.grant.create' AND metadata->>'allOrganizations' = 'true'`;
    expect(audited!.n).toBe(2);

    // The owner runs the platform, but the app doesn't: no platform role, no new or foreign organisations.
    expect((await api.get("/api/v1/auth/me", bearer(all.access_token))).body.user.platformRole).toBe("none");
    expect((await api.post("/api/v1/organizations", { name: "Nope" }, bearer(all.access_token))).status).toBe(403);
    expect((await api.get("/api/v1/nodes", bearer(all.access_token))).status).toBe(403);
    const foreign = randomUUID();
    await t.sql`INSERT INTO organizations (id, slug, name) VALUES (${foreign}, 'foreign', 'Foreign')`;
    expect(await projects(foreign, all.access_token)).toBe(404);
    expect(await visible(all.access_token)).not.toContain(foreign);

    // Leaving an organisation takes it away at once. The connection lives on for the others.
    await t.sql`DELETE FROM organization_memberships WHERE organization_id = ${second.body.id}`;
    expect(await projects(second.body.id, all.access_token)).toBe(404);
    const refreshed = (await form("/api/v1/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: all.refresh_token })).json();
    expect(await visible(refreshed.access_token)).toEqual([orgId]);
    // Joining one later adds it, without connecting again.
    await t.sql`INSERT INTO organization_memberships (organization_id, user_id, role) SELECT ${second.body.id}, id, 'org_admin' FROM users WHERE email = ${OWNER.email}`;
    expect(await visible(refreshed.access_token)).toEqual([orgId, second.body.id].sort());

    // Going back to one organisation ends the wide connection.
    const narrowed = await connectTo({ organizationId: orgId });
    expect((await api.get("/api/v1/auth/me", bearer(refreshed.access_token))).status).toBe(401);
    expect(await visible(narrowed.access_token)).toEqual([orgId]);
    await t.sql`DELETE FROM organizations WHERE id = ANY(${[second.body.id, foreign]})`;
  });

  it("lets the client end its own connection", async () => {
    const tokens = await connect("read");
    expect((await form("/api/v1/oauth/revoke", { token: tokens.refresh_token })).statusCode).toBe(200);
    expect((await form("/api/v1/oauth/revoke", { token: "unknown" })).statusCode).toBe(200);
    expect((await client(t.app).get("/api/v1/auth/me", bearer(tokens.access_token))).status).toBe(401);
  });

  it("ends a connection when the account is disabled", async () => {
    const tokens = await connect("read");
    await t.sql`UPDATE users SET disabled_at = now() WHERE email = ${OWNER.email}`;
    const refreshed = await form("/api/v1/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token });
    expect(refreshed.json().error).toBe("invalid_grant");
    await t.sql`UPDATE users SET disabled_at = NULL WHERE email = ${OWNER.email}`;
  });
});
