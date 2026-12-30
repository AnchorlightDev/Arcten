import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { RunnerError, type ProviderRunnerClient } from "@arcten/core/provider-runner";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { alertNotificationDelivery } from "../../worker/src/notifications.js";
import { serverFileChecker } from "../../worker/src/server-files.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeJar } from "./jar.js";

const BAD = makeJar({ "dev/neko/nekoclient/Client.class": "" }), GOOD = makeJar({ "fabric.mod.json": "{}" });
const hash = (b: Buffer) => createHash("sha512").update(b).digest("hex");
const MINER = Buffer.from("#!/bin/sh\n./xmrig -o pool.example\n");

let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>;
let url: string, bindingId: string, org: string;
/** Every file on a pretend server, by path. */
let disk: Map<string, Buffer>, read: string[], listed: string[], broken: Map<string, RunnerError>;

const runner = {
  async listFiles(_c: string, _s: string, dir: string) {
    listed.push(dir);
    if (broken.has(dir)) throw broken.get(dir);
    const start = dir === "/" ? "/" : `${dir}/`, found = [...disk].filter(([p]) => p.startsWith(start));
    if (!found.length && dir !== "/") throw new RunnerError("not_found", "No such folder");
    return [...new Map(found.map(([p, b]) => {
      const [name, inside] = p.slice(start.length).split("/");
      return [name!, { name: name!, isDirectory: inside !== undefined, size: inside === undefined ? b.length : null, modifiedAt: hash(b).slice(0, 8) }];
    })).values()];
  },
  async downloadFile(_c: string, _s: string, path: string) {
    read.push(path);
    if (broken.has(path)) throw broken.get(path);
    return { size: disk.get(path)!.length, stream: Readable.from([disk.get(path)!]) };
  },
} as unknown as ProviderRunnerClient;

