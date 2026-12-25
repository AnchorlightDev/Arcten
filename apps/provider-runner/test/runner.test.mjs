import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ProviderRunnerClient } from "@arcten/core/provider-runner";
import { safeText } from "../dist/errors.js";
import { createRunnerServer } from "../dist/server.js";
import { Shockbyte } from "../dist/shockbyte.js";

const FAKE = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const SERVER = "11111111-2222-4333-8444-555555555555";

let root, socket, shockbyte, server, client, cliEntry, logs;
const flag = (name, content = "") => writeFile(path.join(root, name), content);
const calls = async () => (await readFile(path.join(root, "calls.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
const code = (c) => (e) => e.code === c;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "runner-"));
  socket = path.join(root, "runner.sock");
  cliEntry = FAKE;
  logs = [];
  process.env.ARCTEN_MASTER_KEY = "must-not-reach-the-cli";
  shockbyte = new Shockbyte({ loginsDir: path.join(root, "logins"), cliEntry: () => cliEntry, promptTimeoutMs: 1_500 });
  await shockbyte.init();
  server = createRunnerServer(shockbyte, () => cliEntry !== null, (e) => logs.push(e));
  await new Promise((r) => server.listen(socket, r));
  client = new ProviderRunnerClient(socket);
});
afterEach(async () => {
  shockbyte.shutdown();
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
});

async function settled(id) {
  for (let i = 0; i < 200; i++) {
    const s = await client.loginState(id);
    if (s.state !== "pending") return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("sign-in never settled");
}
async function signIn(id, user) {
  await client.startLogin(id);
  await flag("approve", user);
  const s = await settled(id);
  await rm(path.join(root, "approve"));
  return s;
}

test("signs in with a link and code, then lists servers", async () => {
  const prompt = await client.startLogin(A);
  assert.equal(prompt.verificationUri, "https://auth.shockbyte.com/realms/shockbyte/device");
  assert.equal(prompt.userCode, "ABCD-EFGH");
  assert.equal((await client.loginState(A)).state, "pending");
  await flag("approve", "ann");
  assert.deepEqual(await settled(A), { state: "connected", account: "ann", error: null });
  assert.deepEqual(await client.account(A), { account: "ann" });

  const [s] = await client.listServers(A, { details: true });
  assert.deepEqual(s, {
    id: SERVER, name: "Lobby [31m", game: "Minecraft", software: "Paper", version: "1.21", edition: "java", status: "unknown",
    address: "192.0.2.10", port: null, region: "Melbourne", memoryMb: 1024, cpuCores: 3, maxPlayers: 50,
  });
  assert.ok(!JSON.stringify(await client.listServers(A)).includes("@example.com"));
});

test("keeps each connection's login in its own private folder", async () => {
  await signIn(A, "ann");
  await assert.rejects(client.account(B), code("not_signed_in"));
  await signIn(B, "bob");
  assert.equal((await client.account(A)).account, "ann");
  assert.equal((await client.account(B)).account, "bob");
  assert.deepEqual((await client.listConnections()).sort(), [A, B]);
  assert.equal((await stat(path.join(root, "logins", A))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(root, "logins"))).mode & 0o777, 0o700);
});

test("abandoning or replacing a sign-in leaves the existing login alone until the new one succeeds", async () => {
  await signIn(A, "ann");
  await client.startLogin(A);
  await client.startLogin(A);
  assert.equal((await client.account(A)).account, "ann");
  await flag("expire");
  assert.equal((await settled(A)).state, "expired");
  await rm(path.join(root, "expire"));
  assert.equal((await client.account(A)).account, "ann");
  await signIn(A, "ann2");
  assert.equal((await client.account(A)).account, "ann2");
  assert.deepEqual(await readdir(path.join(root, "logins")), [A]);
});

test("removing a connection signs out and deletes the login, even mid sign-in", async () => {
  await signIn(A, "ann");
  await client.startLogin(A);
  await client.removeConnection(A);
  assert.deepEqual(await readdir(path.join(root, "logins")), []);
  assert.ok((await calls()).some((c) => c.args[0] === "logout" && c.home === A));
  await client.removeConnection(B); // nothing saved: still fine
});

test("power actions use only the fixed command lines", async () => {
  await signIn(A, "ann");
  for (const action of ["start", "stop", "restart"]) await client.power(A, SERVER, action);
  const tail = ["--server", SERVER, "--env", "shockbyte", "--json"];
  assert.deepEqual((await calls()).slice(-3).map((c) => c.args), [
    ["server", "start", ...tail], ["server", "stop", "--yes", ...tail], ["server", "restart", "--yes", ...tail],
  ]);
  for (const c of await calls()) assert.deepEqual(c.env.filter((k) => !["HOME", "PATH", "NODE_NO_WARNINGS", "NO_COLOR"].includes(k)), []);
});

test("rejects anything that is not on the list, without running the CLI", async () => {
  await signIn(A, "ann");
  const before = (await calls()).length;
  const raw = (method, p) => new Promise((resolve, reject) => {
    request({ socketPath: socket, method, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject).end();
  });
  for (const [m, p] of [
    ["POST", `/shockbyte/${A}/servers/${SERVER}/delete`], ["POST", `/shockbyte/${A}/servers/--help/start`],
    ["GET", `/shockbyte/${A}/servers/${SERVER};id`], ["GET", "/shockbyte/..%2f..%2fetc/account"], ["GET", `/shockbyte/${A}/file`],
    ["DELETE", `/shockbyte/${A}/servers/${SERVER}`], ["GET", "/other"], ["POST", `/shockbyte/${A}/servers/${SERVER}/start/x`],
    ["DELETE", "/shockbyte"], ["GET", "//"],
  ]) assert.equal(await raw(m, p), 400, `${m} ${p}`);
  assert.equal((await calls()).length, before);
});

test("does not pass on a sign-in link to another site", async () => {
  await flag("evil-link");
  await assert.rejects(client.startLogin(A), code("timeout"));
});

test("falls back to the list when details fail, and strips tokens from errors", async () => {
  await signIn(A, "ann");
  await flag("show-fails");
  assert.equal((await client.listServers(A, { details: true }))[0].software, null);
  await assert.rejects(client.getServer(A, SERVER), (e) => e.code === "provider_error" && !e.message.includes("eyJ"));
  assert.equal(safeText("Device code expired"), "Device code expired");
});

test("says so when the CLI is not installed yet or the runner is down", async () => {
  cliEntry = null;
  await assert.rejects(client.startLogin(A), code("cli_unavailable"));
  await assert.rejects(new ProviderRunnerClient(path.join(root, "none.sock")).account(A), code("runner_unavailable"));
});

test("logs no codes, accounts or IDs", async () => {
  await signIn(A, "ann");
  await client.listServers(A);
  await client.getServer(A, B).catch(() => {});
  const text = JSON.stringify(logs);
  for (const secret of ["ABCD", "ann", A, B, SERVER, "Lobby"]) assert.ok(!text.includes(secret), secret);
});
