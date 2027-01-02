import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { alertNotificationDelivery } from "../../worker/src/notifications.js";
import { pruneUptimeChecks, uptimeChecker } from "../../worker/src/uptime.js";
import { checkUptime, internet, isPublicAddress, type UptimeNetwork } from "../../worker/src/uptime-request.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let site: Server, origin: string, port: number;
let seen: IncomingMessage[] = [];

/** "site.test" and "other.test" are the server below; "mixed.test" also has a private address. Only this computer's own address is allowed. */
const names: Record<string, string[]> = { "site.test": ["127.0.0.1"], "other.test": ["127.0.0.1"], "mixed.test": ["127.0.0.1", "10.0.0.5"] };
const local: UptimeNetwork = { allowed: (ip) => ip === "127.0.0.1", resolve: async (host) => names[host] ?? [] };
const target = (path: string, more: object = {}) => ({ url: `${origin}${path}`, method: "GET", timeoutSeconds: 5, expectedStatus: 200, headers: {}, ...more });
const base = () => `/api/v1/organizations/${orgId}`;

beforeAll(async () => {
  site = createServer((req, res) => {
    seen.push(req);
    const path = req.url!;
    if (path === "/slow") return;
    if (path.startsWith("/to?")) return void res.writeHead(302, { location: decodeURIComponent(path.slice(4)) }).end();
    if (path === "/broken") return void res.writeHead(500).end("no");
    if (path === "/endless") { res.writeHead(200); res.write("x".repeat(1000)); return; }
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  port = (site.address() as AddressInfo).port;
  origin = `http://site.test:${port}`;
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
});
beforeEach(async () => { seen = []; await t.sql`DELETE FROM uptime_monitors`; });
afterAll(async () => { site.closeAllConnections(); site.close(); await t.close(); });

describe("one check", () => {
  it("is up when the address answers as expected, without reading the page", async () => {
    expect(await checkUptime(target("/"), local)).toEqual({ status: "up", latencyMs: expect.any(Number), statusCode: 200, error: null });
    expect((await checkUptime(target("/endless"), local)).status).toBe("up");
    expect((await checkUptime(target("/broken", { expectedStatus: 500 }), local)).status).toBe("up");
  });

  it("says why an address is down", async () => {
    expect(await checkUptime(target("/broken"), local)).toMatchObject({ status: "down", statusCode: 500, error: "It answered with status 500 instead of 200." });
    expect(await checkUptime(target("/slow", { timeoutSeconds: 1 }), local)).toEqual({ status: "down", latencyMs: null, statusCode: null, error: "No answer within 1 second." });
    expect((await checkUptime(target("", { url: "http://missing.test/" }), local)).error).toBe("No address was found for missing.test.");
    const closed = await new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => done(p)); }); });
    expect((await checkUptime(target("", { url: `http://site.test:${closed}/` }), local)).error).toBe("The connection was refused.");
    expect((await checkUptime(target("", { url: `https://site.test:${port}/` }), local)).status).toBe("down");
    expect((await checkUptime(target("/", { headers: { "bad name": "x" } }), local)).status).toBe("down");
  });

  it("gives up in time when the name itself is slow", async () => {
    const stuck: UptimeNetwork = { ...local, resolve: (_host, signal) => new Promise((done) => signal.addEventListener("abort", () => done([]))) };
    expect((await checkUptime(target("/", { timeoutSeconds: 1 }), stuck)).error).toBe("No answer within 1 second.");
  });

  it("follows redirects, unless one is expected", async () => {
    expect(await checkUptime(target("/to?/"), local)).toMatchObject({ status: "up", statusCode: 200 });
    expect(await checkUptime(target("/to?/", { expectedStatus: 302 }), local)).toMatchObject({ status: "up", statusCode: 302 });
    expect((await checkUptime(target(`/to?${encodeURIComponent("/to?/")}`, { method: "POST" }), local)).status).toBe("up");
    names["loop.test"] = ["127.0.0.1"];
    const loop = createServer((_req, res) => res.writeHead(302, { location: "/" }).end());
    await new Promise<void>((done) => loop.listen(0, "127.0.0.1", done));
    expect((await checkUptime(target("", { url: `http://loop.test:${(loop.address() as AddressInfo).port}/` }), local)).error).toBe("The address redirects too many times.");
    loop.close();
  });

  it("keeps custom headers from other sites", async () => {
    const headers = { "x-key": "secret" };
    await checkUptime(target("/to?/", { headers }), local);
    expect(seen.map((req) => req.headers["x-key"])).toEqual(["secret", "secret"]);
    seen = [];
    await checkUptime(target(`/to?${encodeURIComponent(`http://other.test:${port}/`)}`, { headers }), local);
    expect(seen.map((req) => req.headers["x-key"])).toEqual(["secret", undefined]);
  });
});

