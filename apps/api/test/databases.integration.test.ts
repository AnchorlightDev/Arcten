import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const GiB = 1024 ** 3;

async function addNode(name: string) {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip, wireguard_address)
              VALUES (${id}, ${name}, ${["database"]}, 'connected', ${t.sql.json({ cpuCores: 8, memoryTotalBytes: 16 * GiB, ...NODE_SUPPORT, wireguardConfigured: true } as never)}, ${t.sql.json({ diskFreeBytes: 200 * GiB } as never)}, '203.0.113.30', '10.254.0.5')`;
  await t.sql`INSERT INTO node_metrics (node_id, sampled_at, cpu_percent, memory_used_bytes, disk_free_bytes, net_rx_bytes, net_tx_bytes, load1)
              VALUES (${id}, now(), 0, 0, ${200 * GiB}, 0, 0, 0)`;
  answerPortChecks(t, id, { "db.shared.drop": () => ({}) });
  return id;
}
async function addMember(email: string) {
  const inv = await owner.post(`${base()}/invitations`, { email, role: "viewer" });
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: email.split("@")[0], password: "another correct horse" });
  return c;
}
const create = (over: Record<string, unknown> = {}) => owner.post(`${base()}/projects/${projectId}/databases`, { name: "App DB", engine: "postgres", ...over });

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CfC" })).body.id;
  await addNode("db-1");
});
afterAll(() => t.close());

describe("managed databases", () => {
  it("lists the engine catalogue", async () => {
    const r = await owner.get(`${base()}/databases/engines`);
    expect(r.body.engines.map((e: { id: string }) => e.id)).toEqual(["postgres", "mysql", "mariadb", "redis"]);
  });

  it("creates a PostgreSQL database with an encrypted password and a reserved port", async () => {
    const r = await create();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ engine: "postgres", version: "17", status: "provisioning" });
    expect(r.body.dbName).toMatch(/^app_[0-9a-f]{8}$/); // unique within the shared server
    expect(r.body.username).toMatch(/^app_[0-9a-f]{8}$/);
    expect(r.body.port).toBeGreaterThanOrEqual(15000);

    const [row] = await t.sql<{ password_cipher: Buffer }[]>`SELECT password_cipher FROM managed_databases WHERE id = ${r.body.id}`;
    expect(row!.password_cipher.length).toBeGreaterThan(16); // encrypted blob, not plaintext
    const [alloc] = await t.sql<{ protocol: string }[]>`SELECT protocol FROM port_allocations WHERE owner_type = 'database_server' AND port = ${r.body.port}`; // held by the shared server
    expect(alloc!.protocol).toBe("tcp");
  });

  it("reveals a working connection string (audited)", async () => {
    const d = await create({ name: "Reveal DB", engine: "postgres" });
    const r = await owner.get(`${base()}/databases/${d.body.id}/connection`);
    expect(r.status).toBe(200);
    expect(r.body.connectionString).toMatch(/^postgresql:\/\/app_[0-9a-f]{8}:.+@10\.254\.0\.5:\d+\/app_[0-9a-f]{8}$/);
    expect(r.body.password.length).toBeGreaterThan(8);
    const [audit] = await t.sql`SELECT action FROM audit_events WHERE action = 'database.connection.reveal' LIMIT 1`;
    expect(audit).toBeTruthy();
  });

  it("builds a redis URL with the password", async () => {
    const d = await create({ name: "Cache", engine: "redis" });
    expect(d.status).toBe(201);
    const r = await owner.get(`${base()}/databases/${d.body.id}/connection`);
    expect(r.body.connectionString).toMatch(/^redis:\/\/app_[0-9a-f]{8}:.+@10\.254\.0\.5:\d+/);
  });

  it("enforces permissions: viewers can't create or reveal", async () => {
    const m = await addMember("dev@anchorlight.dev");
    expect((await m.post(`${base()}/projects/${projectId}/databases`, { name: "Nope", engine: "mysql" })).status).toBe(403);
    const d = await create({ name: "Guarded" });
    expect((await m.get(`${base()}/databases/${d.body.id}/connection`)).status).toBe(403);
  });

  it("can't be started on its own on a shared server, and deletes with slug confirmation", async () => {
    const d = await create({ name: "Lifecycle" });
    const start = await owner.post(`${base()}/databases/${d.body.id}/actions/start`);
    expect(start.status).toBe(409);
    expect(start.body.error.code).toBe("shared_server_control");
    expect((await owner.del(`${base()}/databases/${d.body.id}`, { confirmSlug: "wrong" })).status).toBe(400);
    expect((await owner.del(`${base()}/databases/${d.body.id}`, { confirmSlug: d.body.slug })).body.error.code).toBe("operation_in_progress"); // still being set up
    await t.sql`UPDATE managed_databases SET pending_action = NULL, pending_operation_id = NULL, observed_state = 'running' WHERE id = ${d.body.id}`;
    expect((await owner.del(`${base()}/databases/${d.body.id}`, { confirmSlug: d.body.slug })).status).toBe(204);
    const list = await owner.get(`${base()}/databases`);
    expect(list.body.items.some((x: { id: string }) => x.id === d.body.id)).toBe(false);
  });
});
