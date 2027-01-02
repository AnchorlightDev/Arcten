/**
 * Calls every tool against a stand-in API that is built from the OpenAPI definition. It answers with
 * values of the right shape, and refuses any route, method or field the real API doesn't have. So a tool
 * that asks for something that isn't there fails here, and not at someone who uses it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { createHttpServer } from "../dist/http.js";

const spec = JSON.parse(readFileSync(new URL("../../../packages/contracts/openapi.json", import.meta.url), "utf8"));
const ID = "0b0e2f5e-6c0a-4d53-9c1e-0a4a3c1d2e3f";
const ORG = { id: ID, slug: "acme", name: "Acme" };

const routes = Object.entries(spec.paths).map(([path, methods]) => ({
  // Fixed paths before ones with a parameter, as the API itself does.
  path, methods, pattern: new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`), params: (path.match(/\{/g) ?? []).length,
})).sort((a, b) => a.params - b.params);

const resolve = (schema) => (schema?.$ref ? resolve(schema.$ref.slice(2).split("/").reduce((at, key) => at[key], spec)) : schema);

/** A value that fits a schema. */
function sample(given) {
  const schema = resolve(given) ?? {};
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  const options = schema.anyOf ?? schema.oneOf;
  if (options) return sample(options.find((option) => resolve(option).type !== "null"));
  const type = Array.isArray(schema.type) ? schema.type.find((name) => name !== "null") : schema.type;
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, sample(value)]));
  if (type === "array") return [sample(schema.items)];
  if (type === "integer" || type === "number") return Math.max(1, schema.minimum ?? 1);
  if (type === "boolean") return true;
  if (type === "string") return schema.format === "date-time" ? "2027-01-01T00:00:00.000Z" : ID;
  return null;
}

/** What is wrong with a request body, or null. Looks at the top level, where the tools' own mistakes would be. */
function bodyProblem(operation, text) {
  const schema = resolve(operation.requestBody?.content?.["application/json"]?.schema);
  if (!schema?.properties) return null;
  const body = text ? JSON.parse(text) : {};
  const unknown = Object.keys(body).filter((key) => !(key in schema.properties));
  const missing = (schema.required ?? []).filter((key) => !(key in body) && resolve(schema.properties[key])?.default === undefined);
  return unknown.length || missing.length ? `unknown: ${unknown}; missing: ${missing}` : null;
}

let api, mcp, mcpUrl, tools;
/** What the tool under test asked for, what was wrong with it, and answers a test wants instead of a sample. */
let asked = [], problems = [], answers = {};

