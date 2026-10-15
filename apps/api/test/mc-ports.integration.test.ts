import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let serverId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const portsUrl = () => `${base()}/minecraft/${serverId}/ports`;
const GiB = 1024 ** 3;

async function addMember(email: string) {
  const inv = await owner.post(`${base()}/invitations`, { email, role: "viewer" });
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: email.split("@")[0], password: "another correct horse" });
  const list = await owner.get(`${base()}/members`);
  return { id: list.body.members.find((m: { email: string }) => m.email === email).userId, client: c };
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  const ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  const projectId = (await owner.post(`${base()}/projects`, { name: "CfC" })).body.id;
  const nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'disconnected',
                      ${t.sql.json({ cpuCores: 4, memoryTotalBytes: 8 * GiB } as never)}, ${t.sql.json({ diskFreeBytes: 100 * GiB } as never)}, '203.0.113.9')`;
  serverId = crypto.randomUUID();
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, jar_url, jar_checksum, java_version,
       memory_bytes, cpu_millis, port, eula_accepted_at, eula_accepted_by, node_id, observed_state)
      VALUES (${serverId}, ${projectId}, ${orgId}, 'Survival', 'survival', 'paper', '1.21', 'https://x/y.jar', 'sha256:dead', 21,
              ${2 * GiB}, 2000, 25565, now(), ${ownerId}, ${nodeId}, 'running')`;
  // The game port is reserved like the create flow does.
  await t.sql`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${crypto.randomUUID()}, ${nodeId}, 25565, 'tcp', 'minecraft_server', ${serverId})`;
});
afterAll(() => t.close());

describe("additional ports", () => {
  it("auto-assigns a port from the pool and flags a restart", async () => {
    const r = await owner.post(portsUrl(), { protocol: "tcp", containerPort: 8123, label: "BlueMap" });
    expect(r.status).toBe(201);
    expect(r.body.hostPort).toBeGreaterThanOrEqual(30000);
    expect(r.body.restartRequired).toBe(true);
    const get = await owner.get(portsUrl());
    expect(get.body.restartRequired).toBe(true);
    expect(get.body.ports).toHaveLength(1);
    expect(get.body.ports[0]).toMatchObject({ containerPort: 8123, protocol: "tcp", label: "BlueMap" });
  });

  it("refuses a port that collides with the game port, but allows the same number on UDP", async () => {
    const clash = await owner.post(portsUrl(), { protocol: "tcp", port: 25565, containerPort: 25565 });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("port_in_use");

    const udp = await owner.post(portsUrl(), { protocol: "udp", port: 19132, containerPort: 19132, label: "Geyser" });
    expect(udp.status).toBe(201);
  });

  it("prevents duplicate allocations on the same node, port and protocol", async () => {
    const dup = await owner.post(portsUrl(), { protocol: "udp", port: 19132, containerPort: 19132 });
    expect(dup.status).toBe(409);
  });

  it("releases a port", async () => {
    const list = await owner.get(portsUrl());
    const udp = list.body.ports.find((p: { protocol: string }) => p.protocol === "udp");
    expect((await owner.del(`${portsUrl()}/${udp.id}`)).status).toBe(204);
    expect((await owner.del(`${portsUrl()}/${udp.id}`)).status).toBe(404);
  });

  it("enforces ports.allocate via the access resolver", async () => {
    const m = await addMember("ops@anchorlight.dev");
    expect((await m.client.post(portsUrl(), { protocol: "tcp", containerPort: 9000 })).status).toBe(403);
    // Viewing is allowed for any member.
    expect((await m.client.get(portsUrl())).status).toBe(200);
    await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: m.id }, roleKey: "service_admin", scopeType: "minecraft_server", scopeId: serverId });
    expect((await m.client.post(portsUrl(), { protocol: "tcp", containerPort: 9000 })).status).toBe(201);
  });
});
