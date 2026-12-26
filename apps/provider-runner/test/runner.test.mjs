import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { ProviderRunnerClient } from "@arcten/core/provider-runner";
import { createServer } from "node:net";
import { safeText } from "../dist/errors.js";
import { normalizeServer } from "../dist/normalize.js";
import { isPublicIp, pingJava } from "../dist/ping.js";
import { createRunnerServer } from "../dist/server.js";
import { Shockbyte } from "../dist/shockbyte.js";

const FAKE = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const SERVER = "11111111-2222-4333-8444-555555555555";

let root, socket, shockbyte, server, client, cliEntry, logs, pings, pong;
const flag = (name, content = "") => writeFile(path.join(root, name), content);
const calls = async () => (await readFile(path.join(root, "calls.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
const code = (c) => (e) => e.code === c;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "runner-"));
  socket = path.join(root, "runner.sock");
  cliEntry = FAKE;
  logs = [];
  pings = [];
  pong = { online: 11, max: 500 };
  process.env.ARCTEN_MASTER_KEY = "must-not-reach-the-cli";
  shockbyte = new Shockbyte({ loginsDir: path.join(root, "logins"), cliEntry: () => cliEntry, promptTimeoutMs: 1_500, ping: async (...to) => { pings.push(to); return pong; } });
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
    id: SERVER, name: "Lobby [31m", game: "Minecraft", software: "Paper", version: "1.21", edition: "java", status: "online",
    address: "203.0.113.10", port: 20879, region: "Melbourne", memoryMb: 1024, cpuCores: 3, playersOnline: 11, maxPlayers: 500,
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

test("updates a server's software with one of two fixed command lines", async () => {
  await signIn(A, "ann");
  await client.updateSoftware(A, SERVER, "build");
  await client.updateSoftware(A, SERVER, "version");
  const tail = ["--yes", "--server", SERVER, "--env", "shockbyte", "--json"];
  assert.deepEqual((await calls()).slice(-2).map((c) => c.args), [
    ["server", "config", "set", "--build", "latest", ...tail], ["server", "config", "set", "--version", "latest", ...tail],
  ]);
  const before = (await calls()).length;
  for (const to of ["", "1.21.4", "latest", "--type", "build --type Forge"]) await assert.rejects(client.updateSoftware(A, SERVER, to), code("bad_request"), to);
  assert.equal((await calls()).length, before);
  await flag("config-fails");
  await assert.rejects(client.updateSoftware(A, SERVER, "build"), (e) => e.code === "provider_error" && /Unknown build/.test(e.message));
  await assert.rejects(client.updateSoftware(B, SERVER, "build"), code("not_signed_in"));
});

test("says which build Shockbyte would install, without changing anything", async () => {
  await signIn(A, "ann");
  assert.equal(await client.newestOfferedBuild(A, SERVER), 273);
  assert.ok(!(await calls()).at(-1).args.includes("--yes"));
  await flag("one-build");
  assert.equal(await client.newestOfferedBuild(A, SERVER), 45);
  // Not newest first: the list may be cut short, so the newest isn't certain.
  await flag("odd-builds");
  assert.equal(await client.newestOfferedBuild(A, SERVER), null);
  await assert.rejects(client.newestOfferedBuild(B, SERVER), code("not_signed_in"));
});

test("reads the console: in order, cleaned up, and only the lines asked for", async () => {
  await signIn(A, "ann");
  const lines = await client.consoleHistory(A, SERVER);
  assert.deepEqual(lines, [
    { id: 1, at: "2026-12-25T12:00:01.000Z", stream: "stdout", text: '[12:00:01 INFO]: Done (3.2s)! For help, type "help"' },
    { id: 2, at: null, stream: "stderr", text: "[12:00:02 WARN]: Can't keep up!" },
    { id: 3, at: "2026-12-25T12:00:03.000Z", stream: "stdout", text: "[12:00:03 INFO]: Steve joined the game" },
  ]);
  assert.deepEqual((await calls()).at(-1).args, ["console", "history", "--server", SERVER, "--env", "shockbyte", "--json"]);
  assert.deepEqual((await client.consoleHistory(A, SERVER, 2)).map((l) => l.id), [3]);
  assert.deepEqual(await client.consoleHistory(A, SERVER, 3), []);
  await flag("console-broken");
  await assert.rejects(client.consoleHistory(A, SERVER), code("provider_error"));
});

test("sends a console command as one argument, and refuses ones the CLI would misread", async () => {
  await signIn(A, "ann");
  await client.consoleSend(A, SERVER, "  say hello --server other & rm -rf / ");
  assert.deepEqual((await calls()).at(-1).args, ["console", "send", "say hello --server other & rm -rf /", "--server", SERVER, "--env", "shockbyte", "--json"]);
  const before = (await calls()).length;
  for (const bad of ["", "   ", "--help", "-s other", "say hi\nstop", "x".repeat(501)]) {
    await assert.rejects(client.consoleSend(A, SERVER, bad), code("bad_request"), JSON.stringify(bad));
  }
  assert.equal((await calls()).length, before);
  await assert.rejects(client.consoleSend(B, SERVER, "list"), code("not_signed_in"));
});

/** Put files on the pretend game server's disk. */
async function remoteFiles(files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, "remote", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}
const transfers = () => readdir(path.join(root, "transfers"));
const tail = () => ["--server", SERVER, "--env", "shockbyte", "--json"];

test("lists a folder: folders first, by name, leaving out names it couldn't use", async () => {
  await signIn(A, "ann");
  await remoteFiles({ "server.properties": "motd=Hi\n", "plugins/Zeta.jar": "zz", "plugins/alpha.jar": "a", "world/level.dat": "x", "Banned.json": "[]" });
  assert.deepEqual(await client.listFiles(A, SERVER, "/"), [
    { name: "plugins", isDirectory: true, size: null, modifiedAt: "2026-12-25T00:00:00.000Z" },
    { name: "world", isDirectory: true, size: null, modifiedAt: "2026-12-25T00:00:00.000Z" },
    { name: "Banned.json", isDirectory: false, size: 2, modifiedAt: "2026-12-25T00:00:00.000Z" },
    { name: "server.properties", isDirectory: false, size: 8, modifiedAt: "2026-12-25T00:00:00.000Z" },
  ]);
  assert.deepEqual((await calls()).at(-1).args, ["file", "ls", "/", ...tail()]);
  await flag("odd-entries");
  // A trailing slash is tidied away. Names with a slash, "..", or a control character are left out.
  assert.deepEqual((await client.listFiles(A, SERVER, "/plugins/")).map((e) => e.name), ["alpha.jar", "Zeta.jar"]);
  assert.deepEqual((await calls()).at(-1).args, ["file", "ls", "/plugins", ...tail()]);
  await assert.rejects(client.listFiles(A, SERVER, "/nowhere"), (e) => e.code === "not_found" && !e.message.includes("path_not_found"));
  await assert.rejects(client.listFiles(B, SERVER, "/"), code("not_signed_in"));
});

test("uploads and downloads a file byte for byte, and cleans up its own copies", async () => {
  await signIn(A, "ann");
  const jar = randomBytes(300_000);
  assert.deepEqual(await client.uploadFile(A, SERVER, "/plugins/New plugin.jar", jar, jar.length), { ok: true, bytes: jar.length });
  assert.deepEqual(await readFile(path.join(root, "remote/plugins/New plugin.jar")), jar);
  const upload = (await calls()).at(-1).args;
  assert.deepEqual([...upload.slice(0, 2), ...upload.slice(3)], ["file", "upload", "/plugins", "--as=New plugin.jar", "--yes", ...tail()]);
  assert.ok(upload[2].startsWith(path.join(root, "transfers")));

  // A stream works as well as a buffer, and an upload replaces a file of the same name.
  await client.uploadFile(A, SERVER, "/plugins/New plugin.jar", Readable.from([Buffer.from("small")]), 5);
  assert.equal(await readFile(path.join(root, "remote/plugins/New plugin.jar"), "utf8"), "small");
  await client.uploadFile(A, SERVER, "/empty.txt", Buffer.alloc(0), 0);
  assert.equal((await stat(path.join(root, "remote/empty.txt"))).size, 0);

  await remoteFiles({ "world/level.dat": jar });
  const got = await client.downloadFile(A, SERVER, "/world/level.dat");
  assert.equal(got.size, jar.length);
  assert.deepEqual(await buffer(got.stream), jar);
  const read = (await calls()).at(-1).args;
  assert.deepEqual([...read.slice(0, 4), ...read.slice(5)], ["file", "read", "/world/level.dat", "--output", "--yes", ...tail()]);

  // Only the start of a file can be asked for, to read the top of a long log.
  await remoteFiles({ "logs/latest.log": "Booting up Velocity\n".repeat(1000), "empty.log": "" });
  const top = await client.downloadFile(A, SERVER, "/logs/latest.log", 1024 * 1024, 40);
  assert.equal(top.size, 40);
  assert.equal((await buffer(top.stream)).toString(), "Booting up Velocity\nBooting up Velocity\n");
  assert.equal((await client.downloadFile(A, SERVER, "/logs/latest.log", 1024 * 1024, 10_000_000).then((r) => buffer(r.stream))).length, 20_000);
  assert.equal((await client.downloadFile(A, SERVER, "/empty.log", 1024, 40).then((r) => buffer(r.stream))).length, 0);
  await assert.rejects(client.downloadFile(A, SERVER, "/logs/latest.log", 1000, 40), code("too_large"));

  await assert.rejects(client.downloadFile(A, SERVER, "/missing.txt"), code("not_found"));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(await transfers(), []);
});

test("refuses files that are too big, and stops a download as soon as it grows past the limit", async () => {
  await signIn(A, "ann");
  await remoteFiles({ "big.log": Buffer.alloc(5000) });
  await assert.rejects(client.downloadFile(A, SERVER, "/big.log", 4999), code("too_large"));
  assert.equal((await client.downloadFile(A, SERVER, "/big.log", 5000).then((r) => buffer(r.stream))).length, 5000);
  // The pretend CLI would take ten seconds to finish this one.
  const started = Date.now();
  await assert.rejects(client.downloadFile(A, SERVER, "/growing.bin", 3 * 1024 * 1024), code("too_large"));
  assert.ok(Date.now() - started < 5000);
  // An upload that says it is too big is refused before any of it is read.
  const before = (await calls()).length;
  const status = await new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method: "PUT", path: `/shockbyte/${A}/servers/${SERVER}/files/content?path=/a.bin`, headers: { "content-length": 300 * 1024 * 1024 } },
      (r) => { r.resume(); resolve(r.statusCode); req.destroy(); });
    req.on("error", reject);
    req.write(Buffer.alloc(1024));
  });
  assert.equal(status, 413);
  assert.equal((await calls()).length, before);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(await transfers(), []);
});

