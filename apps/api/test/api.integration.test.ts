import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let orgId: string;
const owner = () => client(t.app);
let ownerC: ReturnType<typeof client>;

beforeAll(async () => {
  t = await setupTestApp({ redis: true });
  ownerC = owner();
});
afterAll(() => t.close());

describe("first-run bootstrap", () => {
  it("reports setup required on a fresh install", async () => {
    const r = await owner().get("/api/v1/setup/status");
    expect(r.body).toEqual({ setupRequired: true });
  });

  it("rejects a wrong bootstrap token and creates nothing", async () => {
    const r = await owner().post("/api/v1/setup", { ...OWNER, bootstrapToken: "lsb_wrong-token-value" });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("invalid_bootstrap_token");
    const [{ n }] = await t.sql`SELECT count(*)::int AS n FROM users`;
    expect(n).toBe(0);
  });

  it("rejects short passwords with a field-level error", async () => {
    const r = await owner().post("/api/v1/setup", { ...OWNER, password: "short", bootstrapToken: t.bootstrapToken });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_failed");
    expect(r.body.error.details[0].field).toBe("password");
  });

  it("creates the platform owner, organisation and a session", async () => {
    const r = await ownerC.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
    expect(r.status).toBe(201);
    orgId = r.body.organizationId;
    expect(ownerC.cookie).toMatch(/^lodestar_session=lss_/);
    const cookieHeader = String(r.headers["set-cookie"]);
    expect(cookieHeader).toMatch(/HttpOnly/);
    expect(cookieHeader).toMatch(/SameSite=Lax/);

    const me = await ownerC.get("/api/v1/auth/me");
    expect(me.body.user).toMatchObject({ email: OWNER.email, platformRole: "owner" });
    expect(me.body.organizations[0]).toMatchObject({ name: "Anchorlight", slug: "anchorlight", role: "org_admin" });
  });

  it("cannot be repeated — the token is single-use", async () => {
    const r = await owner().post("/api/v1/setup", { ...OWNER, email: "second@x.dev", bootstrapToken: t.bootstrapToken });
    expect(r.status).toBe(409);
    expect((await owner().get("/api/v1/setup/status")).body).toEqual({ setupRequired: false });
  });

  it("stores only hashes of passwords and session tokens", async () => {
    const [u] = await t.sql`SELECT password_hash FROM users`;
    expect(u!.password_hash).toMatch(/^\$argon2id\$/);
    const raw = ownerC.cookie.split("=")[1]!;
    const leaked = await t.sql`SELECT 1 FROM sessions WHERE encode(token_hash, 'escape') LIKE ${"%" + raw + "%"}`;
    expect(leaked.length).toBe(0);
  });
});

describe("authentication", () => {
  it("signs in with correct credentials", async () => {
    const c = client(t.app);
    const r = await c.post("/api/v1/auth/login", { email: OWNER.email.toUpperCase(), password: OWNER.password });
    expect(r.status).toBe(204);
    expect((await c.get("/api/v1/auth/me")).status).toBe(200);
  });

  it("gives the same error for unknown users and wrong passwords", async () => {
    const a = await client(t.app).post("/api/v1/auth/login", { email: "nobody@x.dev", password: "whatever-password" });
    const b = await client(t.app).post("/api/v1/auth/login", { email: OWNER.email, password: "wrong-password-here" });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error.message).toEqual(b.body.error.message);
  });

  it("rejects requests without a session", async () => {
    const r = await client(t.app).get("/api/v1/auth/me");
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("unauthenticated");
    expect(r.body.error.correlationId).toBeTruthy();
  });

  it("rejects mutations without the CSRF header or from a foreign origin", async () => {
    const noHeader = await t.app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie: ownerC.cookie } });
    expect(noHeader.statusCode).toBe(403);
    const foreign = await ownerC.post("/api/v1/auth/logout", {}, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe("bad_origin");
  });

  it("revokes sessions on logout", async () => {
    const c = client(t.app);
    await c.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
    const saved = c.cookie;
    expect((await c.post("/api/v1/auth/logout")).status).toBe(204);
    const replay = await t.app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: saved } });
    expect(replay.statusCode).toBe(401);
  });

  it("lists and revokes other sessions", async () => {
    const other = client(t.app);
    await other.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
    const list = await ownerC.get("/api/v1/auth/sessions");
    const target = list.body.items.find((s: { current: boolean }) => !s.current);
    expect(list.body.items.some((s: { current: boolean }) => s.current)).toBe(true);
    expect((await ownerC.del(`/api/v1/auth/sessions/${target.id}`)).status).toBe(204);
  });

  it("returns a correlation id and security headers", async () => {
    const r = await ownerC.get("/api/v1/health", { "x-correlation-id": "test-correlation-1" });
    expect(r.headers["x-correlation-id"]).toBe("test-correlation-1");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["x-frame-options"]).toBeDefined();
  });
});

