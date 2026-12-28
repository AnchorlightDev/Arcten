import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RunnerError, type ProviderRunnerClient } from "@arcten/core/provider-runner";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { pluginLoadProblem, providerPluginChecker, providerPluginInstaller, providerPluginWatcher } from "../../worker/src/provider-plugins.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeJar } from "./jar.js";

const SERVER = "11111111-2222-4333-8444-555555555555";
const hash = (a: string, b: Buffer) => createHash(a).update(b).digest("hex");
const plugin = (name: string, version: string, website?: string) => makeJar({ "plugin.yml": `name: ${name}\nversion: ${version}\n${website ? `website: ${website}\n` : ""}` });

const ESS_OLD = plugin("Essentials", "2.22.0"), ESS_NEW = plugin("Essentials", "2.22.1");
const VIA_OLD = plugin("ViaVersion", "5.12.3"), VIA_NEW = plugin("ViaVersion", "5.13.2");
const CHAT_OLD = plugin("ChatThing", "1.0", "https://www.spigotmc.org/resources/chat-thing.777/"), CHAT_NEW = plugin("ChatThing", "1.1");
const VANISH = plugin("PremiumVanish", "2.10.3", "https://www.spigotmc.org/resources/premiumvanish.14404/");
const CUSTOM = plugin("CustomThing", "1.0.0");

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let base: string, org: string, bindingId: string, server: string;
let upstream: Server, origin: string;
/** What the pretend sites answer, by path without its query. A function gets the request's body. A missing path is a 404. */
let site: Record<string, unknown>;
let siteStatus: number;
let siteAsked: string[];

/** The plugins folder of a pretend server, behind the parts of the runner the worker uses. */
let files: Map<string, Buffer>;
/** Jars that updates moved aside, by path, and the server's log. */
let aside: Map<string, Buffer>, log: string;
let calls: string[];
/** Calls that fail, as "verb name". */
let broken: Set<string>;
/** Uploads that arrive although their answer is lost. */
let answerLost: Set<string>;
/** Runs while a jar is being uploaded. */
let duringUpload: ((name: string) => Promise<unknown>) | null;
const runner = {
  async listFiles(_c: string, _s: string, dir: string) {
    if (dir !== "/plugins") {
      if (!aside.size) throw new RunnerError("not_found", "No such folder");
      return [...aside].map(([path, b]) => ({ name: path.split("/").pop()!, isDirectory: false, size: b.length, modifiedAt: null }));
    }
    calls.push("list");
    if (broken.has("list")) throw new RunnerError("provider_error", "Panel is down");
    return [{ name: "Essentials", isDirectory: true, size: null, modifiedAt: null }, { name: "readme.txt", isDirectory: false, size: 3, modifiedAt: null },
      ...[...files].map(([name, b]) => ({ name, isDirectory: false, size: b.length, modifiedAt: hash("md5", b) }))];
  },
  async makeDirectory() { return { ok: true as const }; },
  async moveFile(_c: string, _s: string, from: string, to: string) {
    const name = (from.startsWith("/plugins/") ? from : to).replace("/plugins/", "");
    calls.push(`${from.startsWith("/plugins/") ? "keep" : "back"} ${name}`);
    if (broken.has(`mv ${name}`)) throw new RunnerError("provider_error", "Can't move files");
    const here = from.startsWith("/plugins/") ? files : aside, there = to.startsWith("/plugins/") ? files : aside, key = (path: string) => path.replace("/plugins/", "");
    if (!here.has(key(from))) throw new RunnerError("not_found", "No such file");
    there.set(key(to), here.get(key(from))!); here.delete(key(from));
    return { ok: true as const };
  },
  async downloadFile(_c: string, _s: string, path: string) {
    if (path === "/logs/latest.log") return { size: log.length, stream: Readable.from([Buffer.from(log)]) };
    // No world yet, so no datapacks. Those have their own tests.
    if (path === "/server.properties") throw new RunnerError("not_found", "No such file");
    const name = path.replace("/plugins/", "");
    calls.push(`get ${name}`);
    return { size: files.get(name)!.length, stream: Readable.from([files.get(name)!]) };
  },
  async uploadFile(_c: string, _s: string, path: string, body: Buffer) {
    const name = path.replace("/plugins/", "");
    calls.push(`put ${name}`);
    if (broken.has(`put ${name}`)) throw new RunnerError("provider_error", "Disk is full");
    await duringUpload?.(name);
    files.set(name, body);
    if (answerLost.has(name)) throw new RunnerError("runner_unavailable", "Arcten's provider service isn't running.");
    return { ok: true as const, bytes: body.length };
  },
  async deleteFile(_c: string, _s: string, path: string) {
    const name = path.replace("/plugins/", "");
    calls.push(`del ${name}`);
    if (broken.has(`del ${name}`)) throw new RunnerError("provider_error", "File is locked");
    files.delete(name); aside.delete(name);
    return { ok: true as const };
  },
} as unknown as ProviderRunnerClient;

let watch: ReturnType<typeof providerPluginWatcher>, check: ReturnType<typeof providerPluginChecker>, install: ReturnType<typeof providerPluginInstaller>;
const checkNow = async () => { await t.sql`UPDATE external_server_plugin_checks SET check_after = now()`; return check(); };
const state = async () => (await owner.get(`${server}/plugins`)).body;
const one = async (name: string) => (await state()).plugins.find((p: { name: string }) => p.name === name);
const approve = async (names: string[], more: Record<string, unknown> = {}) => {
  const { plugins } = await state();
  return owner.post(`${base}/providers/plugins/update`, {
    servers: [{ bindingId, plugins: names.map((n) => plugins.find((p: { name: string }) => p.name === n)).map((p) => ({ file: p.file, versionId: p.latestVersionId })) }], restart: "none", ...more,
  });
};

