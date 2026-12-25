import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expand } from "../src/inject.js";
import { signedJarPath } from "../src/jars.js";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string, projectId: string, nodeId: string;
const GiB = 1024 ** 3;
const base = () => `/api/v1/organizations/${orgId}`;
/** Smallest thing that passes the zip check, plus random bytes so each "jar" is unique. */
const fakeJar = () => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(4096)]);

async function upload(bytes: Buffer, q: Record<string, string>) {
  return t.app.inject({
    method: "POST", url: `${base()}/minecraft/jars?${new URLSearchParams(q)}`, payload: bytes,
    headers: { cookie: owner.cookie, "x-arcten-csrf": "1", "content-type": "application/octet-stream" },
  }).then((r) => ({ status: r.statusCode, body: r.json() }));
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CFC" })).body.id;
  nodeId = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'mc-01', ${["minecraft"]}, 'connected', ${t.sql.json({ cpuCores: 8, memoryTotalBytes: 16 * GiB, ...NODE_SUPPORT } as never)}, ${t.sql.json({ diskFreeBytes: 100 * GiB } as never)}, '203.0.113.40')`;
  answerPortChecks(t, nodeId);
});
afterAll(() => t.close());

let paperJar: { id: string; sha256: string; bytes: Buffer };
let velocityJarId: string;

describe("uploading jars", () => {
  it("refuses files that aren't jars", async () => {
    const r = await upload(Buffer.from("<html>not a jar</html>"), { name: "Oops", kind: "server", mcVersion: "1.21.4" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("not_a_jar");
  });

  it("stores a jar with its checksum, and returns the existing entry for the same file", async () => {
    const bytes = fakeJar();
    const r = await upload(bytes, { name: "Paper 1.21.4 (patched)", kind: "server", mcVersion: "1.21.4", filename: "paper-patched.jar" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Paper 1.21.4 (patched)", kind: "server", mcVersion: "1.21.4", filename: "paper-patched.jar", sizeBytes: bytes.length, existing: false });
    expect(r.body.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    paperJar = { id: r.body.id, sha256: r.body.sha256, bytes };
    const again = await upload(bytes, { name: "Dupe", kind: "server", mcVersion: "1.21.4" });
    expect(again.body).toMatchObject({ id: paperJar.id, existing: true });
    velocityJarId = (await upload(fakeJar(), { name: "Velocity 3.4.0", kind: "proxy", mcVersion: "3.4.0" })).body.id;
    const list = await owner.get(`${base()}/minecraft/jars?kind=server`);
    expect(list.body.items.map((j: { id: string }) => j.id)).toEqual([paperJar.id]);
  });
});

describe("using an uploaded jar", () => {
  let serverId: string;
  it("creates a server from it; the operation holds a placeholder, never a download link", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, { name: "Patched", software: "custom", jarId: paperJar.id, memoryBytes: GiB, cpuMillis: 500, acceptEula: true });
    expect(r.status).toBe(201);
    serverId = r.body.id;
    expect(r.body).toMatchObject({ version: "1.21.4", javaVersion: 21, softwareName: "Uploaded JAR", jar: { id: paperJar.id, name: "Paper 1.21.4 (patched)" } });
    const [op] = await t.sql<{ params: Record<string, any> }[]>`SELECT params FROM operations WHERE params->>'serverId' = ${serverId}`;
    expect(op!.params.jarUrl).toBe(`arcten-jar:${paperJar.id}`);
    expect(op!.params.jarChecksum).toBe(`sha256:${paperJar.sha256}`);
    expect(op!.params.$inject).toEqual({ jarDownload: { jarId: paperJar.id, nodeId } });
    // At dispatch the gateway swaps in a signed link for this node.
    const out = await expand(t.sql, t.mk, op!.params);
    expect(out.jarUrl).toMatch(new RegExp(`^cp:/api/v1/agent/jars/${paperJar.id}\\?node=${nodeId}&exp=\\d+&sig=[\\w-]+$`));
  });

  it("refuses a proxy jar for a game server", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, { name: "Wrong", software: "custom", jarId: velocityJarId, memoryBytes: GiB, cpuMillis: 500, acceptEula: true });
    expect(r.body.error.code).toBe("wrong_jar_kind");
  });

  it("serves the jar to the node only with a valid, unexpired link for that node", async () => {
    const link = signedJarPath(t.mk, paperJar.id, nodeId);
    const ok = await t.app.inject({ method: "GET", url: link });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["x-arcten-sha256"]).toBe(paperJar.sha256);
    expect(Buffer.from(ok.rawPayload).equals(paperJar.bytes)).toBe(true);
    expect((await t.app.inject({ method: "GET", url: link.replace(/sig=[\w-]+/, "sig=AAAA") })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: link.replace(nodeId, crypto.randomUUID()) })).statusCode).toBe(403); // signed for another node
    const stale = await t.app.inject({ method: "GET", url: signedJarPath(t.mk, paperJar.id, nodeId, Date.now() - 3600_000) });
    expect(stale.statusCode).toBe(403);
    expect(stale.json().error.code).toBe("link_expired");
    expect((await t.app.inject({ method: "GET", url: signedJarPath(t.mk, velocityJarId, nodeId).replace(velocityJarId, paperJar.id) })).statusCode).toBe(403); // link for one jar can't fetch another
  });

  it("won't delete a jar in use; switching the server to another jar frees it", async () => {
    const del = await owner.del(`${base()}/minecraft/jars/${paperJar.id}`);
    expect(del.body.error.code).toBe("jar_in_use");
    expect(del.body.error.message).toMatch(/Patched/);
    const other = (await upload(fakeJar(), { name: "Paper 1.21.5", kind: "server", mcVersion: "1.21.5" })).body;
    const s = (await owner.get(`${base()}/minecraft/servers/${serverId}`)).body;
    const p = await owner.patch(`${base()}/minecraft/servers/${serverId}`, { resourceVersion: s.resourceVersion, jarId: other.id });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ version: "1.21.5", jar: { id: other.id }, restartRequired: true });
    expect((await owner.del(`${base()}/minecraft/jars/${paperJar.id}`)).status).toBe(204);
    const [row] = await t.sql<{ len: number }[]>`SELECT octet_length(content) AS len FROM minecraft_jars WHERE id = ${paperJar.id}`;
    expect(row!.len).toBe(0); // storage freed
  });

  it("networks can use uploaded jars for the proxy and backends", async () => {
    const jar = (await upload(fakeJar(), { name: "Paper for network", kind: "server", mcVersion: "1.21.4" })).body;
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, {
      name: "Uploaded Net", proxy: { jarId: velocityJarId, memoryBytes: 512 * 1024 * 1024, cpuMillis: 250 },
      backends: [{ backendName: "lobby", software: "custom", jarId: jar.id, memoryBytes: GiB, cpuMillis: 500 }], acceptEula: true,
    });
    expect(r.status).toBe(201);
    expect(r.body.proxy).toMatchObject({ jar: { id: velocityJarId }, version: "3.4.0" });
    const ops = await t.sql<{ params: Record<string, any> }[]>`SELECT params FROM operations WHERE kind = 'mc.provision' AND params->'network' IS NOT NULL ORDER BY created_at`;
    for (const o of ops.slice(-2)) {
      expect(o.params.$inject.jarDownload.nodeId).toBe(nodeId);
      expect(o.params.$inject.forwardingSecret.at).toBe("network");
    }
  });
});
