import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let serviceId: string;
let memberId: string;
let member: ReturnType<typeof client>;

const base = () => `/api/v1/organizations/${orgId}`;

/** Invite someone, accept as a fresh signed-in client, and return their id + client. */
async function addMember(email: string, role = "viewer") {
  const inv = await owner.post(`${base()}/invitations`, { email, role });
  const token = inv.body.inviteUrl.split("/invite/")[1];
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token, displayName: email.split("@")[0], password: "another correct horse" });
  const list = await owner.get(`${base()}/members`);
  const id = list.body.members.find((m: { email: string }) => m.email === email).userId;
  return { id, client: c };
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  orgId = s.body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "Crafting For Christ" })).body.id;
  // A bare service row is enough to exercise scope inheritance (no node needed).
  serviceId = crypto.randomUUID();
  await t.sql`INSERT INTO services (id, project_id, organization_id, kind, name, slug, source_type)
              VALUES (${serviceId}, ${projectId}, ${orgId}, 'web_application', 'Survival', 'survival', 'git')`;
  const m = await addMember("mod@anchorlight.dev", "viewer");
  memberId = m.id;
  member = m.client;
});
afterAll(() => t.close());

describe("permission catalogue", () => {
  it("exposes permissions, built-in roles and scope types to members", async () => {
    const r = await owner.get(`${base()}/access/permissions`);
    expect(r.status).toBe(200);
    expect(r.body.permissions.map((p: { key: string }) => p.key)).toContain("mc.players.manage");
    expect(r.body.roles.map((x: { key: string }) => x.key)).toEqual(
      expect.arrayContaining(["org_admin", "project_admin", "service_admin", "developer", "minecraft_moderator", "operator", "viewer"]),
    );
    expect(r.body.scopeTypes).toContain("minecraft_server");
  });

  it("hides the catalogue from non-members (404, not 403)", async () => {
    const outsider = await addMember("outsider@elsewhere.dev", "viewer");
    const strangerOrg = crypto.randomUUID();
    const r = await outsider.client.get(`/api/v1/organizations/${strangerOrg}/access/permissions`);
    expect(r.status).toBe(404);
  });
});

describe("custom roles", () => {
  it("creates, lists and guards custom roles", async () => {
    const created = await owner.post(`${base()}/access/roles`, {
      key: "builder", name: "Builder", description: "Edits files on build servers", permissions: ["service.view", "files.view", "files.edit"],
    });
    expect(created.status).toBe(201);

    const reserved = await owner.post(`${base()}/access/roles`, { key: "viewer", name: "x", permissions: [] });
    expect(reserved.status).toBe(409);
    expect(reserved.body.error.code).toBe("reserved_key");

    const bad = await owner.post(`${base()}/access/roles`, { key: "nope", name: "x", permissions: ["not.a.real.permission"] });
    expect(bad.status).toBe(400);

    const dup = await owner.post(`${base()}/access/roles`, { key: "builder", name: "Builder 2", permissions: [] });
    expect(dup.status).toBe(409);

    const list = await owner.get(`${base()}/access/roles`);
    const builder = list.body.roles.find((x: { key: string }) => x.key === "builder");
    expect(builder.builtIn).toBe(false);
    expect(builder.permissions).toContain("files.edit");
  });
});

describe("groups and grants with inheritance", () => {
  it("grants a group role at the project and it reaches a child service", async () => {
    const group = (await owner.post(`${base()}/access/groups`, { name: "Minecraft Moderators" })).body.id;
    await owner.put(`${base()}/access/groups/${group}/members/${memberId}`);

    // Before any grant: the member (a viewer org role) has no granular access on the service.
    const before = await owner.get(`${base()}/access/effective?userId=${memberId}&scopeType=service&scopeId=${serviceId}`);
    expect(before.body.permissions).toEqual([]);

    const grant = await owner.post(`${base()}/access/grants`, {
      subject: { kind: "group", id: group }, roleKey: "minecraft_moderator", scopeType: "project", scopeId: projectId,
    });
    expect(grant.status).toBe(201);

    const after = await owner.get(`${base()}/access/effective?userId=${memberId}&scopeType=service&scopeId=${serviceId}`);
    expect(after.body.permissions).toEqual(expect.arrayContaining(["mc.players.manage", "service.console"]));
    expect(after.body.sources[0].via).toMatch(/Group: Minecraft Moderators/);

    // Duplicate grant is rejected.
    const dup = await owner.post(`${base()}/access/grants`, {
      subject: { kind: "group", id: group }, roleKey: "minecraft_moderator", scopeType: "project", scopeId: projectId,
    });
    expect(dup.status).toBe(409);
  });

  it("refuses a grant to a non-member and to a missing scope", async () => {
    const stranger = crypto.randomUUID();
    const r1 = await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: stranger }, roleKey: "viewer", scopeType: "project", scopeId: projectId });
    expect(r1.status).toBe(404);
    const r2 = await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: memberId }, roleKey: "viewer", scopeType: "service", scopeId: crypto.randomUUID() });
    expect(r2.status).toBe(404);
  });
});

describe("effective permissions and self-service", () => {
  it("lets a user read their own effective access but not others' without roles.manage", async () => {
    const own = await member.get(`${base()}/access/effective?scopeType=service&scopeId=${serviceId}`);
    expect(own.status).toBe(200);
    expect(own.body.userId).toBe(memberId);

    const others = await member.get(`${base()}/access/effective?userId=${crypto.randomUUID()}&scopeType=organization&scopeId=${orgId}`);
    expect(others.status).toBe(403);
  });

  it("a plain member cannot manage access until granted roles.manage", async () => {
    const denied = await member.post(`${base()}/access/groups`, { name: "Sneaky" });
    expect(denied.status).toBe(403);

    await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: memberId }, roleKey: "org_admin", scopeType: "organization", scopeId: orgId });

    const allowed = await member.post(`${base()}/access/groups`, { name: "Now Allowed" });
    expect(allowed.status).toBe(201);
  });

  it("platform owner is reported as platform-wide", async () => {
    const r = await owner.get(`${base()}/access/effective?scopeType=organization&scopeId=${orgId}`);
    expect(r.body.platformWide).toBe(true);
    expect(r.body.permissions).toContain("nodes.manage");
  });
});