describe("private addresses", () => {
  it("knows which addresses are public", () => {
    for (const ip of ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.18.0.2", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:1.1.1.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "ff02::1", "not an ip"]) {
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    }
  });

  it("never connects to one, however it is written", async () => {
    for (const host of ["127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "2130706433", "0x7f.1", "localhost"]) {
      const result = await checkUptime(target("", { url: `http://${host}:${port}/` }), internet);
      expect([host, result.status]).toEqual([host, "down"]);
    }
    expect((await checkUptime(target("", { url: `http://127.0.0.1:${port}/` }), internet)).error).toMatch(/private network/);
    expect(seen).toEqual([]);
  });

  it("refuses a name with one private address among its public ones", async () => {
    expect((await checkUptime(target("", { url: `http://mixed.test:${port}/` }), local)).error).toMatch(/private network/);
    expect(seen).toEqual([]);
  });

  it("refuses a redirect to one, or to something other than a web address", async () => {
    expect((await checkUptime(target(`/to?${encodeURIComponent("http://10.0.0.5/")}`), local)).error).toMatch(/10\.0\.0\.5 is on a private network/);
    expect((await checkUptime(target(`/to?${encodeURIComponent("file:///etc/passwd")}`), local)).error).toMatch(/Only http and https/);
  });

  it("connects to the address it approved, and doesn't look the name up again", async () => {
    let asked = 0;
    const rebinding: UptimeNetwork = { ...local, resolve: async () => (asked++ ? ["10.0.0.5"] : ["127.0.0.1"]) };
    expect((await checkUptime(target("/"), rebinding)).status).toBe("up");
    expect(asked).toBe(1);
  });
});

describe("checking monitors", () => {
  const errors: Error[] = [];
  const checker = () => uptimeChecker(t.sql, (err) => errors.push(err), local);
  const create = async (path: string, more: object = {}) => {
    const res = await owner.post(`${base()}/uptime-monitors`, { name: path, url: `${origin}${path}`, ...more });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const due = () => t.sql`UPDATE uptime_monitors SET next_check_at = now()`;
  const run = async (c = checker()) => { const n = await c.start(); await c.settled(); return n; };
  const monitor = async (id: string) => (await owner.get(`${base()}/uptime-monitors`)).body.items.find((m: { id: string }) => m.id === id);
  const checks = async (id: string) => (await owner.get(`${base()}/uptime-monitors/${id}/checks`)).body.items;
  beforeEach(() => { errors.length = 0; });

  it("records each result, and counts failures until it is up again", async () => {
    const id = await create("/broken");
    expect(await run()).toBe(1);
    await due(); await run();
    expect(await monitor(id)).toMatchObject({ lastStatus: "down", consecutiveFailures: 2, lastError: "It answered with status 500 instead of 200.", lastCheckedAt: expect.any(String) });
    expect((await owner.patch(`${base()}/uptime-monitors/${id}`, { expectedStatus: 500 })).status).toBe(200);
    // A change is checked straight away.
    expect(await run()).toBe(1);
    expect(await monitor(id)).toMatchObject({ lastStatus: "up", consecutiveFailures: 0, lastError: null });
    expect((await checks(id)).map((c: { status: string }) => c.status)).toEqual(["up", "down", "down"]);
    expect(errors).toEqual([]);
  });

  it("waits for the interval, and leaves paused monitors alone", async () => {
    const id = await create("/", { intervalSeconds: 15 });
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    const [row] = await t.sql`SELECT extract(epoch FROM next_check_at - now())::float8 AS wait FROM uptime_monitors WHERE id = ${id}`;
    expect(row!.wait).toBeGreaterThan(5);
    expect(row!.wait).toBeLessThanOrEqual(15);
    await owner.patch(`${base()}/uptime-monitors/${id}`, { enabled: false });
    expect(await run()).toBe(0);
  });

  it("checks a monitor once when several workers look at the same time", async () => {
    await create("/a"); await create("/b");
    const workers = [checker(), checker(), checker()];
    const started = await Promise.all(workers.map((w) => w.start()));
    await Promise.all(workers.map((w) => w.settled()));
    expect(started.reduce((a, b) => a + b)).toBe(2);
    expect(seen).toHaveLength(2);
  });

  it("doesn't wait for a slow address, start it twice, or let one organisation take every place", async () => {
    for (let i = 0; i < 12; i++) await create("/slow", { timeoutSeconds: 1 });
    const other = randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', ${other.slice(0, 8)})`;
    await t.sql`INSERT INTO uptime_monitors (organization_id, name, url, next_check_at) VALUES (${other}, 'Other', ${`${origin}/`}, now())`;
    const c = checker();
    expect(await c.start()).toBe(11); // ten of the first organisation, and the other's
    await due();
    expect(await c.start()).toBeLessThanOrEqual(1); // at most the other's again: the first has no place left
    await c.settled();
    expect(await c.start()).toBeGreaterThan(1);
    await c.settled();
    expect(errors).toEqual([]);
  });

  it("throws away a result when the monitor changed or went away during the check", async () => {
    const id = await create("/slow", { timeoutSeconds: 1 }), gone = await create("/slow", { timeoutSeconds: 1 });
    const c = checker();
    expect(await c.start()).toBe(2);
    await owner.patch(`${base()}/uptime-monitors/${id}`, { url: `${origin}/` });
    await owner.del(`${base()}/uptime-monitors/${gone}`);
    await c.settled();
    expect(await monitor(id)).toMatchObject({ lastStatus: null, lastCheckedAt: null });
    expect(await checks(id)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("sends custom headers, also those saved in the old form", async () => {
    await create("/new", { headers: { "x-key": "new" } });
    await t.sql`INSERT INTO uptime_monitors (organization_id, name, url, headers) VALUES (${orgId}, 'old', ${`${origin}/old`}, to_jsonb(${JSON.stringify({ "x-key": "old" })}::text))`;
    await run();
    expect(Object.fromEntries(seen.map((req) => [req.url, req.headers["x-key"]]))).toEqual({ "/new": "new", "/old": "old" });
  });

  it("only takes web addresses", async () => {
    for (const url of ["ftp://site.test/", "file:///etc/passwd", "javascript:alert(1)"]) {
      expect([url, (await owner.post(`${base()}/uptime-monitors`, { name: "x", url })).status]).toEqual([url, 400]);
    }
  });

  it("deletes checks after 30 days", async () => {
    const id = await create("/");
    await t.sql`INSERT INTO uptime_checks (monitor_id, status, checked_at) SELECT ${id}, 'up', now() - make_interval(days => d) FROM unnest(ARRAY[1, 29, 31, 40, 50]) d`;
    expect(await pruneUptimeChecks(t.sql, 2)).toEqual({ deleted: 3 });
    expect(await checks(id)).toHaveLength(2);
  });
});

describe("alerts", () => {
  const c = () => uptimeChecker(t.sql, (err) => { throw err; }, local);
  const check = async () => { await t.sql`UPDATE uptime_monitors SET next_check_at = now()`; const one = c(); await one.start(); await one.settled(); await evaluateAlerts(t.sql); };
  const open = async () => (await owner.get(`${base()}/alerts`)).body.items;
  const create = async (path: string, more: object = {}) => (await owner.post(`${base()}/uptime-monitors`, { name: "Shop", url: `${origin}${path}`, ...more })).body.id as string;
  beforeEach(async () => { await evaluateAlerts(t.sql); await t.sql`DELETE FROM alerts`; });

  it("raises one after two failures in a row, and clears it when the address is back", async () => {
    const id = await create("/broken?key=secret");
    await t.sql`UPDATE uptime_monitors SET expected_status = 404`;
    await check();
    expect(await open()).toEqual([]);
    await check(); await check();
    const [alert, ...more] = await open();
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ kind: "uptime_down", severity: "critical", targetType: "uptime_monitor", targetId: id, targetLabel: "Shop", platformWide: false });
    expect(alert.message).toBe("Shop is down. It answered with status 200 instead of 404.");

    const health = (await owner.get(`${base()}/overview/health`)).body;
    expect(health.alerts).toEqual({ active: 1, critical: 1 });
    expect(health.attention).toMatchObject([{ kind: "uptime", title: "Shop is down", reason: "It answered with status 200 instead of 404.", href: "/status" }]);
    expect((await owner.get(`${base()}/monitoring/overview`)).body.alerts).toMatchObject({ active: 1 });
    expect((await owner.post(`${base()}/alerts/${alert.id}/acknowledge`, {})).status).toBe(204);

    await owner.patch(`${base()}/uptime-monitors/${id}`, { expectedStatus: 200 });
    await check();
    expect(await open()).toEqual([]);
    expect((await owner.get(`${base()}/alerts?status=resolved`)).body.items).toHaveLength(1);
  });

  it("starts counting again after a check that worked", async () => {
    const id = await create("/", { expectedStatus: 404 });
    await check();
    await owner.patch(`${base()}/uptime-monitors/${id}`, { expectedStatus: 200 }); await check();
    await owner.patch(`${base()}/uptime-monitors/${id}`, { expectedStatus: 404 }); await check();
    expect(await open()).toEqual([]);
  });

  it("looks again soon after the first failure, and keeps to the interval after that", async () => {
    const wait = async () => (await t.sql<[{ s: number }]>`SELECT extract(epoch FROM next_check_at - now())::float8 AS s FROM uptime_monitors`)[0].s;
    await create("/broken", { intervalSeconds: 3600 });
    await check();
    expect(await wait()).toBeLessThanOrEqual(30);
    await check();
    expect(await wait()).toBeGreaterThan(3500);
  });

  it("clears when the monitor is paused or deleted", async () => {
    const paused = await create("/broken"), deleted = await create("/broken");
    await check(); await check();
    expect(await open()).toHaveLength(2);
    await owner.patch(`${base()}/uptime-monitors/${paused}`, { enabled: false });
    await owner.del(`${base()}/uptime-monitors/${deleted}`);
    await evaluateAlerts(t.sql);
    expect(await open()).toEqual([]);
  });

  it("goes to the organisation's destinations, and only its own members see it", async () => {
    const other = (await owner.post("/api/v1/organizations", { name: "Elsewhere" })).body.id;
    const hook = (org: string) => t.sql`INSERT INTO alert_webhooks (id, name, url_cipher, signing_cipher, key_version, organization_id, created_at)
      VALUES (${randomUUID()}, ${org}, ${Buffer.from("x")}, ${Buffer.from("x")}, 1, ${org}, now() - interval '1 minute')`;
    await hook(orgId); await hook(other);
    await create("/broken");
    await check(); await check();
    await alertNotificationDelivery(t.sql, Buffer.alloc(32))();
    const sent = await t.sql`SELECT w.name, d.event, d.payload->>'kind' AS kind FROM alert_deliveries d JOIN alert_webhooks w ON w.id = d.webhook_id`;
    expect(sent.map((row) => ({ ...row }))).toEqual([{ name: orgId, event: "alert.firing", kind: "uptime_down" }]);
    expect((await owner.get(`/api/v1/organizations/${other}/alerts`)).body.items).toEqual([]);
    const [alert] = await open();
    expect((await owner.post(`/api/v1/organizations/${other}/alerts/${alert.id}/resolve`, {})).status).toBe(404);
  });
});

describe("how the monitors are doing", () => {
  const add = (status: string | null, enabled = true) => t.sql`INSERT INTO uptime_monitors (organization_id, name, url, last_status, enabled) VALUES (${orgId}, 'x', 'https://example.com', ${status}, ${enabled})`;
  const state = async () => {
    const summary = (await owner.get(`${base()}/uptime-summary`)).body, { uptime } = (await owner.get(`${base()}/overview/health`)).body;
    expect(uptime).toEqual({ monitorsTotal: summary.totalMonitors, monitorsUp: summary.monitorsUp, monitorsPending: summary.monitorsPending, overallStatus: summary.overallStatus });
    return [summary.overallStatus, summary.monitorsUp, summary.monitorsDown, summary.monitorsPending];
  };

  it("doesn't count a monitor that wasn't checked as up", async () => {
    await add("down", false);
    expect(await state()).toEqual(["none", 0, 0, 0]);
    await add(null);
    expect(await state()).toEqual(["pending", 0, 0, 1]);
    await add("down");
    expect(await state()).toEqual(["outage", 0, 1, 1]);
    await add("up");
    expect(await state()).toEqual(["degraded", 1, 1, 1]);
    await t.sql`DELETE FROM uptime_monitors WHERE last_status = 'down'`;
    expect(await state()).toEqual(["operational", 1, 0, 1]);
  });

  it("shows changes to monitors and incidents in the organisation's activity", async () => {
    const id = (await owner.post(`${base()}/uptime-monitors`, { name: "Site", url: "https://example.com" })).body.id;
    await owner.patch(`${base()}/uptime-monitors/${id}`, { name: "Site 2" });
    await owner.del(`${base()}/uptime-monitors/${id}`);
    const incident = (await owner.post(`${base()}/incidents`, { title: "Slow" })).body.id;
    await owner.patch(`${base()}/incidents/${incident}`, { status: "resolved" });
    await owner.del(`${base()}/incidents/${incident}`);
    const actions = (await owner.get(`${base()}/audit-events?limit=100`)).body.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["uptime_monitor.create", "uptime_monitor.update", "uptime_monitor.delete", "incident.create", "incident.update", "incident.delete"]));
  });
});