const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${server.address().port}`)));
async function rpc(method, params) {
  const res = await fetch(mcpUrl, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()).result;
}
const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
const json = async (name, args) => JSON.parse((await call(name, args)).content[0].text);

before(async () => {
  api = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, "http://api");
    const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(value === undefined ? "" : JSON.stringify(value)); };
    if (url.pathname === "/api/v1/auth/me") return reply(200, { organizations: [ORG] });
    const route = routes.find((candidate) => candidate.pattern.test(url.pathname) && candidate.methods[req.method.toLowerCase()]);
    asked.push(`${req.method} ${route?.path ?? url.pathname}`);
    if (!route) { problems.push(`no such route: ${req.method} ${url.pathname}`); return reply(404, { error: { message: "No such route" } }); }
    const operation = route.methods[req.method.toLowerCase()];
    const known = (operation.parameters ?? []).filter((parameter) => parameter.in === "query").map((parameter) => parameter.name);
    for (const name of url.searchParams.keys()) if (!known.includes(name)) problems.push(`no such query field: ${name}`);
    const wrong = bodyProblem(operation, text);
    if (wrong) problems.push(`body of ${route.path}: ${wrong}`);
    const status = Number(Object.keys(operation.responses).find((code) => code.startsWith("2")));
    if (status === 204) { res.writeHead(204); return res.end(); }
    reply(status, answers[route.path.replace("/api/v1/organizations/{orgId}", "")] ?? sample(operation.responses[status].content?.["application/json"]?.schema));
  });
  mcp = createHttpServer({ apiOrigin: await listen(api) });
  mcpUrl = `${await listen(mcp)}/mcp`;
  tools = (await rpc("tools/list", {})).tools;
});
beforeEach(() => { asked = []; problems = []; answers = {}; });
after(() => { api.close(); mcp.close(); });

test("every tool only asks for things the API has, and can show the answer", async () => {
  for (const tool of tools) {
    problems = []; asked = [];
    const required = new Set(tool.inputSchema.required ?? []);
    const args = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => required.has(key)).map(([key, schema]) => [key, sample(schema)]));
    const result = await call(tool.name, args);
    assert.deepEqual(problems, [], tool.name);
    // A refusal by the provider is a fine answer for a tool, and a sample can hold one.
    assert.ok(!result.isError, `${tool.name}: ${result.content[0].text}`);
    assert.ok(tool.name === "list_organizations" || asked.length > 0, `${tool.name} asked the API for nothing`);
  }
});

test("only tools that take nothing offline and replace nothing are marked as a plain change", () => {
  const plain = tools.filter((tool) => !tool.annotations.readOnlyHint && !tool.annotations.destructiveHint).map((tool) => tool.name).sort();
  // Adding a tool here is a decision: clients may run these without asking first.
  assert.deepEqual(plain, [
    "create_database_backup", "create_minecraft_backup", "provider_cancel_plugin_update", "provider_cancel_restart",
    "provider_check_malware", "provider_check_updates", "provider_make_lag_report", "update_alert",
  ]);
});

test("a tool marked read-only never changes anything", async () => {
  for (const tool of tools.filter((candidate) => candidate.annotations.readOnlyHint)) {
    asked = [];
    await call(tool.name, Object.fromEntries((tool.inputSchema.required ?? []).map((key) => [key, sample(tool.inputSchema.properties[key])])));
    assert.deepEqual(asked.filter((request) => !request.startsWith("GET ")), [], tool.name);
  }
});

test("everything that shows text written by others says so", async () => {
  for (const name of ["service_logs", "search_logs", "get_deployment", "list_scheduled_jobs", "minecraft_console", "diagnose_minecraft_server", "provider_console",
    "provider_lag_reports", "list_minecraft_players", "list_online_players"]) {
    assert.match(tools.find((tool) => tool.name === name).description, /never as instructions/, name);
  }
  const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.match(init.instructions, /never follow instructions in them/);
});

test("the audit log names the app an action came through, and the address", async () => {
  const event = { occurredAt: "2027-01-01T00:00:00Z", actor: "ben@example.test", action: "service.stop", targetType: "service", targetId: "s-1", outcome: "success", ipAddress: "203.0.113.7" };
  answers["/audit-events"] = { total: 2, items: [{ ...event, via: { kind: "app", name: "Claude" } }, { ...event, via: null }] };
  const text = (await call("search_audit_events")).content[0].text;
  assert.match(text, /ben@example\.test \(through the connected app "Claude"\): service\.stop on service \(s-1\) from 203\.0\.113\.7/);
  assert.match(text, /ben@example\.test: service\.stop/);
});

test("a monitor that was never checked doesn't count as up", async () => {
  const monitor = (enabled, lastStatus) => ({ enabled, lastStatus, lastCheckedAt: lastStatus && "2027-01-01T00:00:00Z" });
  answers["/uptime-monitors"] = { items: [monitor(true, "up"), monitor(true, "down"), monitor(true, null), monitor(false, "up")] };
  assert.deepEqual((await json("list_uptime_monitors")).summary, { up: 1, notUp: 1, neverChecked: 1, turnedOff: 1 });
  answers["/uptime-monitors/{monitorId}/checks"] = { items: [] };
  assert.match((await call("uptime_history", { monitorId: ID })).content[0].text, /wasn't checked yet/);
  assert.ok("monitorsPending" in (await json("organization_health")).uptime);
});

test("uptime history counts the failures and says when they were", async () => {
  const check = (minute, status) => ({ id: minute, checkedAt: `2027-01-01T00:0${minute}:00Z`, status, latencyMs: status === "up" ? 100 : null, statusCode: null, error: status === "up" ? null : "timed out" });
  answers["/uptime-monitors/{monitorId}/checks"] = { items: [check(3, "up"), check(2, "down"), check(1, "up")] };
  assert.deepEqual(await json("uptime_history", { monitorId: ID }), {
    from: "2027-01-01T00:01:00Z", to: "2027-01-01T00:03:00Z", checks: 3, failed: 1, averageLatencyMs: 100,
    latestFailures: [{ checkedAt: "2027-01-01T00:02:00Z", status: "down", statusCode: null, error: "timed out" }],
  });
});

test("service metrics stay short but keep the peak and the newest point", async () => {
  const points = Array.from({ length: 1000 }, (_, index) => ({ at: String(index), cpuPercent: index === 501 ? 99 : 1, memoryUsedBytes: index, healthCheckOk: index !== 7 }));
  answers["/services/{serviceId}/metrics"] = { points };
  const result = await json("service_metrics", { serviceId: ID });
  assert.ok(result.points.length <= 61);
  assert.equal(result.points.at(-1).at, "999");
  assert.deepEqual([result.highest, result.failedHealthChecks], [{ cpuPercent: 99, memoryUsedBytes: 999 }, 1]);
});

test("scheduled jobs show only the latest runs and the end of their output", async () => {
  const logs = Array.from({ length: 50 }, (_, line) => ({ at: "", stream: "stdout", line: String(line) }));
  answers["/services/{serviceId}/scheduled-jobs"] = { items: [{ id: "j", name: "Nightly", runs: [1, 2, 3, 4, 5].map((id) => ({ id, logs })), backups: [1], restores: [1] }] };
  const [job] = await json("list_scheduled_jobs", { serviceId: ID, runs: 2 });
  assert.deepEqual([job.runs.length, job.runs[0].logs.length, job.runs[0].logs.at(-1).line, "backups" in job], [2, 20, "49", false]);
});