const version = (id: string, number: string, file: string, jar: Buffer, type = "release", date = "2026-01-01") => ({
  id, project_id: "ess", version_number: number, version_type: type, date_published: date, game_versions: ["1.21.4"],
  files: [{ url: `${origin}/files/extra.jar`, filename: "EssentialsXChat-2.22.1.jar", primary: false, hashes: { sha512: "00" } }, { url: `${origin}/files/${file}`, filename: file, primary: true, hashes: { sha512: hash("sha512", jar) } }],
});

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    siteAsked.push(req.url!);
    const known = site[req.url!.split("?")[0]!];
    const body = typeof known === "function" ? known(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null) : known;
    res.writeHead(siteStatus !== 200 ? siteStatus : body === undefined ? 404 : 200).end(Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.ARCTEN_MODRINTH_API = process.env.ARCTEN_HANGAR_API = process.env.ARCTEN_SPIGET_API = process.env.ARCTEN_PGM_API = process.env.ARCTEN_GITHUB_API = origin;

  t = await setupTestApp();
  owner = client(t.app);
  org = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  base = `/api/v1/organizations/${org}`;
  const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${org}, 'shockbyte', 'Main', 'connected') RETURNING id`;
  const [b] = await t.sql`
    INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_version, external_status, last_seen_at)
    VALUES (${org}, ${c!.id}, ${SERVER}, 'Lobby', 'Paper', '1.21.4', 'online', now()) RETURNING id`;
  bindingId = b!.id;
  server = `${base}/providers/servers/${bindingId}`;
  check = providerPluginChecker(t.sql, runner);
  install = providerPluginInstaller(t.sql, runner);
  watch = providerPluginWatcher(t.sql, runner);
});
afterAll(async () => {
  for (const k of ["MODRINTH", "HANGAR", "SPIGET", "PGM", "GITHUB"]) delete process.env[`ARCTEN_${k}_API`];
  await t.close();
  await new Promise((r) => upstream.close(r));
});

beforeEach(async () => {
  for (const table of ["external_server_plugins", "external_server_plugin_checks", "external_plugin_links", "external_plugin_updates", "external_plugin_previous", "alerts", "external_server_restarts", "external_server_player_samples"]) await t.sql`DELETE FROM ${t.sql(table)}`;
  await t.sql`UPDATE external_server_bindings SET external_status = 'online', external_software = 'Paper', last_seen_at = now()`;
  files = new Map([["EssentialsX-2.22.0.jar", ESS_OLD], ["ViaVersion-5.12.3.jar", VIA_OLD], ["ChatThing.jar", CHAT_OLD], ["PremiumVanish.jar", VANISH], ["custom.jar", CUSTOM]]);
  aside = new Map(); log = "";
  calls = []; siteAsked = []; broken = new Set(); answerLost = new Set(); duringUpload = null; siteStatus = 200;
  const viaDownload = { fileInfo: { name: "ViaVersion-5.13.2.jar", sha256Hash: hash("sha256", VIA_NEW) }, downloadUrl: `${origin}/files/ViaVersion-5.13.2.jar`, externalUrl: null };
  site = {
    "/v2/version_files": (q: { hashes: string[] }) => (q.hashes.includes(hash("sha512", ESS_OLD)) ? { [hash("sha512", ESS_OLD)]: version("e0", "2.22.0", "EssentialsX-2.22.0.jar", ESS_OLD) } : {}),
    "/v2/project/ess": { title: "EssentialsX", slug: "essentialsx", icon_url: "https://cdn.modrinth.com/data/ess/icon.webp" },
    "/v2/project/ess/version": [version("e2", "2.23.0-beta", "EssentialsX-2.23.0.jar", ESS_NEW, "beta", "2026-03-01"), version("e1", "2.22.1", "EssentialsX-2.22.1.jar", ESS_NEW, "release", "2026-02-01"), version("e0", "2.22.0", "EssentialsX-2.22.0.jar", ESS_OLD)],
    "/files/EssentialsX-2.22.1.jar": ESS_NEW,
    [`/api/v1/versions/hash/${hash("sha256", VIA_OLD)}`]: { namespace: { owner: "ViaVersion", slug: "ViaVersion" } },
    "/api/v1/projects/ViaVersion": { name: "ViaVersion", avatarUrl: "https://tracker.example/pixel.png", namespace: { owner: "ViaVersion", slug: "ViaVersion" } },
    "/api/v1/projects/ViaVersion/versions": { result: [{ id: 9, name: "5.13.2", createdAt: "2026-02-01", channel: { name: "Release" }, downloads: { PAPER: viaDownload } }] },
    "/files/ViaVersion-5.13.2.jar": VIA_NEW,
    "/v2/resources/777": { name: "Chat Thing", icon: { url: "data/resource_icons/0/777.jpg?1" }, premium: false, external: false, file: { type: ".jar" } },
    "/v2/resources/777/versions/latest": { id: 70, name: "1.1" },
    "/v2/resources/777/download": CHAT_NEW,
    "/v2/resources/14404": { name: "PremiumVanish", premium: true, external: false, file: { type: ".jar" } },
    "/v2/resources/14404/versions/latest": { id: 71, name: "2.11.0" },
  };
});

describe("finding plugin updates", () => {
  it("matches plugins by checksum or by the page they name, and finds newer finished versions", async () => {
    expect((await state())).toMatchObject({ supported: true, plugins: [], checking: true });
    expect(await check()).toEqual({ checked: 1, failed: 0 });
    const s = await state();
    expect(s).toMatchObject({ checking: false, error: null, update: null, quietTime: null });
    expect(s.plugins).toHaveLength(5);
    // The beta is newer, but isn't offered. Its extra jar isn't taken for the plugin either.
    expect(await one("Essentials")).toMatchObject({ version: "2.22.0", latestVersion: "2.22.1", latestVersionId: "e1", updateAvailable: true, installable: true, source: { site: "modrinth", title: "EssentialsX", url: "https://modrinth.com/plugin/essentialsx", matchedBy: "checksum" } });
    expect(await one("ViaVersion")).toMatchObject({ latestVersion: "5.13.2", updateAvailable: true, source: { site: "hangar", url: "https://hangar.papermc.io/ViaVersion/ViaVersion", matchedBy: "checksum" } });
    expect(await one("ChatThing")).toMatchObject({ latestVersion: "1.1", updateAvailable: true, installable: true, source: { site: "spigot", matchedBy: "website" } });
    expect(await one("PremiumVanish")).toMatchObject({ latestVersion: "2.11.0", updateAvailable: true, installable: false, note: expect.stringContaining("paid plugin") });
    expect(await one("CustomThing")).toMatchObject({ source: null, updateAvailable: false, latestVersion: null });
    // A logo is only taken from the site's own image host.
    const logos = Object.fromEntries(s.plugins.map((p: { name: string; source: { iconUrl: string | null } | null }) => [p.name, p.source?.iconUrl]));
    expect(logos).toMatchObject({ Essentials: "https://cdn.modrinth.com/data/ess/icon.webp", ViaVersion: null, ChatThing: "https://www.spigotmc.org/data/resource_icons/0/777.jpg?1" });
    // Only versions for this server's Minecraft version were asked for.
    expect(siteAsked.find((u) => u.startsWith("/v2/project/ess/version?"))).toContain(encodeURIComponent('["1.21.4"]'));
    expect(calls.some((c) => c.startsWith("put") || c.startsWith("del"))).toBe(false);

    const all = (await owner.get(`${base}/providers/plugins/updates`)).body;
    expect(all).toMatchObject([{ bindingId, name: "Lobby", busy: false }]);
    expect(all[0].plugins.map((p: { name: string }) => p.name)).toEqual(["ChatThing", "Essentials", "PremiumVanish", "ViaVersion"]);
  });

  it("reads a jar once, again when it changes, and forgets one that is gone", async () => {
    await check();
    calls = [];
    expect(await check()).toEqual({ checked: 0, failed: 0 }); // not due yet
    await checkNow();
    expect(calls).toEqual(["list"]);
    files.set("EssentialsX-2.22.0.jar", ESS_NEW);
    files.delete("custom.jar");
    calls = [];
    await checkNow();
    expect(calls).toEqual(["list", "get EssentialsX-2.22.0.jar"]);
    expect(await one("Essentials")).toMatchObject({ version: "2.22.1", source: null, updateAvailable: false });
    expect(await one("CustomThing")).toBeUndefined();
  });

  it("keeps what it knew when a site or the server can't be reached", async () => {
    await check();
    siteStatus = 503;
    expect(await checkNow()).toEqual({ checked: 0, failed: 1 });
    expect((await state()).error).toMatch(/returned HTTP 503/);
    expect(await one("Essentials")).toMatchObject({ latestVersion: "2.22.1", updateAvailable: true, source: { site: "modrinth" } });
    broken.add("list");
    await checkNow();
    expect(await state()).toMatchObject({ error: "Panel is down", checking: false });
    expect((await state()).plugins).toHaveLength(5);
  });

  it("links a plugin to its page by hand, for every server, and unlinks it", async () => {
    await check();
    const link = (url: string, file = "custom.jar") => owner.put(`${server}/plugins/link`, { file, url });
    expect((await link("https://example.com/plugin/ess")).body.error.message).toContain("Paste the address");
    expect((await link("https://modrinth.com/plugin/nothing-here")).body.error.message).toBe("There is no plugin at that address.");
    expect((await link("https://modrinth.com/plugin/ess", "other.jar")).status).toBe(404);
    const r = await link("modrinth.com/plugin/ess");
    expect(r.status).toBe(200);
    expect(r.body.checking).toBe(true);
    await check();
    expect(await one("CustomThing")).toMatchObject({ source: { site: "modrinth", matchedBy: "link" }, updateAvailable: true, latestVersion: "2.22.1" });

    // The page belongs to another plugin, so its file is refused and nothing changes on the server.
    await approve(["CustomThing"]);
    calls = [];
    await install();
    expect((await state()).update).toMatchObject({ status: "failed", items: [{ status: "failed", error: expect.stringContaining("different plugin (Essentials)") }] });
    expect(calls).toEqual(["list"]);

    expect((await owner.del(`${server}/plugins/link?file=custom.jar`)).status).toBe(200);
    await check();
    expect((await one("CustomThing")).source).toBeNull();
    expect((await owner.del(`${server}/plugins/link?file=custom.jar`)).status).toBe(404);
  });
});

describe("installing approved updates", () => {
  beforeEach(async () => { await check(); calls = []; });

  it("puts the new jar up before taking the old one off, then restarts after a warning", async () => {
    const r = await approve(["Essentials", "ViaVersion", "ChatThing"], { restart: "now", delayMinutes: 2 });
    expect(r.body.results).toEqual([{ bindingId, name: "Lobby", started: true, error: null }]);
    expect((await approve(["Essentials"])).body.results[0]).toMatchObject({ started: false, error: expect.stringContaining("already under way") });
    await install();
    // SpigotMC doesn't name its files, and the old name must not be reused while the server has that file open.
    expect(calls).toEqual(["list", "put EssentialsX-2.22.1.jar", "keep EssentialsX-2.22.0.jar", "put ViaVersion-5.13.2.jar", "keep ViaVersion-5.12.3.jar", "put ChatThing-1.1.jar", "keep ChatThing.jar"]);
    expect(files.get("EssentialsX-2.22.1.jar")!.equals(ESS_NEW)).toBe(true);
    const u = (await state()).update;
    expect(u).toMatchObject({ status: "done", restart: "now", note: null, requestedBy: expect.any(String) });
    expect(u.items.map((i: { status: string }) => i.status)).toEqual(["done", "done", "done"]);
    const [restart] = await t.sql`SELECT source, reason, countdown_seconds, status FROM external_server_restarts`;
    expect(restart).toEqual({ source: "manual", reason: "plugin updates", countdown_seconds: 120, status: "pending" });
    await check();
    expect(await one("Essentials")).toMatchObject({ file: "EssentialsX-2.22.1.jar", version: "2.22.1", updateAvailable: false, source: { site: "modrinth" } });
    expect(await one("ChatThing")).toMatchObject({ updateAvailable: false });
    const audits = await t.sql`SELECT action, outcome FROM audit_events WHERE action LIKE 'provider.plugin.update%' AND target_id = ${bindingId} ORDER BY occurred_at DESC LIMIT 4`;
    expect(audits.filter((a) => a.action === "provider.plugin.update" && a.outcome === "success")).toHaveLength(3);
  });

  it("says in the list how far an update is, and for a while how it went", async () => {
    const listed = async () => (await owner.get(`${base}/providers/plugins/updates`)).body;
    expect((await listed())[0]).toMatchObject({ busy: false, update: null });
    await approve(["Essentials", "ViaVersion"]);
    expect((await listed())[0]).toMatchObject({ busy: true, update: { status: "queued", items: [{ name: "Essentials", status: "waiting" }, { name: "ViaVersion", status: "waiting" }] } });
    broken.add("put ViaVersion-5.13.2.jar");
    await install();
    const [s] = await listed();
    expect(s).toMatchObject({ busy: false, update: { status: "done", items: [{ name: "Essentials", status: "done" }, { name: "ViaVersion", status: "failed", error: expect.any(String) }] } });
    expect(s.plugins.map((p: { name: string }) => p.name)).toEqual(["ChatThing", "PremiumVanish", "ViaVersion"]);

    // With nothing left to update, the server stays listed for ten minutes, or for as long as a restart is to come.
    await t.sql`UPDATE external_server_plugins SET update_available = false`;
    expect(await listed()).toMatchObject([{ bindingId, plugins: [], update: { status: "done" } }]);
    await t.sql`UPDATE external_plugin_updates SET installed_at = now() - interval '11 minutes'`;
    expect(await listed()).toEqual([]);
    await t.sql`UPDATE external_plugin_updates SET status = 'waiting', restart = 'quiet', restart_at = now() + interval '3 hours'`;
    expect(await listed()).toMatchObject([{ busy: true, plugins: [], update: { status: "waiting", restartAt: expect.any(String) } }]);
  });

  it("doesn't offer an update again when the plugin's own version number wasn't raised", async () => {
    site["/v2/resources/777/download"] = plugin("ChatThing", "1.0");
    await approve(["ChatThing"]);
    await install();
    site["/v2/version_files"] = {};
    site["/v2/resources/777"] = { name: "Chat Thing", file: { type: ".jar" } };
    await owner.put(`${server}/plugins/link`, { file: "ChatThing-1.1.jar", url: "https://www.spigotmc.org/resources/777" });
    await check();
    expect(await one("ChatThing")).toMatchObject({ version: "1.0", latestVersion: "1.1", updateAvailable: false });
  });

  it("refuses a file that isn't what the site described, and carries on with the rest", async () => {
    site["/files/EssentialsX-2.22.1.jar"] = plugin("Essentials", "6.6.6");
    site["/v2/resources/777/download"] = Buffer.from("<html>Checking your browser</html>");
    await approve(["Essentials", "ChatThing", "ViaVersion"]);
    await install();
    const { items, status } = (await state()).update;
    expect(status).toBe("done");
    expect(items.map((i: { status: string }) => i.status)).toEqual(["failed", "failed", "done"]);
    expect(items[0].error).toContain("doesn't match its checksum");
    expect(items[1].error).toContain("isn't a plugin");
    expect([...files.keys()].sort()).toEqual(["ChatThing.jar", "EssentialsX-2.22.0.jar", "PremiumVanish.jar", "ViaVersion-5.13.2.jar", "custom.jar"]);
  });

  it("never leaves two versions, or none, when the server refuses a change", async () => {
    broken = new Set(["put EssentialsX-2.22.1.jar", "mv ViaVersion-5.12.3.jar", "del ViaVersion-5.12.3.jar"]);
    await approve(["Essentials", "ViaVersion"], { restart: "now" });
    await install();
    const u = (await state()).update;
    expect(u.status).toBe("failed");
    expect(u.items[0].error).toBe("Disk is full");
    expect(u.items[1].error).toContain("the new one was taken off again");
    expect(files.has("EssentialsX-2.22.0.jar") && files.has("ViaVersion-5.12.3.jar")).toBe(true);
    expect(files.has("ViaVersion-5.13.2.jar")).toBe(false);
    expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0); // nothing to load
  });

  it("takes a new jar off again when its upload fails half way, or says that both may be there", async () => {
    answerLost = new Set(["EssentialsX-2.22.1.jar", "ViaVersion-5.13.2.jar"]);
    broken.add("del ViaVersion-5.13.2.jar");
    await approve(["Essentials", "ViaVersion"]);
    await install();
    const { items } = (await state()).update;
    expect(items.map((i: { status: string }) => i.status)).toEqual(["failed", "failed"]);
    expect(files.has("EssentialsX-2.22.0.jar") && !files.has("EssentialsX-2.22.1.jar")).toBe(true);
    expect(items[0].error).toBe("Arcten's provider service isn't running.");
    expect(items[1].error).toContain("Both ViaVersion-5.13.2.jar and ViaVersion-5.12.3.jar may be on the server now");
  });

  it("doesn't take a long update for one that was cut off, and stops one that was given up on", async () => {
    const ages: number[] = [];
    duringUpload = async () => {
      ages.push((await t.sql`SELECT extract(epoch FROM now() - started_at)::float8 AS age FROM external_plugin_updates WHERE status = 'installing'`)[0]!.age);
      await t.sql`UPDATE external_plugin_updates SET started_at = now() - interval '14 minutes' WHERE status = 'installing'`;
    };
    await approve(["Essentials", "ViaVersion"]);
    await install();
    expect(ages).toHaveLength(2);
    expect(ages[1]).toBeLessThan(60);
    expect((await state()).update.status).toBe("done");

    await t.sql`DELETE FROM external_plugin_updates`;
    files = new Map([["EssentialsX-2.22.0.jar", ESS_OLD], ["ViaVersion-5.12.3.jar", VIA_OLD]]);
    await checkNow();
    duringUpload = () => t.sql`UPDATE external_plugin_updates SET status = 'failed', note = 'given up on' WHERE status = 'installing'`;
    await approve(["Essentials", "ViaVersion"], { restart: "now" });
    await install();
    expect((await state()).update).toMatchObject({ status: "failed", note: "given up on" });
    expect(files.has("ViaVersion-5.12.3.jar")).toBe(true);
    expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
  });

  it("finishes an update whose new jar is already there, but only when it is the very same file", async () => {
    files.set("EssentialsX-2.22.1.jar", ESS_NEW);
    files.set("ViaVersion-5.13.2.jar", plugin("ViaVersion", "5.13.2-custom"));
    await approve(["Essentials", "ViaVersion"]);
    broken.add("mv EssentialsX-2.22.0.jar").add("del EssentialsX-2.22.0.jar");
    await install();
    let u = (await state()).update;
    expect(u.items[0].error).toContain("EssentialsX-2.22.1.jar is in place, but the old EssentialsX-2.22.0.jar couldn't be removed");
    expect(u.items[1].error).toContain("isn't the file the site offers");
    // Nothing was taken away while either was in doubt.
    expect(["EssentialsX-2.22.0.jar", "EssentialsX-2.22.1.jar", "ViaVersion-5.12.3.jar", "ViaVersion-5.13.2.jar"].every((f) => files.has(f))).toBe(true);

    broken.clear();
    await approve(["Essentials"]);
    calls = [];
    await install();
    u = (await state()).update;
    expect(u).toMatchObject({ status: "done", items: [{ status: "done", newFile: "EssentialsX-2.22.1.jar" }] });
    expect(calls.filter((c) => /^(put|del|keep)/.test(c))).toEqual(["keep EssentialsX-2.22.0.jar"]);
    const { plugins } = await state();
    expect(plugins.filter((p: { name: string }) => p.name === "Essentials")).toMatchObject([{ file: "EssentialsX-2.22.1.jar", updateAvailable: false }]);
  });

  it("installs only the version that was approved", async () => {
    await approve(["Essentials"]);
    (site["/v2/project/ess/version"] as unknown[]).push(version("e9", "2.24.0", "EssentialsX-2.24.0.jar", ESS_NEW, "release", "2026-06-01"));
    await install();
    expect((await state()).update.items[0].error).toContain("2.24.0 has replaced 2.22.1 since this was approved");
    expect(calls).toEqual(["list"]);
    // The same goes for an approval of something that is no longer the newest on file.
    const stale = await owner.post(`${base}/providers/plugins/update`, { restart: "none", servers: [{ bindingId, plugins: [{ file: "ViaVersion-5.12.3.jar", versionId: "8" }] }] });
    expect(stale.body.results[0]).toMatchObject({ started: false, error: expect.stringContaining("came out in the meantime") });
    expect((await approve(["PremiumVanish"])).body.results[0].error).toContain("paid plugin");
  });

  describe("at the quiet time", () => {
    /** Four days of counts in which three hours from now is the quietest hour. */
    const history = () => t.sql`
      INSERT INTO external_server_player_samples (binding_id, sampled_at, players_online)
      SELECT ${bindingId}, at, CASE WHEN extract(hour FROM at AT TIME ZONE 'UTC') = extract(hour FROM (now() + interval '3 hours') AT TIME ZONE 'UTC') THEN 1 ELSE 9 END
      FROM generate_series(now() - interval '4 days', now(), interval '30 minutes') AS at`;

    it("needs enough history", async () => {
      expect((await approve(["Essentials"], { restart: "quiet" })).body.results[0]).toMatchObject({ started: false, error: expect.stringContaining("three days of player counts") });
    });

    it("waits for the next quiet time when this one passed while Arcten was off", async () => {
      await history();
      await approve(["Essentials"], { restart: "quiet" });
      await install();
      await t.sql`UPDATE external_plugin_updates SET restart_at = now() - interval '3 hours'`;
      await install();
      expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
      const { status, restartAt } = (await state()).update;
      expect(status).toBe("waiting");
      expect((new Date(restartAt).getTime() - Date.now()) / 3600_000).toBeCloseTo(21, 1);
      // A little late still counts as the quiet time.
      await t.sql`UPDATE external_plugin_updates SET restart_at = now() - interval '10 minutes'`;
      await install();
      expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(1);
    });

    it("installs now and restarts then, unless a restart comes first or it is cancelled", async () => {
      await history();
      const { quietTime } = await state();
      expect(quietTime.averagePlayers).toBe(1);
      const hours = (new Date(quietTime.at).getTime() - Date.now()) / 3600_000;
      expect(hours).toBeGreaterThan(1.9);
      expect(hours).toBeLessThan(3.1);

      await approve(["Essentials"], { restart: "quiet", delayMinutes: 5 });
      await install();
      expect((await state()).update).toMatchObject({ status: "waiting", restartAt: quietTime.at });
      expect(files.has("EssentialsX-2.22.1.jar")).toBe(true);
      await install();
      expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
      await t.sql`UPDATE external_plugin_updates SET restart_at = now() + interval '4 minutes'`; // inside the five minutes players are warned for
      await install();
      expect(await t.sql`SELECT countdown_seconds FROM external_server_restarts`).toEqual([{ countdown_seconds: 300 }]);
      expect((await state()).update.status).toBe("done");

      await t.sql`UPDATE external_server_restarts SET status = 'done', finished_at = now()`;
      await approve(["ViaVersion"], { restart: "quiet" });
      await install();
      expect((await state()).update.status).toBe("waiting"); // that restart was before this install
      await t.sql`UPDATE external_server_restarts SET finished_at = now() + interval '1 second'`;
      await install();
      expect((await state()).update).toMatchObject({ status: "done", note: expect.stringContaining("restarted before its quiet time") });

      await approve(["ChatThing"], { restart: "quiet" });
      await install();
      const cancelled = await owner.del(`${server}/plugins/update`);
      expect(cancelled.body.update).toMatchObject({ status: "cancelled", note: expect.stringContaining("in place") });
      expect((await owner.del(`${server}/plugins/update`)).status).toBe(404);
    });
  });

  it("doesn't restart a stopped server, and can be cancelled before it starts", async () => {
    await approve(["Essentials"]);
    expect((await owner.del(`${server}/plugins/update`)).body.update.note).toBe("Cancelled before anything was changed.");
    await install();
    expect(calls).toEqual([]);
    await t.sql`UPDATE external_server_bindings SET external_status = 'offline'`;
    await approve(["Essentials"], { restart: "now" });
    await install();
    expect((await state()).update).toMatchObject({ status: "done", note: expect.stringContaining("when it next starts") });
    // The same goes for one that someone is stopping right now.
    await t.sql`UPDATE external_server_bindings SET external_status = 'stopping'`;
    await approve(["ViaVersion"], { restart: "now" });
    await install();
    expect((await state()).update).toMatchObject({ status: "done", note: expect.stringContaining("when it next starts") });
    expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
  });

  describe("undoing an update", () => {
    const undo = (names: string[], more: Record<string, unknown> = {}) => state().then(({ plugins }) =>
      owner.post(`${server}/plugins/undo`, { files: names.map((n) => plugins.find((p: { name: string }) => p.name === n).file), restart: "none", ...more }));

    it("puts the old jar back, and doesn't install the same version by itself again", async () => {
      expect((await undo(["Essentials"])).body.error.code).toBe("nothing_to_undo");
      await approve(["Essentials"]); await install(); await checkNow();
      expect(await one("Essentials")).toMatchObject({ version: "2.22.1", previous: { version: "2.22.0", problem: null, replacedAt: expect.any(String) } });
      expect(aside.size).toBe(1);
      calls = [];
      const r = await undo(["Essentials"], { restart: "now", delayMinutes: 2 });
      expect(r.body.update).toMatchObject({ status: "queued", items: [{ from: "2.22.1", to: "2.22.0", undo: true }] });
      await install();
      expect(calls).toEqual(["list", "list", "back EssentialsX-2.22.0.jar", "del EssentialsX-2.22.1.jar"]);
      expect(files.get("EssentialsX-2.22.0.jar")!.equals(ESS_OLD)).toBe(true);
      expect([files.has("EssentialsX-2.22.1.jar"), aside.size]).toEqual([false, 0]);
      expect((await t.sql`SELECT countdown_seconds FROM external_server_restarts`)[0]).toEqual({ countdown_seconds: 120 });
      await owner.put(`${server}/plugins/auto-update`, { file: "EssentialsX-2.22.0.jar", enabled: true });
      await checkNow();
      expect(await one("Essentials")).toMatchObject({ version: "2.22.0", updateAvailable: true, autoUpdate: true, previous: null });
      expect(await t.sql`SELECT 1 FROM external_plugin_updates WHERE status = 'queued'`).toHaveLength(0);
    });

    it("keeps one old version of a plugin, and does without when the server won't move it", async () => {
      await approve(["Essentials"]); await install(); await checkNow();
      const first = [...aside.keys()][0]!;
      const jar = plugin("Essentials", "2.22.2");
      site["/v2/project/ess/version"] = [version("e3", "2.22.2", "EssentialsX-2.22.2.jar", jar)];
      site["/files/EssentialsX-2.22.2.jar"] = jar;
      await checkNow();
      await approve(["Essentials"]); await install();
      expect([...aside.keys()]).toEqual([expect.stringContaining("EssentialsX-2.22.1.jar")]);
      expect(aside.has(first)).toBe(false);
      broken.add("mv ViaVersion-5.12.3.jar");
      await approve(["ViaVersion"]); await install();
      expect(files.has("ViaVersion-5.12.3.jar")).toBe(false);
      expect(await one("ViaVersion")).toMatchObject({ version: "5.13.2", previous: null });
    });

    it("never leaves two versions, or none", async () => {
      await approve(["Essentials", "ViaVersion"]); await install();
      broken.add("del EssentialsX-2.22.1.jar");
      for (const k of aside.keys()) if (k.includes("ViaVersion")) aside.delete(k);
      await undo(["Essentials", "ViaVersion"]); await install();
      const { items } = (await state()).update;
      expect(items[0].error).toContain("the old one was put away again");
      expect(items[1].error).toContain("no longer on the server");
      expect([...files.keys()].filter((f) => /Essentials|ViaV/.test(f)).sort()).toEqual(["EssentialsX-2.22.1.jar", "ViaVersion-5.13.2.jar"]);
      expect((await one("Essentials")).previous).not.toBeNull();
      expect((await one("ViaVersion")).previous).toBeNull();
    });

    it("notices a plugin that didn't load, or a server that didn't come back", async () => {
      await approve(["Essentials", "ViaVersion"]); await install(); await checkNow();
      await t.sql`UPDATE external_plugin_previous SET replaced_at = now() - interval '1 hour'`;
      expect(await watch()).toEqual({ checked: 0, broken: 0, lost: 0 }); // it hasn't restarted
      await t.sql`INSERT INTO external_server_restarts (binding_id, organization_id, source, countdown_seconds, restart_at, status, finished_at)
                  VALUES (${bindingId}, ${org}, 'manual', 60, now(), 'done', now() - interval '20 minutes')`;
      await t.sql`UPDATE external_server_bindings SET external_status = 'restarting', online_since = NULL`;
      expect(await watch()).toMatchObject({ lost: 2 });
      await evaluateAlerts(t.sql);
      expect(await t.sql`SELECT kind, severity FROM alerts WHERE kind = 'plugin_update_broken'`).toEqual([{ kind: "plugin_update_broken", severity: "critical" }]);

      await t.sql`UPDATE external_server_bindings SET external_status = 'online'`;
      await t.sql`UPDATE external_server_bindings SET online_since = online_since - interval '10 minutes'`;
      log = "[12:00:01] [Server thread/ERROR]: Error occurred while enabling Essentials v2.22.1 (Is it up to date?)\n[12:00:02] [Server thread/INFO]: Done (9.1s)!\n";
      expect(await watch()).toEqual({ checked: 2, broken: 1, lost: 0 });
      expect((await one("Essentials")).previous.problem).toContain("stopped with an error");
      expect((await one("ViaVersion")).previous.problem).toBeNull();
      await evaluateAlerts(t.sql);
      const [alert] = await t.sql`SELECT severity, message FROM alerts WHERE kind = 'plugin_update_broken'`;
      expect(alert).toEqual({ severity: "warning", message: "Not working on Lobby since the update: Essentials 2.22.1. You can undo the update on its plugins page." });
      await undo(["Essentials"]); await install(); await evaluateAlerts(t.sql);
      expect(await t.sql`SELECT 1 FROM alerts WHERE kind = 'plugin_update_broken' AND status <> 'resolved'`).toHaveLength(0);
    });

    it("only believes errors in the log, not chat", () => {
      const chat = "[12:00:01] [Async Chat Thread/INFO]: <Bob> Error occurred while enabling Essentials v2";
      expect(pluginLoadProblem(chat, "Essentials", "a.jar")).toBeNull();
      expect(pluginLoadProblem("[12:00:01] [main/ERROR]: [DirectoryProviderSource] Could not load plugin 'a.jar' in folder 'plugins'", "Essentials", "a.jar")).toContain("couldn't load");
      expect(pluginLoadProblem("[12:00:01] [main/ERROR]: Can't create plugin luckperms", "LuckPerms", "a.jar")).toContain("couldn't load");
      expect(pluginLoadProblem("[12:00:01] [main/ERROR]: Can't create plugin luckperms-extra", "LuckPerms", "a.jar")).toBeNull();
    });
  });

  it("lets a viewer look but not change anything, and keeps organisations apart", async () => {
    const inv = await owner.post(`${base}/invitations`, { email: "viewer@anchorlight.dev", role: "viewer" });
    const viewer = client(t.app);
    await viewer.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Viewer", password: "another correct horse" });
    expect((await viewer.get(`${server}/plugins`)).status).toBe(200);
    expect((await viewer.get(`${base}/providers/plugins/updates`)).status).toBe(200);
    const update = { restart: "none", servers: [{ bindingId, plugins: [{ file: "EssentialsX-2.22.0.jar", versionId: "e1" }] }] };
    expect((await viewer.post(`${server}/plugins/check`)).status).toBe(403);
    expect((await viewer.put(`${server}/plugins/link`, { file: "custom.jar", url: "https://modrinth.com/plugin/ess" })).status).toBe(403);
    expect((await viewer.del(`${server}/plugins/link?file=custom.jar`)).status).toBe(403);
    expect((await viewer.post(`${base}/providers/plugins/update`, update)).status).toBe(403);
    expect((await viewer.del(`${server}/plugins/update`)).status).toBe(403);

    const other = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', 'other')`;
    expect((await owner.get(`/api/v1/organizations/${other}/providers/servers/${bindingId}/plugins`)).status).toBe(404);
    const across = await owner.post(`/api/v1/organizations/${other}/providers/plugins/update`, update);
    expect(across.status === 404 || across.body.results?.[0].started === false).toBe(true);
    expect(await t.sql`SELECT 1 FROM external_plugin_updates`).toHaveLength(0);
  });
});

