import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pickReleaseJar, pluginGitHub, versionIn } from "@arcten/core/plugin-github";
import { pluginRefFromUrl, readPluginJar } from "@arcten/core/plugin-sites";
import { RunnerError, type ProviderRunnerClient } from "@arcten/core/provider-runner";
import { providerPluginChecker, providerPluginInstaller } from "../../worker/src/provider-plugins.js";
import { saveAppConfig } from "../src/github.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeJar } from "./jar.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const plugin = (name: string, version: string, website = "") => makeJar({ "plugin.yml": `name: ${name}\nversion: ${version}\n${website && `website: ${website}\n`}` });

describe("GitHub release files", () => {
  const jars = (...names: string[]) => names.map((name, id) => ({ id, name, sha256: null }));

  it("reads versions from tags and file names", () => {
    for (const [name, version] of [
      ["v1.2.0", "1.2.0"], ["MineMail-1.2.0-nightly.9", "1.2.0-nightly.9"], ["Ascendra-0.4.0.jar", "0.4.0"], ["7", "7"], ["mc1.21.4-v2.0", "2.0"], ["EssentialsX-2.22.1-dev+42.jar", "2.22.1-dev+42"],
      ["MatchBot-abd442485fb40849eb94134e1bc35ee684329d2d", null], ["dev-build", null], ["latest", null], ["ProtocolLib.jar", null],
    ] as const) expect(versionIn(name), name).toBe(version);
  });

  it("chooses the plugin's own jar, and none when it can't tell", () => {
    const essentials = jars("EssentialsX-2.22.1.jar", "EssentialsXChat-2.22.1.jar", "EssentialsXSpawn-2.22.1.jar");
    expect(pickReleaseJar(essentials, ["essentialsxspawn"], "paper")?.name).toBe("EssentialsXSpawn-2.22.1.jar");
    expect(pickReleaseJar(essentials, ["renamed"], "paper")).toBeNull();
    const both = jars("Thing-paper-1.0.jar", "Thing-velocity-1.0.jar", "Thing-paper-1.0-sources.jar");
    expect(pickReleaseJar(both, ["thing"], "paper")?.name).toBe("Thing-paper-1.0.jar");
    expect(pickReleaseJar(both, ["thing"], "velocity")?.name).toBe("Thing-velocity-1.0.jar");
    expect(pickReleaseJar(jars("BungeeGuard.jar", "BungeeGuard-Sponge.jar"), ["bungeeguard"], "paper")?.name).toBe("BungeeGuard.jar");
    expect(pickReleaseJar(jars("a-javadoc.jar"), [], "paper")).toBeNull();
  });

  it("takes repository addresses, and drops a version the build never filled in", () => {
    for (const url of ["https://github.com/Own/Repo", "https://www.github.com/Own/Repo.git", "https://github.com/Own/Repo/releases/tag/v1"]) expect(pluginRefFromUrl(url), url).toEqual({ site: "github", projectId: "Own/Repo" });
    for (const url of ["https://github.com/Own", "https://github.com/Own/..", "https://github.com/-x/y", "https://github.com.evil.test/a/b", "https://gist.github.com/a/b"]) expect(pluginRefFromUrl(url), url).toBeNull();
    expect(readPluginJar(plugin("A", "'${project.version}'"), "paper")).toMatchObject({ name: "A", version: null });
  });
});

const OWN_OLD = plugin("OwnThing", "1.0.0"), OWN_LOCAL = plugin("OwnThing", "1.0.0", "https://local.build"), OWN_NEW = plugin("OwnThing", "1.1.0");
const SNAP_OLD = makeJar({ "plugin.yml": "name: Roller\nversion: 1.0.0-SNAPSHOT\n", a: "1" }), SNAP_NEW = makeJar({ "plugin.yml": "name: Roller\nversion: 1.0.0-SNAPSHOT\n", a: "2" });
const NAMED = plugin("Named", "1.0", "https://github.com/someone/named"), NAMED_NEW = plugin("Named", "1.1");
const SOURCE = plugin("SourceOnly", "1.0", "https://github.com/someone/source");
const UNFILLED = plugin("Unfilled", "'${project.version}'"), UNFILLED_NEW = plugin("Unfilled", "'${project.version}'", "https://new.build");

