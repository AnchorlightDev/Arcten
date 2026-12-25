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
