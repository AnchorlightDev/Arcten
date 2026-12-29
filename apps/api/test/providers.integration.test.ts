import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { ProviderRunnerClient } from "@arcten/core/provider-runner";
import { clearSoftwareCache } from "@arcten/core/provider-software";
import { migrationWorker } from "../../worker/src/migration-worker.js";
import { providerRestartWorker } from "../../worker/src/provider-restarts.js";
import { providerSoftwareWorker } from "../../worker/src/provider-software.js";
import { providerSyncWorker } from "../../worker/src/provider-sync.js";
import { makeJar } from "./jar.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

// Windows has no Unix sockets in the file system: Node uses a named pipe there.
const SOCKET = process.platform === "win32" ? `\\\\.\\pipe\\arcten-runner-${process.pid}` : path.join(tmpdir(), `runner-${process.pid}.sock`);
const SERVER = "11111111-2222-4333-8444-555555555555";
const server = {
  id: SERVER, name: "Lobby", game: "Minecraft", software: "Paper", version: "1.21", edition: "java", status: "online",
  address: "192.0.2.10", port: 20879, region: "Melbourne", memoryMb: 1024, cpuCores: 3, playersOnline: 11, maxPlayers: 500,
};

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let base: string;
let projectId: string;
let connectionId: string;
let bindingId: string;
let runner: Server;
/** What the pretend runner answers, by "METHOD path" with IDs shortened, and what it was asked. */
let answers: Record<string, [number, unknown]>;
let asked: string[] = [];
/** The bytes of each file the pretend runner was sent, by the same key as `answers`. */
const uploads: Record<string, Buffer> = {};
/** When set, the pretend runner accepts every console command, not only those in `answers`. */
let anyConsoleCommand = false;
const error = (code: string, message = code): [number, unknown] => [code === "not_signed_in" ? 401 : 502, { error: { code, message } }];

beforeAll(async () => {
  runner = createServer(async (req, res) => {
    const key = `${req.method} ${req.url!.replace(connectionId ?? "-", ":c").replace(SERVER, ":s")}`;
    asked.push(key);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    await new Promise((r) => req.on("end", r));
    if (req.method === "PUT") uploads[key] = Buffer.concat(chunks);
    const fallback: [number, unknown] = anyConsoleCommand && key.startsWith("POST /shockbyte/:c/servers/:s/console?command=")
      ? [200, { ok: true }]
      : [400, { error: { code: "bad_request", message: `no answer for ${key}` } }];
    const [status, body] = answers[key] ?? fallback;
    // A buffer is a file being downloaded. Anything else is the runner's usual JSON.
    if (Buffer.isBuffer(body)) res.writeHead(status, { "content-length": body.length }).end(body);
    else res.writeHead(status).end(JSON.stringify(body));
  });
  await rm(SOCKET, { force: true });
  await new Promise<void>((r) => runner.listen(SOCKET, r));
  t = await setupTestApp({ providerRunnerSocket: SOCKET });
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  base = `/api/v1/organizations/${s.body.organizationId}`;
  projectId = (await owner.post(`${base}/projects`, { name: "Network" })).body.id;
  answers = {
    "POST /shockbyte/:c/login": [200, { verificationUri: "https://auth.shockbyte.com/realms/shockbyte/device", userCode: "ABCD-EFGH", expiresInSeconds: 600 }],
    "GET /shockbyte/:c/login": [200, { state: "pending", account: null, error: null }],
    "GET /shockbyte/:c/account": [200, { account: "ann" }],
    "GET /shockbyte/:c/servers?details=1": [200, { servers: [server] }],
    "GET /shockbyte/:c/servers": [200, { servers: [server] }],
    "GET /shockbyte/:c/servers/:s": [200, server],
    "POST /shockbyte/:c/servers/:s/restart": [200, { ok: true }],
    "DELETE /shockbyte/:c": [200, { ok: true }],
  };
});
afterAll(async () => {
  await t.close();
  await new Promise((r) => runner.close(r));
});

const status = async () => (await owner.get(`${base}/providers/connections`)).body.find((c: { id: string }) => c.id === connectionId)?.status;

