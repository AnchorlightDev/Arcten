/** How much disk a node can still give out, once its agent reports what workloads have used. */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { recordDiskUsage } from "../src/disk-usage.js";
import { PROTO_PATH } from "../src/gateway.js";
import { client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

const GiB = 1024 ** 3;
let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let nodeId: string;

const free = async () => Number((await t.sql`SELECT node_unused_disk_reservations(${nodeId}) AS n`)[0]!.n) / GiB;
const allocatable = async () => (await owner.get(`/api/v1/nodes/${nodeId}`)).body.allocatable.diskBytes / GiB;
async function reserve(ownerType: string, diskGiB: number, ownerId: string = crypto.randomUUID()) {
  await t.sql`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
              VALUES (${crypto.randomUUID()}, ${nodeId}, ${ownerType}, ${ownerId}, 0, 0, ${diskGiB * GiB})`;
  return ownerId;
}
const report = (...w: [string, string, number][]) => recordDiskUsage(t.sql, nodeId, w.map(([ownerType, ownerId, gib]) => ({ ownerType, ownerId, usedBytes: gib * GiB })));

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`/api/v1/organizations/${orgId}/projects`, { name: "Web" })).body.id;
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.sql`UPDATE nodes SET removed_at = now(), name = left(id::text, 20)`;
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, last_heartbeat_at, public_ip)
              VALUES (${nodeId}, 'beeker', ${["general"]}, 'connected', ${t.sql.json({ cpuCores: 8, memoryTotalBytes: 61 * GiB, diskTotalBytes: 100 * GiB, ...NODE_SUPPORT } as never)},
                      ${t.sql.json({ diskFreeBytes: 60 * GiB } as never)}, now(), '203.0.113.7')`;
});

describe("disk a node can give out", () => {
  it("subtracts only the part of a reservation that isn't written yet", async () => {
    const service = await reserve("service", 40);
    expect(await allocatable()).toBe(16); // 60 free - 40 reserved - 4 kept back
    await report(["service", service, 30]); // these 30 are already missing from the 60 free
    expect(await allocatable()).toBe(46);
    expect((await owner.get(`/api/v1/nodes/${nodeId}`)).body.reserved.diskBytes).toBe(40 * GiB); // what is set aside doesn't change
  });

  it("never counts more than was reserved", async () => {
    const [a] = [await reserve("service", 10), await reserve("service", 5)];
    await report(["service", a, 25]);
    expect(await free()).toBe(5);
  });

  it("counts the whole reservation again when reports stop or leave a workload out", async () => {
    const [a, b] = [await reserve("service", 10), await reserve("minecraft_server", 10)];
    await report(["service", a, 4], ["minecraft_server", b, 6]);
    expect(await free()).toBe(10);
    await report(["service", a, 4]);
    expect(await free()).toBe(16);
    await t.sql`UPDATE resource_reservations SET disk_used_at = now() - interval '6 minutes' WHERE node_id = ${nodeId}`;
    expect(await free()).toBe(20);
  });

  it("ignores figures that make no sense and workloads on other nodes", async () => {
    const a = await reserve("service", 10);
    const elsewhere = nodeId;
    await recordDiskUsage(t.sql, crypto.randomUUID(), [{ ownerType: "service", ownerId: a, usedBytes: 4 * GiB }]);
    await recordDiskUsage(t.sql, elsewhere, [{ ownerType: "service", ownerId: a, usedBytes: -1 }, { ownerType: "service", ownerId: "nope", usedBytes: 1 }, { ownerType: "service", ownerId: a, usedBytes: Number.NaN }]);
    expect(await free()).toBe(10);
  });

  it("shares a database server's volume between the server and its databases", async () => {
    const serverId = crypto.randomUUID();
    await t.sql`INSERT INTO database_servers (id, node_id, engine, version, image, mode, port, cpu_millis, memory_bytes, admin_username, admin_password_cipher, admin_key_version)
                VALUES (${serverId}, ${nodeId}, 'postgres', '17', 'postgres:17', 'shared', 15001, 500, ${GiB}, 'admin', ${Buffer.from("sealed")}, 1)`;
    await reserve("database_server", 1, serverId);
    for (const name of ["one", "two"]) {
      const id = crypto.randomUUID();
      await t.sql`INSERT INTO managed_databases (id, project_id, organization_id, name, slug, node_id, engine, version, image, db_name, username, password_cipher, password_key_version, port, cpu_millis, memory_bytes, disk_bytes, server_id)
                  VALUES (${id}, ${projectId}, ${orgId}, ${name}, ${name}, ${nodeId}, 'postgres', '17', 'postgres:17', ${name}, ${name}, ${Buffer.from("sealed")}, 1, 15001, 500, ${GiB}, ${5 * GiB}, ${serverId})`;
      await reserve("database", 5, id);
    }
    await report(["database_server", serverId, 7]); // 1 + 5 + 1 of the 11 reserved
    expect(await free()).toBe(4);
    const used = await t.sql`SELECT disk_used_bytes::float8 / ${GiB} AS used FROM resource_reservations WHERE node_id = ${nodeId} ORDER BY owner_type = 'database_server' DESC, created_at`;
    expect(used.map((r) => Number(r.used))).toEqual([1, 5, 1]);
  });

  it("lets a service grow into the space that is really there", async () => {
    const body = { name: "Shop", kind: "web_application", source: { type: "git", repoUrl: "https://example.com/shop.git", branch: "main" }, port: 3000, healthPath: "/", cpuMillis: 500, memoryBytes: GiB / 2, diskBytes: 40 * GiB };
    const made = await owner.post(`/api/v1/organizations/${orgId}/projects/${projectId}/services`, body);
    expect(made.status).toBe(201);
    // It has written 30 of its 40, and the node's free space fell from 60 to 30 because of that.
    await t.sql`UPDATE nodes SET last_metrics = ${t.sql.json({ diskFreeBytes: 30 * GiB } as never)} WHERE id = ${nodeId}`;
    await report(["service", made.body.id, 30]);
    const url = `/api/v1/organizations/${orgId}/services/${made.body.id}`;
    const grow = async (diskGiB: number) => owner.patch(url, { diskBytes: diskGiB * GiB, resourceVersion: (await owner.get(url)).body.resourceVersion });
    const tooBig = await grow(57); // 30 used + 30 free - 4 kept back = 56
    expect(tooBig.status).toBe(409);
    expect(tooBig.body.error.message).toMatch(/Insufficient disk/);
    expect((await grow(56)).status).toBe(200);
  });
});

describe("the agent's report", () => {
  it("survives the trip to the panel, and is absent when there is none", () => {
    const def = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
    const { requestSerialize, requestDeserialize } = (grpc.loadPackageDefinition(def) as any).arcten.agent.v1.AgentGateway.service.Connect ?? (grpc.loadPackageDefinition(def) as any).arcten.agent.v1.AgentGateway.service.connect;
    const send = (heartbeat: object) => requestDeserialize(requestSerialize({ heartbeat })).heartbeat;
    const workloads = [{ ownerType: "service", ownerId: crypto.randomUUID(), usedBytes: 3 * 1024 * GiB }];
    const got = send({ metrics: { diskFreeBytes: 5, systemDiskFreeBytes: 7 }, diskUsage: { workloads } });
    expect(got.diskUsage.workloads).toEqual(workloads);
    expect(got.metrics).toMatchObject({ diskFreeBytes: 5, systemDiskFreeBytes: 7 });
    expect(send({ metrics: {} }).diskUsage).toBeNull();
    expect(send({ metrics: {}, diskUsage: { workloads: [] } }).diskUsage).toEqual({ workloads: [] });
  });
});

describe("the system disk alert", () => {
  const alerts = async () => { await evaluateAlerts(t.sql); return t.sql`SELECT severity, message FROM alerts WHERE status <> 'resolved' AND kind = 'node_disk_low'`; };
  const systemDisk = (total: number, freeGiB: number) => t.sql`UPDATE nodes SET facts = facts || ${t.sql.json({ systemDiskTotalBytes: total * GiB } as never)}, last_metrics = ${t.sql.json({ diskFreeBytes: 60 * GiB, systemDiskFreeBytes: freeGiB * GiB } as never)} WHERE id = ${nodeId}`;

  it("warns when the system disk fills up, though workloads have plenty of room elsewhere", async () => {
    await systemDisk(100, 15);
    expect(await alerts()).toMatchObject([{ severity: "warning", message: "Node beeker has less than 20% free space on its system disk" }]);
    await systemDisk(100, 0);
    expect(await alerts()).toMatchObject([{ severity: "critical", message: "Node beeker has less than 10% free space on its system disk" }]);
    await systemDisk(100, 70);
    expect(await alerts()).toHaveLength(0);
  });

  it("says nothing for a node with one disk, or an older agent", async () => {
    expect(await alerts()).toHaveLength(0);
    await systemDisk(0, 0);
    expect(await alerts()).toHaveLength(0);
  });
});
