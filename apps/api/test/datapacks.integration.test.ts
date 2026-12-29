import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { datapackFolder, datapackFromUrl, isDatapack } from "@arcten/core/datapacks";
import { RunnerError, type ProviderRunnerClient } from "@arcten/core/provider-runner";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { providerPluginChecker, providerPluginInstaller } from "../../worker/src/provider-plugins.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeClass, makeJar } from "./jar.js";

const sha512 = (b: Buffer) => createHash("sha512").update(b).digest("hex");
const pack = (text: string) => makeJar({ "pack.mcmeta": JSON.stringify({ pack: { description: text } }) });
const OLD = pack("old"), NEW = pack("new"), NEWER = pack("newer"), EDITED = pack("changed by hand");
const NAME = "Terralith_1.21.4_v2.5.0.zip", FOLDER = "/my world/datapacks", AT = `${FOLDER}/${NAME}`;

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let base: string, server: string, bindingId: string;
let upstream: Server, origin: string, siteStatus: number, asked: string[];
let versions: Record<string, unknown>[], served: Buffer;
/** Every file on a pretend server, by path. */
let disk: Map<string, Buffer>;
/** Runs before a move and may throw. "lost" does the move and then loses the answer. */
let onMove: (from: string, to: string) => "lost" | "wait" | void;
let moveWaits: () => Promise<unknown>, onList: (dir: string) => Promise<void>;
let uploadFails: boolean, cutOff: string | null;

const runner = {
  async listFiles(_c: string, _s: string, dir: string) {
    await onList(dir);
    const found = [...disk].filter(([p]) => p.startsWith(`${dir}/`));
    if (!found.length) throw new RunnerError("not_found", "No such folder");
    return [...new Map(found.map(([p, b]) => {
      const [name, inside] = p.slice(dir.length + 1).split("/");
      return [name!, { name: name!, isDirectory: inside !== undefined, size: b.length, modifiedAt: sha512(b).slice(0, 8) }];
    })).values()];
  },
  async makeDirectory() { return { ok: true as const }; },
  async moveFile(_c: string, _s: string, from: string, to: string) {
    const then = onMove(from, to), lost = then === "lost";
    if (then === "wait") await moveWaits();
    if (!disk.has(from)) throw new RunnerError("not_found", "No such file");
    disk.set(to, disk.get(from)!); disk.delete(from);
    if (lost) throw new RunnerError("runner_unavailable", "Answer lost");
    return { ok: true as const };
  },
  async downloadFile(_c: string, _s: string, path: string) {
    const b = disk.get(path);
    if (!b) throw new RunnerError("not_found", "No such file");
    if (path === cutOff) return { size: b.length, stream: Readable.from((async function* () { yield b.subarray(0, 3); throw new Error("aborted"); })()) };
    return { size: b.length, stream: Readable.from([b]) };
  },
  async uploadFile(_c: string, _s: string, path: string, body: Buffer) {
    disk.set(path, uploadFails ? body.subarray(0, 5) : body);
    if (uploadFails) throw new RunnerError("provider_error", "Disk is full");
    return { ok: true as const, bytes: body.length };
  },
  async deleteFile(_c: string, _s: string, path: string) { disk.delete(path); return { ok: true as const }; },
} as unknown as ProviderRunnerClient;

let check: ReturnType<typeof providerPluginChecker>, install: ReturnType<typeof providerPluginInstaller>;
const checkNow = async () => { await t.sql`UPDATE external_server_plugin_checks SET check_after = now()`; return check(); };
const state = async () => (await owner.get(`${server}/plugins`)).body;
const datapack = async (file = NAME) => (await state()).plugins.find((p: { file: string }) => p.file === file);
const approve = async (file = NAME) => {
  const p = await datapack(file);
  return (await owner.post(`${base}/providers/plugins/update`, { servers: [{ bindingId, plugins: [{ file, versionId: p.latestVersionId }] }], restart: "none" })).body.results[0];
};
/** Files on the pretend server other than the ones every test starts with. */
const leftovers = () => [...disk.keys()].filter((p) => ![AT, "/server.properties", "/plugins/Test.jar"].includes(p));

