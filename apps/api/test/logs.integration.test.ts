import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string, serviceId: string, nodeId: string;
const logs = (q = "") => owner.get(`/api/v1/organizations/${orgId}/logs${q}`);

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  const projectId = (await owner.post(`/api/v1/organizations/${orgId}/projects`, { name: "Harbour" })).body.id;
  serviceId = crypto.randomUUID();
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state) VALUES (${nodeId}, 'web-01', ${["web"]}, 'connected')`;
  await t.sql`INSERT INTO services (id, project_id, organization_id, kind, name, slug, source_type, image_ref, port)
              VALUES (${serviceId}, ${projectId}, ${orgId}, 'web_application', 'harbour', 'harbour', 'image', 'nginx', 80)`;
});
afterAll(() => t.close());

describe("stored logs", () => {
  it("is empty before any service has logged", async () => {
    expect(await logs()).toMatchObject({ status: 200, body: { items: [], total: 0 } });
  });

  it("lists what was logged, newest first", async () => {
    const sent = await owner.post(`/api/v1/organizations/${orgId}/services/${serviceId}/logs/ingest`, {
      nodeId,
      lines: [
        { at: "2026-12-27T10:00:00Z", text: "listening on :80" },
        { at: "2026-12-27T11:00:00Z", stream: "stderr", level: "error", text: "it broke", metadata: { code: 7 } },
      ],
    });
    expect(sent).toMatchObject({ status: 202, body: { ingested: 2 } });
    const r = await logs();
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.items.map((i: { message: string }) => i.message)).toEqual(["it broke", "listening on :80"]);
    expect(r.body.items[0]).toMatchObject({ id: expect.any(Number), serviceId, serviceName: "harbour", nodeName: "web-01", stream: "stderr", level: "error", occurredAt: "2026-12-27T11:00:00.000Z" });
  });

  it("filters by every choice on the page", async () => {
    for (const q of ["level=error", "minLevel=warn", "stream=stderr", "search=broke", "since=2026-12-27T10:30:00Z", `serviceId=${serviceId}&level=error`]) {
      const r = await logs(`?${q}`);
      expect([q, r.status, r.body.items?.map((i: { message: string }) => i.message)]).toEqual([q, 200, ["it broke"]]);
    }
    expect((await logs("?until=2026-12-27T10:30:00Z")).body.items[0].message).toBe("listening on :80");
  });
});

describe("uptime check history", () => {
  it("lists a monitor's checks", async () => {
    const monitorId = crypto.randomUUID();
    await t.sql`INSERT INTO uptime_monitors (id, organization_id, name, url) VALUES (${monitorId}, ${orgId}, 'Site', 'https://example.com')`;
    await t.sql`INSERT INTO uptime_checks (monitor_id, status, latency_ms, status_code) VALUES (${monitorId}, 'up', 42, 200)`;
    const r = await owner.get(`/api/v1/organizations/${orgId}/uptime-monitors/${monitorId}/checks`);
    expect(r.status).toBe(200);
    expect(r.body.items).toMatchObject([{ id: expect.any(Number), status: "up", latencyMs: 42, statusCode: 200 }]);
  });
});
