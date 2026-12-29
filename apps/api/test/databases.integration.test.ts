import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";
import { databaseReconciler } from "../../worker/src/databases.js";
import { expand } from "../src/inject.js";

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

describe("shared server limits", () => {
  const MiB = 1024 ** 2;
  let dbId: string;
  let serverId: string;
  // What the node agent answers to the next resize: "ok", or the error it reports.
  let agentAnswer = "ok";

  const limits = (body: object, as = owner) => as.put(`${base()}/databases/${dbId}/server-limits`, body);
  const stored = async () => {
    const [server] = await t.sql<{ cpu_millis: number; memory_bytes: string }[]>`SELECT cpu_millis, memory_bytes FROM database_servers WHERE id = ${serverId}`;
    const [held] = await t.sql<{ cpu_millis: number; memory_bytes: string }[]>`SELECT cpu_millis, memory_bytes FROM resource_reservations WHERE owner_type = 'database_server' AND owner_id = ${serverId}`;
    return { server: [server!.cpu_millis, Number(server!.memory_bytes)], reserved: [held!.cpu_millis, Number(held!.memory_bytes)] };
  };
  const resizeOps = async () => (await t.sql<{ params: { serverId: string; cpuMillis: number; memoryBytes: number } }[]>`
    SELECT params FROM operations WHERE kind = 'db.shared.resize' ORDER BY created_at`).map((op) => op.params);

  beforeAll(async () => {
    const d = await create({ name: "Limits DB", engine: "mysql" });
    dbId = d.body.id;
    const [row] = await t.sql<{ server_id: string; node_id: string }[]>`SELECT server_id, node_id FROM managed_databases WHERE id = ${dbId}`;
    serverId = row!.server_id;
    t.bus.subscribe(row!.node_id, () => {
      void (async () => {
        const ops = await t.sql<{ id: string }[]>`SELECT id FROM operations WHERE node_id = ${row!.node_id} AND status = 'queued' AND kind = 'db.shared.resize'`;
        for (const op of ops) {
          if (agentAnswer === "ok") await t.sql`UPDATE operations SET status = 'succeeded', finished_at = now(), result = '{}' WHERE id = ${op.id}`;
          else await t.sql`UPDATE operations SET status = 'failed', finished_at = now(), error = ${agentAnswer} WHERE id = ${op.id}`;
        }
      })().catch(() => {}); // the database closes when the tests finish
    });
  });

  it("starts at the limits the server was created with", async () => {
    expect(await stored()).toEqual({ server: [500, 512 * MiB], reserved: [500, 512 * MiB] });
  });

  it("raises the limits on the node and in every record", async () => {
    const other = await create({ name: "Limits neighbour", engine: "mysql" });
    const r = await limits({ cpuMillis: 2000, memoryBytes: 1024 * MiB });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ cpuMillis: 2000, memoryBytes: 1024 * MiB, serverMode: "shared" });
    expect(await stored()).toEqual({ server: [2000, 1024 * MiB], reserved: [2000, 1024 * MiB] });
    expect((await resizeOps()).at(-1)).toMatchObject({ serverId, cpuMillis: 2000, memoryBytes: 1024 * MiB });
    // The other database on the same server reports the new limits too.
    expect((await owner.get(`${base()}/databases/${other.body.id}`)).body).toMatchObject({ cpuMillis: 2000, memoryBytes: 1024 * MiB });
    const [entry] = await t.sql<{ metadata: { previousCpuMillis: number; cpuMillis: number } }[]>`SELECT metadata FROM audit_events WHERE action = 'database.server.resize' ORDER BY occurred_at DESC LIMIT 1`;
    expect(entry!.metadata).toMatchObject({ previousCpuMillis: 500, cpuMillis: 2000 });
  });

  it("lowers the limits again", async () => {
    const r = await limits({ cpuMillis: 1000, memoryBytes: 768 * MiB });
    expect(r.status).toBe(200);
    expect(await stored()).toEqual({ server: [1000, 768 * MiB], reserved: [1000, 768 * MiB] });
  });

  it("refuses more CPU than the node has, and more memory than it can give", async () => {
    const before = (await resizeOps()).length;
    const cpu = await limits({ cpuMillis: 16000, memoryBytes: 768 * MiB }); // the node has 8 vCPU
    expect(cpu.status).toBe(409);
    expect(cpu.body.error.code).toBe("no_capacity");
    const memory = await limits({ cpuMillis: 1000, memoryBytes: 32 * 1024 * MiB }); // the node has 16 GiB
    expect(memory.status).toBe(409);
    expect(memory.body.error.code).toBe("no_capacity");
    expect(await stored()).toEqual({ server: [1000, 768 * MiB], reserved: [1000, 768 * MiB] });
    expect((await resizeOps()).length).toBe(before); // nothing was sent to the node
  });

  it("allows lowering one limit while the other is already more than the node can give", async () => {
    // Memory promised elsewhere on the node now exceeds what it has.
    const [row] = await t.sql<{ node_id: string }[]>`SELECT node_id FROM managed_databases WHERE id = ${dbId}`;
    const holdId = crypto.randomUUID();
    await t.sql`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes) VALUES (${holdId}, ${row!.node_id}, 'service', ${crypto.randomUUID()}, 0, ${64 * 1024 * MiB}, 0)`;
    try {
      expect((await limits({ cpuMillis: 2000, memoryBytes: 768 * MiB })).status).toBe(200); // more CPU, same memory
      expect((await limits({ cpuMillis: 2000, memoryBytes: 512 * MiB })).status).toBe(200); // less memory
      expect((await limits({ cpuMillis: 2000, memoryBytes: 1024 * MiB })).body.error.code).toBe("no_capacity");
    } finally {
      await t.sql`DELETE FROM resource_reservations WHERE id = ${holdId}`;
    }
    expect(await stored()).toEqual({ server: [2000, 512 * MiB], reserved: [2000, 512 * MiB] });
  });

  it("puts the records back when the node can't apply the change", async () => {
    agentAnswer = "Cannot update container: memory limit is below current usage";
    try {
      const r = await limits({ cpuMillis: 2000, memoryBytes: 64 * MiB });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("operation_failed");
      expect(r.body.error.message).toContain("below current usage");
    } finally { agentAnswer = "ok"; }
    expect(await stored()).toEqual({ server: [2000, 512 * MiB], reserved: [2000, 512 * MiB] });
    expect((await owner.get(`${base()}/databases/${dbId}`)).body).toMatchObject({ cpuMillis: 2000, memoryBytes: 512 * MiB });
  });

  it("asks for an agent update when the node's agent is too old", async () => {
    agentAnswer = 'Unsupported operation "db.shared.resize" for agent 1.1.0';
    try {
      const r = await limits({ cpuMillis: 3000, memoryBytes: 512 * MiB });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("agent_update_required");
    } finally { agentAnswer = "ok"; }
    expect(await stored()).toEqual({ server: [2000, 512 * MiB], reserved: [2000, 512 * MiB] });
  });

  it("rejects limits outside the allowed range", async () => {
    expect((await limits({ cpuMillis: 50, memoryBytes: 512 * MiB })).status).toBe(400);
    expect((await limits({ cpuMillis: 1000, memoryBytes: 32 * MiB })).status).toBe(400);
    expect((await limits({ cpuMillis: 1000 })).status).toBe(400);
  });

  it("is for platform administrators only", async () => {
    const viewer = await addMember("limits-viewer@anchorlight.dev");
    expect((await limits({ cpuMillis: 4000, memoryBytes: 512 * MiB }, viewer)).status).toBe(403);
    // An organisation admin runs their own projects, but the server also holds other organisations' databases.
    const admin = await addMember("limits-admin@anchorlight.dev");
    await t.sql`UPDATE organization_memberships SET role = 'org_admin' WHERE user_id = (SELECT id FROM users WHERE email = 'limits-admin@anchorlight.dev')`;
    const refused = await limits({ cpuMillis: 4000, memoryBytes: 512 * MiB }, admin);
    expect(refused.status).toBe(403);
    expect(await stored()).toEqual({ server: [2000, 512 * MiB], reserved: [2000, 512 * MiB] });
  });

  it("refuses while the node is offline", async () => {
    const [row] = await t.sql<{ node_id: string }[]>`SELECT node_id FROM managed_databases WHERE id = ${dbId}`;
    await t.sql`UPDATE nodes SET connection_state = 'disconnected' WHERE id = ${row!.node_id}`;
    try {
      const r = await limits({ cpuMillis: 1000, memoryBytes: 512 * MiB });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("node_offline");
    } finally {
      await t.sql`UPDATE nodes SET connection_state = 'connected' WHERE id = ${row!.node_id}`;
    }
    expect(await stored()).toEqual({ server: [2000, 512 * MiB], reserved: [2000, 512 * MiB] });
  });
});