describe("projects", () => {
  let projectId: string;

  it("creates a project with a derived slug and audits it", async () => {
    const r = await ownerC.post(`/api/v1/organizations/${orgId}/projects`, {
      name: "Crafting For Christ",
      description: "Minecraft network",
      environment: "production",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ slug: "crafting-for-christ", resourceVersion: 1, createdBy: { displayName: "Ben" } });
    projectId = r.body.id;
    const audit = await ownerC.get(`/api/v1/organizations/${orgId}/audit-events?action=project.`);
    expect(audit.body.items[0]).toMatchObject({ action: "project.create", targetId: projectId, outcome: "success" });
  });

  it("rejects duplicate slugs with 409", async () => {
    const r = await ownerC.post(`/api/v1/organizations/${orgId}/projects`, { name: "Crafting for Christ" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("slug_taken");
  });

  it("lists with search, filtering and pagination", async () => {
    await ownerC.post(`/api/v1/organizations/${orgId}/projects`, { name: "Anchorlight Web", environment: "staging" });
    await ownerC.post(`/api/v1/organizations/${orgId}/projects`, { name: "Harbour", environment: "development" });
    const all = await ownerC.get(`/api/v1/organizations/${orgId}/projects?limit=2`);
    expect(all.body.total).toBe(3);
    expect(all.body.items).toHaveLength(2);
    expect(all.body.items[0].name).toBe("Anchorlight Web");
    const staging = await ownerC.get(`/api/v1/organizations/${orgId}/projects?environment=staging`);
    expect(staging.body.items.map((p: { name: string }) => p.name)).toEqual(["Anchorlight Web"]);
    const q = await ownerC.get(`/api/v1/organizations/${orgId}/projects?q=harb`);
    expect(q.body.total).toBe(1);
  });

  it("enforces optimistic concurrency on update", async () => {
    const ok = await ownerC.patch(`/api/v1/organizations/${orgId}/projects/${projectId}`, { resourceVersion: 1, environment: "staging" });
    expect(ok.status).toBe(200);
    expect(ok.body.resourceVersion).toBe(2);
    const stale = await ownerC.patch(`/api/v1/organizations/${orgId}/projects/${projectId}`, { resourceVersion: 1, name: "Stale" });
    expect(stale.status).toBe(409);
  });

  it("requires typing the slug to archive", async () => {
    const wrong = await ownerC.del(`/api/v1/organizations/${orgId}/projects/${projectId}`, { confirmSlug: "nope" });
    expect(wrong.status).toBe(400);
    const ok = await ownerC.del(`/api/v1/organizations/${orgId}/projects/${projectId}`, { confirmSlug: "crafting-for-christ" });
    expect(ok.status).toBe(204);
    expect((await ownerC.get(`/api/v1/organizations/${orgId}/projects/${projectId}`)).status).toBe(404);
  });

  it("reports real counts on the overview", async () => {
    const r = await ownerC.get(`/api/v1/organizations/${orgId}/overview`);
    expect(r.body.projects).toEqual({ total: 2, byEnvironment: { development: 1, staging: 1, production: 0 } });
    expect(r.body.members).toBe(1);
    expect(r.body.recentActivity.length).toBeGreaterThan(0);
  });
});

describe("invitations and roles", () => {
  const devC = () => client(t.app);
  let dev: ReturnType<typeof client>;
  let devId: string;

  it("invites, previews and accepts a new developer", async () => {
    const inv = await ownerC.post(`/api/v1/organizations/${orgId}/invitations`, { email: "dev@anchorlight.dev", role: "developer" });
    expect(inv.status).toBe(201);
    const token = inv.body.inviteUrl.split("/invite/")[1];
    const preview = await client(t.app).get(`/api/v1/invitations/${token}`);
    expect(preview.body).toEqual({ organizationName: "Anchorlight", email: "dev@anchorlight.dev", role: "developer", existingAccount: false });
    dev = devC();
    const acc = await dev.post("/api/v1/invitations/accept", { token, displayName: "Dev", password: "developer password 1" });
    expect(acc.status).toBe(200);
    const me = await dev.get("/api/v1/auth/me");
    devId = me.body.user.id;
    expect(me.body.organizations[0].permissions).toEqual(["org.read", "project.read", "service.deploy"]);
    // Token is single use
    expect((await client(t.app).get(`/api/v1/invitations/${token}`)).status).toBe(404);
  });

  it("blocks developers from creating projects, managing members or reading audit", async () => {
    expect((await dev.post(`/api/v1/organizations/${orgId}/projects`, { name: "Sneaky" })).status).toBe(403);
    expect((await dev.post(`/api/v1/organizations/${orgId}/invitations`, { email: "x@y.dev", role: "org_admin" })).status).toBe(403);
    expect((await dev.get(`/api/v1/organizations/${orgId}/audit-events`)).status).toBe(403);
    const denied = await dev.patch(`/api/v1/organizations/${orgId}/members/${devId}`, { role: "org_admin" });
    expect(denied.status).toBe(403);
  });

  it("refuses to demote the last organisation admin", async () => {
    const me = await ownerC.get("/api/v1/auth/me");
    const r = await ownerC.patch(`/api/v1/organizations/${orgId}/members/${me.body.user.id}`, { role: "viewer" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("last_admin");
  });

  it("locks an account after repeated failures", async () => {
    for (let i = 0; i < 3; i++) {
      await client(t.app).post("/api/v1/auth/login", { email: "dev@anchorlight.dev", password: "wrong wrong wrong" });
    }
    const r = await client(t.app).post("/api/v1/auth/login", { email: "dev@anchorlight.dev", password: "developer password 1" });
    expect(r.status).toBe(423);
  });
});

describe("tenant isolation", () => {
  let otherOrg: string;
  let otherProject: string;

  beforeAll(async () => {
    // A second organisation the developer does not belong to.
    otherOrg = crypto.randomUUID();
    otherProject = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, slug, name) VALUES (${otherOrg}, 'other-co', 'Other Co')`;
    await t.sql`INSERT INTO projects (id, organization_id, slug, name) VALUES (${otherProject}, ${otherOrg}, 'secret', 'Secret')`;
  });

  it("hides other organisations from members as 404, not 403", async () => {
    const c = client(t.app);
    await t.sql`UPDATE users SET locked_until = NULL, failed_login_count = 0`;
    await c.post("/api/v1/auth/login", { email: "dev@anchorlight.dev", password: "developer password 1" });
    expect((await c.get(`/api/v1/organizations/${otherOrg}`)).status).toBe(404);
    expect((await c.get(`/api/v1/organizations/${otherOrg}/projects`)).status).toBe(404);
    const me = await c.get("/api/v1/auth/me");
    expect(me.body.organizations.map((o: { slug: string }) => o.slug)).toEqual(["anchorlight"]);
  });

  it("cannot reach another org's project through your own org's URL", async () => {
    const r = await ownerC.get(`/api/v1/organizations/${orgId}/projects/${otherProject}`);
    expect(r.status).toBe(404);
  });

  it("shows members' sign-ins in the org audit log but never outsiders'", async () => {
    // An outsider who belongs only to Other Co signs in.
    const outsiderId = crypto.randomUUID();
    const { hashPassword } = await import("../src/security.js");
    await t.sql`INSERT INTO users (id, email, display_name, password_hash)
                VALUES (${outsiderId}, 'outsider@other.co', 'Outsider', ${await hashPassword("outsider password 1")})`;
    await t.sql`INSERT INTO organization_memberships VALUES (${otherOrg}, ${outsiderId}, 'org_admin')`;
    await client(t.app).post("/api/v1/auth/login", { email: "outsider@other.co", password: "outsider password 1" });
    await client(t.app).post("/api/v1/auth/login", { email: "outsider@other.co", password: "wrong password!!" });

    const r = await ownerC.get(`/api/v1/organizations/${orgId}/audit-events?action=auth.&limit=100`);
    expect(r.status).toBe(200);
    const actors = r.body.items.map((e: { actor: string }) => e.actor);
    expect(actors).toContain(OWNER.email);
    expect(actors).not.toContain("outsider@other.co");
    expect(r.body.total).toBe(r.body.items.length);
  });

  it("rejects malformed IDs without leaking a 500", async () => {
    const r = await ownerC.get(`/api/v1/organizations/not-a-uuid/projects`);
    expect(r.status).toBe(400);
  });
});

describe("audit log hygiene", () => {
  it("never records passwords or tokens", async () => {
    const rows = await t.sql`SELECT metadata::text AS m FROM audit_events`;
    for (const r of rows) {
      expect(r.m).not.toContain(OWNER.password);
      expect(r.m).not.toMatch(/ls[bsi]_/);
    }
  });
});