describe("plugins from PGM's download site", () => {
  const sha = (c: string) => c.repeat(40);
  const pgm = (c: string) => plugin("PGM", `0.16-SNAPSHOT (git-${sha(c).slice(0, 7)})`, "https://pgm.dev/");
  const build = (c: string, timestamp: number, jar = pgm(c)) => ({ sha: sha(c).slice(0, 7), timestamp, filename: `pgm-${sha(c).slice(0, 7)}-${timestamp}.jar`, commitUrl: `https://github.com/PGMDev/PGM/commit/${sha(c)}`, sha256: hash("sha256", jar) });
  const link = (url = "https://dl.pgm.fyi/download/pgm") => owner.put(`${server}/plugins/link`, { file: "PGM.jar", url });
  beforeEach(() => {
    site["/projects"] = [{ id: "pgm", displayName: "PGM", repo: "PGMDev/PGM" }];
    // Not in order on purpose: the time decides.
    site["/projects/pgm/artifacts"] = [build("b", 200), build("c", 300), { ...build("d", 400), filename: "../evil.jar" }];
    site[`/artifacts/pgm/${build("c", 300).filename}`] = pgm("c");
  });

  it("offers a newer build of the same version, and installs it", async () => {
    files = new Map([["PGM.jar", pgm("b")]]);
    await check();
    expect((await one("PGM")).source).toBeNull();
    expect((await link()).status).toBe(200);
    await checkNow();
    expect(await one("PGM")).toMatchObject({ latestVersion: "build ccccccc", updateAvailable: true, installable: true, note: null, source: { site: "pgm", title: "PGM", matchedBy: "link" } });
    await approve(["PGM"]);
    await install();
    expect([...files.keys()]).toEqual(["pgm-ccccccc-300.jar"]);
    await checkNow();
    expect(await one("PGM")).toMatchObject({ version: "0.16-SNAPSHOT (git-ccccccc)", updateAvailable: false, note: null, error: null });
  });

  it("asks GitHub about a build the site no longer lists, and never replaces somebody's own", async () => {
    files = new Map([["PGM.jar", pgm("a")]]);
    await check();
    await link();
    const compare = `/repos/PGMDev/PGM/compare/aaaaaaa...${sha("c")}`;
    site[compare] = { status: "ahead" };
    await checkNow();
    expect(await one("PGM")).toMatchObject({ updateAvailable: true, installable: true });
    // A fork with changes of its own, also with automatic updates on.
    site[compare] = { status: "diverged" };
    await owner.put(`${server}/plugins/auto-update`, { file: "PGM.jar", enabled: true });
    await checkNow();
    expect(await one("PGM")).toMatchObject({ updateAvailable: false, installable: false, note: expect.stringContaining("a build of its own (aaaaaaa)") });
    delete site[compare];
    await checkNow();
    expect(await one("PGM")).toMatchObject({ updateAvailable: false, installable: false, note: expect.stringContaining("can't tell which build") });
    expect((await state()).update).toBeNull();
  });

  it("refuses a file that isn't the one listed, and a project that isn't there", async () => {
    files = new Map([["PGM.jar", pgm("b")]]);
    await check();
    expect((await link("https://dl.pgm.fyi/download/nope")).body.error.message).toBe("There is no plugin at that address.");
    await link();
    await checkNow();
    site[`/artifacts/pgm/${build("c", 300).filename}`] = pgm("e");
    await approve(["PGM"]);
    await install();
    expect([...files.keys()]).toEqual(["PGM.jar"]);
    expect((await state()).update.items[0].error).toContain("doesn't match its checksum");
  });
});

it("forgets a plugin that was turned off once its jar is gone from the server", async () => {
  files.set("ChatThing-1.0.jar.disabled", CHAT_OLD);
  await t.sql`
    INSERT INTO external_disabled_plugins (binding_id, file_name, plugin_name, known, disabled_at)
    VALUES (${bindingId}, 'ChatThing-1.0.jar', 'ChatThing', '{}', now() - interval '1 hour'), (${bindingId}, 'Deleted.jar', 'Deleted', '{}', now() - interval '1 hour'), (${bindingId}, 'Busy.jar', 'Busy', '{}', now())`;
  await checkNow();
  const off = (await t.sql<{ file_name: string }[]>`SELECT file_name FROM external_disabled_plugins ORDER BY file_name`).map((r) => r.file_name);
  await t.sql`DELETE FROM external_disabled_plugins`;
  // One noted just now may be in the middle of being renamed.
  expect(off).toEqual(["Busy.jar", "ChatThing-1.0.jar"]);
});
