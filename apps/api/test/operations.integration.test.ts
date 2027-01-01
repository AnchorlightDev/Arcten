import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string, projectId: string, serviceId: string, nodeId: string;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Queue an operation the way the API does, with a parameter that should never be shown. */
async function operation(params: object, kind = "service.stop", status = "queued", error: string | null = null) {
  const id = randomUUID();
  await t.sql`INSERT INTO operations (id, node_id, kind, params, status, error, result, deadline_at)
    VALUES (${id}, ${nodeId}, ${kind}, ${t.sql.json({ ...params, hidden: "internal" } as never)}, ${status}, ${error}, ${t.sql.json({ hidden: "internal" })}, now() + interval '2 minutes')`;
  return id;
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`/api/v1/organizations/${orgId}/projects`, { name: "Harbour" })).body.id;
  serviceId = randomUUID(); nodeId = randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state) VALUES (${nodeId}, 'web-01', ${["web"]}, 'connected')`;
  await t.sql`INSERT INTO services (id, project_id, organization_id, kind, name, slug, source_type, image_ref, port)
    VALUES (${serviceId}, ${projectId}, ${orgId}, 'web_application', 'harbour', 'harbour', 'image', 'nginx', 80)`;
});
afterAll(() => t.close());

describe("following a queued action", () => {
  const get = (id: string, org = orgId, who = owner, headers?: Record<string, string>) => who.get(`/api/v1/organizations/${org}/operations/${id}`, headers);

  it("says how it goes, without the node's own details", async () => {
    const id = await operation({ serviceId }, "service.stop", "failed", "The container didn't stop.");
    const res = await get(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, kind: "service.stop", status: "failed", targetType: "service", targetId: serviceId, error: "The container didn't stop." });
    expect(JSON.stringify(res.body)).not.toContain("internal");
  });

  it("finds nothing for a node's own operation or one of another organisation", async () => {
    expect((await get(await operation({}, "runtime.info"))).status).toBe(404);
    expect((await get(await operation({ databaseId: "not-an-id" }, "db.stop"))).status).toBe(404);
    expect((await get(randomUUID())).status).toBe(404);
    const other = (await owner.post("/api/v1/organizations", { name: "Other" })).body.id;
    expect((await get(await operation({ serviceId }), other)).status).toBe(404);
  });

  it("needs the right to see what it was done to", async () => {
    const id = await operation({ serviceId });
    const token = async (scopes: string[]) => (await owner.post("/api/v1/auth/api-tokens", { organizationId: orgId, name: scopes.join(" "), scopes, password: OWNER.password })).body.token as string;
    const anyone = client(t.app);
    expect((await get(id, orgId, anyone)).status).toBe(401);
    expect((await get(id, orgId, anyone, bearer(await token(["org.read"])))).status).toBe(404);
    expect((await get(id, orgId, anyone, bearer(await token(["org.read", "service.view"])))).status).toBe(200);
  });
});

describe("what an action came through", () => {
  const events = async (query: string) => (await owner.get(`/api/v1/organizations/${orgId}/audit-events?${query}`)).body.items as { action: string; actor: string; via: unknown }[];

  it("is empty for the person's own session", async () => {
    const [event] = await events("action=project.create");
    expect(event).toMatchObject({ actor: OWNER.email, via: null });
  });

  it("is the API token's name for a token", async () => {
    const created = await owner.post("/api/v1/auth/api-tokens", { organizationId: orgId, name: "Backup script", scopes: ["org.read", "service.operate"], password: OWNER.password });
    expect(created.status).toBe(201);
    expect((await client(t.app).post(`/api/v1/organizations/${orgId}/incidents`, { title: "Slow" }, bearer(created.body.token))).status).toBe(201);
    const [row] = await t.sql`SELECT via_kind, via_name, actor_label FROM audit_events WHERE action = 'incident.create'`;
    expect(row).toEqual({ via_kind: "token", via_name: "Backup script", actor_label: OWNER.email });
  });

  it("is the app's name for a connected app, can be searched for, and outlives the connection", async () => {
    const redirect = "https://claude.example/callback";
    const clientId = (await client(t.app).post("/api/v1/oauth/register", { client_name: "Claude", redirect_uris: [redirect] })).body.client_id;
    const verifier = randomBytes(32).toString("base64url");
    const approved = await owner.post("/api/v1/oauth/authorize/decision", {
      client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      approve: true, allOrganizations: true, access: "manage", password: OWNER.password,
    });
    const code = new URL(approved.body.redirectTo).searchParams.get("code")!;
    const token = (await t.app.inject({ method: "POST", url: "/api/v1/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirect, code_verifier: verifier }).toString() })).json().access_token;

    const alertId = randomUUID();
    await t.sql`INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key)
      VALUES (${alertId}, ${orgId}, 'service_down', 'critical', 'service', ${serviceId}, 'harbour', 'down', 'test')`;
    expect((await client(t.app).post(`/api/v1/organizations/${orgId}/alerts/${alertId}/acknowledge`, {}, bearer(token))).status).toBe(204);

    await t.sql`DELETE FROM oauth_clients WHERE id = ${clientId}`;
    const found = await events("search=claude");
    expect(found.map((event) => event.action)).toEqual(["alert.acknowledge"]);
    expect(found[0]).toMatchObject({ actor: OWNER.email, via: { kind: "app", name: "Claude" } });
  });
});
