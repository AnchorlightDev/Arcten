import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let nodeId: string;
let serviceId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const GiB = 1024 ** 3;

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CfC" })).body.id;
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'node-1', ${["web"]}, 'disconnected', ${t.sql.json({ cpuCores: 4, memoryTotalBytes: 8 * GiB } as never)}, ${t.sql.json({} as never)}, '203.0.113.9')`;
  serviceId = crypto.randomUUID();
  await t.sql`INSERT INTO services (id, project_id, organization_id, node_id, kind, name, slug, source_type, observed_state)
              VALUES (${serviceId}, ${projectId}, ${orgId}, ${nodeId}, 'web_application', 'API', 'api', 'git', 'failed')`;
});
afterAll(() => t.close());

describe("monitoring overview", () => {
  it("summarises workload and node health", async () => {
    const r = await owner.get(`${base()}/monitoring/overview`);
    expect(r.status).toBe(200);
    expect(r.body.services).toMatchObject({ total: 1, unhealthy: 1 });
    expect(r.body.nodes).toMatchObject({ total: 1, online: 0, offline: 1 });
  });
});

describe("alert evaluation", () => {
  it("raises alerts for an offline node and a failed service, deduped across passes", async () => {
    const first = await evaluateAlerts(t.sql);
    expect(first.active).toBeGreaterThanOrEqual(2);
    const again = await evaluateAlerts(t.sql); // same conditions → no duplicates
    const [n] = await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM alerts WHERE status <> 'resolved'`;
    expect(n!.n).toBe(again.active);

    const list = await owner.get(`${base()}/alerts`);
    const kinds = list.body.items.map((a: { kind: string }) => a.kind);
    expect(kinds).toContain("node_offline");
    expect(kinds).toContain("service_down");
    expect(list.body.items.find((a: { kind: string }) => a.kind === "node_offline").platformWide).toBe(true);
  });

  it("acknowledges and then resolves an alert", async () => {
    const list = await owner.get(`${base()}/alerts`);
    const svc = list.body.items.find((a: { kind: string }) => a.kind === "service_down");
    expect((await owner.post(`${base()}/alerts/${svc.id}/acknowledge`)).status).toBe(204);
    const acked = await owner.get(`${base()}/alerts`);
    expect(acked.body.items.find((a: { id: string }) => a.id === svc.id).status).toBe("acknowledged");
    expect((await owner.post(`${base()}/alerts/${svc.id}/resolve`)).status).toBe(204);
  });

  it("auto-resolves when the condition clears", async () => {
    await t.sql`UPDATE services SET observed_state = 'running' WHERE id = ${serviceId}`;
    await t.sql`UPDATE nodes SET connection_state = 'connected' WHERE id = ${nodeId}`;
    await evaluateAlerts(t.sql);
    const active = await owner.get(`${base()}/alerts?status=active`);
    expect(active.body.items.length).toBe(0);
  });
});

