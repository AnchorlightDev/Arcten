/**
 * Restarts, updates, automatic plugin updates and alerts on one of Arcten's own Minecraft servers. They go
 * through the same routes and worker jobs as for a server at a hosting provider, which have tests of their own.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { ownServerSampler } from "../../worker/src/own-servers.js";
import { providerPluginChecker, providerPluginInstaller } from "../../worker/src/provider-plugins.js";
import { providerRestartWorker } from "../../worker/src/provider-restarts.js";
import { providerSoftwareWorker } from "../../worker/src/provider-software.js";
import { client, OWNER, setupTestApp } from "./helpers.js";
import { makeJar } from "./jar.js";

const GiB = 1024 ** 3;
const sum = (b: Buffer, how = "sha512") => createHash(how).update(b).digest("hex");
const plugin = (version: string) => makeJar({ "plugin.yml": `name: LuckPerms\nversion: ${version}\n` });
const OLD = plugin("5.4.0"), NEW = plugin("5.4.1"), JAR_SHA = "c".repeat(64);

let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>;
let base: string, orgId: string, projectId: string, ownerId: string, nodeId: string, id: string, site: Server;
/** What the pretend node has on disk, was told to do, and answers with an error. */
let disk: Map<string, Buffer>, done: { kind: string; params: Record<string, any> }[], refuse: Record<string, string>;
let stop = false;
const saved: Record<string, string | undefined> = {};

