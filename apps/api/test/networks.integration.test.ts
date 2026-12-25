import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expand, networkSecret } from "../src/inject.js";
import { answerPortChecks, client, NODE_SUPPORT, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string, projectId: string, nodeId: string, otherNodeId: string, networkId: string;
let upstream: http.Server;
const GiB = 1024 ** 3, MiB = 1024 ** 2;
const base = () => `/api/v1/organizations/${orgId}`;
const ops = (kind: string) => t.sql<{ id: string; params: Record<string, any> }[]>`SELECT id, params FROM operations WHERE kind = ${kind} ORDER BY created_at`;
const sha = "a".repeat(64);

function startUpstream() {
  upstream = http.createServer((req, res) => {
    const json = (v: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    const u = req.url ?? "";
    if (u === "/paper/v3/projects/velocity") return json({ versions: { "3.4.0": ["3.4.0-SNAPSHOT"] } });
    if (u === "/paper/v3/projects/velocity/versions/3.4.0-SNAPSHOT/builds") return json([{ id: 512, channel: "STABLE", downloads: { "server:default": { url: "https://fill-data.papermc.io/velocity-512.jar", checksums: { sha256: "b".repeat(64) } } } }]);
    if (u === "/paper/v3/projects/paper/versions/1.21.4/builds") return json([{ id: 230, channel: "STABLE", downloads: { "server:default": { url: "https://fill-data.papermc.io/paper-230.jar", checksums: { sha256: sha } } } }]);
    res.statusCode = 404; res.end();
  });
  return new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
}

async function addNode(name: string, memGiB = 16) {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${id}, ${name}, ${["minecraft"]}, 'connected', ${t.sql.json({ cpuCores: 8, memoryTotalBytes: memGiB * GiB, ...NODE_SUPPORT } as never)}, ${t.sql.json({ diskFreeBytes: 200 * GiB } as never)}, '203.0.113.30')`;
  answerPortChecks(t, id, { "mc.stop": () => ({}) });
  return id;
}

const backend = (name: string, over: Record<string, unknown> = {}) => ({ backendName: name, software: "paper", version: "1.21.4", memoryBytes: 2 * GiB, cpuMillis: 1000, ...over });
const body = (over: Record<string, unknown> = {}) => ({
  name: "CFC Network", proxy: { version: "3.4.0-SNAPSHOT", memoryBytes: 512 * MiB, cpuMillis: 500, motd: "Crafting For Christ", maxPlayers: 300 },
  backends: [backend("lobby"), backend("survival", { memoryBytes: 4 * GiB, cpuMillis: 2000 })], tryOrder: ["lobby", "survival"], acceptEula: true, ...over,
});

beforeAll(async () => {
  await startUpstream();
  process.env.ARCTEN_PAPER_API = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/paper`;
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "CFC" })).body.id;
  nodeId = await addNode("mc-01");
});
afterAll(async () => { await t.close(); upstream.close(); });

