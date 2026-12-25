import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { minecraftReconciler } from "../../worker/src/minecraft.js";
import { javaFor } from "../src/minecraft-software.js";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let nodeId: string;
let serverId: string;
let upstream: http.Server;
let upstreamUp = true;
const GiB = 1024 ** 3;
const PAPER_SHA = "a".repeat(64);
const base = () => `/api/v1/organizations/${orgId}`;
const reconcile = () => minecraftReconciler(t.sql as never, () => {})();

/** Mock PaperMC Fill v3, Purpur v2 and Mojang's manifest. */
function startUpstream() {
  upstream = http.createServer((req, res) => {
    const json = (v: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    if (!upstreamUp) { res.statusCode = 503; return res.end(); }
    const u = req.url ?? "";
    if (u === "/paper/v3/projects/paper") return json({ project: { id: "paper" }, versions: { "1.21": ["1.21.4", "1.21.3"], "1.20": ["1.20.6", "1.20.4"], "1.16": ["1.16.5"] } });
    if (u === "/paper/v3/projects/paper/versions/1.21.4/builds") return json([
      { id: 230, channel: "STABLE", downloads: { "server:default": { url: "https://fill-data.papermc.io/v1/objects/x/paper-1.21.4-230.jar", checksums: { sha256: PAPER_SHA } } } },
      { id: 231, channel: "BETA", downloads: { "server:default": { url: "https://fill-data.papermc.io/v1/objects/y/paper-1.21.4-231.jar", checksums: { sha256: "b".repeat(64) } } } },
    ]);
    if (u === "/purpur/v2/purpur") return json({ versions: ["1.20.4", "1.21.4"] });
    if (u === "/purpur/v2/purpur/1.21.4") return json({ builds: { latest: "2416" } });
    if (u === "/purpur/v2/purpur/1.21.4/2416") return json({ md5: "c".repeat(32) });
    if (u === "/mojang/manifest.json") return json({ versions: [{ id: "24w14a", type: "snapshot", url: "" }, { id: "1.21.4", type: "release", url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mojang/1.21.4.json` }] });
    if (u === "/mojang/1.21.4.json") return json({ downloads: { server: { url: "https://piston-data.mojang.com/v1/objects/x/server.jar", sha1: "d".repeat(40) } }, javaVersion: { majorVersion: 21 } });
    res.statusCode = 404;
    res.end();
  });
  return new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
}

async function finishOp(kind: string, ok: boolean, result: unknown = null, error: string | null = null) {
  const [op] = await t.sql<{ id: string }[]>`SELECT id FROM operations WHERE kind = ${kind} AND params->>'serverId' = ${serverId} AND status IN ('queued', 'dispatched') ORDER BY created_at DESC LIMIT 1`;
  expect(op, `a queued ${kind} operation`).toBeTruthy();
  await t.sql`UPDATE operations SET status = ${ok ? "succeeded" : "failed"}, finished_at = now(), result = ${t.sql.json(result as never)}, error = ${error} WHERE id = ${op!.id}`;
  return op!.id;
}

/** Answers synchronous file/console operations the way an agent would. */
function fakeAgent(handler: (kind: string, params: Record<string, unknown>) => { ok: boolean; result?: unknown; error?: string }) {
  let stop = false;
  void (async () => {
    while (!stop) {
      const ops = await t.sql<{ id: string; kind: string; params: Record<string, unknown> }[]>`
        SELECT id, kind, params FROM operations WHERE status = 'queued' AND (kind LIKE 'mc.files.%' OR kind IN ('mc.command', 'mc.backup.delete'))`;
      for (const o of ops) {
        const r = handler(o.kind, o.params);
        await t.sql`UPDATE operations SET status = ${r.ok ? "succeeded" : "failed"}, finished_at = now(), result = ${t.sql.json((r.result ?? null) as never)}, error = ${r.error ?? null} WHERE id = ${o.id}`;
      }
      await new Promise((res) => setTimeout(res, 30));
    }
  })();
  return () => { stop = true; };
}

const body = (over: Record<string, unknown> = {}) => ({
  name: "Survival", software: "paper", version: "1.21.4", memoryBytes: 2 * GiB, cpuMillis: 2000,
  properties: { motd: "Anchorlight Survival", "max-players": "40" }, acceptEula: true, ...over,
});

beforeAll(async () => {
  await startUpstream();
  const port = (upstream.address() as AddressInfo).port;
  process.env.ARCTEN_PAPER_API = `http://127.0.0.1:${port}/paper`;
  process.env.ARCTEN_PURPUR_API = `http://127.0.0.1:${port}/purpur`;
  process.env.ARCTEN_MOJANG_MANIFEST = `http://127.0.0.1:${port}/mojang/manifest.json`;
  t = await setupTestApp();
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  orgId = s.body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CFC" })).body.id;
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'mc-01', ${["minecraft"]}, 'connected', ${t.sql.json({ cpuCores: 8, memoryTotalBytes: 16 * GiB, ...NODE_SUPPORT } as never)},
                      ${t.sql.json({ diskFreeBytes: 200 * GiB } as never)}, '203.0.113.20')`;
  answerPortChecks(t, nodeId);
});
afterAll(async () => {
  await t.close();
  upstream.close();
});

describe("software catalogue", () => {
  it("knows which Java each Minecraft version needs", () => {
    expect(javaFor("1.21.4")).toBe(21);
    expect(javaFor("1.20.5")).toBe(21);
    expect(javaFor("1.20.4")).toBe(17);
    expect(javaFor("1.18.2")).toBe(17);
    expect(javaFor("1.16.5")).toBe(8);
  });

  it("lists release versions newest first from each upstream", async () => {
    const p = await owner.get(`${base()}/minecraft/versions?software=paper`);
    expect(p.status).toBe(200);
    expect(p.body.latest).toBe("1.21.4");
    expect(p.body.versions.map((v: { id: string }) => v.id)).toEqual(["1.21.4", "1.21.3", "1.20.6", "1.20.4", "1.16.5"]);
    expect(p.body.versions.find((v: { id: string }) => v.id === "1.16.5").java).toBe(8);
    const v = await owner.get(`${base()}/minecraft/versions?software=vanilla`);
    expect(v.body.versions.map((x: { id: string }) => x.id)).toEqual(["1.21.4"]); // snapshots excluded
  });

  it("explains when an upstream can't be reached instead of failing silently", async () => {
    upstreamUp = false;
    try {
      const r = await owner.get(`${base()}/minecraft/versions?software=purpur`);
      expect(r.status).toBe(502);
      expect(r.body.error.message).toMatch(/returned HTTP 503|Couldn't reach/);
    } finally {
      upstreamUp = true;
    }
  });
});

describe("platform settings", () => {
  it("accepts and returns Java images for only some versions", async () => {
    const before = (await owner.get("/api/v1/settings/minecraft")).body;
    const some = { ...before, javaImages: { "21": before.javaImages["21"] } };
    expect((await owner.put("/api/v1/settings/minecraft", some)).status).toBe(200);
    const read = await owner.get("/api/v1/settings/minecraft"); // also how an install saved before Java 25 looks
    expect(read.status).toBe(200);
    expect(read.body.javaImages).toEqual(some.javaImages);
    expect((await owner.put("/api/v1/settings/minecraft", { ...before, javaImages: { "9": "x:9" } })).status).toBe(400);
    expect((await owner.put("/api/v1/settings/minecraft", before)).status).toBe(200);
  });
});

describe("creating a server", () => {
  it("requires accepting the Minecraft EULA", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ acceptEula: false }));
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/EULA/);
  });

  it("refuses Arcten-managed properties and unsafe JVM arguments", async () => {
    const a = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ properties: { "server-port": "1234" } }));
    expect(a.status).toBe(400);
    const b = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ jvmExtraArgs: "-Dx=1 -jar /etc/passwd" }));
    expect(b.status).toBe(400);
    const c = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ jvmExtraArgs: "-Xmx99G" }));
    expect(c.status).toBe(400);
  });

  it("resolves the newest stable Paper build, places it, allocates a port and queues provisioning", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ jvmExtraArgs: "-Dpaper.playerconnection.keepalive=60" }));
    expect(r.status).toBe(201);
    serverId = r.body.id;
    expect(r.body).toMatchObject({
      slug: "survival", software: "paper", version: "1.21.4", build: "230", javaVersion: 21, port: 25565,
      status: "provisioning", desiredState: "running", address: "203.0.113.20", node: { name: "mc-01" },
    });
    const [op] = await t.sql<{ kind: string; params: Record<string, unknown> }[]>`SELECT kind, params FROM operations WHERE params->>'serverId' = ${serverId}`;
    expect(op!.kind).toBe("mc.provision");
    expect(op!.params).toMatchObject({ jarChecksum: `sha256:${PAPER_SHA}`, javaImage: "eclipse-temurin:21-jre", hostPort: 25565, start: true, jvmPreset: "aikar" });
    expect(op!.params.jarUrl).toMatch(/paper-1\.21\.4-230\.jar$/);
    const [res] = await t.sql`SELECT memory_bytes FROM resource_reservations WHERE owner_id = ${serverId}`;
    expect(Number(res!.memory_bytes)).toBe(2 * GiB);
    const [a] = await t.sql<{ metadata: Record<string, unknown> }[]>`SELECT metadata FROM audit_events WHERE action = 'minecraft.create'`;
    expect(a!.metadata).toMatchObject({ eulaAccepted: true, build: "230", port: 25565 });
  });

  it("gives the next server the next free port, and refuses a taken one", async () => {
    const taken = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ name: "Creative", port: 25565 }));
    expect(taken.status).toBe(409);
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ name: "Creative", software: "purpur", memoryBytes: GiB, cpuMillis: 1000 }));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ port: 25566, build: "2416", address: "203.0.113.20:25566" });
    const [op] = await t.sql<{ params: { jarChecksum: string } }[]>`SELECT params FROM operations WHERE params->>'serverId' = ${r.body.id}`;
    expect(op!.params.jarChecksum).toBe(`md5:${"c".repeat(32)}`);
  });

  it("never overcommits the node", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ name: "Huge", memoryBytes: 64 * GiB }));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("no_capacity");
  });
});

describe("lifecycle", () => {
  it("marks the server running only when the node says so", async () => {
    await finishOp("mc.provision", true, { containerId: "abc" });
    await reconcile();
    let s = (await owner.get(`${base()}/minecraft/servers/${serverId}`)).body;
    expect(s.status).toBe("starting");
    expect(s.restartRequired).toBe(false);
    // Simulate the heartbeat's observation.
    await t.sql`UPDATE minecraft_servers SET observed_state = 'running', players_online = 0, players_max = 40 WHERE id = ${serverId}`;
    s = (await owner.get(`${base()}/minecraft/servers/${serverId}`)).body;
    expect(s).toMatchObject({ status: "running", playersOnline: 0, playersMax: 40 });
  });

  it("stops gracefully and records the result", async () => {
    const r = await owner.post(`${base()}/minecraft/servers/${serverId}/actions/stop`, {});
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: "stopping", desiredState: "stopped", pendingAction: "stop" });
    await finishOp("mc.stop", true, { stopped: true });
    await reconcile();
    expect((await owner.get(`${base()}/minecraft/servers/${serverId}`)).body).toMatchObject({ status: "stopped", pendingAction: null });
  });

  it("flags settings changes and recreates the container on the next start", async () => {
    const s = (await owner.get(`${base()}/minecraft/servers/${serverId}`)).body;
    const p = await owner.patch(`${base()}/minecraft/servers/${serverId}`, { resourceVersion: s.resourceVersion, properties: { motd: "New MOTD", difficulty: "hard" } });
    expect(p.status).toBe(200);
    expect(p.body.restartRequired).toBe(true);
    const stale = await owner.patch(`${base()}/minecraft/servers/${serverId}`, { resourceVersion: s.resourceVersion, name: "x" });
    expect(stale.status).toBe(409);
    await owner.post(`${base()}/minecraft/servers/${serverId}/actions/start`, {});
    const [op] = await t.sql<{ kind: string; params: { properties: Record<string, string> } }[]>`
      SELECT kind, params FROM operations WHERE params->>'serverId' = ${serverId} ORDER BY created_at DESC LIMIT 1`;
    expect(op!.kind).toBe("mc.provision");
    expect(op!.params.properties).toEqual({ motd: "New MOTD", difficulty: "hard" });
    await finishOp("mc.provision", true);
    await reconcile();
    expect((await owner.get(`${base()}/minecraft/servers/${serverId}`)).body.restartRequired).toBe(false);
  });

  it("shows provisioning failures (e.g. a checksum mismatch) on the server", async () => {
    await owner.post(`${base()}/minecraft/servers/${serverId}/actions/apply`, {});
    await finishOp("mc.provision", false, null, "Checksum mismatch for the server jar (expected sha256 aaaa…, got bbbb…). Nothing was changed.");
    await reconcile();
    const s = (await owner.get(`${base()}/minecraft/servers/${serverId}`)).body;
    expect(s.status).toBe("failed");
    expect(s.lastError).toMatch(/Checksum mismatch/);
  });
});

describe("console", () => {
  it("returns output incrementally", async () => {
    await t.sql`INSERT INTO minecraft_console_lines (server_id, seq, at, stream, line) VALUES
                (${serverId}, 1, now(), 'stdout', '[12:00:00 INFO]: Starting minecraft server'),
                (${serverId}, 2, now(), 'stdout', '[12:00:03 INFO]: Done (3.1s)! For help, type "help"')`;
    const all = await owner.get(`${base()}/minecraft/servers/${serverId}/console`);
    expect(all.body.lines).toHaveLength(2);
    expect(all.body.nextSeq).toBe(2);
    const after = await owner.get(`${base()}/minecraft/servers/${serverId}/console?after=1`);
    expect(after.body.lines.map((l: { text: string }) => l.text)).toEqual(['[12:00:03 INFO]: Done (3.1s)! For help, type "help"']);
  });

  it("sends commands through the node and audits them", async () => {
    const stop = fakeAgent((kind, p) => (kind === "mc.command" ? { ok: true, result: { sent: true, echo: p.command } } : { ok: false, error: "unexpected" }));
    try {
      const r = await owner.post(`${base()}/minecraft/servers/${serverId}/console`, { command: "/say hello" });
      expect(r.status).toBe(202);
      const [op] = await t.sql<{ params: { command: string } }[]>`SELECT params FROM operations WHERE kind = 'mc.command' ORDER BY created_at DESC LIMIT 1`;
      expect(op!.params.command).toBe("say hello");
      const [a] = await t.sql<{ metadata: { command: string } }[]>`SELECT metadata FROM audit_events WHERE action = 'minecraft.console.command' ORDER BY occurred_at DESC LIMIT 1`;
      expect(a!.metadata.command).toBe("say hello");
      const bad = await owner.post(`${base()}/minecraft/servers/${serverId}/console`, { command: "say hi\nop attacker" });
      expect(bad.status).toBe(400);
    } finally {
      stop();
    }
  });

  it("refuses commands while the node is offline", async () => {
    await t.sql`UPDATE nodes SET connection_state = 'disconnected' WHERE id = ${nodeId}`;
    try {
      const r = await owner.post(`${base()}/minecraft/servers/${serverId}/console`, { command: "list" });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("node_offline");
      expect((await owner.get(`${base()}/minecraft/servers/${serverId}`)).body.status).toBe("node_offline");
    } finally {
      await t.sql`UPDATE nodes SET connection_state = 'connected' WHERE id = ${nodeId}`;
    }
  });
});

describe("files", () => {
  it("reads and writes through the node, then scrubs file contents from the operations table", async () => {
    const stop = fakeAgent((kind, p) => {
      if (kind === "mc.files.read") return { ok: true, result: { size: 12, binary: false, text: "rcon.password=hunter2", modifiedUnixMs: 1000 } };
      if (kind === "mc.files.write") return p.expectedModifiedUnixMs === 999 ? { ok: false, error: "This file changed on the server since you opened it." } : { ok: true, result: { size: 5, modifiedUnixMs: 2000 } };
      if (kind === "mc.files.list") return { ok: true, result: { path: "", entries: [{ name: "world", type: "dir", size: 0, modifiedUnixMs: 1 }] } };
      return { ok: false, error: "unexpected" };
    });
    try {
      const ls = await owner.get(`${base()}/minecraft/servers/${serverId}/files?path=`);
      expect(ls.body.entries[0]).toMatchObject({ name: "world", type: "dir" });
      const r = await owner.get(`${base()}/minecraft/servers/${serverId}/files/content?path=server.properties`);
      expect(r.body.text).toBe("rcon.password=hunter2");
      const w = await owner.put(`${base()}/minecraft/servers/${serverId}/files/content`, { path: "server.properties", text: "rcon.password=newsecret", expectedModifiedUnixMs: 1000 });
      expect(w.status).toBe(200);
      const conflict = await owner.put(`${base()}/minecraft/servers/${serverId}/files/content`, { path: "server.properties", text: "x", expectedModifiedUnixMs: 999 });
      expect(conflict.status).toBe(409);
      const leaks = await t.sql`SELECT id FROM operations WHERE (params::text LIKE '%hunter2%' OR result::text LIKE '%hunter2%' OR params::text LIKE '%newsecret%')`;
      expect(leaks).toHaveLength(0);
    } finally {
      stop();
    }
  });
});

describe("backups", () => {
  let backupId: string;
  it("takes a backup through the node and records its checksum", async () => {
    const r = await owner.post(`${base()}/minecraft/servers/${serverId}/backups`, { note: "Before 1.21.5" });
    expect(r.status).toBe(202);
    backupId = r.body.id;
    expect(r.body.status).toBe("running");
    const again = await owner.post(`${base()}/minecraft/servers/${serverId}/backups`, {});
    expect(again.status).toBe(409);
    const restoreEarly = await owner.post(`${base()}/minecraft/servers/${serverId}/backups/${backupId}/restore`, { confirm: true, targetConsumersStopped: true });
    expect(restoreEarly.status).toBe(409);
    await finishOp("mc.backup", true, { sizeBytes: 123456, sha256: "e".repeat(64), live: true });
    await reconcile();
    const list = await owner.get(`${base()}/minecraft/servers/${serverId}/backups`);
    expect(list.body.items[0]).toMatchObject({ id: backupId, status: "succeeded", sizeBytes: 123456, sha256: "e".repeat(64), note: "Before 1.21.5" });
  });

  it("restores with the recorded checksum and reports failures", async () => {
    const r = await owner.post(`${base()}/minecraft/servers/${serverId}/backups/${backupId}/restore`, { confirm: true, targetConsumersStopped: true });
    expect(r.status).toBe(202);
    const [op] = await t.sql<{ params: { sha256: string } }[]>`SELECT params FROM operations WHERE kind = 'mc.restore'`;
    expect(op!.params.sha256).toBe("e".repeat(64));
    await finishOp("mc.restore", false, null, "Backup checksum doesn't match; refusing to restore a damaged archive.");
    await reconcile();
    const list = await owner.get(`${base()}/minecraft/servers/${serverId}/backups`);
    expect(list.body.lastRestore).toMatchObject({ status: "failed" });
    expect((await owner.get(`${base()}/minecraft/servers/${serverId}`)).body.lastError).toMatch(/previous files were kept/);
  });
});

describe("deleting", () => {
  it("frees the port and capacity and removes the server's files from the node", async () => {
    const wrong = await owner.del(`${base()}/minecraft/servers/${serverId}`, { confirmSlug: "nope" });
    expect(wrong.status).toBe(400);
    const r = await owner.del(`${base()}/minecraft/servers/${serverId}`, { confirmSlug: "survival" });
    expect(r.status).toBe(204);
    expect(await t.sql`SELECT 1 FROM port_allocations WHERE owner_id = ${serverId}`).toHaveLength(0);
    expect(await t.sql`SELECT 1 FROM resource_reservations WHERE owner_id = ${serverId}`).toHaveLength(0);
    const [op] = await t.sql<{ params: { deleteData: boolean } }[]>`SELECT params FROM operations WHERE kind = 'mc.remove'`;
    expect(op!.params.deleteData).toBe(true);
    expect((await owner.get(`${base()}/minecraft/servers/${serverId}`)).status).toBe(404);
    // The port can be used again.
    const again = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, body({ name: "Survival 2", port: 25565 }));
    expect(again.status).toBe(201);
  });
});