describe("database imports", () => {
  it("sends the source to the node, then records the result and forgets the source password", async () => {
    const db = (await create({ name: "Import target", engine: "mysql" })).body;
    expect(db.id).toBeTruthy();
    await t.sql`UPDATE operations SET status = 'succeeded', finished_at = now() WHERE params->>'databaseId' = ${db.id}`;
    await t.sql`UPDATE managed_databases SET observed_state = 'running', pending_action = NULL, pending_operation_id = NULL WHERE id = ${db.id}`;

    for (const outcome of ["succeeded", "failed"] as const) {
      const r = await owner.post(`${base()}/databases/${db.id}/import`, { connectionString: "mysql://reader:p%40ss%3Aword@192.168.1.20:3307/shop?ssl=false", confirm: true });
      expect(r.status).toBe(202);
      const [op] = await t.sql<{ id: string; kind: string; node_id: string; params: Record<string, unknown> }[]>`
        SELECT o.id, o.kind, o.node_id, o.params FROM operations o JOIN database_imports i ON i.operation_id = o.id WHERE i.id = ${r.body.id}`;
      expect(op).toMatchObject({ kind: "db.import", node_id: db.node.id });
      expect(JSON.stringify(op!.params)).not.toContain("p@ss:word");
      expect(await expand(t.sql, t.mk, op!.params)).toMatchObject({
        databaseId: db.id, engine: "mysql", targetDbName: db.dbName, targetUsername: db.username,
        sourceHost: "192.168.1.20", sourcePort: 3307, sourceDbName: "shop", sourceUsername: "reader", sourcePassword: "p@ss:word", sourceSsl: false,
      });

      await t.sql`UPDATE operations SET status = ${outcome}, error = ${outcome === "failed" ? "Access denied" : null}, finished_at = now() WHERE id = ${op!.id}`;
      await databaseReconciler(t.sql, async () => {}, () => {})();
      const [row] = await t.sql`SELECT status, error, finished_at, length(source_password_cipher) AS secret FROM database_imports WHERE id = ${r.body.id}`;
      expect(row).toMatchObject({ status: outcome, error: outcome === "failed" ? "Access denied" : null, secret: 0 });
      expect(row!.finished_at).toBeTruthy();
    }
  });
});