const work = (kind: string, p: Record<string, any>): unknown => {
  switch (kind) {
    case "mc.files.list": return { entries: [...disk].filter(([f]) => f.slice(0, f.lastIndexOf("/") || 1) === p.path).map(([f, b]) => ({ name: f.split("/").pop(), type: "file", size: b.length, modifiedUnixMs: 1_700_000_000_000 })) };
    case "mc.files.read": {
      const b = disk.get(p.path);
      if (!b) throw new Error("Not found.");
      return { size: b.length, base64: (p.head ? b.subarray(0, p.head) : b).toString("base64") };
    }
    case "mc.files.write": disk.set(p.path, Buffer.from(p.base64, "base64")); return {};
    case "mc.files.delete": disk.delete(p.path); return {};
    case "mc.files.rename": disk.set(p.to, disk.get(p.from)!); disk.delete(p.from); return {};
    default: return {};
  }
};
async function node() {
  while (!stop) {
    for (const o of await t.sql<{ id: string; kind: string; params: Record<string, any> }[]>`SELECT id, kind, params FROM operations WHERE status = 'queued' ORDER BY created_at`) {
      let error = refuse[o.kind] ?? null, result: unknown = null;
      if (!error) try { result = work(o.kind, o.params); } catch (e) { error = (e as Error).message; }
      done.push(o);
      await t.sql`UPDATE operations SET status = ${error ? "failed" : "succeeded"}, finished_at = now(), result = ${t.sql.json(result as never)}, error = ${error} WHERE id = ${o.id}`;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}
const commands = () => done.filter((o) => o.kind === "mc.command").map((o) => o.params.command as string);
const kinds = () => done.map((o) => o.kind).filter((k) => ["mc.restart", "mc.provision"].includes(k));
const binding = async () => (await t.sql`SELECT * FROM external_server_bindings WHERE id = ${id}`)[0]!;
const alerts = async () => (await t.sql<{ kind: string; target_type: string; message: string }[]>`SELECT kind, target_type, message FROM alerts WHERE status <> 'resolved' AND target_id = ${id}`);
const never = new Proxy({}, { get: (_x, name) => () => { throw new Error(`the provider was asked for ${String(name)}`); } }) as never;

beforeAll(async () => {
  site = createServer((req, res) => {
    const url = req.url!, at = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const v = (vid: string, b: Buffer) => ({ id: vid, project_id: "lp", name: vid, version_number: vid, version_type: "release", game_versions: ["1.21.4"], loaders: ["paper"], date_published: "2026-01-01T00:00:00Z",
      files: [{ url: `${at}/data/lp/LuckPerms-${vid}.jar`, filename: `LuckPerms-${vid}.jar`, size: b.length, hashes: { sha512: sum(b), sha1: sum(b, "sha1") }, primary: true }] });
    const json = (x: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(x)); };
    if (url.endsWith("/version_files")) return json({ [sum(OLD)]: v("5.4.0", OLD), [sum(NEW)]: v("5.4.1", NEW) });
    if (/\/project\/lp\/version/.test(url)) return json([v("5.4.1", NEW), v("5.4.0", OLD)]);
    if (/\/project\/lp$/.test(url)) return json({ id: "lp", slug: "luckperms", title: "LuckPerms", project_type: "plugin", icon_url: null });
    if (url.startsWith("/data/")) return res.end(NEW);
    const build = { id: 60, channel: "STABLE", time: "2026-01-01T00:00:00Z", downloads: { "server:default": { name: "paper.jar", url: "https://fill-data.papermc.io/paper-60.jar", size: 1, checksums: { sha256: JAR_SHA } } } };
    if (/builds\/latest/.test(url)) return json(build);
    if (/\/builds/.test(url)) return json([build]);
    if (/\/projects\/paper/.test(url)) return json({ versions: { "1.21": ["1.21.4"] } });
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  for (const k of ["ARCTEN_MODRINTH_API", "ARCTEN_HANGAR_API", "ARCTEN_SPIGET_API", "ARCTEN_PAPER_API"]) { saved[k] = process.env[k]; process.env[k] = at; }

  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  base = `/api/v1/organizations/${orgId}`;
  projectId = (await owner.post(`${base}/projects`, { name: "Games" })).body.id;
  ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, public_ip) VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'connected', '203.0.113.9')`;
  void node().catch(() => {});
});
afterAll(async () => {
  stop = true;
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await t.close();
  site.close();
});

beforeEach(async () => {
  disk = new Map([["/plugins/LuckPerms-5.4.0.jar", OLD], ["/version_history.json", Buffer.from(JSON.stringify({ currentVersion: "1.21.4-50-abc (MC: 1.21.4)" }))]]);
  done = []; refuse = {};
  await t.sql`DELETE FROM minecraft_servers`;
  await t.sql`DELETE FROM alerts`;
  id = crypto.randomUUID();
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, build, jar_url, jar_checksum, java_version, memory_bytes, cpu_millis, port,
       eula_accepted_at, eula_accepted_by, node_id, observed_state, desired_state, observed_at, started_at, applied_at, players_online, players_max)
      VALUES (${id}, ${projectId}, ${orgId}, 'Lobby', 'lobby', 'paper', '1.21.4', '50', 'https://x/y.jar', 'sha256:dead', 21, ${2 * GiB}, 2000, 25570,
              now(), ${ownerId}, ${nodeId}, 'running', 'running', now(), now() - interval '1 day', now(), 3, 40)`;
});

describe("the shared row of an own server", () => {
  it("follows the server, and goes with it", async () => {
    expect(await binding()).toMatchObject({ connection_id: null, external_name: "Lobby", external_status: "online", external_software: "paper", external_version: "1.21.4" });
    await t.sql`UPDATE minecraft_servers SET observed_state = 'crashed', name = 'Hub' WHERE id = ${id}`;
    expect(await binding()).toMatchObject({ external_name: "Hub", external_status: "crashed" });
    await t.sql`UPDATE minecraft_servers SET deleted_at = now() WHERE id = ${id}`;
    expect(await binding()).toBeUndefined();
  });

  it("isn't mistaken for a provider's server", async () => {
    expect((await owner.get(`${base}/providers/servers`)).body).toEqual([]);
    expect((await owner.post(`${base}/providers/servers/${id}/power`, { action: "stop" })).status).toBe(404);
    expect((await owner.get(`${base}/providers/servers/${id}/files?path=/`)).status).toBe(404);
    const [row] = (await owner.get(`${base}/providers/upkeep`)).body;
    expect(row).toMatchObject({ bindingId: id, own: true, name: "Lobby", status: "online", nextRestart: null });
  });

  it("keeps a player count about every five minutes", async () => {
    const sample = ownServerSampler(t.sql);
    expect([await sample(), await sample()]).toEqual([{ sampled: 1 }, { sampled: 0 }]);
    await t.sql`UPDATE external_server_player_samples SET sampled_at = sampled_at - interval '5 minutes'`;
    await t.sql`UPDATE minecraft_servers SET observed_state = 'stopped' WHERE id = ${id}`;
    expect(await sample()).toEqual({ sampled: 0 });
  });
});

describe("restarts", () => {
  const path = () => `${base}/providers/servers/${id}/restart`;
  const tick = () => providerRestartWorker(t.sql, never)();
  const due = () => t.sql`UPDATE external_server_restarts SET restart_at = now() - interval '1 second' WHERE binding_id = ${id}`;

  it("warns players on the server's own console, then has the node restart it", async () => {
    expect((await owner.post(path(), { delayMinutes: 5, reason: "new plugins" })).status).toBe(201);
    await tick();
    expect(commands().length).toBeGreaterThan(0);
    expect(commands().join(" ")).toContain("new plugins");
    expect(kinds()).toEqual([]);
    expect((await owner.get(`${base}/providers/upkeep`)).body[0].nextRestart.kind).toBe("countdown");
    await due(); await tick();
    await expect.poll(kinds).toEqual(["mc.restart"]);
    expect((await owner.get(path())).body).toMatchObject({ open: null, last: { status: "done", error: null } });
    const [event] = await t.sql`SELECT target_type, target_id FROM audit_events WHERE action = 'minecraft.restart' AND actor_label = 'Arcten worker' ORDER BY occurred_at DESC LIMIT 1`;
    expect(event).toEqual({ target_type: "minecraft_server", target_id: id });
  });

  it("reports a restart the node couldn't do, with an alert until the server is up again", async () => {
    refuse["mc.restart"] = "Docker isn't answering.";
    await owner.post(path(), { delayMinutes: 1 });
    await due(); await tick();
    await expect.poll(async () => (await t.sql`SELECT status FROM operations WHERE kind = 'mc.restart' AND params->>'serverId' = ${id}`)[0]?.status).toBe("failed");
    await tick();
    expect((await owner.get(path())).body.last).toMatchObject({ status: "failed", error: "Docker isn't answering." });
    await evaluateAlerts(t.sql);
    expect(await alerts()).toEqual([{ kind: "server_restart_failed", target_type: "minecraft_server", message: "The restart of Lobby failed. Docker isn't answering." }]);
    expect((await owner.get(`${base}/alerts`)).body.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "server_restart_failed" })]));
    await t.sql`UPDATE minecraft_servers SET started_at = now() + interval '1 second' WHERE id = ${id}`;
    await evaluateAlerts(t.sql);
    expect(await alerts()).toEqual([]);
  });

  it("doesn't restart over something else that is being done to the server", async () => {
    await owner.post(path(), { delayMinutes: 1 });
    const op = crypto.randomUUID();
    await t.sql`INSERT INTO operations (id, node_id, kind, params, status, deadline_at) VALUES (${op}, ${nodeId}, 'mc.provision', '{}', 'dispatched', now() + interval '5 minutes')`;
    await t.sql`UPDATE minecraft_servers SET pending_operation_id = ${op} WHERE id = ${id}`;
    await due(); await tick();
    expect(kinds()).toEqual([]);
    expect((await owner.get(path())).body.last.status).toBe("failed");
  });
});

