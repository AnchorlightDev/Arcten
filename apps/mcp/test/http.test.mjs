import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createHttpServer } from "../dist/http.js";

const TOKEN = "test-token";
const ORG = { id: "org-1", slug: "acme", name: "Acme" };

/** Every request the fake API received, so tests can check what the MCP server sent. */
const seen = [];
let api, mcp, mcpUrl;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

before(async () => {
  // A stand-in for the Arcten API that knows one token and a few routes.
  api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: { message: "Invalid token" } });
    if (req.url === "/api/v1/auth/me") return reply(200, { organizations: [ORG] });
    if (req.url === "/api/v1/organizations/org-1/minecraft/servers") {
      return reply(200, { items: [{ id: "mc-1", name: "Survival", status: "running", properties: { motd: "hi" }, jvmExtraArgs: "" }] });
    }
    if (req.url === "/api/v1/organizations/org-1/minecraft/servers/mc-1/console" && req.method === "POST") return reply(202, { sent: true });
    if (req.url === "/api/v1/organizations/org-1/minecraft/servers/missing") return reply(404, { error: { message: "Minecraft server not found" } });
    const provider = req.url.replace("/api/v1/organizations/org-1/providers", "");
    if (provider === "/servers/s-1/software" || provider === "/servers/s-1/restart" && req.method === "GET") return reply(200, { from: provider });
    if (provider === "/servers/s-1/details") return reply(502, { error: { message: "The provider is busy" } });
    if (provider === "/servers/s-1/console/history") return reply(200, { lines: ["a", "b", "c"].map((text, seq) => ({ seq, at: null, stream: "stdout", text })), nextSeq: 3 });
    if (provider === "/servers/s-1/console/send") return reply(200, { success: false, output: null, error: "The server is stopped" });
    if (provider === "/servers/s-1/lag-reports" && req.method === "POST") { res.writeHead(204); return res.end(); }
    if (provider === "/servers/s-1/restart/schedule" && req.method === "PUT") return reply(200, { schedule: { next: null } });
    if (provider === "/software/update") {
      const line = (bindingId) => (bindingId === "s-1" ? { bindingId, name: "Hub", started: true, to: "Paper build 9", error: null } : { bindingId, name: null, started: false, to: null, error: "External server not found" });
      return reply(200, { results: JSON.parse(body).bindingIds.map(line) });
    }
    reply(404, { error: { message: "Not found" } });
  });
  const apiOrigin = await listen(api);
  mcp = createHttpServer({ apiOrigin });
  mcpUrl = `${await listen(mcp)}/mcp`;
});

after(() => { api.close(); mcp.close(); });

let nextId = 1;
function rpc(method, params, { token = TOKEN, headers = {} } = {}) {
  return fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
}
const initialize = (options) => rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } }, options);
const callTool = async (name, args) => (await (await rpc("tools/call", { name, arguments: args })).json()).result;

test("refuses a request with no token", async () => {
  const res = await initialize({ token: null });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate"), /^Bearer/);
});

test("refuses a wrong token when the client connects", async () => {
  const res = await initialize({ token: "wrong" });
  assert.equal(res.status, 401);
  assert.match((await res.json()).error.message, /not valid/);
});