const version = (id: string, number: string, zip: Buffer, date: string, type = "release") => ({
  id, project_id: "AAAA", version_number: number, version_type: type, date_published: date,
  files: [{ url: `${origin}/files/${id}`, filename: `Terralith_${number}.zip`, primary: true, hashes: { sha512: sha512(zip) } }],
});

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    asked.push(req.url!);
    const path = req.url!.split("?")[0]!;
    let body: unknown;
    if (path === "/v2/version_files") {
      const { hashes } = JSON.parse(Buffer.concat(chunks).toString()) as { hashes: string[] };
      body = Object.fromEntries((versions as ReturnType<typeof version>[]).flatMap((v) => (hashes.includes(v.files[0]!.hashes.sha512) ? [[v.files[0]!.hashes.sha512, v]] : [])));
    } else if (/^\/v2\/project\/(AAAA|terralith)$/.test(path)) body = { id: "AAAA", slug: "terralith", title: "Terralith", icon_url: null };
    else if (/^\/v2\/project\/(AAAA|terralith)\/version$/.test(path)) body = versions;
    else if (path.startsWith("/files/")) body = served;
    res.writeHead(siteStatus !== 200 ? siteStatus : body === undefined ? 404 : 200).end(Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.ARCTEN_MODRINTH_API = process.env.ARCTEN_HANGAR_API = origin;
  t = await setupTestApp();
  owner = client(t.app);
  const org = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  base = `/api/v1/organizations/${org}`;
  const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${org}, 'shockbyte', 'Main', 'connected') RETURNING id`;
  const [b] = await t.sql`
    INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_version, external_status, last_seen_at)
    VALUES (${org}, ${c!.id}, '11111111-2222-4333-8444-555555555555', 'Survival', 'Paper', '1.21.4', 'online', now()) RETURNING id`;
  bindingId = b!.id;
  server = `${base}/providers/servers/${bindingId}`;
  check = providerPluginChecker(t.sql, runner);
  install = providerPluginInstaller(t.sql, runner);
});
afterAll(async () => {
  delete process.env.ARCTEN_MODRINTH_API; delete process.env.ARCTEN_HANGAR_API;
  await t.close();
  await new Promise((r) => upstream.close(r));
});
beforeEach(async () => {
  for (const table of ["external_server_plugins", "external_server_plugin_checks", "external_plugin_links", "external_plugin_updates", "external_plugin_previous", "trusted_plugin_files", "alerts"]) await t.sql`DELETE FROM ${t.sql(table)}`;
  await t.sql`UPDATE external_server_bindings SET external_software = 'Paper', external_version = '1.21.4', plugin_auto_update = false, last_seen_at = now()`;
  disk = new Map([["/server.properties", Buffer.from("motd=Hi\r\nlevel-name=my world\r\n")], [AT, OLD], ["/plugins/Test.jar", makeJar({ "plugin.yml": "name: Test\nversion: 1.0\n" })]]);
  versions = [version("v1", "2.5.0", OLD, "2026-01-01"), version("v2", "2.6.0", NEW, "2026-02-01"), version("v3", "3.0.0-beta", NEWER, "2026-03-01", "beta")];
  served = NEW; siteStatus = 200; asked = []; onMove = () => {}; onList = async () => {}; moveWaits = async () => {}; uploadFails = false; cutOff = null;
});

describe("finding datapacks", () => {
  it("reads the world's folder from server.properties and never leaves the server's own", () => {
    expect(datapackFolder("level-name=survival\n")).toBe("/survival/datapacks");
    expect(datapackFolder("motd=x\nlevel-name=worlds/main\r\n")).toBe("/worlds/main/datapacks");
    expect(datapackFolder("level-name=\n")).toBe("/world/datapacks");
    expect(datapackFolder("")).toBe("/world/datapacks");
    // Java writes some characters with a backslash, and the last of two settings counts.
    expect(datapackFolder("level-name=Ben\\'s world\\: caf\\u00e9\n")).toBe("/Ben's world: caf\u00e9/datapacks");
    expect(datapackFolder("level-name=old\nlevel-name=new\n")).toBe("/new/datapacks");
    for (const bad of ["..\\u002fother", "a\\\\b", "../other", "/etc", "a/../../b", "-rf", "a//b"]) expect(datapackFolder(`level-name=${bad}`)).toBeNull();
  });
  it("knows a datapack from another zip, and a datapack's page from another address", () => {
    expect(isDatapack(OLD)).toBe(true);
    expect(isDatapack(makeJar({ "Terralith/pack.mcmeta": "{}" }))).toBe(false);
    expect(isDatapack(Buffer.from("not a zip"))).toBe(false);
    expect(datapackFromUrl("https://modrinth.com/datapack/terralith/versions")).toBe("terralith");
    expect(datapackFromUrl("https://modrinth.com.evil.example/datapack/terralith")).toBeNull();
    expect(datapackFromUrl("https://modrinth.com/modpack/terralith")).toBeNull();
  });
  it("lists them beside the plugins with the newest finished version for the server's Minecraft version", async () => {
    disk.set(`${FOLDER}/bukkit/pack.mcmeta`, Buffer.from("{}"));
    disk.set(`${FOLDER}/other.zip`, makeJar({ "readme.txt": "no" }));
    await check();
    const s = await state();
    expect(s.error).toBeNull();
    expect(s.plugins.map((p: { file: string }) => p.file)).toEqual(["Test.jar", "other.zip", NAME]);
    expect(await datapack()).toMatchObject({ kind: "datapack", name: "Terralith", version: "2.5.0", latestVersion: "2.6.0", updateAvailable: true, installable: true, autoUpdate: false, source: { matchedBy: "checksum", url: "https://modrinth.com/datapack/terralith" } });
    expect(await datapack("other.zip")).toMatchObject({ name: null, updateAvailable: false, source: null });
    const query = new URL(asked.find((u) => u.includes("/project/AAAA/version"))!, origin).searchParams;
    expect([query.get("loaders"), query.get("game_versions")]).toEqual(['["datapack"]', '["1.21.4"]']);
  });
  it("tells versions apart by when they came out, not by their number", async () => {
    versions = [version("v1", "2.5.0", OLD, "2026-01-01"), version("v0", "2.6.0", NEW, "2025-12-01")];
    await check();
    // The server's file is the newest one, whatever the numbers say.
    expect(await datapack()).toMatchObject({ updateAvailable: false });
    versions = [version("v1", "2.5.0", OLD, "2026-01-01"), version("v2", "2.5.0", NEW, "2026-02-01")];
    await checkNow();
    expect(await datapack()).toMatchObject({ version: "2.5.0", latestVersion: "2.5.0", updateAvailable: true });
  });
  it("offers nothing when the Minecraft version isn't known, and doesn't look on a proxy", async () => {
    await t.sql`UPDATE external_server_bindings SET external_version = NULL`;
    await check();
    expect(await datapack()).toMatchObject({ updateAvailable: false, latestVersion: null, note: expect.stringContaining("Minecraft version") });
    await t.sql`DELETE FROM external_server_plugins`;
    await t.sql`UPDATE external_server_bindings SET external_software = 'Velocity'`;
    await checkNow();
    expect(await datapack()).toBeUndefined();
  });
  it("keeps what it knew while Modrinth is down, and forgets a datapack that is gone", async () => {
    await check();
    siteStatus = 503;
    await checkNow();
    expect(await datapack()).toMatchObject({ version: "2.5.0", updateAvailable: true });
    expect((await state()).error).toContain("Modrinth");
    siteStatus = 200;
    disk.delete(AT);
    await checkNow();
    expect(await datapack()).toBeUndefined();
    expect((await state()).plugins).toHaveLength(1);
  });
});

describe("updating a datapack", () => {
  it("still updates others by itself when the datapacks can't be read", async () => {
    await check();
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    cutOff = "/server.properties";
    await checkNow();
    const s = await state();
    expect(s.error).toBe("The datapacks couldn't be read.");
    expect(s.plugins).toHaveLength(2);
    expect(s.update).toMatchObject({ status: "queued" });
  });
  it("replaces it under the same name, and can put the old one back", async () => {
    await check();
    expect(await approve()).toMatchObject({ started: true });
    await install();
    expect(disk.get(AT)).toEqual(NEW);
    expect(leftovers()).toEqual([expect.stringMatching(/^\/arcten-old-plugins\//)]);
    expect((await state()).update.items[0]).toMatchObject({ status: "done", title: "Terralith", name: NAME, newFile: NAME });
    await checkNow();
    expect(await datapack()).toMatchObject({ version: "2.6.0", updateAvailable: false, previous: { version: "2.5.0" } });

    expect((await owner.post(`${server}/plugins/undo`, { files: [NAME], restart: "none" })).status).toBe(200);
    await install();
    expect(disk.get(AT)).toEqual(OLD);
    expect(leftovers()).toEqual([]);
    await checkNow();
    expect(await datapack()).toMatchObject({ version: "2.5.0", updateAvailable: true, previous: null });
  });
  it("doesn't undo an update once the file was replaced by hand, and never deletes that file", async () => {
    await check(); await approve(); await install();
    // Before a check has seen it, and after.
    disk.set(AT, EDITED);
    expect((await owner.post(`${server}/plugins/undo`, { files: [NAME], restart: "none" })).status).toBe(200);
    await install();
    expect((await state()).update.items[0]).toMatchObject({ status: "failed", error: expect.stringContaining("nothing to undo") });
    expect(disk.get(AT)).toEqual(EDITED);
    await checkNow();
    expect(await datapack()).toMatchObject({ previous: null });
    expect((await owner.post(`${server}/plugins/undo`, { files: [NAME], restart: "none" })).status).toBe(409);
    expect(disk.get(AT)).toEqual(EDITED);
  });
  it("keeps a datapack's settings when a check looks while it is being replaced", async () => {
    await check();
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    await approve();
    // The old file is out and the new one isn't in yet: that is the moment a check that began earlier reads the folder.
    let look!: () => void, begin!: () => void;
    const mayLook = new Promise<void>((r) => { look = r; }), began = new Promise<void>((r) => { begin = r; });
    onList = async (dir) => { if (dir === FOLDER) { onList = async () => {}; begin(); await mayLook; } };
    await t.sql`UPDATE external_server_plugin_checks SET check_after = now()`;
    const checking = check();
    await began;
    onMove = (from) => { if (from.endsWith(".new")) { look(); return "wait"; } };
    moveWaits = () => checking;
    await install();
    await checkNow();
    expect(await datapack()).toMatchObject({ version: "2.6.0", autoUpdate: true });
  });
  it("says to look for the datapack when an update was cut off", async () => {
    await check(); await approve();
    await t.sql`UPDATE external_plugin_updates SET status = 'installing', started_at = now() - interval '20 minutes'`;
    await install();
    expect((await state()).update).toMatchObject({ status: "failed", note: expect.stringContaining("arcten-old-plugins") });
  });
  it("refuses a file that isn't the one Modrinth describes, or a version nobody approved", async () => {
    await check();
    served = EDITED;
    await approve(); await install();
    expect((await state()).update.items[0]).toMatchObject({ status: "failed", error: expect.stringContaining("checksum") });
    const plain = served = makeJar({ "readme.txt": "no" });
    versions = [versions[0]!, version("v2", "2.6.0", plain, "2026-02-01")];
    await approve(); await install();
    expect((await state()).update.items[0].error).toContain("isn't a datapack");
    await approve();
    versions = [...versions, version("v4", "2.7.0", NEWER, "2026-04-01")];
    await install();
    expect((await state()).update.items[0].error).toContain("2.7.0 has replaced 2.6.0");
    expect(disk.get(AT)).toEqual(OLD);
    expect(leftovers()).toEqual([]);
  });
  it("leaves the old one in place when the server refuses a step", async () => {
    await check();
    const tryIt = async () => { await approve(); await install(); return (await state()).update.items[0]; };
    uploadFails = true;
    expect(await tryIt()).toMatchObject({ status: "failed", error: "Disk is full" });
    uploadFails = false;
    onMove = (from) => { if (from === AT) throw new RunnerError("provider_error", "Locked"); };
    expect((await tryIt()).error).toContain("nothing was changed");
    onMove = (from) => { if (from.endsWith(".new")) throw new RunnerError("provider_error", "Locked"); };
    expect((await tryIt()).error).toContain("the old one was put back");
    expect(disk.get(AT)).toEqual(OLD);
    expect(leftovers()).toEqual([]);
  });
  it("says where the old one is when it can't be put back", async () => {
    await check();
    onMove = (from) => { if (from !== AT) throw new RunnerError("provider_error", "Locked"); };
    await approve(); await install();
    const { error } = (await state()).update.items[0];
    const [aside] = leftovers().filter((p) => p.startsWith("/arcten-old-plugins/"));
    expect(error).toContain(`Move it back from ${aside} to ${FOLDER}`);
    expect(disk.get(aside!)).toEqual(OLD);
  });
  it("carries on when a move worked but its answer was lost", async () => {
    await check();
    onMove = () => "lost";
    await approve(); await install();
    expect((await state()).update.items[0]).toMatchObject({ status: "done" });
    expect(disk.get(AT)).toEqual(NEW);
  });
  it("updates by itself only where that was turned on for the datapack", async () => {
    await check();
    await owner.put(`${server}/plugins/auto-update`, { enabled: true });
    await checkNow();
    expect((await state()).update).toBeNull();
    expect(await datapack()).toMatchObject({ autoUpdate: false });
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    await checkNow(); await install();
    expect(disk.get(AT)).toEqual(NEW);
    // The setting outlives the update.
    await checkNow();
    expect(await datapack()).toMatchObject({ autoUpdate: true, version: "2.6.0" });
  });
});

describe("linking a datapack to its page", () => {
  it("offers the newest version for a file Modrinth doesn't know, but never installs it unasked", async () => {
    disk.set(AT, EDITED);
    await check();
    expect(await datapack()).toMatchObject({ name: NAME.replace(".zip", ""), source: null, updateAvailable: false });
    expect((await owner.put(`${server}/plugins/link`, { file: NAME, url: "https://hangar.papermc.io/a/b" })).status).toBe(400);
    expect((await owner.put(`${server}/plugins/link`, { file: NAME, url: "https://modrinth.com/datapack/nothing-here" })).status).toBe(400);
    expect((await owner.put(`${server}/plugins/link`, { file: NAME, url: "modrinth.com/datapack/terralith" })).status).toBe(200);
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    await checkNow();
    expect(await datapack()).toMatchObject({ name: "Terralith", version: null, latestVersion: "2.6.0", updateAvailable: true, source: { matchedBy: "link" }, note: expect.stringContaining("can't tell which version") });
    expect((await state()).update).toBeNull();
    await approve(); await install(); await checkNow();
    // Now the file is known, though the link has the project's name and not its id.
    expect(await datapack()).toMatchObject({ version: "2.6.0", updateAvailable: false, note: null });
  });
});

describe("malware", () => {
  const TEST = "/plugins/Test.jar", BAD = makeJar({ "plugin.yml": "name: Test\nversion: 1.0\n", "plugin-config.bin": "x" });
  const DOUBTFUL = (text: string) => makeJar({ "pack.mcmeta": "{}", "a/B.class": makeClass({ strings: [text, "setOp"], calls: ["java/lang/reflect/Method.invoke"] }) });
  const alerts = async () => { await evaluateAlerts(t.sql); return t.sql`SELECT severity, message FROM alerts WHERE kind = 'plugin_malware' AND status <> 'resolved'`; };
  const trust = (file: string, trusted: boolean) => owner.put(`${server}/plugins/trust`, { file, trusted });

  it("shows what was found and raises an alert until the file is gone", async () => {
    await check();
    expect(await datapack("Test.jar")).toMatchObject({ scan: { result: "clean", signs: [], trusted: false } });
    expect(await alerts()).toHaveLength(0);
    disk.set(TEST, BAD);
    await checkNow();
    expect(await datapack("Test.jar")).toMatchObject({ scan: { result: "malware", signs: [expect.stringContaining("Skyrage")] } });
    expect(await alerts()).toMatchObject([{ severity: "critical", message: expect.stringContaining("Test.jar") }]);
    disk.delete(TEST); disk.set("/plugins/Other.jar", makeJar({ "plugin.yml": "name: Other\nversion: 1\n" }));
    await checkNow();
    expect(await alerts()).toHaveLength(0);
  });
  it("looks again at files last seen by older checks, and keeps their settings", async () => {
    await check();
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    await t.sql`UPDATE external_server_plugins SET scan_version = NULL, scan_result = NULL`;
    await checkNow();
    expect(await datapack()).toMatchObject({ autoUpdate: true, scan: { result: "clean" } });
    expect((await t.sql`SELECT 1 FROM external_server_plugins WHERE scan_version IS NULL`)).toHaveLength(0);
  });
  it("stops warning about the exact file someone marked as safe, and only that one", async () => {
    disk.set(TEST, BAD);
    await check();
    expect((await trust(NAME, true)).status).toBe(409);
    expect((await trust("Nothing.jar", true)).status).toBe(404);
    expect((await trust("Test.jar", true)).status).toBe(200);
    expect(await datapack("Test.jar")).toMatchObject({ scan: { result: "malware", trusted: true } });
    expect(await alerts()).toHaveLength(0);
    disk.set(TEST, makeJar({ "plugin.yml": "name: Test\nversion: 1.1\n", "plugin-config.bin": "x" }));
    await checkNow();
    expect(await datapack("Test.jar")).toMatchObject({ scan: { trusted: false } });
    expect(await alerts()).toHaveLength(1);
    disk.set(TEST, BAD);
    await checkNow();
    expect((await trust("Test.jar", false)).body.plugins.find((p: { file: string }) => p.file === "Test.jar").scan.trusted).toBe(false);
    expect(await t.sql`SELECT 1 FROM audit_events WHERE action IN ('provider.plugin.trust', 'provider.plugin.untrust')`).toHaveLength(2);
  });
  it("never installs a new version that is malware, even an approved one", async () => {
    served = makeJar({ "pack.mcmeta": "{}", "plugin-config.bin": "x" });
    versions[1] = version("v2", "2.6.0", served, "2026-02-01");
    await check(); await approve(); await install();
    expect((await state()).update.items[0]).toMatchObject({ status: "failed", error: expect.stringContaining("contains malware") });
    expect(disk.get(AT)).toEqual(OLD);
    expect(leftovers()).toEqual([]);
  });
  it("leaves a doubtful new version to a person", async () => {
    served = DOUBTFUL("one");
    versions[1] = version("v2", "2.6.0", served, "2026-02-01");
    await check();
    await owner.put(`${server}/plugins/auto-update`, { file: NAME, enabled: true });
    await checkNow(); await install();
    expect((await state()).update.items[0]).toMatchObject({ status: "failed", error: expect.stringContaining("signs of malware") });
    expect(disk.get(AT)).toEqual(OLD);
    expect((await approve()).started).toBe(true);
    await install();
    expect(disk.get(AT)).toEqual(served);
    expect(await datapack()).toMatchObject({ version: "2.6.0", scan: { result: "suspicious" } });
    expect(await alerts()).toMatchObject([{ severity: "warning" }]);
  });
});