test("deletes its copy of a file when whoever asked for it has gone by the time it arrives", async () => {
  await signIn(A, "ann");
  await remoteFiles({ "slow.bin": Buffer.alloc(5000) });
  const req = request({ socketPath: socket, method: "GET", path: `/shockbyte/${A}/servers/${SERVER}/files/content?path=/slow.bin` });
  req.on("error", () => undefined);
  req.end();
  for (let i = 0; i < 100 && !(await transfers()).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await transfers()).length, 1);
  req.destroy();
  const arrived = () => logs.some((l) => l.action === "files.download");
  for (let i = 0; i < 200 && !arrived(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(arrived());
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await transfers(), []);
});

test("gives a slow upload as long to arrive as the caller waits for it", () => {
  // Node ends a request that takes over five minutes to arrive unless told otherwise. Waiting that long here isn't practical.
  assert.ok(server.requestTimeout === 0 || server.requestTimeout >= 15 * 60_000, `requests are cut off after ${server.requestTimeout} ms`);
});

test("makes folders, moves and deletes, but never the server's root", async () => {
  await signIn(A, "ann");
  await remoteFiles({ "server.properties": "motd=Hi\n" });
  await client.makeDirectory(A, SERVER, "/old configs");
  await client.moveFile(A, SERVER, "/server.properties", "/old configs/server.properties");
  assert.equal(await readFile(path.join(root, "remote/old configs/server.properties"), "utf8"), "motd=Hi\n");
  await client.deleteFile(A, SERVER, "/old configs");
  assert.deepEqual(await readdir(path.join(root, "remote")), []);
  assert.deepEqual((await calls()).slice(-3).map((c) => c.args), [
    ["file", "mkdir", "/old configs", ...tail()],
    ["file", "mv", "/server.properties", "/old configs/server.properties", ...tail()],
    ["file", "rm", "/old configs", "--yes", ...tail()],
  ]);
  const before = (await calls()).length;
  for (const root of ["/", "//"]) {
    await assert.rejects(client.deleteFile(A, SERVER, root), code("bad_request"));
    await assert.rejects(client.moveFile(A, SERVER, root, "/x"), code("bad_request"));
    await assert.rejects(client.moveFile(A, SERVER, "/x", root), code("bad_request"));
    await assert.rejects(client.uploadFile(A, SERVER, root, Buffer.from("x"), 1), code("bad_request"));
  }
  assert.equal((await calls()).length, before);
});

