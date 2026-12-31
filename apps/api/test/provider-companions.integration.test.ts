import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COMPANION_FILE, COMPANION_VERSION, companionItems, companionJar, companionUnsupported, parseCompanionStatus, sparkIncluded } from "@arcten/core/companion";
import { readPluginJar } from "@arcten/core/plugin-sites";
import { RunnerError, type ProviderRunnerClient } from "@arcten/core/provider-runner";
import { providerCompanionWorker } from "../../worker/src/provider-companions.js";
import { providerPluginChecker, providerPluginInstaller } from "../../worker/src/provider-plugins.js";
import { providerRestartWorker } from "../../worker/src/provider-restarts.js";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { alertNotificationDelivery } from "../../worker/src/notifications.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeJar } from "./jar.js";
import { sparkFile } from "./spark-file.js";

const SPARK = makeJar({ "velocity-plugin.json": JSON.stringify({ id: "spark", name: "spark", version: "1.10.203" }), "plugin.yml": "name: spark\nversion: 1.10.203\n" });
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

describe("the rules", () => {
  it("ships a jar that both Paper and Velocity can read", () => {
    const info = { name: "Arcten", version: COMPANION_VERSION, website: null };
    expect(readPluginJar(companionJar(), "paper")).toEqual(info);
    expect(readPluginJar(companionJar(), "velocity")).toEqual(info);
  });
  it("knows where the plugin runs and where spark is needed", () => {
    expect(companionUnsupported("Paper", "26.3")).toBeNull();
    expect(companionUnsupported("Velocity", "3.4.0-SNAPSHOT")).toBeNull();
    expect(companionUnsupported("Paper", "1.17.1")).toContain("1.18");
    for (const s of ["Spigot", "Folia", "Fabric", "BungeeCord", null]) expect(companionUnsupported(s, "1.21")).toContain("runs on");
    expect([sparkIncluded("Paper", "1.21"), sparkIncluded("Purpur", "26.3"), sparkIncluded("Paper", "1.20.6"), sparkIncluded("Velocity", "3.4.0"), sparkIncluded("Paper", null)]).toEqual([true, true, false, false, false]);
    const names = (software: string, version: string, plugins: Parameters<typeof companionItems>[1] = []) => companionItems({ software, version }, plugins).map((i) => i.name);
    expect(names("Paper", "26.3")).toEqual(["Arcten"]);
    expect(names("Velocity", "3.4.0")).toEqual(["Arcten", "spark"]);
    expect(names("Velocity", "3.4.0", [{ file_name: COMPANION_FILE, plugin_name: "Arcten", version: COMPANION_VERSION }, { file_name: "x.jar", plugin_name: "Spark", version: "1" }])).toEqual([]);
  });
  it("takes nothing in a status file on trust", () => {
    const ok = { v: 1, at: 1_700_000_000_000, plugin: "1.0.0", players: 3, spark: "included", tps: [20, 19.5, 18], mspt: 12.5 };
    expect(parseCompanionStatus(JSON.stringify(ok))).toEqual({ at: new Date(ok.at), plugin: "1.0.0", players: 3, spark: "included", tps: [20, 19.5, 18], mspt: 12.5 });
    expect(parseCompanionStatus(JSON.stringify({ ...ok, spark: "<b>", tps: [20, "x", 1], mspt: -1, players: "many" }))).toMatchObject({ spark: "missing", tps: null, mspt: null, players: 0 });
    for (const bad of ["", "null", "[]", "nope", JSON.stringify({ ...ok, v: 2 }), JSON.stringify({ ...ok, plugin: "<script>" }), JSON.stringify({ ...ok, at: "now" })]) expect(parseCompanionStatus(bad)).toBeNull();
  });
});