describe("resource usage", () => {
  it("adds up what services are using right now, memory included", async () => {
    const other = crypto.randomUUID();
    await t.sql`INSERT INTO services (id, project_id, organization_id, node_id, kind, name, slug, source_type, observed_state)
                VALUES (${other}, ${projectId}, ${orgId}, ${nodeId}, 'web_application', 'Web', 'web', 'git', 'running')`;
    // Memory is stored as a whole number too big for an ordinary integer column. The page failed as soon as
    // any service had a recent sample, because that number came back as text.
    await t.sql`INSERT INTO service_metrics (service_id, revision, sampled_at, cpu_percent, memory_used_bytes, network_rx_bytes_per_second, network_tx_bytes_per_second)
                VALUES (${serviceId}, 1, now() - interval '2 minutes', 90, 1, 1, 1), (${serviceId}, 1, now() - interval '10 seconds', 12.5, 6000000000, 1500, 250),
                       (${other}, 1, now() - interval '20 seconds', 40, 3000000000, NULL, NULL)`;
    const usage = await owner.get(`${base()}/resource-usage`);
    expect(usage.status).toBe(200);
    expect(usage.body).toMatchObject({
      services: { total: 2, running: 2, stopped: 0 },
      nodes: { total: 1 },
      compute: { totalCpuPercent: 52.5, totalMemoryBytes: 9000000000, totalNetworkRxBytesPerSecond: 1500, totalNetworkTxBytesPerSecond: 250 },
      // The busiest first, each with its newest sample only.
      topServices: [
        { id: other, name: "Web", cpuPercent: 40, memoryBytes: 3000000000, networkRxBytesPerSecond: null, networkTxBytesPerSecond: null },
        { id: serviceId, name: "API", cpuPercent: 12.5, memoryBytes: 6000000000, networkRxBytesPerSecond: 1500, networkTxBytesPerSecond: 250 },
      ],
    });
  });

  it("gives usage over time in total and for each service, with gaps where nothing was sampled", async () => {
    await t.sql`DELETE FROM service_metrics`;
    const [svcs] = [await t.sql<{ id: string; name: string }[]>`SELECT id, name FROM services WHERE organization_id = ${orgId} ORDER BY lower(name)`];
    const [a, b] = svcs as unknown as { id: string; name: string }[];
    await t.sql`INSERT INTO service_metrics (service_id, revision, sampled_at, cpu_percent, memory_used_bytes, network_rx_bytes_per_second, network_tx_bytes_per_second)
                VALUES (${a!.id}, 1, now() - interval '3 days', 10, 4000000000, 100, 50), (${b!.id}, 1, now() - interval '3 days', 30, 2000000000, NULL, NULL),
                       (${a!.id}, 1, now() - interval '40 days', 99, 1, 1, 1)`;
    const r = await owner.get(`${base()}/resource-usage/history?minutes=43200`);
    expect(r.status).toBe(200);
    expect(r.body.bucketSeconds).toBe(21600);
    const used = r.body.points.map((p: { cpuPercent: number | null }, i: number) => [p, i]).filter(([p]: [{ cpuPercent: number | null }]) => p.cpuPercent != null);
    expect(used).toHaveLength(1);
    expect(used[0][0]).toMatchObject({ cpuPercent: 40, memoryUsedBytes: 6000000000, networkRxBytesPerSecond: 100, networkTxBytesPerSecond: 50 });
    const at = used[0][1];
    expect(r.body.services.map((s: { name: string; cpuPercent: number[]; memoryUsedBytes: number[] }) => [s.name, s.cpuPercent[at], s.memoryUsedBytes[at], s.cpuPercent.length])).toEqual([
      [a!.name, 10, 4000000000, r.body.points.length], [b!.name, 30, 2000000000, r.body.points.length]]);
    expect((await owner.get(`${base()}/resource-usage/history?minutes=99999`)).status).toBe(400);
  });

  it("leaves out a step that services are still reporting into", async () => {
    // One service has reported in the last few seconds and the other hasn't yet. Drawn, that would be a dip in the total.
    const [a] = await t.sql<{ id: string }[]>`SELECT id FROM services WHERE organization_id = ${orgId} ORDER BY lower(name), id LIMIT 1`;
    await t.sql`INSERT INTO service_metrics (service_id, revision, sampled_at, cpu_percent, memory_used_bytes) VALUES (${a!.id}, 1, now(), 5, 1000)`;
    for (const minutes of [5, 60]) {
      const r = await owner.get(`${base()}/resource-usage/history?minutes=${minutes}`);
      expect(r.body.bucketSeconds).toBe(30);
      const last = r.body.points.at(-1);
      expect(new Date(last.t).getTime() + 30_000).toBeLessThanOrEqual(Date.now());
      expect(last.cpuPercent).toBeNull();
    }
  });
});

describe("alert evaluation with clocks that disagree", () => {
  it("keeps an alert it has just raised when the database's clock is behind", async () => {
    await t.sql`DELETE FROM alerts`;
    await t.sql`UPDATE nodes SET connection_state = 'disconnected' WHERE id = ${nodeId}`;
    const real = Date;
    // The worker's clock runs a minute ahead of the database's.
    const Ahead = class extends real { constructor(...a: unknown[]) { if (a.length) super(...(a as [number])); else super(real.now() + 60_000); } } as DateConstructor;
    globalThis.Date = Ahead;
    try {
      await evaluateAlerts(t.sql);
    } finally {
      globalThis.Date = real;
    }
    const open = await t.sql<{ kind: string }[]>`SELECT kind FROM alerts WHERE status <> 'resolved'`;
    expect(open.map((a) => a.kind)).toContain("node_offline");
  });
});