test("refuses paths that aren't plain paths on the server, without running the CLI", async () => {
  await signIn(A, "ann");
  const before = (await calls()).length;
  for (const bad of ["", "plugins", "--help", "/a/../b", "/..", "/a/./b", "/a//b", "/a\\b", "/a\nb", "/a\u0000", `/${"x".repeat(1024)}`]) {
    await assert.rejects(client.listFiles(A, SERVER, bad), code("bad_request"), JSON.stringify(bad));
    await assert.rejects(client.deleteFile(A, SERVER, bad), code("bad_request"), JSON.stringify(bad));
    await assert.rejects(client.downloadFile(A, SERVER, bad), code("bad_request"), JSON.stringify(bad));
    await assert.rejects(client.uploadFile(A, SERVER, bad, Buffer.from("x"), 1), code("bad_request"), JSON.stringify(bad));
    await assert.rejects(client.moveFile(A, SERVER, "/ok", bad), code("bad_request"), JSON.stringify(bad));
  }
  await assert.rejects(client.uploadFile(A, SERVER, "/plugins/-rf.jar", Buffer.from("x"), 1), code("bad_request"));
  const raw = (method, p) => new Promise((resolve, reject) => {
    request({ socketPath: socket, method, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject).end();
  });
  const files = `/shockbyte/${A}/servers/${SERVER}/files`;
  for (const [m, p] of [
    ["GET", files], ["GET", `${files}/content`], ["POST", `${files}/mkdir`], ["POST", `${files}/move?path=/a`], ["PUT", `${files}/content`],
    ["POST", `${files}/chmod?path=/a`], ["GET", `${files}/content/x?path=/a`], ["PUT", `${files}?path=/a`], ["GET", `${files}/content?path=/a&max=lots`],
    ["PUT", `/shockbyte/${A}/servers/not-an-id/files/content?path=/a`], ["PUT", "/health"],
  ]) assert.equal(await raw(m, p), 400, `${m} ${p}`);
  assert.equal((await calls()).length, before);
  assert.deepEqual(await transfers(), []);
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
    ["DELETE", "/shockbyte"], ["GET", "//"], ["GET", `/shockbyte/${A}/servers/${SERVER}/console?after=1;x`],
    ["DELETE", `/shockbyte/${A}/servers/${SERVER}/console`], ["POST", `/shockbyte/${A}/servers/${SERVER}/console/x`],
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

test("reports status and players, and only asks servers that are online", async () => {
  await signIn(A, "ann");
  const one = async () => { const [s] = await client.listServers(A); return [s.status, s.playersOnline, s.maxPlayers]; };
  assert.deepEqual(await one(), ["online", 11, 500]);
  assert.deepEqual(pings, [["203.0.113.10", 20879]]);
  pong = null; // no answer: Shockbyte's own count
  assert.deepEqual(await one(), ["online", 0, 50]);
  pings = [];
  for (const [theirs, ours] of [["OFFLINE", "offline"], ["INITIALIZING", "starting"], ["STARTING", "starting"], ["STOPPING", "stopping"],
    ["RESTARTING_STOPPING", "restarting"], ["RESTARTING_STARTING", "restarting"], ["SOMETHING_NEW", "unknown"]]) {
    await flag("status", theirs);
    assert.deepEqual(await one(), [ours, null, 50]);
  }
  assert.deepEqual(pings, []);
});

test("understands suspended, hibernating and incomplete servers", () => {
  const pick = (raw) => { const s = normalizeServer(raw); return [s.status, s.port, s.playersOnline]; };
  const up = { serverStatus: "ONLINE", playerCount: 3, port: "20879" };
  assert.deepEqual(pick(up), ["online", 20879, 3]);
  assert.deepEqual(pick({ ...up, isHibernating: true }), ["offline", 20879, null]);
  assert.deepEqual(pick({ ...up, suspended: true }), ["maintenance", 20879, null]);
  assert.deepEqual(pick({ port: null, dedicatedPort: "25565" }), ["unknown", 25565, null]);
  for (const port of [null, "", "none", "0", "70000", "1.5"]) assert.equal(normalizeServer({ port, dedicatedPort: "none" }).port, null);
  for (const raw of [null, "text", [], {}]) assert.equal(normalizeServer(raw).name, "Unnamed server");
});

test("reads a player count from a server, and gives up on bad answers", async () => {
  const answer = async (chunks) => {
    const s = createServer((c) => { c.on("error", () => {}); c.once("data", () => chunks.forEach((b, i) => setTimeout(() => c.write(b), i * 20))); });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    try { return await pingJava("127.0.0.1", s.address().port, 400); } finally { s.close(); }
  };
  const varint = (n) => { const o = []; do { o.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return Buffer.from(o); };
  const reply = (json) => { const t = Buffer.from(json); const b = Buffer.concat([varint(0), varint(t.length), t]); return Buffer.concat([varint(b.length), b]); };
  const good = reply(JSON.stringify({ description: "\u00e9".repeat(300), players: { online: 11, max: 500 } }));
  assert.deepEqual(await answer([good]), { online: 11, max: 500 });
  assert.deepEqual(await answer([good.subarray(0, 1), good.subarray(1, 200), good.subarray(200)]), { online: 11, max: 500 });
  for (const bad of [[], [Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n")], [reply("{}")], [reply("nope")], [reply('{"players":{"online":"9","max":1}}')], [Buffer.alloc(9, 255)]]) {
    assert.equal(await answer(bad), null);
  }
  assert.equal(await pingJava("127.0.0.1", 1, 400), null);
  assert.ok(isPublicIp("8.8.8.8"));
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "localhost"]) assert.ok(!isPublicIp(ip), ip);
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
