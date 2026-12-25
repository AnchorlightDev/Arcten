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