describe("software updates", () => {
  const path = () => `${base}/providers/servers/${id}/software`;

  it("finds the newer build and recreates the server with it", async () => {
    await providerSoftwareWorker(t.sql, never)();
    expect((await owner.get(path())).body).toMatchObject({ version: "1.21.4", build: 50, latestBuild: 60, updateAvailable: true, unofferedBuild: null });
    const r = await owner.post(`${path()}/update`, { target: "build", delayMinutes: 0 });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    await providerRestartWorker(t.sql, never)();
    await expect.poll(kinds).toEqual(["mc.provision"]);
    expect(done.find((o) => o.kind === "mc.provision")!.params).toMatchObject({ jarUrl: "https://fill-data.papermc.io/paper-60.jar", jarChecksum: `sha256:${JAR_SHA}`, start: true });
    expect((await t.sql`SELECT build FROM minecraft_servers WHERE id = ${id}`)[0]!.build).toBe("60");
  });

  it("goes by the jar Arcten installed when the server's files don't say", async () => {
    disk.delete("/version_history.json");
    await providerSoftwareWorker(t.sql, never)();
    expect((await owner.get(path())).body).toMatchObject({ build: 50, error: null });
  });
});

describe("plugins", () => {
  const path = () => `${base}/providers/servers/${id}/plugins`;
  const check = () => providerPluginChecker(t.sql, never)();
  const again = () => t.sql`UPDATE external_server_plugin_checks SET check_after = now() WHERE binding_id = ${id}`;

  it("waits for approval, unless the plugin is set to update by itself", async () => {
    await check();
    expect((await owner.get(path())).body).toMatchObject({ autoUpdateDefault: false, update: null, plugins: [{ name: "LuckPerms", version: "5.4.0", latestVersion: "5.4.1", updateAvailable: true, autoUpdate: false }] });

    const on = await owner.put(`${path()}/auto-update`, { file: "LuckPerms-5.4.0.jar", enabled: true });
    expect(on.body.plugins[0].autoUpdate).toBe(true);
    await check();
    await providerPluginInstaller(t.sql, never)();
    expect([...disk.keys()].filter((f) => f.startsWith("/plugins/"))).toEqual(["/plugins/LuckPerms-5.4.1.jar"]);
    expect(disk.get("/plugins/LuckPerms-5.4.1.jar")!.equals(NEW)).toBe(true);
    // A new start is noticed, also when the server was never seen to be down.
    await t.sql`UPDATE minecraft_servers SET started_at = '2030-01-01' WHERE id = ${id}`;
    expect((await binding()).online_since).toEqual(new Date("2030-01-01"));
    // The old one is kept beside the plugins folder, for undoing the update.
    expect([...disk].find(([f]) => /^\/arcten-old-plugins\/[0-9a-f]{8}-LuckPerms-5\.4\.0\.jar$/.test(f))![1].equals(OLD)).toBe(true);
    // It never restarts the server for it, and the new file stays automatic.
    expect(kinds()).toEqual([]);
    await again(); await check();
    expect((await owner.get(path())).body.plugins).toMatchObject([{ version: "5.4.1", updateAvailable: false, autoUpdate: true }]);
  });

  it("doesn't try a version that failed over and over, and raises an alert", async () => {
    await check();
    await owner.put(`${path()}/auto-update`, { enabled: true });
    expect((await t.sql`SELECT plugin_auto_update FROM minecraft_servers WHERE id = ${id}`)[0]!.plugin_auto_update).toBe(true);
    refuse["mc.files.write"] = "The disk is full.";
    await check(); await providerPluginInstaller(t.sql, never)();
    await again(); await check(); await providerPluginInstaller(t.sql, never)();
    expect((await t.sql`SELECT count(*)::int AS n FROM external_plugin_updates WHERE binding_id = ${id}`)[0]!.n).toBe(1);
    await evaluateAlerts(t.sql);
    expect(await alerts()).toMatchObject([{ kind: "plugin_update_failed", message: "Not updated on Lobby: LuckPerms. Its plugins page says why." }]);
  });
});

