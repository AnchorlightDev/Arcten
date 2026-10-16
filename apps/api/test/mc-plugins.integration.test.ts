import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let paperId: string;
let vanillaId: string;
let nodeId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const GiB = 1024 ** 3;

async function addMember(email: string) {
  const inv = await owner.post(`${base()}/invitations`, { email, role: "viewer" });
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: email.split("@")[0], password: "another correct horse" });
  const list = await owner.get(`${base()}/members`);
  return { id: list.body.members.find((m: { email: string }) => m.email === email).userId, client: c };
}

async function server(name: string, software: string) {
  const id = crypto.randomUUID();
  const ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, jar_url, jar_checksum, java_version,
       memory_bytes, cpu_millis, port, eula_accepted_at, eula_accepted_by, node_id, observed_state)
      VALUES (${id}, ${projectId}, ${orgId}, ${name}, ${name.toLowerCase()}, ${software}, '1.21', 'https://x/y.jar', 'sha256:dead', 21,
              ${2 * GiB}, 2000, ${25565 + Math.floor(Math.random() * 1000)}, now(), ${ownerId}, ${nodeId}, 'running')`;
  return id;
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CfC" })).body.id;
  nodeId = crypto.randomUUID();
  // Offline node: dispatched operations fail fast with node_offline (no agent, no network).
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'disconnected', ${t.sql.json({ cpuCores: 4, memoryTotalBytes: 8 * GiB } as never)}, ${t.sql.json({ diskFreeBytes: 100 * GiB } as never)}, '203.0.113.9')`;
  paperId = await server("Paper", "paper");
  vanillaId = await server("Vanilla", "vanilla");
});
afterAll(() => t.close());

describe("Minecraft plugins", () => {
  it("reports vanilla as not supporting plugins (no agent call)", async () => {
    const r = await owner.get(`${base()}/minecraft/servers/${vanillaId}/plugins`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dir: "plugins", supported: false, plugins: [] });
  });

  it("refuses to install on vanilla", async () => {
    const r = await owner.post(`${base()}/minecraft/servers/${vanillaId}/plugins/install`, { versionId: "abcdef12" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("no_plugins");
  });

  it("dispatches a plugin list to the node (offline → node_offline)", async () => {
    const r = await owner.get(`${base()}/minecraft/servers/${paperId}/plugins`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("node_offline");
  });

  it("enforces mc.plugins.manage for install and remove", async () => {
    const m = await addMember("dev@anchorlight.dev");
    expect((await m.client.post(`${base()}/minecraft/servers/${paperId}/plugins/install`, { versionId: "abcdef12" })).status).toBe(403);
    expect((await m.client.del(`${base()}/minecraft/servers/${paperId}/plugins/Essentials.jar`)).status).toBe(403);

    // A grant unlocks it; the op then reaches dispatch and fails only because the node is offline.
    await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: m.id }, roleKey: "service_admin", scopeType: "minecraft_server", scopeId: paperId });
    const del = await m.client.del(`${base()}/minecraft/servers/${paperId}/plugins/Essentials.jar`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe("node_offline");
  });
});