const check = (options = {}) => serverFileChecker(t.sql, runner, undefined, options)();
const again = async () => { await t.sql`UPDATE external_server_file_checks SET check_after = now()`; read = []; listed = []; return check(); };
const state = async () => (await owner.get(url)).body;
const alerts = async () => { await evaluateAlerts(t.sql); return t.sql`SELECT severity, message FROM alerts WHERE kind = 'file_malware' AND status <> 'resolved'`; };

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  org = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${org}, 'shockbyte', 'Main', 'connected') RETURNING id`;
  const [b] = await t.sql`
    INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_version, external_status, last_seen_at)
    VALUES (${org}, ${c!.id}, '11111111-2222-4333-8444-555555555555', 'Survival', 'Paper', '1.21.4', 'online', now()) RETURNING id`;
  bindingId = b!.id;
  url = `/api/v1/organizations/${org}/providers/servers/${bindingId}/file-check`;
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.sql`DELETE FROM external_server_file_checks`; await t.sql`DELETE FROM external_server_files`; await t.sql`DELETE FROM trusted_plugin_files`; await t.sql`DELETE FROM alerts`; await t.sql`DELETE FROM external_server_plugins`;
  read = []; listed = []; broken = new Map();
  disk = new Map(Object.entries({
    "/paper.jar": GOOD, "/server.properties": Buffer.from("x"), "/plugins/Test.jar": GOOD, "/plugins/sub/Inner.jar": GOOD, "/plugins/Off.jar.disabled": GOOD,
    "/logs/latest.log": Buffer.from("x"), "/world/level.dat": Buffer.from("x"), "/world/region/r.0.0.mca": Buffer.from("x"), "/world/DIM-1/region/evil.jar": GOOD, "/world/odd/x.jar": GOOD,
  }));
});

it("looks through the whole server, but not at plugins twice or at what players built", async () => {
  expect(await state()).toMatchObject({ checkedAt: null, checking: true });
  await check();
  expect(read.sort()).toEqual(["/paper.jar", "/plugins/Off.jar.disabled", "/plugins/sub/Inner.jar", "/world/odd/x.jar"]);
  expect(await state()).toEqual({ checkedAt: expect.any(String), checking: false, complete: true, error: null, filesChecked: 4, filesSkipped: 0, found: [] });
  await check();
  expect(listed.filter((p) => p === "/")).toHaveLength(1);
});

it("only reads files again that changed, or that older checks looked at", async () => {
  await check();
  disk.set("/paper.jar", MINER);
  await again();
  expect(read).toEqual(["/paper.jar"]);
  await t.sql`UPDATE external_server_files SET scan_version = 0 WHERE path = '/world/odd/x.jar'`;
  await again();
  expect(read).toEqual(["/world/odd/x.jar"]);
});

it("shows what it found and raises an alert, until the file is gone or marked as safe", async () => {
  disk.set("/plugins/sub/Inner.jar", BAD); disk.set("/run.sh", MINER);
  await check();
  expect((await state()).found).toEqual([
    { path: "/plugins/sub/Inner.jar", size: BAD.length, result: "malware", signs: [expect.stringContaining("fractureiser")], trusted: false },
    { path: "/run.sh", size: MINER.length, result: "suspicious", signs: [expect.stringContaining("cryptocurrency")], trusted: false },
  ]);
  expect(await alerts()).toMatchObject([{ severity: "critical", message: "Malware found on Survival: /plugins/sub/Inner.jar and 1 more. Its Files page says what was found." }]);
  // The notification says what was found. The address can't be opened, so nothing is sent.
  await t.sql`INSERT INTO alert_webhooks (id, name, channel_type, url_cipher, signing_cipher, key_version, created_at) VALUES (gen_random_uuid(), 'x', 'discord', '\\x00', '\\x00', 1, now() - interval '1 day')`;
  await alertNotificationDelivery(t.sql, Buffer.alloc(32))();
  const [sent] = await t.sql`SELECT payload FROM alert_deliveries`;
  expect(sent!.payload).toMatchObject({ foundCount: 2, found: [{ file: "/plugins/sub/Inner.jar", result: "malware", signs: [expect.stringContaining("fractureiser")] }, { file: "/run.sh", result: "suspicious" }] });
  await t.sql`DELETE FROM alert_webhooks`;
  disk.delete("/plugins/sub/Inner.jar");
  await again();
  expect(await alerts()).toMatchObject([{ severity: "warning", message: expect.stringContaining("Possible malware on Survival: /run.sh.") }]);
  expect((await owner.put(`${url}/trust`, { path: "/paper.jar", trusted: true })).status).toBe(409);
  expect((await owner.put(`${url}/trust`, { path: "/nothing.jar", trusted: true })).status).toBe(404);
  expect((await owner.put(`${url}/trust`, { path: "/run.sh", trusted: true })).body.found).toMatchObject([{ trusted: true }]);
  expect(await alerts()).toHaveLength(0);
  expect((await owner.put(`${url}/trust`, { path: "/run.sh", trusted: false })).body.found).toMatchObject([{ trusted: false }]);
  expect(await t.sql`SELECT 1 FROM audit_events WHERE action IN ('provider.server.file.trust', 'provider.server.file.untrust')`).toHaveLength(2);
});

it("leaves a datapack to the plugins page", async () => {
  disk.set("/world/datapacks/a.zip", BAD);
  await t.sql`INSERT INTO external_server_plugins (binding_id, file_name, sha512) VALUES (${bindingId}, 'a.zip', ${hash(BAD)})`;
  await check();
  expect((await state()).found).toEqual([]);
  expect(await alerts()).toHaveLength(0);
});

it("goes on where it stopped, one run after the other", async () => {
  for (let i = 0; i < 20 && (await check({ runMs: 0 })).checked === 0; i++) if (i < 3) expect(await state()).toMatchObject({ checking: true, checkedAt: null });
  expect(listed).toEqual(["/", "/plugins", "/world", "/plugins/sub", "/world/DIM-1", "/world/odd"]);
  expect(await state()).toMatchObject({ checking: false, complete: true, filesChecked: 4 });
});

it("tries again later when the server can't be reached, without beginning anew", async () => {
  broken.set("/plugins", new RunnerError("runner_unavailable", "No answer"));
  expect(await check()).toMatchObject({ failed: 1 });
  expect(await state()).toMatchObject({ checking: false, error: "No answer", checkedAt: null });
  expect(await check()).toEqual({ checked: 0 });
  broken.clear();
  await again();
  expect(listed).not.toContain("/");
  expect(await state()).toMatchObject({ checking: false, error: null, checkedAt: expect.any(String) });
  // Having failed once doesn't make it check everything twice.
  await check();
  expect(listed).not.toContain("/");
});

it("says so when it couldn't look at everything", async () => {
  broken.set("/world", new RunnerError("provider_error", "Broken")); broken.set("/paper.jar", new RunnerError("provider_error", "Broken"));
  await check();
  expect(await state()).toMatchObject({ complete: false, filesSkipped: 1, checkedAt: expect.any(String) });
  broken.clear();
  await again();
  expect(await state()).toMatchObject({ complete: true, filesSkipped: 0, filesChecked: 4 });
  await t.sql`UPDATE external_server_file_checks SET check_after = now()`;
  await check({ maxFolders: 2 });
  expect(await state()).toMatchObject({ complete: false });
});

it("checks again after a check that was running when someone asked", async () => {
  await check({ runMs: 0 });
  expect((await owner.post(url)).body.checking).toBe(true);
  await check();
  expect(await state()).toMatchObject({ checking: true, checkedAt: expect.any(String) });
  await check();
  expect(await state()).toMatchObject({ checking: false });
});

it("lets a viewer look but not ask for a check or mark a file as safe", async () => {
  const inv = await owner.post(`/api/v1/organizations/${org}/invitations`, { email: "viewer@anchorlight.dev", role: "viewer" });
  const viewer = client(t.app);
  expect((await viewer.get(url)).status).toBe(401);
  await viewer.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Viewer", password: "another correct horse" });
  expect((await viewer.get(url)).status).toBe(200);
  expect((await viewer.post(url)).status).toBe(403);
  expect((await viewer.put(`${url}/trust`, { path: "/run.sh", trusted: true })).status).toBe(403);
});

it("warns players for 15 minutes unless someone picked another time", async () => {
  const schedule = async () => (await owner.get(url.replace("file-check", "restart"))).body.schedule.countdownMinutes;
  expect(await schedule()).toBe(15);
  await owner.put(url.replace("file-check", "restart/schedule"), { enabled: true, useQuietest: false, time: "04:00", timeZone: "UTC", countdownMinutes: 5 });
  expect(await schedule()).toBe(5);
});