let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>;
let org: string, bindingId: string, server: string, base: string;
let upstream: Server, origin: string;
type Asset = { id: number; name: string; digest: string | null; state: string };
/** Repositories by lower-case name. A private one is only shown to a request with the installation's token. */
let repos: Record<string, { name: string; private?: boolean; fork?: boolean; releases: unknown[] }>;
let assets: Map<number, Buffer>, asked: string[], limited: boolean, files: Map<string, Buffer>;
let check: ReturnType<typeof providerPluginChecker>, install: ReturnType<typeof providerPluginInstaller>;

const asset = (id: number, name: string, jar: Buffer, digest = true): Asset => { assets.set(id, jar); return { id, name, digest: digest ? `sha256:${sha(jar)}` : null, state: "uploaded" }; };
const release = (repo: string, tag: string, day: number, list: Asset[], prerelease = false) => ({ tag_name: tag, html_url: `https://github.com/${repo}/releases/tag/${tag}`, draft: false, prerelease, published_at: `2026-02-${String(day).padStart(2, "0")}T00:00:00Z`, assets: list });
const runner = {
  listFiles: async (_c: string, _s: string, dir: string) => (dir === "/plugins" ? [...files].map(([name, b]) => ({ name, isDirectory: false, size: b.length, modifiedAt: sha(b) })) : []),
  downloadFile: async (_c: string, _s: string, path: string) => { const b = files.get(path.slice(9)); if (!b) throw new RunnerError("not_found", "No such file"); return { size: b.length, stream: Readable.from([b]) }; },
  uploadFile: async (_c: string, _s: string, path: string, b: Buffer) => { files.set(path.slice(9), b); return { ok: true, bytes: b.length }; },
  deleteFile: async (_c: string, _s: string, path: string) => { files.delete(path.slice(9)); return { ok: true }; },
  moveFile: async (_c: string, _s: string, from: string) => { files.delete(from.slice(9)); return { ok: true }; },
  makeDirectory: async () => ({ ok: true }),
} as unknown as ProviderRunnerClient;
const checkNow = async () => { await t.sql`UPDATE external_server_plugin_checks SET check_after = now()`; return check(); };
const one = async (name: string) => (await owner.get(`${server}/plugins`)).body.plugins.find((p: { name: string }) => p.name === name);
const connect = (organizationId = org) => t.sql`INSERT INTO github_installation_orgs (installation_id, organization_id) VALUES (900, ${organizationId})`;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const url = new URL(req.url!, "http://x"), send = (status: number, body: unknown, headers = {}) => res.writeHead(status, headers).end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const signedIn = req.headers.authorization === "Bearer ghs_own";
    asked.push(`${signedIn ? "own " : ""}${url.pathname}`);
    if (url.pathname === "/app/installations/900/access_tokens") return send(201, { token: "ghs_own", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    if (url.pathname === "/installation/repositories") return send(200, { repositories: Object.values(repos).filter((r) => r.name.startsWith("Own/")).map((r) => ({ full_name: r.name, fork: !!r.fork })) });
    if (url.pathname.startsWith("/cdn/")) return send(req.headers.authorization ? 400 : 200, assets.get(Number(url.pathname.slice(5))) ?? "");
    const [, owner_, repo, , file] = /^\/repos\/([^/]+)\/([^/]+)\/releases(\/assets\/(\d+))?$/.exec(url.pathname) ?? [];
    const found = repos[`${owner_}/${repo}`.toLowerCase()];
    if (limited && !signedIn && owner_) return send(403, {}, { "x-ratelimit-remaining": "0" });
    if (!found || (found.private && !signedIn)) return send(404, {});
    // GitHub keeps its files on another host, which must not get the token.
    if (file) return send(302, "", { location: `http://localhost:${(upstream.address() as AddressInfo).port}/cdn/${file}` });
    return send(200, found.releases);
  });
  await new Promise<void>((r) => upstream.listen(0, r));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.ARCTEN_MODRINTH_API = process.env.ARCTEN_HANGAR_API = process.env.ARCTEN_SPIGET_API = process.env.ARCTEN_GITHUB_API = origin;
  t = await setupTestApp();
  owner = client(t.app);
  org = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  await saveAppConfig(t.sql, t.mk, { appId: "1", slug: "arcten-test", privateKeyPem: privateKey, webhookSecret: "x" });
  await t.sql`INSERT INTO github_installations (id, organization_id, account_login, account_type) VALUES (900, ${org}, 'Own', 'Organization')`;
  base = `/api/v1/organizations/${org}`;
  const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${org}, 'shockbyte', 'Main', 'connected') RETURNING id`;
  const [b] = await t.sql`
    INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_version, external_status, last_seen_at)
    VALUES (${org}, ${c!.id}, '11111111-2222-4333-8444-555555555555', 'Lobby', 'Paper', '1.21.4', 'online', now()) RETURNING id`;
  bindingId = b!.id; server = `${base}/providers/servers/${bindingId}`;
  const github = pluginGitHub(t.sql, t.mk.key, { remember: false });
  check = providerPluginChecker(t.sql, runner, undefined, github);
  install = providerPluginInstaller(t.sql, runner, undefined, github);
});
afterAll(async () => {
  for (const k of ["MODRINTH", "HANGAR", "SPIGET", "GITHUB"]) delete process.env[`ARCTEN_${k}_API`];
  await t.close();
  await new Promise((r) => upstream.close(r));
});
beforeEach(async () => {
  for (const table of ["external_server_plugins", "external_server_plugin_checks", "external_plugin_links", "external_plugin_updates", "external_plugin_previous", "github_installation_orgs"]) await t.sql`DELETE FROM ${t.sql(table)}`;
  assets = new Map(); asked = []; limited = false; files = new Map();
  repos = {
    "own/ownthing": { name: "Own/OwnThing", private: true, releases: [release("Own/OwnThing", "v1.0.0", 1, [asset(10, "OwnThing-1.0.0.jar", OWN_OLD)]), release("Own/OwnThing", "v1.2.0-beta", 9, [asset(12, "OwnThing-1.2.0.jar", OWN_NEW)], true), release("Own/OwnThing", "v1.1.0", 5, [asset(11, "OwnThing-1.1.0.jar", OWN_NEW)])] },
    "own/roller": { name: "Own/Roller", releases: [release("Own/Roller", `Roller-${"ab12cd34".repeat(5)}`, 8, []), release("Own/Roller", `Roller-${"0123456789".repeat(4)}`, 7, [asset(21, "Roller-1.0.0-SNAPSHOT.jar", SNAP_NEW)]), release("Own/Roller", `Roller-${"9876543210".repeat(4)}`, 6, [asset(20, "Roller-1.0.0-SNAPSHOT.jar", SNAP_OLD)])] },
    "own/unfilled": { name: "Own/Unfilled", releases: [release("Own/Unfilled", "v0.5.0", 3, [asset(31, "Unfilled-0.5.0.jar", UNFILLED_NEW)])] },
    "someone/named": { name: "someone/named", releases: [release("someone/named", "1.1", 2, [asset(40, "Named.jar", NAMED_NEW, false)])] },
    "someone/source": { name: "someone/source", releases: [release("someone/source", "v2.0", 2, [])] },
  };
});

describe("plugins from GitHub releases", () => {
  it("matches jars to the organisation's own releases, private ones included, by file and by name", async () => {
    await connect();
    files = new Map([["OwnThing.jar", OWN_OLD], ["Roller.jar", SNAP_OLD], ["Unfilled-0.4.0.jar", UNFILLED], ["Named.jar", NAMED], ["SourceOnly.jar", SOURCE]]);
    expect(await check()).toEqual({ checked: 1, failed: 0 });
    // The beta is newer, but isn't offered.
    expect(await one("OwnThing")).toMatchObject({ version: "1.0.0", latestVersion: "1.1.0", latestVersionId: "11", updateAvailable: true, installable: true, source: { site: "github", title: "OwnThing", url: "https://github.com/Own/OwnThing", matchedBy: "checksum" } });
    // Named after commits, with the same version in every jar: the later file is the update. The newest release has no jar yet.
    expect(await one("Roller")).toMatchObject({ latestVersion: "1.0.0-SNAPSHOT (Roller-0123456)", latestVersionId: "21", updateAvailable: true });
    expect(await one("Unfilled")).toMatchObject({ version: "0.4.0", latestVersion: "0.5.0", updateAvailable: true, source: { matchedBy: "account" } });
    expect(await one("Named")).toMatchObject({ latestVersion: "1.1", updateAvailable: true, installable: true, source: { url: "https://github.com/someone/named", matchedBy: "website" } });
    expect(await one("SourceOnly")).toMatchObject({ source: null, updateAvailable: false });
  });

  it("offers nothing to a build of its own with the released version, and doesn't guess between repositories or from a fork", async () => {
    await connect();
    files = new Map([["OwnThing-1.1.0.jar", plugin("OwnThing", "1.1.0", "https://local.build")]]);
    await check();
    expect(await one("OwnThing")).toMatchObject({ updateAvailable: false, source: { matchedBy: "account" } });
    repos["own/copy"] = { ...repos["own/ownthing"]!, name: "Own/Copy" };
    await checkNow();
    expect((await one("OwnThing")).source).toBeNull();
    repos["own/copy"].fork = true;
    await checkNow();
    expect((await one("OwnThing")).source.url).toBe("https://github.com/Own/OwnThing");
  });

  it("reads private repositories only for the organisation that connected them", async () => {
    const [other] = await t.sql`INSERT INTO organizations (id, name, slug) VALUES (gen_random_uuid(), 'Other', 'other-gh') RETURNING id`;
    await connect(other!.id);
    files = new Map([["OwnThing.jar", OWN_LOCAL]]);
    await check();
    expect((await one("OwnThing")).source).toBeNull();
    const refused = await owner.put(`${server}/plugins/link`, { file: "OwnThing.jar", url: "https://github.com/Own/OwnThing" });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain("If it is private, connect its GitHub account");
    expect(asked.some((a) => a.startsWith("own "))).toBe(false);
  });

  it("links a repository by hand, and says so when its releases have no jar", async () => {
    files = new Map([["Mystery.jar", plugin("Named", "1.0")]]);
    await check();
    expect((await owner.put(`${server}/plugins/link`, { file: "Mystery.jar", url: "github.com/someone/source" })).status).toBe(200);
    await checkNow();
    expect(await one("Named")).toMatchObject({ latestVersion: null, updateAvailable: false, note: expect.stringContaining("have no jar"), source: { matchedBy: "link" } });
    await owner.put(`${server}/plugins/link`, { file: "Mystery.jar", url: "https://github.com/someone/named/releases" });
    await checkNow();
    expect(await one("Named")).toMatchObject({ latestVersion: "1.1", updateAvailable: true });
  });

  it("installs approved and automatic updates from a private repository, and is then up to date", async () => {
    await connect();
    files = new Map([["OwnThing.jar", OWN_OLD], ["Roller.jar", SNAP_OLD], ["Unfilled-0.4.0.jar", UNFILLED]]);
    await check();
    const p = await one("OwnThing");
    expect((await owner.post(`${base}/providers/plugins/update`, { restart: "none", servers: [{ bindingId, plugins: [{ file: p.file, versionId: p.latestVersionId }] }] })).body.results[0].started).toBe(true);
    await install();
    expect(files.get("OwnThing-1.1.0.jar")).toEqual(OWN_NEW);
    expect(asked.filter((a) => a.includes("/cdn/"))).toEqual(["/cdn/11"]);

    await owner.put(`${server}/plugins/auto-update`, { enabled: true });
    await checkNow();
    await install();
    expect((await owner.get(`${server}/plugins`)).body.update).toMatchObject({ status: "done", items: [{ name: "Roller", status: "done" }, { name: "Unfilled", status: "done" }] });
    await checkNow();
    for (const name of ["OwnThing", "Roller", "Unfilled"]) expect(await one(name), name).toMatchObject({ updateAvailable: false, error: null });
    expect(await one("Unfilled")).toMatchObject({ version: "0.5.0" });
  });

  it("refuses a file that isn't the one GitHub describes", async () => {
    await connect();
    files = new Map([["OwnThing.jar", OWN_OLD]]);
    await check();
    assets.set(11, plugin("OwnThing", "6.6.6"));
    await owner.post(`${base}/providers/plugins/update`, { restart: "none", servers: [{ bindingId, plugins: [{ file: "OwnThing.jar", versionId: "11" }] }] });
    await install();
    expect((await owner.get(`${server}/plugins`)).body.update.items[0].error).toContain("doesn't match its checksum");
    expect([...files.keys()]).toEqual(["OwnThing.jar"]);
  });

  it("keeps what it knew when GitHub's limit is reached", async () => {
    files = new Map([["Named.jar", NAMED]]);
    await check();
    limited = true;
    expect(await checkNow()).toEqual({ checked: 0, failed: 1 });
    expect(await one("Named")).toMatchObject({ latestVersion: "1.1", updateAvailable: true, error: expect.stringContaining("hourly limit") });
  });
});