describe("Shockbyte connections", () => {
  it("connects with a link and code, without storing or returning any credential", async () => {
    // A program path in the request must be ignored: it used to choose what Arcten ran.
    const created = await owner.post(`${base}/providers/connections`, { providerType: "shockbyte", label: "Main", cliPath: "/bin/sh" });
    expect(created.status).toBe(201);
    connectionId = created.body.id;
    const start = await owner.post(`${base}/providers/connections/${connectionId}/auth/device/start`);
    expect(start.body).toMatchObject({ userCode: "ABCD-EFGH", expiresIn: 600 });
    const poll = () => owner.post(`${base}/providers/connections/${connectionId}/auth/device/poll`);
    expect((await poll()).body.status).toBe("pending");
    answers["GET /shockbyte/:c/login"] = [200, { state: "connected", account: "ann", error: null }];
    expect((await poll()).body).toEqual({ status: "connected", error: null });
    expect(await status()).toBe("connected");
    const [row] = await t.sql`SELECT account_name, encrypted_auth FROM hosting_provider_connections WHERE id = ${connectionId}`;
    expect(row).toMatchObject({ account_name: "ann", encrypted_auth: null });
  });

  it("rejects a blank label instead of failing", async () => {
    expect((await owner.post(`${base}/providers/connections`, { providerType: "shockbyte", label: "   " })).status).toBe(400);
  });

  it("discovers servers, repeatedly, before they belong to a project", async () => {
    for (let i = 0; i < 2; i++) {
      const r = await owner.post(`${base}/providers/connections/${connectionId}/discover`);
      expect(r.status).toBe(200);
      expect(r.body).toHaveLength(1);
      expect(r.body[0].providerType).toBe("shockbyte");
      bindingId = r.body[0].id;
    }
    const list = await owner.get(`${base}/providers/servers?connectionId=${connectionId}`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ name: "Lobby", providerType: "shockbyte", gameType: "minecraft", software: "Paper", version: "1.21", edition: "java", location: "Melbourne", allocatedMemoryMb: 1024, address: "192.0.2.10", port: 20879, status: "online", playersOnline: 11, playersMax: 500 });
  });

  it("keeps what it knew about a server whose details can't be read this time", async () => {
    const known = (await owner.get(`${base}/providers/servers?connectionId=${connectionId}`)).body[0];
    // What the runner answers when only the list could be read.
    const bare = { ...server, game: null, software: null, version: null, edition: "unknown", region: null, memoryMb: null, cpuCores: null, status: "offline", playersOnline: null };
    answers["GET /shockbyte/:c/servers?details=1"] = [200, { servers: [bare] }];
    try {
      const kept = { software: "Paper", version: "1.21", edition: "java", location: "Melbourne", allocatedMemoryMb: 1024, gameType: "minecraft", status: "offline", playersOnline: null };
      expect((await owner.post(`${base}/providers/connections/${connectionId}/discover`)).body[0]).toMatchObject(kept);
      expect((await owner.get(`${base}/providers/servers?connectionId=${connectionId}`)).body[0]).toMatchObject({ id: known.id, ...kept });
    } finally {
      answers["GET /shockbyte/:c/servers?details=1"] = [200, { servers: [server] }];
      await owner.post(`${base}/providers/connections/${connectionId}/discover`);
    }
  });

  it("two people discovering a new server at once both succeed", async () => {
    await t.sql`DELETE FROM external_server_bindings WHERE connection_id = ${connectionId}`;
    // Hold back both inserts until both requests have checked whether the server is known.
    await t.sql`CREATE FUNCTION slow_binding() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END'`;
    await t.sql`CREATE TRIGGER slow_binding BEFORE INSERT ON external_server_bindings FOR EACH ROW EXECUTE FUNCTION slow_binding()`;
    try {
      const both = await Promise.all([1, 2].map(() => owner.post(`${base}/providers/connections/${connectionId}/discover`)));
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect(both[0]!.body[0].id).toBe(both[1]!.body[0].id);
      bindingId = both[0]!.body[0].id;
    } finally {
      await t.sql`DROP FUNCTION slow_binding CASCADE`;
    }
  });

  it("notices when a server's software changes", async () => {
    const run = providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET));
    const shown = async () => { const [s] = (await owner.get(`${base}/providers/servers`)).body; return [s.software, s.version, s.edition]; };
    answers["GET /shockbyte"] = [200, { connections: [] }];
    for (const [change, expected] of [
      [{ software: "Velocity", version: "4.3.1" }, ["Velocity", "4.3.1", "java"]],
      [{ software: null, version: null, edition: "unknown" }, ["Velocity", "4.3.1", "java"]], // not reported: keep what's known
      [{}, ["Paper", "1.21", "java"]],
    ] as const) {
      answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, ...change }] }];
      await t.sql`UPDATE hosting_provider_connections SET last_sync_at = NULL`;
      await run();
      expect(await shown()).toEqual(expected);
    }
  });

  it("says why there is no status while the provider service is down, until it is back", async () => {
    const problem = async () => (await owner.get(`${base}/providers/connections`)).body.find((c: { id: string }) => c.id === connectionId).lastSyncError;
    await t.sql`UPDATE hosting_provider_connections SET last_sync_at = NULL WHERE id = ${connectionId}`;
    expect(await providerSyncWorker(t.sql, new ProviderRunnerClient(`${SOCKET}-gone`))()).toEqual({ runnerUnavailable: 1 });
    expect(await problem()).toBe("Arcten's provider service isn't running.");
    answers["GET /shockbyte"] = [200, { connections: [] }];
    await providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET))();
    expect(await problem()).toBeNull();
  });

  it("finishes a sign-in that was approved after its page was closed", async () => {
    const run = providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET));
    const reset = () => t.sql`UPDATE hosting_provider_connections SET status = 'pending', account_name = NULL, last_sync_at = NULL WHERE id = ${connectionId}`;
    await reset();
    answers["GET /shockbyte"] = [200, { connections: [] }]; // nothing approved yet
    await run();
    expect(await status()).toBe("pending");
    answers["GET /shockbyte"] = [200, { connections: [connectionId] }];
    await run();
    expect(await status()).toBe("connected");
    // The page may still be open: its next check must record the account all the same.
    expect((await owner.post(`${base}/providers/connections/${connectionId}/auth/device/poll`)).body.status).toBe("connected");
    const [row] = await t.sql`SELECT account_name FROM hosting_provider_connections WHERE id = ${connectionId}`;
    expect(row!.account_name).toBe("ann");
    answers["GET /shockbyte"] = [200, { connections: [] }];
  });

  it("keeps updating healthy connections when others, or a clean-up, keep failing", async () => {
    const run = providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET));
    const [org] = await t.sql`SELECT organization_id AS id FROM hosting_provider_connections WHERE id = ${connectionId}`;
    // 25 connections that always fail and have never synced, so they look the most overdue.
    await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status, updated_at)
                SELECT ${org!.id}, 'shockbyte', 'broken', 'connected', now() - interval '1 day' FROM generate_series(1, 25)`;
    try {
      const orphan = crypto.randomUUID(); // removing its login fails: nothing answers its DELETE
      for (const saved of [[connectionId], [connectionId, orphan]]) {
        answers["GET /shockbyte"] = [200, { connections: saved }];
        await t.sql`UPDATE hosting_provider_connections SET last_sync_at = now() - interval '5 minutes' WHERE id = ${connectionId}`;
        asked = [];
        for (let i = 0; i < 2; i++) await run().catch(() => {});
        expect(asked).toContain("GET /shockbyte/:c/servers");
      }
    } finally {
      await t.sql`DELETE FROM hosting_provider_connections WHERE label = 'broken'`;
      answers["GET /shockbyte"] = [200, { connections: [] }];
    }
  });

  it("keeps status and players current, and stops trusting them once updates stop", async () => {
    const shown = async () => { const [s] = (await owner.get(`${base}/providers/servers`)).body; return [s.status, s.playersOnline, s.playersMax, s.location]; };
    const sync = async () => {
      await t.sql`UPDATE hosting_provider_connections SET last_sync_at = now() - interval '2 minutes' WHERE id = ${connectionId}`;
      return providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET))();
    };
    answers["GET /shockbyte"] = [200, { connections: [] }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, playersOnline: 4 }] }];
    await t.sql`DELETE FROM external_server_player_samples`; // earlier tests updated the servers too
    expect(await sync()).toMatchObject({ synced: 1, errors: 0 });
    await sync();
    expect(await shown()).toEqual(["online", 4, 500, "Melbourne"]);
    const [history] = await t.sql`SELECT count(*)::int AS n FROM provider_sync_history WHERE connection_id = ${connectionId}`;
    expect(history!.n).toBe(1);
    // Two updates a moment apart keep one player count, not two.
    expect(await t.sql`SELECT players_online FROM external_server_player_samples WHERE binding_id = ${bindingId}`).toEqual([{ players_online: 4 }]);
    // A stopped server has no players to count.
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, status: "offline", playersOnline: null }] }];
    await t.sql`UPDATE external_server_player_samples SET sampled_at = now() - interval '10 minutes'`;
    await sync();
    expect((await t.sql`SELECT 1 FROM external_server_player_samples`).length).toBe(1);
    await t.sql`UPDATE external_server_bindings SET last_seen_at = now() - interval '11 minutes' WHERE id = ${bindingId}`;
    expect(await shown()).toEqual(["unknown", null, 500, "Melbourne"]);
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [server] }];
    await sync();
  });

  it("sends power actions and reports a provider's refusal", async () => {
    const power = (action: string) => owner.post(`${base}/providers/servers/${bindingId}/power`, { action });
    expect((await power("restart")).body).toEqual({ success: true, error: null });
    expect((await owner.get(`${base}/providers/servers`)).body[0].status).toBe("restarting");
    answers["POST /shockbyte/:c/servers/:s/stop"] = error("provider_error", "Server is locked");
    expect((await power("stop")).body).toEqual({ success: false, error: "Server is locked" });
    expect((await power("delete")).status).toBe(400);
  });

  const changes = (server: string) => [["post", `${server}/backups`, { name: "a" }], ["post", `${server}/backups/1/restore`]] as const;
  const reads = (server: string) => ["backups", "backups/1/download"].map((p) => `${server}/${p}`);
  /** Everything that opens or changes a file. Each needs providers.manage, because files hold secrets. */
  const fileActions = (server: string) => [
    ["get", `${server}/files/read?path=/a`], ["get", `${server}/files/download?path=/a`],
    ["put", `${server}/files/write`, { path: "/a", content: "b" }], ["post", `${server}/files/upload?path=/a`],
    ["del", `${server}/files?path=/a`], ["post", `${server}/files/mkdir`, { path: "/a" }],
    ["post", `${server}/files/rename`, { oldPath: "/a", newPath: "/b" }],
  ] as const;

  it("settles plugin updates that wait for a restart when someone starts or restarts the server", async () => {
    const power = (action: string) => owner.post(`${base}/providers/servers/${bindingId}/power`, { action });
    const waiting = async () => {
      await t.sql`DELETE FROM external_plugin_updates WHERE binding_id = ${bindingId}`;
      await t.sql`INSERT INTO external_plugin_updates (binding_id, organization_id, items, status, restart, restart_at, installed_at)
                  SELECT id, organization_id, '[]', 'waiting', 'quiet', now() + interval '2 hours', now() FROM external_server_bindings WHERE id = ${bindingId}`;
    };
    const status = async () => (await t.sql`SELECT status FROM external_plugin_updates WHERE binding_id = ${bindingId}`)[0]!.status;
    await waiting();
    answers["POST /shockbyte/:c/servers/:s/stop"] = [200, { ok: true }];
    await power("stop");
    expect(await status()).toBe("waiting");
    answers["POST /shockbyte/:c/servers/:s/start"] = error("provider_error", "Server is locked");
    await power("start");
    expect(await status()).toBe("waiting");
    answers["POST /shockbyte/:c/servers/:s/start"] = [200, { ok: true }];
    await power("start");
    expect(await status()).toBe("done");
    // Starting a server that is already on doesn't load anything.
    await waiting();
    await t.sql`UPDATE external_server_bindings SET external_status = 'online' WHERE id = ${bindingId}`;
    await power("start");
    expect(await status()).toBe("waiting");
    await waiting();
    await power("restart");
    expect(await status()).toBe("done");
    await t.sql`DELETE FROM external_plugin_updates WHERE binding_id = ${bindingId}`;
    delete answers["POST /shockbyte/:c/servers/:s/start"];
    delete answers["POST /shockbyte/:c/servers/:s/stop"];
  });

  it("won't open a file in another encoding, since saving it would damage it", async () => {
    const key = "GET /shockbyte/:c/servers/:s/files/content?path=%2Fold.yml&max=2097152";
    const read = () => owner.get(`${base}/providers/servers/${bindingId}/files/read?path=/old.yml`);
    answers[key] = [200, Buffer.from("name: caf\u00e9", "latin1")];
    const refused = await read();
    expect(refused.status).toBe(415);
    answers[key] = [200, Buffer.from("name: caf\u00e9", "utf8")];
    expect((await read()).body).toEqual({ content: "name: caf\u00e9" });
    delete answers[key];
  });

  it("says plainly which features aren't available yet", async () => {
    const url = `${base}/providers/servers/${bindingId}`;
    const replies = [
      ...(await Promise.all(reads(url).map(async (u) => [u, await owner.get(u)] as const))),
      ...(await Promise.all(changes(url).map(async ([method, u, body]) => [u, await owner[method](u, body)] as const))),
    ];
    for (const [u, r] of replies) {
      expect(r.status, u).toBe(501);
      expect(r.body.error.message, u).toMatch(/isn't available in Arcten yet/);
    }
  });

  it("reads the console and sends commands, and records each command", async () => {
    const url = `${base}/providers/servers/${bindingId}/console`;
    const line = (id: number, text: string) => ({ id, at: "2026-12-25T12:00:00.000Z", stream: "stdout", text });
    answers["GET /shockbyte/:c/servers/:s/console"] = [200, { lines: [line(7, "Done (3.2s)!"), line(8, "Steve joined the game")] }];
    answers["GET /shockbyte/:c/servers/:s/console?after=8"] = [200, { lines: [] }];
    const first = await owner.get(`${url}/history`);
    expect(first.body).toEqual({
      lines: [{ seq: 7, at: "2026-12-25T12:00:00.000Z", stream: "stdout", text: "Done (3.2s)!" }, { seq: 8, at: "2026-12-25T12:00:00.000Z", stream: "stdout", text: "Steve joined the game" }],
      nextSeq: 8,
    });
    // Nothing new: the place to continue from stays where it was.
    expect((await owner.get(`${url}/history?after=8`)).body).toEqual({ lines: [], nextSeq: 8 });
    expect((await owner.get(`${url}/history?after=-1`)).status).toBe(400);

    answers["POST /shockbyte/:c/servers/:s/console?command=say%20hello%20%26%20bye"] = [200, { ok: true }];
    expect((await owner.post(`${url}/send`, { command: " say hello & bye " })).body).toEqual({ success: true, output: null, error: null });
    answers["POST /shockbyte/:c/servers/:s/console?command=list"] = error("provider_error", "The server is offline");
    expect((await owner.post(`${url}/send`, { command: "list" })).body).toEqual({ success: false, output: null, error: "The server is offline" });
    asked = [];
    for (const command of ["", "--help", "say hi\nstop", "x".repeat(501)]) expect((await owner.post(`${url}/send`, { command })).status, command).toBe(400);
    expect(asked).toEqual([]);

    const events = await t.sql<{ outcome: string; metadata: { command: string; error: string | null } }[]>`
      SELECT outcome, metadata FROM audit_events WHERE action = 'provider.console.command' ORDER BY occurred_at`;
    expect(events.map((e) => [e.outcome, e.metadata.command, e.metadata.error])).toEqual([
      ["success", "say hello & bye", null], ["failure", "list", "The server is offline"],
    ]);
  });

  it("works out the quietest hour once there are three days of player counts", async () => {
    const url = `${base}/providers/servers/${bindingId}/activity`;
    await t.sql`DELETE FROM external_server_player_samples`;
    expect((await owner.get(url)).body).toEqual({ days: 14, since: null, samples: 0, enough: false, hours: [], quietestHour: null });

    // One day of counts: 20 players at every hour except 03:00 UTC, which has 2.
    const fill = (daysAgo: number) => t.sql`
      INSERT INTO external_server_player_samples (binding_id, sampled_at, players_online)
      SELECT ${bindingId}, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - make_interval(days => ${daysAgo}) + make_interval(hours => h),
             CASE WHEN h = 3 THEN 2 ELSE 20 END
      FROM generate_series(0, 23) h`;
    await fill(1);
    expect((await owner.get(url)).body).toMatchObject({ samples: 24, enough: false, quietestHour: null });
    for (const day of [2, 3, 4]) await fill(day);
    const full = (await owner.get(url)).body;
    expect(full).toMatchObject({ samples: 96, enough: true, quietestHour: 3 });
    expect(full.hours[3]).toEqual({ hour: 3, average: 2, peak: 2, samples: 4 });
    // Asking for fewer days leaves out the older counts.
    expect((await owner.get(`${url}?days=2`)).body).toMatchObject({ enough: false, quietestHour: null });
    expect((await owner.get(`${url}?days=31`)).status).toBe(400);
    expect((await owner.get(`${base}/providers/servers/${crypto.randomUUID()}/activity`)).status).toBe(404);
  });

  it("browses, opens, edits, uploads and downloads files, and records each change", async () => {
    const url = `${base}/providers/servers/${bindingId}/files`;
    const files = "/shockbyte/:c/servers/:s/files";
    const entry = (name: string, isDirectory: boolean, size: number | null) => ({ name, isDirectory, size, modifiedAt: "2026-12-25T00:00:00.000Z" });

    answers[`GET ${files}?path=%2F`] = [200, { entries: [entry("plugins", true, null), entry("server.properties", false, 8)] }];
    answers[`GET ${files}?path=%2Fplugins`] = [200, { entries: [entry("A.jar", false, 3)] }];
    expect((await owner.get(url)).body).toEqual([
      { ...entry("plugins", true, null), path: "/plugins" }, { ...entry("server.properties", false, 8), path: "/server.properties" },
    ]);
    expect((await owner.get(`${url}?path=/plugins/`)).body).toEqual([{ ...entry("A.jar", false, 3), path: "/plugins/A.jar" }]);

    // Text opens. A file with a zero byte isn't text, and one over 2 MiB is too big to open.
    // The runner client writes its query the way URLSearchParams does, with a space as "+".
    const content = (path: string, max = 2097152) => `GET ${files}/content?${new URLSearchParams({ path, max: String(max) })}`;
    answers[content("/server.properties")] = [200, Buffer.from("motd=Hi\n")];
    answers[content("/world/level.dat")] = [200, Buffer.from([1, 0, 2])];
    answers[content("/logs/latest.log")] = [413, { error: { code: "too_large", message: "That file is bigger than 2 MB, the most Arcten moves in one go." } }];
    expect((await owner.get(`${url}/read?path=/server.properties`)).body).toEqual({ content: "motd=Hi\n" });
    expect((await owner.get(`${url}/read?path=/world/level.dat`)).status).toBe(415);
    expect((await owner.get(`${url}/read?path=/logs/latest.log`)).status).toBe(413);
    answers[content("/gone.txt")] = [404, { error: { code: "not_found", message: "That file or folder isn't on the server." } }];
    const gone = await owner.get(`${url}/read?path=/gone.txt`);
    expect([gone.status, gone.body.error.code]).toEqual([404, "provider_not_found"]);

    const put = (path: string) => `PUT ${files}/content?${new URLSearchParams({ path })}`;
    answers[put("/server.properties")] = [200, { ok: true, bytes: 8 }];
    expect((await owner.put(`${url}/write`, { path: "/server.properties", content: "motd=Yo\n" })).status).toBe(204);
    expect(uploads[put("/server.properties")]!.toString()).toBe("motd=Yo\n");

    // A file bigger than the API's usual 1 MiB body limit goes through whole.
    const jar = randomBytes(1_500_000);
    answers[put("/plugins/New plugin.jar")] = [200, { ok: true, bytes: jar.length }];
    const sent = await owner.post(`${url}/upload?path=${encodeURIComponent("/plugins/New plugin.jar")}`, jar, { "content-type": "application/octet-stream" });
    expect(sent.body).toEqual({ path: "/plugins/New plugin.jar", size: jar.length });
    expect(uploads[put("/plugins/New plugin.jar")]!.equals(jar)).toBe(true);
    expect((await owner.post(`${url}/upload?path=/plugins/x.jar`, { not: "a file" })).body.error.code).toBe("invalid_upload");

    // Known malware is turned away before it reaches the server.
    answers[put("/plugins/Bad.jar")] = [200, { ok: true, bytes: 1 }];
    const bad = await owner.post(`${url}/upload?path=/plugins/Bad.jar`, makeJar({ "plugin-config.bin": "x" }), { "content-type": "application/octet-stream" });
    expect(bad.status).toBe(409);
    expect(bad.body.error).toMatchObject({ code: "malware_found", message: expect.stringContaining("Skyrage") });
    expect(uploads[put("/plugins/Bad.jar")]).toBeUndefined();
    // Also inside a zip. A script that is only doubtful goes through, and has the server checked.
    const zipped = await owner.post(`${url}/upload?path=/mods.zip`, makeJar({ "mods/Bad.jar": makeJar({ "plugin-config.bin": "x" }) }), { "content-type": "application/octet-stream" });
    expect(zipped.body.error.code).toBe("malware_found");
    answers[put("/start.sh")] = [200, { ok: true, bytes: 1 }];
    const before = await t.sql`SELECT 1 FROM external_server_file_checks WHERE binding_id = ${bindingId} AND asked_at IS NOT NULL`;
    expect((await owner.post(`${url}/upload?path=/start.sh`, Buffer.from("./xmrig"), { "content-type": "application/octet-stream" })).status).toBe(200);
    expect(before).toHaveLength(0);
    expect(await t.sql`SELECT 1 FROM external_server_file_checks WHERE binding_id = ${bindingId} AND asked_at IS NOT NULL`).toHaveLength(1);

    answers[content("/plugins/New plugin.jar", 268435456)] = [200, jar];
    const got = await t.app.inject({ method: "GET", url: `${url}/download?path=${encodeURIComponent("/plugins/New plugin.jar")}`, headers: { cookie: owner.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(jar)).toBe(true);
    expect(got.headers["content-disposition"]).toBe('attachment; filename="New_plugin.jar"');
    expect(got.headers["content-length"]).toBe(String(jar.length));

    answers[`POST ${files}/mkdir?path=%2Fold`] = [200, { ok: true }];
    answers[`POST ${files}/move?path=%2Fserver.properties&to=%2Fold%2Fserver.properties`] = [200, { ok: true }];
    answers[`DELETE ${files}?path=%2Fold`] = [200, { ok: true }];
    expect((await owner.post(`${url}/mkdir`, { path: "/old" })).status).toBe(204);
    expect((await owner.post(`${url}/rename`, { oldPath: "/server.properties", newPath: "/old/server.properties" })).status).toBe(204);
    expect((await owner.del(`${url}?path=/old/`)).status).toBe(204);
    // What the provider says about a file that isn't there is passed on.
    answers[`DELETE ${files}?path=%2Fgone`] = error("provider_error", "Failed to delete: not found");
    expect((await owner.del(`${url}?path=/gone`)).body.error.message).toBe("Failed to delete: not found");

    // Paths that aren't plain paths from the root never reach the provider.
    asked = [];
    for (const path of ["plugins", "/a/../b", "/a//b", "/a\\b", "--help"]) {
      expect((await owner.get(`${url}?path=${encodeURIComponent(path)}`)).status, path).toBe(400);
      expect((await owner.del(`${url}?path=${encodeURIComponent(path)}`)).status, path).toBe(400);
      expect((await owner.post(`${url}/mkdir`, { path })).status, path).toBe(400);
    }
    for (const u of [`${url}/read?path=/`, `${url}/download?path=/`]) expect((await owner.get(u)).status, u).toBe(400);
    expect((await owner.del(`${url}?path=/`)).status).toBe(400);
    expect(asked).toEqual([]);

    const events = await t.sql<{ action: string; metadata: Record<string, unknown> }[]>`
      SELECT action, metadata FROM audit_events WHERE action LIKE 'provider.file.%' ORDER BY occurred_at`;
    expect(events.map((e) => [e.action, e.metadata.path ?? e.metadata.newPath, e.metadata.size ?? null])).toEqual([
      ["provider.file.write", "/server.properties", 8], ["provider.file.upload", "/plugins/New plugin.jar", jar.length], ["provider.file.upload", "/start.sh", 1],
      ["provider.file.mkdir", "/old", null], ["provider.file.rename", "/old/server.properties", null], ["provider.file.delete", "/old", null],
    ]);
  });

  it("counts a provider's game servers on the overview, and flags one that has crashed", async () => {
    const health = async () => (await owner.get(`${base}/overview/health`)).body;
    const set = (status: string, seen = "now()") => t.sql`UPDATE external_server_bindings SET external_status = ${status}, last_seen_at = ${t.sql.unsafe(seen)} WHERE id = ${bindingId}`;
    await set("online");
    expect(await health()).toMatchObject({ minecraft: { total: 1, failed: 0, degraded: 0 }, externalServers: 1, attention: [] });
    await set("crashed");
    const crashed = await health();
    expect(crashed.minecraft).toEqual({ total: 1, failed: 1, degraded: 0 });
    expect(crashed.attention).toMatchObject([{ id: `ext-${bindingId}`, severity: "critical", title: "Lobby has crashed", href: `/minecraft/external/${bindingId}` }]);
    // Nothing heard from the provider for a while: the status is no longer known.
    await set("online", "now() - interval '20 minutes'");
    expect((await health()).minecraft).toEqual({ total: 1, failed: 0, degraded: 1 });
    await set("online");
  });

  describe("software updates", () => {
    const files = "/shockbyte/:c/servers/:s/files";
    const software = () => owner.get(`${base}/providers/servers/${bindingId}/software`);
    const file = (path: string, max: number, head: number) => `GET ${files}/content?${new URLSearchParams({ path, max: String(max), head: String(head) })}`;
    const HISTORY = file("/version_history.json", 256 * 1024, 64 * 1024);
    const NEW_HISTORY = file("/.paper/version_history.json", 256 * 1024, 64 * 1024);
    const OFFERED = "GET /shockbyte/:c/servers/:s/software";
    const ROOT = `GET ${files}?${new URLSearchParams({ path: "/" })}`;
    const folder = (...names: string[]) => [200, { entries: names.map((name) => ({ name, isDirectory: false, size: 1, modifiedAt: null })) }] as [number, unknown];
    const LOG = file("/logs/latest.log", 64 * 1024 * 1024, 256 * 1024);
    const missing = () => error("not_found", "That file or folder isn't on the server.");
    const history = (build: string) => [200, Buffer.from(JSON.stringify({ oldVersion: "x", currentVersion: build }))] as [number, unknown];
    /** What the pretend PaperMC website says, by path. A missing path is a 404. */
    let site: Record<string, unknown> = {};
    let siteStatus = 200;
    let upstream: Server;
    let check: ReturnType<typeof providerSoftwareWorker>;
    let tick: ReturnType<typeof providerRestartWorker>;
    /** Run a check now, whatever its schedule says. */
    const checkNow = async () => {
      clearSoftwareCache();
      await t.sql`UPDATE external_server_software SET check_after = now() WHERE binding_id = ${bindingId}`;
      return check();
    };

    beforeAll(async () => {
      upstream = createServer((req, res) => {
        const body = site[req.url ?? ""];
        res.writeHead(siteStatus !== 200 ? siteStatus : body === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
      });
      await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
      process.env.ARCTEN_PAPER_API = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/paper`;
      site = {
        "/paper/v3/projects/paper": { versions: { "1.21": ["1.21.8", "1.21.4"], "1.20": ["1.20.6"], "1.22": ["1.22-pre1"] } },
        "/paper/v3/projects/paper/versions/1.21.4/builds": [{ id: 232, channel: "STABLE" }, { id: 233, channel: "BETA" }, { id: 180, channel: "STABLE" }],
        "/paper/v3/projects/velocity": { versions: { "3.0.0": ["3.5.0-SNAPSHOT", "3.4.0-SNAPSHOT"] } },
        "/paper/v3/projects/velocity/versions/3.4.0-SNAPSHOT/builds": [{ id: 558, channel: "STABLE" }, { id: 527, channel: "STABLE" }],
      };
      check = providerSoftwareWorker(t.sql, new ProviderRunnerClient(SOCKET));
      answers[NEW_HISTORY] = missing();
      answers[ROOT] = folder("server.properties");
      answers[OFFERED] = [200, { build: 999 }];
      tick = providerRestartWorker(t.sql, new ProviderRunnerClient(SOCKET));
      anyConsoleCommand = true;
      answers["POST /shockbyte/:c/servers/:s/software?to=build"] = [200, { ok: true }];
      answers["POST /shockbyte/:c/servers/:s/software?to=version"] = [200, { ok: true }];
    });
    afterAll(async () => {
      anyConsoleCommand = false;
      delete process.env.ARCTEN_PAPER_API;
      await new Promise((r) => upstream.close(r));
      // The restart tests that follow expect a server nothing has happened to yet.
      await t.sql`DELETE FROM external_server_restarts`;
      await t.sql`DELETE FROM external_server_software`;
      await t.sql`UPDATE external_server_bindings SET external_software = 'Paper', external_status = 'online' WHERE id = ${bindingId}`;
    });
    beforeEach(() => t.sql`UPDATE external_server_bindings SET external_status = 'online', last_seen_at = now() WHERE id = ${bindingId}`);

    it("reads the running build from the server's files and the newest from the project", async () => {
      expect((await software()).body).toMatchObject({ supported: true, project: "paper", name: "Paper", build: null, updateAvailable: false, checking: true });
      answers[HISTORY] = history("1.21.4-180-abc1234 (MC: 1.21.4)");
      expect(await check()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({
        version: "1.21.4", build: 180, latestBuild: 232, latestVersion: "1.21.8", updateAvailable: true, buildsBehind: 52,
        // A newer Minecraft version is named, but Arcten won't convert a world to it.
        newerVersion: "1.21.8", canUpdateVersion: false, checking: false, error: null, pending: null, lastUpdate: null,
      });
      expect((await owner.get(`${base}/providers/servers`)).body.find((s: any) => s.id === bindingId).updateAvailable).toBe(true);
      // Not due again for hours, until someone asks.
      expect(await check()).toEqual({ checked: 0, failed: 0 });
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/check`)).body.checking).toBe(true);
      expect(await check()).toEqual({ checked: 1, failed: 0 });
    });

    it("falls back to the log, and keeps what it knew when a check can't tell", async () => {
      answers[HISTORY] = missing();
      answers[LOG] = [200, Buffer.from("[12:00:00] [ServerMain/INFO]: Loading\n[12:00:01] [Server thread/INFO]: This server is running Paper version 1.21.4-232-ver/1.21.4@12d8fe0 (2026-12-01T00:00:00Z) (Implementing API version 1.21.4-R0.1-SNAPSHOT)\n")];
      expect(await checkNow()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({ build: 232, latestBuild: 232, updateAvailable: false, buildsBehind: 0, error: null });
      expect((await owner.get(`${base}/providers/servers`)).body.find((s: any) => s.id === bindingId).updateAvailable).toBe(false);

      // Neither file is there: a server that has never started.
      answers[LOG] = missing();
      expect(await checkNow()).toEqual({ checked: 0, failed: 1 });
      expect((await software()).body).toMatchObject({ build: 232, latestBuild: 232, error: expect.stringMatching(/Start the server once/) });

      // The project's website is down: the running build is still read.
      answers[HISTORY] = history("git-Paper-180 (MC: 1.21.4)");
      siteStatus = 503;
      expect(await checkNow()).toEqual({ checked: 0, failed: 1 });
      expect((await software()).body).toMatchObject({ build: 180, latestBuild: 232, updateAvailable: true, error: expect.stringMatching(/returned HTTP 503/) });
      siteStatus = 200;
      expect(await checkNow()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({ build: 180, latestBuild: 232, updateAvailable: true, error: null });
    });

    it("updates after a countdown, and says whether the update took", async () => {
      const url = `${base}/providers/servers/${bindingId}/software/update`;
      // A game server's Minecraft version is not changed from Arcten.
      expect((await owner.post(url, { target: "version", delayMinutes: 0 })).body.error.code).toBe("version_update_unavailable");
      const made = await owner.post(url, { delayMinutes: 5 });
      expect(made.status).toBe(201);
      expect(made.body.pending).toMatchObject({ target: "build", status: "pending" });
      expect((await owner.post(url, { delayMinutes: 5 })).body.error.code).toBe("restart_in_progress");
      expect((await owner.get(`${base}/providers/servers/${bindingId}/restart`)).body.open).toMatchObject({ reason: "update to Paper build 232", countdownSeconds: 300 });

      asked = [];
      expect(await tick()).toMatchObject({ warned: 1, restarted: 0 });
      expect(decodeURIComponent(asked.find((k) => k.includes("command=say"))!)).toContain("say Server restarting in 5 minutes. Reason: update to Paper build 232");
      await t.sql`UPDATE external_server_restarts SET restart_at = now() - interval '1 second' WHERE status = 'pending'`;
      asked = [];
      expect(await tick()).toMatchObject({ restarted: 1 });
      // The update restarts the server itself, so there is no separate restart.
      expect(asked.filter((k) => !k.includes("/console"))).toEqual(["POST /shockbyte/:c/servers/:s/software?to=build"]);
      const events = await t.sql<{ action: string; metadata: Record<string, unknown> }[]>`
        SELECT action, metadata FROM audit_events WHERE action LIKE 'provider.server.software.%' ORDER BY occurred_at`;
      expect(events.map((e) => e.action)).toEqual(["provider.server.software.update.schedule", "provider.server.software.update"]);
      expect(events[0]!.metadata).toMatchObject({ target: "build", from: "Paper 1.21.4 build 180", to: "Paper build 232", delayMinutes: 5 });

      // The server hasn't restarted yet: the old build is still on file, so Arcten looks again soon.
      expect((await software()).body).toMatchObject({ pending: null, lastUpdate: { outcome: "waiting", fromBuild: 180 } });
      await checkNow();
      expect((await software()).body).toMatchObject({ build: 180, lastUpdate: { outcome: "waiting" } });
      const [soon] = await t.sql<{ soon: boolean }[]>`SELECT check_after < now() + interval '3 minutes' AS soon FROM external_server_software WHERE binding_id = ${bindingId}`;
      expect(soon!.soon).toBe(true);
      // Long enough has passed and nothing changed: the update didn't take, and the panel says so.
      await t.sql`UPDATE external_server_software SET update_requested_at = now() - interval '20 minutes' WHERE binding_id = ${bindingId}`;
      expect((await software()).body).toMatchObject({ updateAvailable: true, lastUpdate: { outcome: "unchanged" } });
      // The server comes back on the new build.
      answers[HISTORY] = history("1.21.4-232-12d8fe0 (MC: 1.21.4)");
      await checkNow();
      expect((await software()).body).toMatchObject({ build: 232, updateAvailable: false, lastUpdate: { outcome: "applied", fromBuild: 180 } });
      expect((await owner.post(url, { delayMinutes: 0 })).body.error.code).toBe("up_to_date");
    });

    it("updates a stopped server straight away, without warning anyone", async () => {
      answers[HISTORY] = history("1.21.4-180-abc1234 (MC: 1.21.4)");
      await checkNow();
      await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${bindingId}`;
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/update`, { delayMinutes: 30 })).status).toBe(201);
      asked = [];
      expect(await tick()).toMatchObject({ warned: 0, restarted: 1 });
      expect(asked).toEqual(["POST /shockbyte/:c/servers/:s/software?to=build"]);
      const [b] = await t.sql<{ external_status: string }[]>`SELECT external_status FROM external_server_bindings WHERE id = ${bindingId}`;
      expect(b!.external_status).toBe("offline");
    });

    it("says why when the provider refuses the update", async () => {
      await t.sql`UPDATE external_server_software SET update_requested_at = NULL WHERE binding_id = ${bindingId}`;
      answers["POST /shockbyte/:c/servers/:s/software?to=build"] = error("provider_error", "This server has no game set up yet.");
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/update`, { delayMinutes: 0 })).status).toBe(201);
      expect(await tick()).toMatchObject({ restarted: 1 });
      expect((await owner.get(`${base}/providers/servers/${bindingId}/restart`)).body.last).toMatchObject({ status: "failed", error: "This server has no game set up yet." });
      expect((await software()).body).toMatchObject({ updateAvailable: true, lastUpdate: null, pending: null });
      answers["POST /shockbyte/:c/servers/:s/software?to=build"] = [200, { ok: true }];
    });

    it("starts updates on several servers in one request, and says how each went", async () => {
      const url = `${base}/providers/software/update`;
      const unknown = "00000000-0000-4000-8000-000000000000";
      expect((await owner.get(`${base}/providers/servers`)).body.find((s: any) => s.id === bindingId)).toMatchObject({ updateAvailable: true, softwareBuild: 180, latestBuild: 232 });
      // The same server twice is one update. A server that isn't there doesn't stop the others.
      const made = await owner.post(url, { bindingIds: [unknown, bindingId, bindingId], delayMinutes: 2 });
      expect(made.status).toBe(200);
      expect(made.body.results).toEqual([
        { bindingId: unknown, name: null, started: false, to: null, error: expect.stringMatching(/not found/i) },
        { bindingId, name: expect.any(String), started: true, to: "Paper build 232", error: null },
      ]);
      expect((await owner.get(`${base}/providers/servers/${bindingId}/restart`)).body.open).toMatchObject({ reason: "update to Paper build 232", countdownSeconds: 120, update: true });
      expect((await owner.post(url, { bindingIds: [bindingId], delayMinutes: 0 })).body.results[0]).toMatchObject({ started: false, error: expect.stringMatching(/already running/) });
      expect((await owner.post(url, { bindingIds: [], delayMinutes: 0 })).status).toBe(400);
      await t.sql`DELETE FROM external_server_restarts WHERE status = 'pending'`;
    });

    it("moves a Velocity proxy to a newer version, and forgets what it knew about other software", async () => {
      await t.sql`UPDATE external_server_bindings SET external_software = 'Velocity' WHERE id = ${bindingId}`;
      expect((await software()).body).toMatchObject({ project: "velocity", name: "Velocity", build: null, latestBuild: null, updateAvailable: false, checking: true });
      expect((await owner.get(`${base}/providers/servers`)).body.find((s: any) => s.id === bindingId).updateAvailable).toBe(false);
      answers[LOG] = [200, Buffer.from("[12:00:00 INFO]: Booting up Velocity 3.4.0-SNAPSHOT (git-9ee73b6e-b527)...\n[12:00:01 INFO]: Loading localizations...\n")];
      asked = [];
      // Checked without being asked, because the software changed. A proxy has no version_history.json to read.
      expect(await check()).toEqual({ checked: 1, failed: 0 });
      expect(asked).toEqual([LOG, OFFERED]);
      expect((await software()).body).toMatchObject({
        version: "3.4.0-SNAPSHOT", build: 527, latestBuild: 558, buildsBehind: 31, updateAvailable: true, newerVersion: "3.5.0-SNAPSHOT", canUpdateVersion: true,
      });
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/update`, { target: "version", delayMinutes: 0 })).body.pending).toMatchObject({ target: "version" });
      asked = [];
      expect(await tick()).toMatchObject({ restarted: 1 });
      expect(asked).toEqual(["POST /shockbyte/:c/servers/:s/software?to=version"]);
    });

    it("still knows the build of a server that has been up for days, whose log no longer says", async () => {
      // A proxy: only its jar's name says.
      answers[LOG] = [200, Buffer.from("[00:00:02] [Server thread/INFO]: ann joined the game\n")];
      answers[ROOT] = folder("velocity.toml", "velocity-3.4.0-SNAPSHOT-558.jar");
      // Once there are finished versions, a newer snapshot isn't suggested.
      site["/paper/v3/projects/velocity"] = { versions: { "4.0.0": ["4.4.2-SNAPSHOT", "4.4.1"], "3.0.0": ["3.4.0-SNAPSHOT"] } };
      expect(await checkNow()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({ version: "3.4.0-SNAPSHOT", build: 558, updateAvailable: false, newerVersion: "4.4.1" });
      // A newer Paper: its record is in the .paper folder.
      await t.sql`UPDATE external_server_bindings SET external_software = 'Paper' WHERE id = ${bindingId}`;
      answers[NEW_HISTORY] = history("1.21.4-180-abc1234 (MC: 1.21.4)");
      expect(await checkNow()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({ version: "1.21.4", build: 180, updateAvailable: true });
    });

    it("only offers a build the provider has, and mentions one it doesn't have yet", async () => {
      answers[OFFERED] = [200, { build: 180 }];
      expect(await checkNow()).toEqual({ checked: 1, failed: 0 });
      expect((await software()).body).toMatchObject({ build: 180, latestBuild: 180, unofferedBuild: 232, updateAvailable: false, buildsBehind: 0 });
      expect((await owner.get(`${base}/providers/servers`)).body.find((s: any) => s.id === bindingId).updateAvailable).toBe(false);
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/update`, { delayMinutes: 0 })).body.error.code).toBe("up_to_date");
      // Part of the way there: the update goes to the provider's newest.
      answers[OFFERED] = [200, { build: 200 }];
      await checkNow();
      expect((await software()).body).toMatchObject({ latestBuild: 200, unofferedBuild: 232, updateAvailable: true, buildsBehind: 20 });
      // The provider doesn't say: nothing new is claimed, and the reason is shown.
      answers[OFFERED] = [200, { build: null }];
      expect(await checkNow()).toEqual({ checked: 0, failed: 1 });
      expect((await software()).body).toMatchObject({ latestBuild: 200, error: expect.stringContaining("didn't say") });
      answers[OFFERED] = [200, { build: 999 }];
      await checkNow();
      expect((await software()).body).toMatchObject({ latestBuild: 232, unofferedBuild: null, updateAvailable: true });
    });

    it("has nothing to say about software it can't check", async () => {
      await t.sql`UPDATE external_server_bindings SET external_software = 'Forge' WHERE id = ${bindingId}`;
      expect((await software()).body).toMatchObject({ supported: false, project: null, build: null, updateAvailable: false, checking: false });
      expect((await owner.post(`${base}/providers/servers/${bindingId}/software/update`, { delayMinutes: 0 })).body.error.code).toBe("software_unknown");
      expect(await checkNow()).toEqual({ checked: 0, failed: 0 });
    });
  });

  describe("restarts with a warning", () => {
    const BAR = "bossbar set arcten:restart";
    let url: string;
    let tick: ReturnType<typeof providerRestartWorker>;
    /** Console commands the runner was asked to send since `asked` was last emptied. */
    const sent = () => asked.filter((k) => k.includes("/console?command=")).map((k) => decodeURIComponent(k.split("command=")[1]!));
    const leave = (interval: string) => t.sql`UPDATE external_server_restarts SET restart_at = now() + ${interval}::interval WHERE status = 'pending'`;
    const run = async () => { asked = []; return tick(); };

    beforeAll(() => {
      url = `${base}/providers/servers/${bindingId}/restart`;
      tick = providerRestartWorker(t.sql, new ProviderRunnerClient(SOCKET));
      anyConsoleCommand = true;
    });
    afterAll(() => { anyConsoleCommand = false; });
    beforeEach(() => t.sql`UPDATE external_server_bindings SET external_status = 'online', last_seen_at = now() WHERE id = ${bindingId}`);

    it("counts down with chat messages and a boss bar, then restarts", async () => {
      expect((await owner.get(url)).body).toMatchObject({ warnings: "bossbar", open: null, last: null, schedule: { enabled: false, next: null } });
      const made = await owner.post(url, { delayMinutes: 5, reason: 'Plugin "updates" @a' });
      expect(made.status).toBe(201);
      expect(made.body.open).toMatchObject({ source: "manual", reason: "Plugin updates a", countdownSeconds: 300, status: "pending", requestedBy: OWNER.displayName });
      expect((await owner.post(url, { delayMinutes: 5 })).status).toBe(409);
      expect((await owner.post(url, { delayMinutes: 0 })).status).toBe(400);

      expect(await run()).toMatchObject({ warned: 1, restarted: 0 });
      expect(sent()).toEqual([
        "say Server restarting in 5 minutes. Reason: Plugin updates a", 'bossbar add arcten:restart "Restart in 5 minutes"',
        `${BAR} max 300`, `${BAR} value 300`, `${BAR} color yellow`, `${BAR} players @a`,
      ]);
      // Nothing more until the next step is reached.
      expect(await run()).toMatchObject({ warned: 0 });
      expect(sent()).toEqual([]);

      await leave("55 seconds");
      await run();
      expect(sent()).toEqual(["say Server restarting in 1 minute.", `${BAR} name "Restart in 1 minute"`, `${BAR} value 60`, `${BAR} color red`, `${BAR} players @a`]);

      await leave("-1 second");
      expect(await run()).toMatchObject({ restarted: 1 });
      expect(asked.map((k) => decodeURIComponent(k))).toEqual([
        "POST /shockbyte/:c/servers/:s/console?command=say Server restarting now.",
        "POST /shockbyte/:c/servers/:s/console?command=bossbar remove arcten:restart",
        "POST /shockbyte/:c/servers/:s/restart",
      ]);
      const after = (await owner.get(url)).body;
      expect(after.open).toBe(null);
      expect(after.last).toMatchObject({ source: "manual", status: "done", error: null });
      expect((await owner.get(`${base}/providers/servers`)).body[0].status).toBe("restarting");
      const events = await t.sql<{ action: string; outcome: string }[]>`
        SELECT action, outcome FROM audit_events WHERE action LIKE 'provider.server.restart%' ORDER BY occurred_at`;
      // An earlier test restarted the server with the plain power button, which is recorded too.
      expect(events.slice(-2).map((e) => [e.action, e.outcome])).toEqual([["provider.server.restart.schedule", "success"], ["provider.server.restart", "success"]]);
    });

    it("still restarts when a warning can't be sent, and reports a restart Shockbyte refuses", async () => {
      await owner.post(url, { delayMinutes: 1 });
      answers["POST /shockbyte/:c/servers/:s/console?command=say%20Server%20restarting%20in%201%20minute."] = error("provider_error", "Console is busy");
      await run();
      expect(sent()).toHaveLength(1);
      expect((await owner.get(url)).body.open.warningError).toBe("Console is busy");
      await leave("-1 second");
      answers["POST /shockbyte/:c/servers/:s/restart"] = error("provider_error", "Server is locked");
      await run();
      expect((await owner.get(url)).body).toMatchObject({ open: null, last: { status: "failed", error: "Server is locked" } });
      answers["POST /shockbyte/:c/servers/:s/restart"] = [200, { ok: true }];
    });

    it("cancels a countdown and tells players, but only if they were warned", async () => {
      expect((await owner.del(url)).status).toBe(404);
      await owner.post(url, { delayMinutes: 10 });
      expect((await owner.del(url)).body.open.status).toBe("cancelling");
      expect(await run()).toMatchObject({ cancelled: 1 });
      expect(sent()).toEqual([]);

      await owner.post(url, { delayMinutes: 10 });
      await run();
      await owner.del(url);
      await run();
      expect(sent()).toEqual(["bossbar remove arcten:restart", "say The restart was cancelled."]);
      expect((await owner.get(url)).body).toMatchObject({ open: null, last: { status: "cancelled" } });
    });

    it("won't count down on a stopped server, and gives up if it stops on the way", async () => {
      await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${bindingId}`;
      expect((await owner.post(url, { delayMinutes: 5 })).body.error.code).toBe("server_not_running");
      await t.sql`UPDATE external_server_bindings SET external_status = 'online' WHERE id = ${bindingId}`;
      await owner.post(url, { delayMinutes: 5 });
      await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${bindingId}`;
      await leave("-1 second");
      await run();
      expect(asked).toEqual([]);
      expect((await owner.get(url)).body.last).toMatchObject({ status: "failed", error: "The server was stopped, so it wasn't restarted." });
    });

    it("leaves a server alone that someone is stopping", async () => {
      const set = (status: string) => t.sql`UPDATE external_server_bindings SET external_status = ${status} WHERE id = ${bindingId}`;
      await set("stopping");
      expect((await owner.post(url, { delayMinutes: 5 })).body.error?.code).toBe("server_not_running");
      await set("online");
      await owner.post(url, { delayMinutes: 5 });
      await set("stopping");
      await leave("-1 second");
      await run();
      expect(asked).toEqual([]);
      expect((await owner.get(url)).body.last).toMatchObject({ status: "failed", error: "The server was stopped, so it wasn't restarted." });
    });

    it("skips a restart that is long overdue, and tells players who were warned of it", async () => {
      await owner.post(url, { delayMinutes: 10 });
      await run();
      await leave("-2 hours");
      await run();
      expect(asked.some((k) => k.endsWith("/restart"))).toBe(false);
      expect(sent()).toEqual(["bossbar remove arcten:restart", "say The restart was cancelled."]);
      expect((await owner.get(url)).body).toMatchObject({ open: null, last: { status: "failed", error: expect.stringContaining("wasn't running when this restart was due") } });
      // A few seconds late is normal.
      await owner.post(url, { delayMinutes: 10 });
      await leave("-1 minute");
      expect(await run()).toMatchObject({ restarted: 1 });
      expect(asked.at(-1)).toBe("POST /shockbyte/:c/servers/:s/restart");
    });

    it("starts the daily restart's countdown in time, once a day", async () => {
      const schedule = (body: Record<string, unknown>) => owner.put(`${url}/schedule`, { enabled: true, useQuietest: false, time: "04:00", timeZone: "UTC", countdownMinutes: 5, ...body });
      expect((await schedule({ time: "4am" })).status).toBe(400);
      expect((await schedule({ timeZone: "Mars/Olympus" })).status).toBe(400);
      expect((await schedule({ countdownMinutes: 31 })).status).toBe(400);

      // Twelve hours away: nothing to do yet.
      const clock = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString().slice(11, 16);
      const next = async () => (await owner.get(`${base}/providers/servers`)).body[0].nextRestart;
      expect(await next()).toBeNull();
      const far = (await schedule({ time: clock(12 * 3_600_000) })).body.schedule;
      expect(await next()).toEqual({ at: far.next, kind: "daily" });
      // A restart that loads plugin updates at the quiet time comes first when it is sooner.
      const [u] = await t.sql`
        INSERT INTO external_plugin_updates (binding_id, organization_id, items, status, restart, restart_at)
        SELECT id, organization_id, '[]', 'waiting', 'quiet', now() + interval '2 hours' FROM external_server_bindings WHERE id = ${bindingId} RETURNING id, restart_at`;
      expect(await next()).toEqual({ at: u!.restart_at.toISOString(), kind: "updates" });
      await t.sql`DELETE FROM external_plugin_updates WHERE id = ${u!.id}`;
      expect(far).toMatchObject({ enabled: true, useQuietest: false, countdownMinutes: 5 });
      expect(new Date(far.next).getTime() - Date.now()).toBeGreaterThan(11 * 3_600_000);
      expect(await run()).toMatchObject({ scheduled: 0 });

      // About three minutes away, which is inside the five-minute warning.
      await schedule({ time: clock(3 * 60_000) });
      expect(await run()).toMatchObject({ scheduled: 1, warned: 1 });
      const open = (await owner.get(url)).body.open;
      expect(open).toMatchObject({ source: "daily", reason: "daily restart", requestedBy: null });
      expect(await next()).toEqual({ at: open.restartAt, kind: "countdown" });
      expect(open.countdownSeconds).toBeGreaterThanOrEqual(120);
      expect(open.countdownSeconds).toBeLessThanOrEqual(180);
      expect(sent()[0]).toMatch(/^say Server restarting in [23] minutes\. Reason: daily restart$/);

      // Cancelled, it doesn't start again the same day. Nor does a stopped server get one.
      await owner.del(url);
      await run();
      expect(await run()).toMatchObject({ scheduled: 0 });
      // So the next one is tomorrow's, also on the server's own page.
      expect(new Date((await next()).at).getTime() - Date.now()).toBeGreaterThan(20 * 3_600_000);
      expect((await owner.get(url)).body.schedule.next).toBe((await next()).at);
      await t.sql`UPDATE external_server_restart_schedules SET last_scheduled_at = NULL`;
      await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${bindingId}`;
      expect(await run()).toMatchObject({ scheduled: 0 });
      expect(await next()).toBeNull();
      await schedule({ enabled: false });
      expect((await owner.get(url)).body.schedule).toMatchObject({ enabled: false, next: null });
    });

    describe("a daily restart that fails", () => {
      const ROUTE = "POST /shockbyte/:c/servers/:s/restart";
      const tries = () => t.sql`SELECT attempt, status, countdown_seconds FROM external_server_restarts ORDER BY created_at`;
      const last = async () => (await owner.get(url)).body.last;
      const next = async () => (await owner.get(`${base}/providers/servers`)).body[0].nextRestart;
      const later = (interval: string) => t.sql`UPDATE external_server_restarts SET finished_at = finished_at - ${interval}::interval, created_at = created_at - ${interval}::interval`;
      const alert = async () => { await evaluateAlerts(t.sql); return (await t.sql`SELECT message FROM alerts WHERE kind = 'server_restart_failed' AND status <> 'resolved'`)[0]?.message; };
      const fail = async () => { await leave("-1 second"); await run(); };
      let works: unknown;

      beforeEach(async () => {
        works ??= answers[ROUTE];
        answers[ROUTE] = error("provider_error", "getaddrinfo EAI_AGAIN");
        await t.sql`DELETE FROM external_server_restarts`; await t.sql`DELETE FROM alerts`;
        await owner.put(`${url}/schedule`, { enabled: true, useQuietest: false, time: new Date(Date.now() + 3 * 60_000).toISOString().slice(11, 16), timeZone: "UTC", countdownMinutes: 5 });
        await t.sql`UPDATE external_server_restart_schedules SET last_scheduled_at = NULL`;
        expect(await run()).toMatchObject({ scheduled: 1 });
        await fail();
      });
      afterEach(async () => { answers[ROUTE] = works as never; await owner.put(`${url}/schedule`, { enabled: false, useQuietest: false, time: "04:00", timeZone: "UTC", countdownMinutes: 5 }); await t.sql`DELETE FROM external_server_restarts`; await t.sql`DELETE FROM alerts`; });

      it("is tried again with longer waits and the full warning, and then given up", async () => {
        for (const [i, wait] of [15, 30, 60, 120].entries()) {
          const l = await last();
          expect(l.status).toBe("failed");
          expect(Math.round((new Date(l.retryAt).getTime() - new Date(l.finishedAt).getTime()) / 60_000)).toBe(wait);
          expect(new Date((await next()).at).getTime()).toBe(new Date(l.retryAt).getTime() + 5 * 60_000);
          expect(await alert()).toMatch(/failed\. getaddrinfo EAI_AGAIN Arcten tries again by itself\.$/);
          await later(`${wait - 1} minutes`);
          expect(await run()).toMatchObject({ retried: 0 });
          await later("1 minute");
          expect(await run()).toMatchObject({ scheduled: 0, retried: 1, warned: 1 });
          expect(sent()[0]).toBe("say Server restarting in 5 minutes. Reason: daily restart");
          expect((await tries()).at(-1)).toEqual({ attempt: i + 2, status: "pending", countdown_seconds: 300 });
          await fail();
        }
        expect((await last()).retryAt).toBeNull();
        expect(await alert()).toMatch(/It was tried 5 times\./);
        await later("3 hours");
        expect(await run()).toMatchObject({ retried: 0 });
      }, 30_000);

      it("stops once a try works", async () => {
        answers[ROUTE] = works as never;
        await later("15 minutes"); await run(); await fail();
        expect(await last()).toMatchObject({ status: "done", retryAt: null });
        expect(await alert()).toBeUndefined();
        await later("3 hours");
        expect(await run()).toMatchObject({ retried: 0 });
      });

      it("stops when someone cancels a try, restarts the server, or turns the daily restart off", async () => {
        await later("15 minutes"); await run();
        await owner.del(url); await run(); await later("3 hours");
        expect(await run()).toMatchObject({ retried: 0 });

        await t.sql`UPDATE external_server_restarts SET status = 'failed', finished_at = now() - interval '1 hour' WHERE attempt = 2`;
        expect((await last()).retryAt).not.toBeNull();
        await owner.put(`${url}/schedule`, { enabled: false, useQuietest: false, time: "04:00", timeZone: "UTC", countdownMinutes: 5 });
        expect((await last()).retryAt).toBeNull();
        await t.sql`UPDATE external_server_restart_schedules SET enabled = true`;
        answers[ROUTE] = works as never;
        await owner.post(url, { delayMinutes: 1 }); await fail();
        expect((await tries()).at(-1)).toMatchObject({ attempt: 1, status: "done" });
        await t.sql`UPDATE external_server_bindings SET external_status = 'online' WHERE id = ${bindingId}`;
        expect(await run()).toMatchObject({ retried: 0 });
      });

      it("waits for a server that can't be reached, but not into the day", async () => {
        await later("20 minutes");
        await t.sql`UPDATE external_server_bindings SET last_seen_at = now() - interval '1 hour' WHERE id = ${bindingId}`;
        expect(await run()).toMatchObject({ retried: 0 });
        await t.sql`UPDATE external_server_bindings SET last_seen_at = now(), external_status = 'offline' WHERE id = ${bindingId}`;
        expect(await run()).toMatchObject({ retried: 0 });
        await t.sql`UPDATE external_server_bindings SET external_status = 'online' WHERE id = ${bindingId}`;
        await t.sql`UPDATE external_server_restart_schedules SET last_scheduled_at = now() - interval '7 hours'`;
        expect(await run()).toMatchObject({ retried: 0 });
        await t.sql`UPDATE external_server_restart_schedules SET last_scheduled_at = now() - interval '1 hour'`;
        expect(await run()).toMatchObject({ retried: 1 });
      });

      it("isn't tried again when the server had been stopped", async () => {
        await t.sql`UPDATE external_server_restarts SET error = 'The server was stopped, so it wasn''t restarted.'`;
        expect((await last()).retryAt).toBeNull();
      });
    });
  });

  it("shows provider types, one connection and one server's details", async () => {
    expect((await owner.get("/api/v1/providers/types")).body).toMatchObject([{ type: "shockbyte" }]);
    expect((await owner.get("/api/v1/providers/types/shockbyte/capabilities")).status).toBe(200);
    expect((await owner.get(`${base}/providers/connections/${connectionId}`)).body).toMatchObject({ id: connectionId, label: "Main", status: "connected", accountName: "ann" });
    expect((await owner.get(`${base}/providers/connections/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await owner.get(`${base}/providers/servers/${bindingId}/details`)).body).toMatchObject({ id: SERVER, status: "online", port: 20879, playersOnline: 11, playersMax: 500 });
  });

  it("lets a viewer look but not change anything", async () => {
    const inv = await owner.post(`${base}/invitations`, { email: "viewer@anchorlight.dev", role: "viewer" });
    const viewer = client(t.app);
    await viewer.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Viewer", password: "another correct horse" });
    expect((await viewer.get(`${base}/providers/servers`)).body).toHaveLength(1);
    expect((await viewer.get(`${base}/providers/connections`)).status).toBe(200);
    asked = [];
    const conn = `${base}/providers/connections/${connectionId}`;
    const server = `${base}/providers/servers/${bindingId}`;
    for (const [method, u, body] of [
      ["post", `${base}/providers/connections`, { providerType: "shockbyte", label: "Mine" }], ["del", conn],
      ["post", `${conn}/auth/device/start`], ["post", `${conn}/auth/device/poll`], ["post", `${conn}/validate`], ["post", `${conn}/discover`],
      ["post", `${server}/power`, { action: "stop" }], ["post", `${server}/import`, { projectId }], ...changes(server), ...fileActions(server),
      ["post", `${server}/console/send`, { command: "list" }], ["post", `${server}/software/check`], ["post", `${server}/software/update`, { delayMinutes: 0 }],
      ["post", `${base}/providers/software/update`, { bindingIds: [bindingId], delayMinutes: 0 }], ["post", `${server}/restart`, { delayMinutes: 5 }], ["del", `${server}/restart`],
      ["put", `${server}/restart/schedule`, { enabled: true, useQuietest: true, time: "04:00", timeZone: "UTC", countdownMinutes: 5 }],
    ] as const) {
      expect((await viewer[method](u, body)).status, u).toBe(403);
    }
    expect(asked).toEqual([]);
  });

  it("asks for a new sign-in when the login expires, but not when Shockbyte is having trouble", async () => {
    answers["GET /shockbyte/:c/account"] = error("provider_error", "Panel is down");
    expect((await owner.post(`${base}/providers/connections/${connectionId}/validate`)).status).toBe(502);
    expect(await status()).toBe("connected");
    answers["GET /shockbyte/:c/servers/:s"] = error("not_signed_in", "Sign in again.");
    expect((await owner.get(`${base}/providers/servers/${bindingId}/details`)).status).toBe(409);
    expect(await status()).toBe("authentication_required");
    answers["GET /shockbyte/:c/account"] = [200, { account: "ann" }];
    expect((await owner.post(`${base}/providers/connections/${connectionId}/validate`)).body.valid).toBe(true);
    expect(await status()).toBe("connected");
  });

  it("keeps organisations apart", async () => {
    const other = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', 'other')`;
    asked = [];
    for (const [method, p] of [["post", "auth/device/start"], ["post", "auth/device/poll"], ["post", "validate"], ["post", "discover"]] as const) {
      expect((await owner[method](`/api/v1/organizations/${other}/providers/connections/${connectionId}/${p}`)).status).toBe(404);
    }
    expect((await owner.del(`/api/v1/organizations/${other}/providers/connections/${connectionId}`)).status).toBe(404);
    expect((await owner.post(`/api/v1/organizations/${other}/providers/servers/${bindingId}/power`, { action: "stop" })).status).toBe(404);
    const stranger = client(t.app);
    expect((await stranger.post(`${base}/providers/connections/${connectionId}/auth/device/start`)).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("doesn't import servers yet, since Arcten couldn't control them", async () => {
    const r = await owner.post(`${base}/providers/servers/${bindingId}/import`, { projectId });
    expect(r.status).toBe(501);
    expect(await t.sql`SELECT 1 FROM minecraft_servers`).toHaveLength(0);
  });

  it("background sync updates servers, keeps missing ones, and removes logins without a connection", async () => {
    const orphan = crypto.randomUUID();
    const sync = providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET));
    answers["GET /shockbyte"] = [200, { connections: [connectionId, orphan] }];
    answers[`DELETE /shockbyte/${orphan}`] = [200, { ok: true }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, name: "Renamed" }] }];
    const due = () => t.sql`UPDATE hosting_provider_connections SET last_sync_at = NULL`;
    asked = [];
    await due();
    expect(await sync()).toEqual({ synced: 1, errors: 0, removed: 1 });
    expect(asked).not.toContain("DELETE /shockbyte/:c");
    answers["GET /shockbyte"] = [200, { connections: [] }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [] }];
    await due();
    await sync();
    expect((await owner.get(`${base}/providers/servers`)).body.map((s: { name: string }) => s.name)).toEqual(["Renamed"]);
    answers["GET /shockbyte/:c/servers"] = error("not_signed_in");
    await due();
    expect(await sync()).toMatchObject({ errors: 1 });
    expect(await status()).toBe("authentication_required");
  });

  it("fails a started migration instead of claiming it copied anything", async () => {
    const id = crypto.randomUUID();
    const [org] = await t.sql`SELECT id FROM organizations WHERE slug <> 'other'`;
    await t.sql`INSERT INTO server_migrations (id, organization_id, project_id, migration_type, status) VALUES (${id}, ${org!.id}, ${projectId}, 'backup_based', 'transferring')`;
    await migrationWorker(t.sql)();
    const [m] = await t.sql`SELECT status, failure_reason FROM server_migrations WHERE id = ${id}`;
    expect(m).toMatchObject({ status: "failed" });
    expect(m!.failure_reason).toMatch(/nothing was transferred/);
  });

  it("signs out when a connection is removed", async () => {
    asked = [];
    expect((await owner.del(`${base}/providers/connections/${connectionId}`)).status).toBe(204);
    expect(asked).toEqual(["DELETE /shockbyte/:c"]);
    expect(await status()).toBeUndefined();
  });
});