describe("alerts", () => {
  it("says once that an own server crashed", async () => {
    await t.sql`UPDATE minecraft_servers SET observed_state = 'crashed' WHERE id = ${id}`;
    await evaluateAlerts(t.sql);
    expect((await alerts()).map((a) => a.kind)).toEqual(["minecraft_down"]);
  });

  it("covers a provider's servers and a lost sign-in", async () => {
    const conn = crypto.randomUUID(), server = crypto.randomUUID();
    await t.sql`INSERT INTO hosting_provider_connections (id, organization_id, provider_type, label, status) VALUES (${conn}, ${orgId}, 'shockbyte', 'Shockbyte', 'authentication_required')`;
    await t.sql`INSERT INTO external_server_bindings (id, organization_id, connection_id, external_server_id, external_name, external_status, last_seen_at) VALUES (${server}, ${orgId}, ${conn}, 's1', 'Creative', 'crashed', now())`;
    const open = async () => (await t.sql<{ kind: string }[]>`SELECT kind FROM alerts WHERE status <> 'resolved' ORDER BY kind`).map((a) => a.kind);
    await evaluateAlerts(t.sql);
    expect(await open()).toEqual(["minecraft_down", "provider_signed_out"]);
    const listed = (await owner.get(`${base}/alerts`)).body.items;
    expect(listed.map((a: { kind: string }) => a.kind).sort()).toEqual(["minecraft_down", "provider_signed_out"]);
    await t.sql`UPDATE hosting_provider_connections SET status = 'connected', last_sync_at = now() - interval '20 minutes'`;
    await t.sql`UPDATE external_server_bindings SET external_status = 'online' WHERE id = ${server}`;
    await evaluateAlerts(t.sql);
    expect(await open()).toEqual(["provider_unreachable"]);
    await t.sql`UPDATE hosting_provider_connections SET last_sync_at = now()`;
    await evaluateAlerts(t.sql);
    expect(await open()).toEqual([]);
    await t.sql`DELETE FROM hosting_provider_connections`;
  });
});

describe("access", () => {
  it("goes by what a person may do with that server, not by provider permissions", async () => {
    const other = crypto.randomUUID();
    await t.sql`INSERT INTO users (id, email, display_name, password_hash) SELECT ${other}, 'dev@example.com', 'Dev', password_hash FROM users WHERE id = ${ownerId}`;
    await t.sql`INSERT INTO organization_memberships VALUES (${orgId}, ${other}, 'viewer')`;
    const dev = client(t.app);
    expect((await dev.post("/api/v1/auth/login", { email: "dev@example.com", password: OWNER.password })).status).toBe(204);
    const url = `${base}/providers/servers/${id}`;
    expect((await dev.post(`${url}/restart`, { delayMinutes: 1 })).status).toBe(403);
    expect((await dev.put(`${url}/plugins/auto-update`, { enabled: true })).status).toBe(403);
    expect((await dev.post(`${url}/software/check`, {})).status).toBe(403);
    expect((await dev.get(`${base}/providers/plugins/updates`)).status).toBe(200);
    expect((await dev.post(`${base}/providers/software/update`, { bindingIds: [id], delayMinutes: 0 })).status).toBe(403);
    expect((await dev.get(`${base}/providers/upkeep`)).body.length).toBe((await dev.get(`${base}/minecraft/servers`)).body.items.length);
  });
});