describe("on servers", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>;
  let base: string, paper: string, proxy: string, old: string;
  let upstream: Server, spark: Record<string, unknown>, sparkJar: Buffer;
  /** Files of each pretend server, by its id at the provider, then by path. */
  let disks: Map<string, Map<string, Buffer>>;
  let sent: string[];
  /** Files whose download breaks off part way. */
  let cut: Set<string>;
  const disk = (id: string) => disks.get(id)!;
  const runner = {
    async listFiles(_c: string, s: string) { return [...disk(s)].filter(([p]) => /^\/plugins\/[^/]+$/.test(p)).map(([p, b]) => ({ name: p.slice(9), isDirectory: false, size: b.length, modifiedAt: null })); },
    async downloadFile(_c: string, s: string, path: string) {
      const b = disk(s).get(path);
      if (!b) throw new RunnerError("not_found", "No such file");
      if (cut.has(path)) return { size: b.length, stream: Readable.from((async function* () { yield b.subarray(0, 10); throw new Error("aborted"); })()) };
      return { size: b.length, stream: Readable.from([b]) };
    },
    async uploadFile(_c: string, s: string, path: string, body: Buffer) { disk(s).set(path, body); return { ok: true as const, bytes: body.length }; },
    async deleteFile(_c: string, s: string, path: string) { disk(s).delete(path); return { ok: true as const }; },
    async consoleSend(_c: string, _s: string, command: string) { sent.push(command); return { ok: true as const }; },
    async power(_c: string, _s: string, action: string) { sent.push(`power ${action}`); return { ok: true as const }; },
  } as unknown as ProviderRunnerClient;
  let check: ReturnType<typeof providerPluginChecker>, install: ReturnType<typeof providerPluginInstaller>, read: ReturnType<typeof providerCompanionWorker>, restarts: ReturnType<typeof providerRestartWorker>;
  const checkAll = async () => { await t.sql`UPDATE external_server_plugin_checks SET check_after = now()`; for (let i = 0; i < 3; i++) await check(); };
  const list = async () => new Map<string, any>((await owner.get(`${base}/providers/companions`)).body.map((s: { bindingId: string }) => [s.bindingId, s]));
  const enable = (bindingIds: string[], more = {}) => owner.post(`${base}/providers/companions`, { bindingIds, restart: "none", ...more });
  const report = (id: string, more = {}) => disk(id).set("/plugins/Arcten/status.json", Buffer.from(JSON.stringify({ v: 1, at: Date.now(), plugin: COMPANION_VERSION, players: 2, spark: "included", tps: [19.98, 20, 20], mspt: 8.25, ...more })));
  const jars = (id: string) => [...disk(id).keys()].filter((p) => p.endsWith(".jar")).sort();
  const due = () => t.sql`UPDATE external_server_companions SET poll_after = now()`;

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      if (req.url === "/download") return void res.end(JSON.stringify(spark));
      if (req.url === "/spark.jar") return void res.end(sparkJar);
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    for (const k of ["MODRINTH", "HANGAR", "SPIGET", "SPARK"]) process.env[`ARCTEN_${k}_API`] = origin;
    t = await setupTestApp();
    owner = client(t.app);
    const org = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
    base = `/api/v1/organizations/${org}`;
    const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${org}, 'shockbyte', 'Main', 'connected') RETURNING id`;
    const add = async (ext: string, software: string, version: string) => (await t.sql`
      INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_version, external_status, external_edition, last_seen_at)
      VALUES (${org}, ${c!.id}, ${ext}, ${ext}, ${software}, ${version}, 'online', 'java', now()) RETURNING id`)[0]!.id as string;
    paper = await add("lobby", "Paper", "26.3"); proxy = await add("proxy", "Velocity", "3.4.0"); old = await add("old", "Spigot", "1.21");
    check = providerPluginChecker(t.sql, runner); install = providerPluginInstaller(t.sql, runner); read = providerCompanionWorker(t.sql, runner); restarts = providerRestartWorker(t.sql, runner);
  }, 30_000);
  afterAll(async () => {
    for (const k of ["MODRINTH", "HANGAR", "SPIGET", "SPARK"]) delete process.env[`ARCTEN_${k}_API`];
    await t.close();
    await new Promise((r) => upstream.close(r));
  });
  beforeEach(async () => {
    for (const table of ["external_lag_reports", "external_server_companions", "external_server_plugins", "external_server_plugin_checks", "external_plugin_updates", "external_server_restarts"]) await t.sql`DELETE FROM ${t.sql(table)}`;
    await t.sql`UPDATE external_server_bindings SET external_status = 'online', last_seen_at = now()`;
    disks = new Map(["lobby", "proxy", "old"].map((n) => [n, new Map([["/plugins/Other.jar", makeJar({ "plugin.yml": "name: Other\nversion: 1\n" })]])]));
    sent = []; cut = new Set(); sparkJar = SPARK;
    spark = { velocity: { fileName: "spark-1.10.203-velocity.jar", url: `${process.env.ARCTEN_SPARK_API}/spark.jar`, sha1: sha1(SPARK) } };
  });

  it("installs nothing until asked, then the plugin everywhere and spark only where it is needed", async () => {
    await checkAll(); await install();
    expect([...disks.values()].every((d) => d.size === 1)).toBe(true);
    expect((await list()).get(old)).toMatchObject({ unsupported: expect.stringContaining("runs on"), enabled: false });

    const r = await enable([paper, proxy, old], { restart: "now", delayMinutes: 2 });
    expect(r.body.results.map((x: { started: boolean }) => x.started)).toEqual([true, true, false]);
    await install();
    expect(jars("lobby")).toEqual([`/plugins/${COMPANION_FILE}`, "/plugins/Other.jar"].sort());
    expect(jars("proxy")).toEqual([`/plugins/${COMPANION_FILE}`, "/plugins/Other.jar", "/plugins/spark-1.10.203-velocity.jar"].sort());
    expect(disk("lobby").get(`/plugins/${COMPANION_FILE}`)!.equals(companionJar())).toBe(true);
    expect(await t.sql`SELECT countdown_seconds FROM external_server_restarts`).toHaveLength(2);
    await checkAll();
    expect((await list()).get(proxy)).toMatchObject({ enabled: true, installedVersion: COMPANION_VERSION, spark: "installed", running: false, busy: false });
    const update = (await owner.get(`${base}/providers/servers/${proxy}/plugins`)).body.update;
    expect(update.items.map((i: { name: string; to: string }) => `${i.name} ${i.to}`)).toEqual([`Arcten ${COMPANION_VERSION}`, "spark 1.10.203"]);
    // All there: checking again changes nothing.
    await t.sql`DELETE FROM external_plugin_updates`;
    await checkAll();
    expect(await t.sql`SELECT 1 FROM external_plugin_updates`).toHaveLength(0);
  });

  it("puts back or updates a plugin by itself, without a restart, and doesn't retry in a loop", async () => {
    await enable([paper]);
    await install();
    disk("lobby").delete(`/plugins/${COMPANION_FILE}`);
    disk("lobby").set("/plugins/Arcten-0.9.0.jar", makeJar({ "plugin.yml": "name: Arcten\nversion: 0.9.0\n" }));
    await checkAll();
    expect(await t.sql`SELECT 1 FROM external_plugin_updates`).toHaveLength(1); // tried a moment ago
    await t.sql`UPDATE external_plugin_updates SET created_at = now() - interval '6 hours'`;
    await checkAll(); await install();
    expect(jars("lobby")).toEqual([`/plugins/${COMPANION_FILE}`, "/plugins/Other.jar"].sort());
    expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
  });

  it("brings a new version soon after a panel update, also when the old one was only just installed", async () => {
    await enable([paper]);
    await install(); await checkAll();
    const updates = () => t.sql`SELECT 1 FROM external_plugin_updates`;
    // Up to date: a restart of Arcten is no reason to look again.
    await t.sql`UPDATE external_server_plugin_checks SET check_after = now() + interval '6 hours'`;
    const checked = () => t.sql`SELECT checked_at FROM external_server_plugin_checks WHERE binding_id = ${paper}`;
    const before = await checked();
    await providerPluginChecker(t.sql, runner)();
    expect(await checked()).toEqual(before);

    // The same server as an older Arcten left it.
    disk("lobby").delete(`/plugins/${COMPANION_FILE}`);
    disk("lobby").set("/plugins/Arcten-0.9.0.jar", makeJar({ "plugin.yml": "name: Arcten\nversion: 0.9.0\n" }));
    await t.sql`UPDATE external_server_plugins SET file_name = 'Arcten-0.9.0.jar', version = '0.9.0' WHERE file_name = ${COMPANION_FILE}`;
    await t.sql`UPDATE external_plugin_updates SET items = replace(items::text, ${COMPANION_VERSION}, '0.9.0')::jsonb`;
    await check(); // running since before the last check
    expect(await updates()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    const updated = providerPluginChecker(t.sql, runner);
    await updated();
    expect(await updates()).toHaveLength(2);
    await install();
    expect(jars("lobby")).toEqual([`/plugins/${COMPANION_FILE}`, "/plugins/Other.jar"].sort());
    expect(await t.sql`SELECT 1 FROM external_server_restarts`).toHaveLength(0);
  });

  it("installs again when it is turned back on, although the list of plugins is out of date", async () => {
    await enable([paper]);
    await install(); await checkAll();
    disk("lobby").delete(`/plugins/${COMPANION_FILE}`);
    await t.sql`DELETE FROM external_server_companions`;
    await enable([paper]);
    await install();
    expect(jars("lobby")).toEqual(["/plugins/Other.jar"]); // the list still had it
    await check(); await check(); await install();
    expect(jars("lobby")).toContain(`/plugins/${COMPANION_FILE}`);
  });

  it("refuses a spark that isn't what its author published, and still installs the plugin", async () => {
    sparkJar = Buffer.concat([SPARK, Buffer.from("x")]);
    await enable([proxy]);
    await install();
    const { items } = (await owner.get(`${base}/providers/servers/${proxy}/plugins`)).body.update;
    expect(items[1]).toMatchObject({ status: "failed", error: expect.stringContaining("checksum") });
    expect(jars("proxy")).not.toContain("/plugins/spark-1.10.203-velocity.jar");
    expect(jars("proxy")).toContain(`/plugins/${COMPANION_FILE}`);
    await t.sql`DELETE FROM external_plugin_updates`;
    spark = { velocity: { fileName: "spark-1.jar", url: "https://evil.example/spark.jar", sha1: sha1(SPARK) } };
    await checkAll(); await install();
    expect((await owner.get(`${base}/providers/servers/${proxy}/plugins`)).body.update.items[0].error).toContain("didn't say where");
  });

  it("reads what the plugin reports, and gives it the countdown only while it runs", async () => {
    await enable([proxy]);
    await install();
    const countdown = () => t.sql`INSERT INTO external_server_restarts (binding_id, organization_id, source, reason, countdown_seconds, restart_at) SELECT id, organization_id, 'manual', 'new map', 120, now() + interval '118 seconds' FROM external_server_bindings WHERE id = ${proxy}`;
    const warnings = async () => (await owner.get(`${base}/providers/servers/${proxy}/restart`)).body.warnings;
    await read();
    expect((await list()).get(proxy)).toMatchObject({ running: false, error: null });
    expect(await warnings()).toBe("none");

    report("proxy", { spark: "plugin", tps: undefined, mspt: undefined });
    await due(); await read();
    expect((await list()).get(proxy)).toMatchObject({ running: true, runningVersion: COMPANION_VERSION, tps: null });
    expect(await warnings()).toBe("plugin");
    await countdown();
    await restarts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^arcten restart 11[678] 120 new map$/);
    // The rest of the countdown goes the same way, also when the plugin's file can't be read meanwhile.
    disk("proxy").delete("/plugins/Arcten/status.json");
    await due(); await read();
    await t.sql`UPDATE external_server_restarts SET restart_at = now()`;
    await restarts();
    expect(sent.slice(1)).toEqual(["arcten now", "power restart"]);

    // A file left behind by a crash doesn't count as running.
    report("proxy", { at: Date.now() - 10 * 60_000 });
    await due(); await read();
    expect((await list()).get(proxy).running).toBe(false);
  });

  it("shows how a game server is doing, and takes the plugin off again", async () => {
    await enable([paper]);
    await install(); report("lobby"); await read();
    expect((await list()).get(paper)).toMatchObject({ running: true, tps: 19.98, mspt: 8.25, spark: "included" });
    // The API talks to the real runner, which isn't there in tests: nothing changes when the jar can't be removed.
    expect((await owner.del(`${base}/providers/servers/${paper}/companion`)).status).toBe(502);
    expect((await list()).get(paper).enabled).toBe(true);
    expect((await owner.del(`${base}/providers/servers/${proxy}/companion`)).status).toBe(404);
  });

  it("lets a viewer look but not install, and keeps organisations apart", async () => {
    const inv = await owner.post(`${base}/invitations`, { email: "viewer@anchorlight.dev", role: "viewer" });
    const viewer = client(t.app);
    await viewer.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Viewer", password: "another correct horse" });
    expect((await viewer.get(`${base}/providers/companions`)).status).toBe(200);
    expect((await viewer.post(`${base}/providers/companions`, { bindingIds: [paper], restart: "none" })).status).toBe(403);
    expect((await viewer.del(`${base}/providers/servers/${paper}/companion`)).status).toBe(403);
    const other = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', 'other')`;
    const across = await owner.post(`/api/v1/organizations/${other}/providers/companions`, { bindingIds: [paper], restart: "none" });
    expect(across.status === 404 || across.body.results?.[0].started === false).toBe(true);
    expect(await t.sql`SELECT 1 FROM external_server_companions`).toHaveLength(0);
  });

  it("fetches a lag report once, works out the cause, raises an alert and lists it", async () => {
    await enable([paper]); await install();
    const now = Date.now(), id = String(now - 5000), start = now - 200_000;
    const files = {
      [`/plugins/Arcten/lag/${id}.json`]: Buffer.from(JSON.stringify({ v: 1, id, kind: "freeze", at: now - 9000, end: now - 5000, worstMs: 4000, averageMs: 4000, gcMs: 0, online: 1, entities: 10, chunks: 5, players: [{ name: "Alex", world: "world", x: 1, y: 2, z: 3, speed: 0 }], busiest: [], profile: true, note: null })),
      [`/plugins/Arcten/lag/${id}.sparkprofile`]: sparkFile([0, 1, 2, 3].map((i) => ({ start: start + i * 60_000, msptMax: i === 3 ? 4000 : 10 })), [{ at: "com.shop.Sync.run", ms: [5, 5, 5, 3900] }], { "com.shop.Sync": "Shop" }),
    };
    for (const [path, body] of Object.entries(files)) disk("lobby").set(path, body);
    const url = `${base}/providers/servers/${paper}/lag-reports`;
    expect((await owner.post(url, {})).status).toBe(409); // not running yet
    report("lobby", { lag: [id, "1700000000000"] });
    // A download that breaks off is tried again. The report isn't kept without its profile.
    cut.add(`/plugins/Arcten/lag/${id}.sparkprofile`);
    await due(); expect((await read()).lagReports).toBe(0);
    cut.clear();
    await due(); expect((await read()).lagReports).toBe(1);
    await due(); expect((await read()).lagReports).toBe(0);
    const { body } = await owner.get(url);
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ kind: "freeze", headline: "Shop caused the lag", worstMs: 4000, profilePath: `/plugins/Arcten/lag/${id}.sparkprofile`, causes: [{ kind: "plugin", name: "Shop", method: "com.shop.Sync.run" }] });
    await evaluateAlerts(t.sql);
    const alert = () => t.sql`SELECT message, status FROM alerts WHERE kind = 'server_lag'`;
    // What was found goes along with the notification, but not who was playing. The address can't be opened, so nothing is sent.
    await t.sql`INSERT INTO alert_webhooks (id, name, channel_type, url_cipher, signing_cipher, key_version, created_at) VALUES (gen_random_uuid(), 'x', 'discord', '\\x00', '\\x00', 1, now() - interval '1 day')`;
    expect(await alertNotificationDelivery(t.sql, Buffer.alloc(32))()).toMatchObject({ enqueued: 1, delivered: 0 });
    expect(await alertNotificationDelivery(t.sql, Buffer.alloc(32))()).toMatchObject({ enqueued: 0 });
    const [queued] = await t.sql`SELECT payload FROM alert_deliveries`;
    expect(queued!.payload.lag).toMatchObject({ kind: "freeze", worstMs: 4000, online: 1, headline: "Shop caused the lag", causes: [{ name: "Shop", method: "com.shop.Sync.run" }] });
    expect(JSON.stringify(queued!.payload)).not.toContain("Alex");
    expect(await alert()).toEqual([{ message: "lobby froze for 4.0 seconds. Shop caused the lag, in Sync.run.", status: "active" }]);
    await t.sql`UPDATE external_lag_reports SET happened_at = now() - interval '1 hour'`;
    await new Promise((r) => setTimeout(r, 5));
    await evaluateAlerts(t.sql);
    expect((await alert())[0]!.status).toBe("resolved");

    // Without an answer the alert says why, and what a newer plugin that sees more is waiting for.
    const later = String(now - 1000);
    disk("lobby").set(`/plugins/Arcten/lag/${later}.json`, Buffer.from(JSON.stringify({ v: 1, id: later, kind: "freeze", at: now - 7700, end: now - 1000, worstMs: 6700, averageMs: 6700, profile: false, note: "spark didn't save a profile." })));
    report("lobby", { plugin: "1.3.0", lag: [later] });
    const message = async () => {
      await t.sql`DELETE FROM external_lag_reports WHERE report_key = ${later}`;
      await due(); expect((await read()).lagReports).toBe(1);
      await evaluateAlerts(t.sql);
      return (await t.sql`SELECT message FROM alerts WHERE kind = 'server_lag' AND status = 'active'`)[0]!.message as string;
    };
    const known = "lobby froze for 6.7 seconds. No cause found. spark didn't save a profile. This server runs version 1.3.0 of the Arcten plugin, which can't look at a freeze while it happens. ";
    const loads = `${known}Version ${COMPANION_VERSION} is installed and loads when the server restarts.`;
    expect(await message()).toBe(loads); // just installed, and not in the list of plugins yet
    await checkAll();
    await t.sql`UPDATE external_plugin_updates SET status = 'failed', items = jsonb_set(items, '{0,status}', '"failed"')`;
    expect(await message()).toBe(loads); // the list has it
    await t.sql`DELETE FROM external_server_plugins`;
    expect(await message()).toBe(`${known}Version ${COMPANION_VERSION} couldn't be installed. The server's Plugins page says why.`);
    await t.sql`UPDATE external_plugin_updates SET status = 'queued', items = jsonb_set(items, '{0,status}', '"waiting"')`;
    expect(await message()).toBe(`${known}Version ${COMPANION_VERSION} is being installed. Restart the server after that to load it.`);
    await t.sql`DELETE FROM external_plugin_updates`;
    expect(await message()).toBe(`${known}Version ${COMPANION_VERSION} isn't installed yet. Arcten does that by itself, and it loads at the restart after that.`);

    // It gets as far as the provider's service, which isn't there in tests.
    expect((await owner.post(url, {})).status).toBe(502);
    report("lobby", { plugin: "1.0.0" }); await due(); await read();
    expect((await owner.post(url, {})).body.error.code).toBe("plugin_outdated");
    expect((await owner.get(`${base}/providers/servers/${crypto.randomUUID()}/lag-reports`)).status).toBe(404);
  });

  it("looks for the cause outside the servers when two at one provider froze together", async () => {
    await enable([paper]); await install();
    const now = Date.now();
    const freeze = async (happened: number, diagnosis: object) => {
      await t.sql`DELETE FROM external_lag_reports`;
      await t.sql`INSERT INTO external_lag_reports (organization_id, binding_id, report_key, kind, happened_at, worst_ms, average_ms, players_online, entities, has_profile, headline, diagnosis)
        SELECT organization_id, id, '1', 'freeze', ${new Date(happened)}, 3000, 3000, 0, 0, true, 'x', ${t.sql.json(diagnosis as never)} FROM external_server_bindings WHERE id = ${proxy}`;
      const id = String(happened);
      disk("lobby").set(`/plugins/Arcten/lag/${id}.json`, Buffer.from(JSON.stringify({ v: 1, id, kind: "freeze", at: now - 9000, end: now - 5000, worstMs: 4000, averageMs: 4000, profile: false, note: "spark isn't on this server." })));
      report("lobby", { lag: [id] });
      await due(); expect((await read()).lagReports).toBe(1);
      return Object.fromEntries((await t.sql`SELECT binding_id, headline FROM external_lag_reports`).map((r) => [r.binding_id, r.headline]));
    };
    const unsure = { headline: "x", detail: "", causes: [], places: [], sure: false }, machine = "The machine under the server held it up";
    expect(await freeze(now - 6500, unsure)).toEqual({ [paper]: machine, [proxy]: machine });
    // A plugin that is known to be the cause on one stays the cause there.
    expect(await freeze(now - 6400, { ...unsure, sure: true, causes: [{ kind: "plugin" }] })).toEqual({ [paper]: machine, [proxy]: "x" });
    // A minute apart is no coincidence worth a mention.
    expect(await freeze(now - 60_000, unsure)).toEqual({ [paper]: "No cause found", [proxy]: "x" });
  });
});