describe("creating a network", () => {
  it("lists Velocity snapshot builds (the only kind Velocity publishes)", async () => {
    const r = await owner.get(`${base()}/minecraft/versions?software=velocity`);
    expect(r.body).toMatchObject({ latest: "3.4.0-SNAPSHOT", versions: [{ id: "3.4.0-SNAPSHOT", java: 21 }] });
  });

  it("validates backends: Paper-compatible software only, unique names, EULA accepted", async () => {
    expect((await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, body({ backends: [backend("lobby", { software: "vanilla" })] }))).status).toBe(400);
    const dup = await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, body({ backends: [backend("lobby"), backend("lobby")] }));
    expect(dup.body.error.code).toBe("duplicate_backend");
    expect((await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, body({ acceptEula: false }))).status).toBe(400);
    const tooBig = await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, body({ backends: [backend("huge", { memoryBytes: 64 * GiB })], tryOrder: ["huge"] }));
    expect(tooBig.status).toBe(409);
    expect(tooBig.body.error.message).toMatch(/Cannot place backend huge/);
  });

  it("refuses standalone Velocity servers (they only make sense in a network)", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, { name: "P", software: "velocity", version: "3.4.0-SNAPSHOT", memoryBytes: GiB, cpuMillis: 500, acceptEula: true });
    expect(r.body.error.code).toBe("use_networks");
  });

  it("creates the proxy with the public port and private backends, all on one node", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/minecraft/networks`, body());
    expect(r.status).toBe(201);
    networkId = r.body.id;
    expect(r.body).toMatchObject({ slug: "cfc-network", node: { name: "mc-01" }, address: "203.0.113.30", tryOrder: ["lobby", "survival"] });
    expect(r.body.proxy).toMatchObject({ kind: "proxy", software: "velocity", build: "512", port: 25565, status: "provisioning", properties: { motd: "Crafting For Christ", "max-players": "300" } });
    expect(r.body.backends.map((b: { network: { backendName: string }; port: number | null; address: string | null }) => [b.network.backendName, b.port, b.address])).toEqual([["lobby", null, null], ["survival", null, null]]);
    const ports = await t.sql`SELECT 1 FROM port_allocations`;
    expect(ports).toHaveLength(1); // only the proxy
  });

  it("provisions backends first, then the proxy, with no secret stored in the operations", async () => {
    const p = await ops("mc.provision");
    expect(p.map((o) => o.params.kind)).toEqual(["server", "server", "proxy"]);
    for (const o of p) {
      expect(o.params.network.dockerNetwork).toBe(`ls-net-${networkId.slice(0, 8)}`);
      expect(o.params.network.forwardingSecret).toBeUndefined();
      expect(o.params.$inject).toEqual({ forwardingSecret: { networkId, at: "network" } });
    }
    expect(p[0]!.params.hostPort).toBe(0);
    const proxy = p[2]!.params;
    expect(proxy.network.proxy).toMatchObject({ motd: "Crafting For Christ", maxPlayers: 300, try: ["lobby", "survival"] });
    expect(proxy.network.proxy.backends[0].address).toMatch(/^ls-mc-cfc-network-lobby-[0-9a-f]{8}:25565$/);
    // The gateway attaches the real secret only when sending to the node.
    const secret = await networkSecret(t.sql, t.mk, networkId);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expanded = await expand(t.sql, t.mk, proxy);
    expect((expanded.network as { forwardingSecret: string }).forwardingSecret).toBe(secret);
    const leaks = await t.sql`SELECT 1 FROM operations WHERE params::text LIKE ${"%" + secret + "%"}`;
    expect(leaks).toHaveLength(0);
    const audit = await t.sql`SELECT 1 FROM audit_events WHERE metadata::text LIKE ${"%" + secret + "%"}`;
    expect(audit).toHaveLength(0);
  });
});

describe("changing a network", () => {
  it("reorders the try list and reloads the proxy in place", async () => {
    const n = (await owner.get(`${base()}/minecraft/networks/${networkId}`)).body;
    const bad = await owner.patch(`${base()}/minecraft/networks/${networkId}`, { resourceVersion: n.resourceVersion, tryOrder: ["ghost"] });
    expect(bad.body.error.code).toBe("unknown_backend");
    const r = await owner.patch(`${base()}/minecraft/networks/${networkId}`, { resourceVersion: n.resourceVersion, tryOrder: ["survival", "lobby"], motd: "New MOTD" });
    expect(r.status).toBe(200);
    expect(r.body.backends.map((b: { network: { backendName: string } }) => b.network.backendName)).toEqual(["survival", "lobby"]);
    const [reload] = (await ops("mc.proxy.reload")).slice(-1);
    expect(reload!.params.proxy).toMatchObject({ motd: "New MOTD", try: ["survival", "lobby"] });
    expect(reload!.params.$inject).toEqual({ forwardingSecret: { networkId, at: "root" } });
  });

  it("adds an existing standalone server on the same node, taking away its public port", async () => {
    const s = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, { name: "Creative", software: "paper", version: "1.21.4", memoryBytes: GiB, cpuMillis: 500, acceptEula: true });
    expect(s.body.port).toBe(25566);
    const r = await owner.post(`${base()}/minecraft/networks/${networkId}/backends`, { serverId: s.body.id, backendName: "creative" });
    expect(r.status).toBe(201);
    const c = r.body.backends.find((b: { id: string }) => b.id === s.body.id);
    expect(c).toMatchObject({ port: null, address: null, network: { backendName: "creative" } });
    expect(await t.sql`SELECT 1 FROM port_allocations WHERE owner_id = ${s.body.id}`).toHaveLength(0);
    const [prov] = (await ops("mc.provision")).filter((o) => o.params.serverId === s.body.id).slice(-1);
    expect(prov!.params).toMatchObject({ hostPort: 0, network: { dockerNetwork: `ls-net-${networkId.slice(0, 8)}` } });
  });

  it("refuses servers on another node without a private overlay, and servers already in a network", async () => {
    otherNodeId = await addNode("mc-02");
    const s = await owner.post(`${base()}/projects/${projectId}/minecraft/servers`, { name: "Far away", software: "paper", version: "1.21.4", memoryBytes: GiB, cpuMillis: 500, nodeId: otherNodeId, acceptEula: true });
    const r = await owner.post(`${base()}/minecraft/networks/${networkId}/backends`, { serverId: s.body.id, backendName: "far" });
    expect(r.body.error.code).toBe("network_overlay_required");
    expect(r.body.error.message).toMatch(/WireGuard/);
    const lobby = (await owner.get(`${base()}/minecraft/networks/${networkId}`)).body.backends.find((b: { network: { backendName: string } }) => b.network.backendName === "lobby");
    const again = await owner.post(`${base()}/minecraft/networks/${networkId}/backends`, { serverId: lobby.id, backendName: "lobby2" });
    expect(again.body.error.code).toBe("already_in_network");
  });

  it("detaching a backend gives it its own port back and turns online-mode on", async () => {
    const n = (await owner.get(`${base()}/minecraft/networks/${networkId}`)).body;
    const creative = n.backends.find((b: { network: { backendName: string } }) => b.network.backendName === "creative");
    const r = await owner.del(`${base()}/minecraft/networks/${networkId}/backends/${creative.id}`);
    expect(r.status).toBe(200);
    const s = (await owner.get(`${base()}/minecraft/servers/${creative.id}`)).body;
    expect(s).toMatchObject({ network: null, properties: { "online-mode": "true" } });
    expect(s.port).toBeGreaterThan(0);
    const [prov] = (await ops("mc.provision")).filter((o) => o.params.serverId === creative.id).slice(-1);
    expect(prov!.params.network).toBeUndefined();
    expect(prov!.params.hostPort).toBe(s.port);
  });

  it("the proxy can only be deleted with its network; deleting a backend updates the proxy", async () => {
    const n = (await owner.get(`${base()}/minecraft/networks/${networkId}`)).body;
    const p = await owner.del(`${base()}/minecraft/servers/${n.proxy.id}`, { confirmSlug: n.proxy.slug });
    expect(p.body.error.code).toBe("network_proxy");
    const lobby = n.backends.find((b: { network: { backendName: string } }) => b.network.backendName === "lobby");
    const before = (await ops("mc.proxy.reload")).length;
    expect((await owner.del(`${base()}/minecraft/servers/${lobby.id}`, { confirmSlug: lobby.slug })).status).toBe(204);
    const reloads = await ops("mc.proxy.reload");
    expect(reloads).toHaveLength(before + 1);
    expect(reloads.at(-1)!.params.proxy.backends.map((b: { name: string }) => b.name)).toEqual(["survival"]);
    expect((await owner.get(`${base()}/minecraft/networks/${networkId}`)).body.tryOrder).toEqual(["survival"]);
  });

  it("rotating the secret replaces it and re-applies every member", async () => {
    const old = await networkSecret(t.sql, t.mk, networkId);
    const before = (await ops("mc.provision")).length;
    const r = await owner.post(`${base()}/minecraft/networks/${networkId}/rotate-secret`, { confirm: true });
    expect(r.body.servers).toBe(2);
    expect(await networkSecret(t.sql, t.mk, networkId)).not.toBe(old);
    expect((await ops("mc.provision")).length).toBe(before + 2);
  });
});

describe("diagnostics", () => {
  it("runs the node's checks and adds what only Arcten knows", async () => {
    let stop = false;
    void (async () => {
      while (!stop) {
        const [o] = await t.sql<{ id: string; params: { secretSha256: string; backends: unknown[] } }[]>`SELECT id, params FROM operations WHERE kind = 'mc.network.diagnose' AND status = 'queued'`;
        if (o) await t.sql`UPDATE operations SET status = 'succeeded', finished_at = now(), result = ${t.sql.json({ checks: [{ id: "proxy.running", target: "proxy", label: "Proxy is running", status: "ok", detail: `sha ${o.params.secretSha256.length}, ${o.params.backends.length} backend(s)` }], checkedAt: new Date().toISOString() } as never)} WHERE id = ${o.id}`;
        await new Promise((r) => setTimeout(r, 30));
      }
    })();
    try {
      const r = await owner.post(`${base()}/minecraft/networks/${networkId}/diagnose`, {});
      expect(r.status).toBe(200);
      expect(r.body.checks.find((c: { id: string }) => c.id === "proxy.running").detail).toBe("sha 64, 1 backend(s)"); // a hash, never the secret
      expect(r.body.checks[0]).toMatchObject({ id: "arcten.pending", status: "warn" }); // members not applied yet
    } finally {
      stop = true;
    }
  });
});

describe("deleting a network", () => {
  it("removes every member, frees ports and capacity, and removes the private network on the node", async () => {
    const n = (await owner.get(`${base()}/minecraft/networks/${networkId}`)).body;
    expect((await owner.del(`${base()}/minecraft/networks/${networkId}`, { confirmSlug: "nope" })).status).toBe(400);
    expect((await owner.del(`${base()}/minecraft/networks/${networkId}`, { confirmSlug: n.slug })).status).toBe(204);
    const ids = [n.proxy.id, ...n.backends.map((b: { id: string }) => b.id)];
    expect(await t.sql`SELECT 1 FROM port_allocations WHERE owner_id = ANY(${ids}::uuid[])`).toHaveLength(0);
    expect(await t.sql`SELECT 1 FROM resource_reservations WHERE owner_id = ANY(${ids}::uuid[])`).toHaveLength(0);
    const removes = (await ops("mc.remove")).filter((o) => ids.includes(o.params.serverId));
    expect(removes).toHaveLength(ids.length);
    const [netRemove] = await ops("mc.network.remove");
    expect(netRemove!.params.dockerNetwork).toBe(`ls-net-${networkId.slice(0, 8)}`);
    expect((await owner.get(`${base()}/minecraft/networks/${networkId}`)).status).toBe(404);
  });
});