describe("transfer to another organisation", () => {
  let target: string;
  let targetProject: string;
  const ready = async (name: string) => {
    const db = (await create({ name })).body;
    await t.sql`UPDATE operations SET status = 'succeeded', finished_at = now() WHERE params->>'databaseId' = ${db.id}`;
    await t.sql`UPDATE managed_databases SET observed_state = 'running', pending_action = NULL, pending_operation_id = NULL WHERE id = ${db.id}`;
    return db as { id: string; name: string; slug: string; port: number };
  };
  const service = async (name: string, ...dbs: { id: string }[]) => {
    const id = crypto.randomUUID();
    await t.sql`INSERT INTO services (id, project_id, organization_id, kind, name, slug, source_type, image_ref, port)
                VALUES (${id}, ${projectId}, ${orgId}, 'web_application', ${name}, ${name}, 'image', 'nginx', 80)`;
    for (const [i, db] of dbs.entries()) await t.sql`INSERT INTO service_database_bindings (id, service_id, env_key, database_id, needs_redeploy) VALUES (${crypto.randomUUID()}, ${id}, ${`DATABASE_URL_${i}`}, ${db.id}, false)`;
    return { id, name };
  };
  const move = (id: string, over: object = {}, as = owner) => as.post(`${base()}/databases/${id}/transfer`, { targetOrganizationId: target, targetProjectId: targetProject, ...over });
  const orgOf = async (table: "services" | "managed_databases", id: string) => (await t.sql<{ o: string }[]>`SELECT organization_id AS o FROM ${t.sql(table)} WHERE id = ${id}`)[0]!.o;

  beforeAll(async () => {
    const made = await owner.post("/api/v1/organizations", { name: "Anchorlight Two" });
    expect(made.status).toBeLessThan(300);
    target = made.body.id;
    targetProject = (await owner.post(`/api/v1/organizations/${target}/projects`, { name: "Target", environment: "development" })).body.id;
  });

  it("moves the database and every linked service, and changes nothing about how they run", async () => {
    const db = await ready("Chat");
    const api = await service("chat-api", db), ws = await service("chat-ws", db), other = await service("unrelated");
    const secret = async () => (await t.sql`SELECT password_cipher, node_id, server_id, port, db_name, username, desired_state FROM managed_databases WHERE id = ${db.id}`)[0];
    const before = await secret(), ops = (await t.sql`SELECT count(*)::int AS n FROM operations`)[0]!.n;
    const url = (await owner.get(`${base()}/databases/${db.id}/connection`)).body.connectionString;
    expect((await owner.get(`${base()}/databases/${db.id}/transfer`)).body).toEqual({ services: [api, ws] });

    const r = await move(db.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ organizationId: target, projectId: targetProject, databaseId: db.id, services: [api, ws] });
    expect([await orgOf("managed_databases", db.id), await orgOf("services", api.id), await orgOf("services", ws.id)]).toEqual([target, target, target]);
    expect(await orgOf("services", other.id)).toBe(orgId);
    expect(await secret()).toEqual(before);
    expect((await owner.get(`/api/v1/organizations/${target}/databases/${db.id}/connection`)).body.connectionString).toBe(url);
    // Still linked, with no restart asked for, and nothing sent to the node.
    expect(await t.sql`SELECT enabled, needs_redeploy FROM service_database_bindings WHERE database_id = ${db.id}`).toEqual([{ enabled: true, needs_redeploy: false }, { enabled: true, needs_redeploy: false }]);
    expect((await t.sql`SELECT count(*)::int AS n FROM operations`)[0]!.n).toBe(ops);
    expect((await owner.get(`${base()}/databases/${db.id}`)).status).toBe(404);
    const log = await t.sql<{ organization_id: string; action: string }[]>`SELECT organization_id, action FROM audit_events WHERE target_id = ${db.id} AND action LIKE 'database.transfer%' ORDER BY action`;
    expect(log.map((e) => [e.organization_id, e.action])).toEqual([[target, "database.transfer_in"], [orgId, "database.transfer_out"]]);
  });

  it("moves nothing when a linked service can't go", async () => {
    const db = await ready("Shop"), stays = await ready("Stock");
    const a = await service("shop-a", db), b = await service("shop-b", db, stays);
    const both = await move(db.id);
    expect(both.status).toBe(409);
    expect(both.body.error).toMatchObject({ code: "database_bindings", message: expect.stringContaining("Stock (DATABASE_URL_1)") });
    await t.sql`DELETE FROM service_database_bindings WHERE service_id = ${b.id} AND database_id = ${stays.id}`;
    await t.sql`INSERT INTO deployments (id, service_id, number, trigger, status) VALUES (${crypto.randomUUID()}, ${b.id}, 1, 'manual', 'building')`;
    expect((await move(db.id)).body.error.code).toBe("deployment_active");
    expect([await orgOf("managed_databases", db.id), await orgOf("services", a.id), await orgOf("services", b.id)]).toEqual([orgId, orgId, orgId]);
    await t.sql`UPDATE deployments SET status = 'succeeded' WHERE service_id = ${b.id}`;
    expect((await move(db.id)).status).toBe(200);
  });

  it("points a service with a database to the database", async () => {
    const db = await ready("Blog"), s = await service("blog", db);
    const r = await owner.post(`${base()}/services/${s.id}/transfer`, { targetOrganizationId: target, targetProjectId: targetProject });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "database_bindings", message: expect.stringContaining("Transfer the database instead") });
    const plain = await service("plain");
    expect((await owner.post(`${base()}/services/${plain.id}/transfer`, { targetOrganizationId: target, targetProjectId: targetProject })).status).toBe(200);
    expect(await orgOf("services", plain.id)).toBe(target);
  });

  it("takes away access that was given in the old organisation", async () => {
    const db = await ready("Wiki"), s = await service("wiki", db);
    const m = await addMember("wiki@anchorlight.dev");
    const [user] = await t.sql<{ id: string }[]>`SELECT id FROM users WHERE email = 'wiki@anchorlight.dev'`;
    const grant = await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: user!.id }, roleKey: "viewer", scopeType: "service", scopeId: s.id });
    expect(grant.status).toBeLessThan(300);
    expect((await move(db.id, {}, m)).status).toBe(403);
    const r = await move(db.id);
    expect(r.body.removedGrants).toBe(1);
    expect((await m.get(`/api/v1/organizations/${target}/databases/${db.id}`)).status).toBe(404);
  });

  it("refuses while the database is busy, on a name clash, and without the target's say", async () => {
    const db = await ready("Busy");
    await t.sql`UPDATE managed_databases SET pending_action = 'restart' WHERE id = ${db.id}`;
    expect((await move(db.id)).body.error.code).toBe("operation_in_progress");
    await t.sql`UPDATE managed_databases SET pending_action = NULL WHERE id = ${db.id}`;
    expect((await move(db.id, { targetOrganizationId: orgId, targetProjectId: projectId })).body.error.code).toBe("same_organization");
    expect((await move(db.id, { targetProjectId: projectId })).status).toBe(404); // a project of another organisation
    await t.sql`UPDATE projects SET environment = 'production' WHERE id = ${targetProject}`;
    expect((await move(db.id)).body.error.code).toBe("confirmation_required");
    expect((await move(db.id, { confirmed: true })).status).toBe(200);
    await t.sql`UPDATE projects SET environment = 'development' WHERE id = ${targetProject}`;
    const twin = await ready("Busy");
    expect((await move(twin.id)).body.error.code).toBe("slug_taken");

    // An admin here who isn't in the target organisation can't push things into it.
    const admin = await addMember("admin@anchorlight.dev");
    await t.sql`UPDATE organization_memberships SET role = 'org_admin' WHERE organization_id = ${orgId} AND user_id = (SELECT id FROM users WHERE email = 'admin@anchorlight.dev')`;
    const free = await ready("Free");
    expect((await admin.get(`${base()}/databases/${free.id}/transfer`)).status).toBe(200);
    expect((await move(free.id, {}, admin)).status).toBe(404);
    expect(await orgOf("managed_databases", free.id)).toBe(orgId);
  });
});