test("answers an expired token on a tool call with 401, so an OAuth client refreshes it", async () => {
  const res = await rpc("tools/call", { name: "list_minecraft_servers", arguments: {} }, { token: "expired" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate"), /error="invalid_token"/);
});

test("points OAuth clients at the panel to sign in", async () => {
  const base = mcpUrl.replace("/mcp", "");
  const res = await initialize({ token: null, headers: { "x-forwarded-host": "arcten.example.com", "x-forwarded-proto": "https" } });
  assert.match(res.headers.get("www-authenticate"), /resource_metadata="https:\/\/arcten\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);

  const metadata = await (await fetch(`${base}/.well-known/oauth-protected-resource`, { headers: { "x-forwarded-host": "arcten.example.com", "x-forwarded-proto": "https" } })).json();
  assert.deepEqual(metadata.authorization_servers, ["https://arcten.example.com"]);
  assert.equal(metadata.resource, "https://arcten.example.com/mcp");

  // A configured public address wins over what the request claims.
  const fixed = createHttpServer({ apiOrigin: "http://127.0.0.1:9", publicUrl: "https://panel.example" });
  const fixedBase = await listen(fixed);
  const fixedMetadata = await (await fetch(`${fixedBase}/.well-known/oauth-protected-resource`, { headers: { "x-forwarded-host": "evil.example" } })).json();
  assert.equal(fixedMetadata.resource, "https://panel.example/mcp");
  fixed.close();
});

test("connects with a valid token and lists the tools", async () => {
  const init = await initialize();
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.serverInfo.name, "arcten");

  const { result } = await (await rpc("tools/list", {})).json();
  const byName = Object.fromEntries(result.tools.map((tool) => [tool.name, tool]));
  for (const name of ["list_services", "list_minecraft_servers", "list_provider_servers", "list_backups", "list_deployments"]) {
    assert.ok(byName[name], `missing tool ${name}`);
  }
  assert.equal(byName.list_minecraft_servers.annotations.readOnlyHint, true);
  assert.equal(byName.minecraft_kill_server.annotations.destructiveHint, true);
  assert.equal(byName.minecraft_server_action.annotations.readOnlyHint, false);
});

test("a tool calls the API with the caller's token and address", async () => {
  seen.length = 0;
  const res = await rpc("tools/call", { name: "list_minecraft_servers", arguments: {} }, { headers: { "x-forwarded-for": "203.0.113.7" } });
  const { result } = await res.json();
  const servers = JSON.parse(result.content[0].text);
  assert.deepEqual(servers, [{ id: "mc-1", name: "Survival", status: "running" }]);
  const call = seen.find((request) => request.url.endsWith("/minecraft/servers"));
  assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(call.headers["x-forwarded-for"], /^203\.0\.113\.7, /);
});

test("lists the organisations a connection can use", async () => {
  assert.deepEqual(JSON.parse((await callTool("list_organizations", {})).content[0].text), [ORG]);
});

test("a write tool sends its body", async () => {
  seen.length = 0;
  const result = await callTool("minecraft_send_command", { serverId: "mc-1", command: "say hi" });
  assert.match(result.content[0].text, /Command sent/);
  assert.deepEqual(JSON.parse(seen.at(-1).body), { command: "say hi" });
});

test("an API error comes back as a tool error, not a crash", async () => {
  const result = await callTool("get_minecraft_server", { serverId: "missing" });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Minecraft server not found");
});

test("shows an external server even when the provider can't be asked", async () => {
  const shown = JSON.parse((await callTool("get_provider_server", { bindingId: "s-1" })).content[0].text);
  assert.deepEqual(shown, { live: { error: "The provider is busy" }, software: { from: "/servers/s-1/software" }, restart: { from: "/servers/s-1/restart" } });
});

test("reads an external server's console and passes on a refused command", async () => {
  assert.equal((await callTool("provider_console", { bindingId: "s-1", limit: 2 })).content[0].text, "b\nc\n\nnextSeq: 3");
  const refused = await callTool("provider_send_command", { bindingId: "s-1", command: "list" });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, "The server is stopped"]);
});

test("updates several external servers and says what happened on each", async () => {
  seen.length = 0;
  const some = await callTool("provider_update_software", { bindingIds: ["s-1", "s-2"] });
  assert.equal(some.isError, undefined);
  assert.equal(some.content[0].text, "Hub: updating to Paper build 9\ns-2: not started. External server not found");
  assert.deepEqual(JSON.parse(seen.at(-1).body), { bindingIds: ["s-1", "s-2"], delayMinutes: 15 });
  assert.equal((await callTool("provider_update_software", { bindingIds: ["s-2"] })).isError, true);
});

test("handles answers without a body, and sends settings with PUT", async () => {
  assert.match((await callTool("provider_make_lag_report", { bindingId: "s-1" })).content[0].text, /Making a lag report/);
  assert.equal((await callTool("provider_daily_restart", { bindingId: "s-1", enabled: false })).content[0].text, "Daily restart is off.");
  assert.equal(seen.at(-1).method, "PUT");
});

test("offers no way to open or change files", async () => {
  const { result } = await (await rpc("tools/list", {})).json();
  assert.deepEqual(result.tools.map((tool) => tool.name).filter((name) => /file/.test(name)), ["list_provider_files"]);
  for (const name of ["provider_send_command", "provider_update_plugins", "provider_update_software"]) assert.equal(result.tools.find((tool) => tool.name === name).annotations.destructiveHint, true);
});

test("only POST is allowed on /mcp, and other paths don't exist", async () => {
  assert.equal((await fetch(mcpUrl, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  assert.equal((await fetch(mcpUrl.replace("/mcp", "/other"))).status, 404);
  const health = await fetch(mcpUrl.replace("/mcp", "/health"));
  assert.equal((await health.json()).status, "ok");
});

test("refuses a body that is too large", async () => {
  const res = await fetch(mcpUrl, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(1024 * 1024) } }),
  });
  assert.equal(res.status, 413);
});
