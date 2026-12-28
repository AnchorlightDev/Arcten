import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pruneServiceLogs } from "../../worker/src/service-logs.js";
import { storeServiceLogs } from "../src/service-logs.js";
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

const ago = (days: number, ms = 0) => new Date(Date.now() - days * 86_400_000 + ms).toISOString();
const stored = async () => (await t.sql<{ message: string }[]>`SELECT message FROM service_logs WHERE service_id = ${serviceId} ORDER BY occurred_at, id`).map((r) => r.message);

describe("storing lines from a live log", () => {
  const service = () => ({ id: serviceId, node_id: nodeId });
  beforeEach(() => t.sql`DELETE FROM service_logs`);

  it("skips lines that are already stored, and keeps ones that only look alike", async () => {
    const at = ago(0.01), later = ago(0.01, 1000);
    const first = [{ at, stream: "stdout", text: "tick" }, { at: later, stream: "stdout", text: "tick" }, { at: later, stream: "stderr", text: "tick" }];
    expect(await storeServiceLogs(t.sql, service(), first)).toBe(3);
    expect(await storeServiceLogs(t.sql, service(), [...first, { at: later, stream: "stdout", text: "tock" }])).toBe(1);
    expect(await stored()).toHaveLength(4);
  });

  it("recognises a line it had to cut short", async () => {
    const long = [{ at: ago(0.01), stream: "stdout", text: "x".repeat(5000) }];
    expect([await storeServiceLogs(t.sql, service(), long), await storeServiceLogs(t.sql, service(), long)]).toEqual([1, 0]);
  });

  it("keeps the rest when a line has no usable time", async () => {
    const lines = [{ at: ago(0.01), stream: "stdout", text: "good" }, { at: "", stream: "stdout", text: "no time" }, { at: "yesterday-ish", stream: "stderr", text: "bad time" }];
    expect(await storeServiceLogs(t.sql, service(), lines)).toBe(1);
    expect(await stored()).toEqual(["good"]);
  });

  it("stores a line once when several people follow the service", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => ({ at: ago(0.01, i), stream: "stdout", text: `line ${i}` }));
    const counts = await Promise.all(Array.from({ length: 5 }, () => storeServiceLogs(t.sql, service(), lines)));
    expect(counts.reduce((a, b) => a + b)).toBe(50);
    expect(await stored()).toEqual(lines.map((l) => l.text));
  });

  it("doesn't store the same lines again when the live log is reopened", async () => {
    // A deployed service, without the revision's other details.
    await t.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`UPDATE services SET node_id = ${nodeId}, current_revision_id = ${crypto.randomUUID()} WHERE id = ${serviceId}`;
    });
    const lines = [{ at: ago(0.01), stream: "stdout", text: "started" }, { at: ago(0.01, 5), stream: "stderr", text: "warning" }];
    // Stands in for the node, which answers every read with its last lines.
    const node = setInterval(() => void t.sql`UPDATE operations SET status = 'succeeded', result = ${t.sql.json({ lines })} WHERE kind = 'service.logs' AND status = 'queued'`.catch(() => {}), 50);
    try {
      const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
      for (let opened = 0; opened < 2; opened++) {
        const abort = new AbortController();
        const res = await fetch(`${address}/api/v1/organizations/${orgId}/services/${serviceId}/logs/stream`, { headers: { cookie: owner.cookie }, signal: abort.signal });
        const reader = res.body!.getReader();
        let text = "";
        while (!text.includes("warning")) text += new TextDecoder().decode((await reader.read()).value);
        await expect.poll(stored).toEqual(["started", "warning"]);
        await new Promise((r) => setTimeout(r, 300));
        abort.abort();
      }
      expect(await stored()).toEqual(["started", "warning"]);
    } finally {
      clearInterval(node);
    }
  });
});

describe("log retention", () => {
  const insert = (org: string, service: string, days: number) => t.sql`
    INSERT INTO service_logs (organization_id, service_id, occurred_at, message) VALUES (${org}, ${service}, ${ago(days)}, ${`${days} days`})`;
  beforeEach(() => t.sql`DELETE FROM service_logs`);

  it("deletes what is older than 30 days until an organisation chooses otherwise", async () => {
    for (const d of [40, 31, 29, 8, 1]) await insert(orgId, serviceId, d);
    // Fewer at a time than there are to delete.
    expect(await pruneServiceLogs(t.sql, 1)).toEqual({ deleted: 2 });
    expect(await stored()).toEqual(["29 days", "8 days", "1 days"]);
    expect((await owner.put(`/api/v1/organizations/${orgId}/log-retention`, { retentionDays: 7 })).status).toBe(200);
    expect(await pruneServiceLogs(t.sql)).toEqual({ deleted: 2 });
    expect(await stored()).toEqual(["1 days"]);
  });

  it("leaves other organisations to their own setting", async () => {
    const other = crypto.randomUUID(), project = crypto.randomUUID(), service = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', 'other')`;
    await t.sql`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${other}, 'Other', 'other')`;
    await t.sql`INSERT INTO services (id, project_id, organization_id, kind, name, slug, source_type, image_ref, port)
                VALUES (${service}, ${project}, ${other}, 'web_application', 'other', 'other', 'image', 'nginx', 80)`;
    await insert(other, service, 20);
    await insert(orgId, serviceId, 20);
    expect(await pruneServiceLogs(t.sql)).toEqual({ deleted: 1 });
    expect((await t.sql`SELECT 1 FROM service_logs WHERE service_id = ${service}`).length).toBe(1);
  });

  it("doesn't store lines it would delete again", async () => {
    const lines = [{ at: ago(8), stream: "stdout", text: "old" }, { at: ago(1), stream: "stdout", text: "new" }];
    await storeServiceLogs(t.sql, { id: serviceId, node_id: nodeId }, lines);
    expect(await stored()).toEqual(["new"]);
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
