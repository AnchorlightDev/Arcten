/**
 * Real gateway + real agent over gRPC mutual TLS (runtime faked so the test
 * doesn't need Docker). Covers enrollment, heartbeats, operations, reconnect,
 * rotation, revocation and rejection of foreign certificates.
 */
import forge from "node-forge";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AGENT_VERSION, runAgent, ReenrollRequired } from "../../agent/src/agent.js";
import type { Runtime } from "../../agent/src/docker.js";
import { newKeyAndCsr, State } from "../../agent/src/state.js";
import { AgentGateway } from "../src/gateway.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

const PROTO = fileURLToPath(new URL("../../../packages/contracts/agent.proto", import.meta.url));
const MANAGED = "c0ffee".padEnd(64, "0");

let t: Awaited<ReturnType<typeof setupTestApp>>;
let gw: AgentGateway;
let owner: ReturnType<typeof client>;
const silent = () => {};

const agentLog: string[] = [];

// The agent runs real checks (docker buildx, for one) before its first report, which can take seconds
// on a machine that has just started.
vi.setConfig({ testTimeout: 40_000 });

const runtimeLog: string[] = [];
const runtime: Runtime = {
  version: async () => "27.0-test",
  info: async () => ({ ServerVersion: "27.0-test", Containers: 1, Driver: "btrfs" }), // a driver with disk limits
  list: async () => [{ id: MANAGED, name: "web-demo", image: "probe", state: "running", status: "Up", managed: true, createdUnix: 1 }],
  isManaged: async (id) => id === MANAGED || MANAGED.startsWith(id),
  start: async (id) => void runtimeLog.push(`start ${id.slice(0, 6)}`),
  stop: async (id) => void runtimeLog.push(`stop ${id.slice(0, 6)}`),
  restart: async (id) => void runtimeLog.push(`restart ${id.slice(0, 6)}`),
  listByLabel: async (label) => (label.startsWith("arcten.db.server=") ? [{ id: MANAGED, state: "exited" }] : []),
  inspect: async () => ({ state: { running: false }, memoryLimitBytes: 512 * 1024 ** 2 }),
  updateResources: async (id, limits) => void runtimeLog.push(`limits ${id.slice(0, 6)} ${limits.cpuMillis} ${limits.memoryBytes}`),
};

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for condition; agent log:\n${agentLog.slice(-15).join("\n")}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function enroll(name: string, extra: Record<string, unknown> = {}) {
  const tok = await owner.post("/api/v1/nodes/enrollment-tokens", { name, roles: ["minecraft"], labels: ["ssd"], ...extra });
  expect(tok.status).toBe(201);
  const { keyPem, csrPem } = newKeyAndCsr(name);
  const res = await client(t.app).post("/api/v1/agent/enroll", { token: tok.body.token, csrPem, facts: { hostname: name } });
  expect(res.status).toBe(201);
  const state = new State(mkdtempSync(path.join(tmpdir(), `agent-${name}-`)));
  state.ensureDir();
  state.write("key.pem", keyPem);
  state.write("cert.pem", res.body.certificatePem);
  state.write("ca.pem", res.body.caCertificatePem);
  state.write("node.json", JSON.stringify({ nodeId: res.body.nodeId, nodeName: name, controlPlaneUrl: "test", gatewayAddress: `localhost:${gw.port}` }));
  return { state, nodeId: res.body.nodeId as string, token: tok.body.token as string };
}

function start(state: State) {
  const ac = new AbortController();
  const done = runAgent({ state, protoPath: PROTO, diskPath: "/", runtime, log: (message, fields) => void agentLog.push(`${new Date().toISOString()} ${message} ${JSON.stringify(fields ?? {})}`), signal: ac.signal });
  done.catch(() => {}); // observed by the tests that expect a rejection
  return { ac, done };
}

async function startGateway() {
  const g = new AgentGateway({ sql: t.sql, config: { ...t.config, heartbeatIntervalS: 2 }, bus: t.bus, ca: t.ca, mk: t.mk, log: { info: silent, warn: silent, error: silent } as never });
  await g.start(gw?.port ?? 0, "127.0.0.1");
  return g;
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  gw = await startGateway();
});
afterAll(async () => {
  await gw.stop();
  await t.close();
});

describe("enrollment", () => {
  it("only platform administrators can create enrollment tokens", async () => {
    const orgId = (await owner.get("/api/v1/auth/me")).body.organizations[0].id;
    const inv = await owner.post(`/api/v1/organizations/${orgId}/invitations`, { email: "admin@org.dev", role: "org_admin" });
    const orgAdmin = client(t.app);
    await orgAdmin.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Org Admin", password: "org admin password" });
    expect((await orgAdmin.post("/api/v1/nodes/enrollment-tokens", { name: "sneaky" })).status).toBe(403);
    expect((await orgAdmin.get("/api/v1/nodes")).status).toBe(403);
  });

  it("issues a node certificate once per token and rejects bad CSRs", async () => {
    const tok = await owner.post("/api/v1/nodes/enrollment-tokens", { name: "once" });
    const bad = await client(t.app).post("/api/v1/agent/enroll", { token: tok.body.token, csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nnope\n".padEnd(120, "x") });
    expect(bad.status).toBe(400);
    const { csrPem } = newKeyAndCsr("once");
    expect((await client(t.app).post("/api/v1/agent/enroll", { token: tok.body.token, csrPem })).status).toBe(201);
    expect((await client(t.app).post("/api/v1/agent/enroll", { token: tok.body.token, csrPem })).status).toBe(403);
  });

  it("refuses duplicate node names", async () => {
    const r = await owner.post("/api/v1/nodes/enrollment-tokens", { name: "once" });
    expect(r.status).toBe(409);
  });
});

describe("agent session", () => {
  let node: Awaited<ReturnType<typeof enroll>>;
  let agent: ReturnType<typeof start>;

  beforeAll(async () => {
    node = await enroll("mc-01");
    agent = start(node.state);
  });
  afterAll(async () => {
    agent.ac.abort();
    await agent.done.catch(() => {});
  });

  it("connects over mTLS and reports facts, metrics and containers", async () => {
    const n = await until(async () => {
      const r = await owner.get(`/api/v1/nodes/${node.nodeId}`);
      return r.body.status === "online" && r.body.metrics && r.body.containerList.length ? r.body : null;
    });
    expect(n.facts.dockerVersion).toBe("27.0-test");
    expect(n.facts.cpuCores).toBeGreaterThan(0);
    expect(n.agentVersion).toBe(AGENT_VERSION);
    expect(n.allocatable.memoryBytes).toBeGreaterThan(0);
    expect(n.containerList[0]).toMatchObject({ name: "web-demo", managed: true });
    expect(n.certificates[0]).toMatchObject({ issuedReason: "enrollment", revokedAt: null });
  });

  it("runs a lifecycle operation and records the result", async () => {
    const op = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "container.restart", params: { containerId: MANAGED.slice(0, 12) } });
    expect(op.status).toBe(202);
    const done = await until(async () => {
      const r = await owner.get(`/api/v1/operations/${op.body.id}`);
      return r.body.status === "succeeded" ? r.body : null;
    });
    expect(done.result).toEqual({ containerId: MANAGED.slice(0, 12) });
    expect(runtimeLog).toContain("restart c0ffee");
  });

  it("records shared server limits the node applied after the request stopped waiting", async () => {
    const MiB = 1024 ** 2;
    const serverId = crypto.randomUUID();
    // The request has given up and put the old limits back; the operation is still on its way to the node.
    await t.sql`INSERT INTO database_servers (id, node_id, engine, version, image, mode, port, cpu_millis, memory_bytes, admin_username, admin_password_cipher, admin_key_version)
                VALUES (${serverId}, ${node.nodeId}, 'redis', '7', 'redis:7', 'shared', 15999, 500, ${512 * MiB}, 'default', ${Buffer.from("sealed")}, 1)`;
    await t.sql`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                VALUES (${crypto.randomUUID()}, ${node.nodeId}, 'database_server', ${serverId}, 500, ${512 * MiB}, 0)`;
    await t.sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${crypto.randomUUID()}, ${node.nodeId}, 'db.shared.resize', ${t.sql.json({ databaseId: crypto.randomUUID(), serverId, cpuMillis: 2000, memoryBytes: 1024 * MiB })}, now() + interval '60 seconds')`;
    await t.bus.publish(node.nodeId, { type: "dispatch" });
    await until(async () => (await t.sql`SELECT 1 FROM database_servers WHERE id = ${serverId} AND cpu_millis = 2000 AND memory_bytes = ${1024 * MiB}`).length);
    expect(runtimeLog).toContain(`limits c0ffee 2000 ${1024 * MiB}`);
    const [held] = await t.sql<{ cpu_millis: number; memory_bytes: string }[]>`SELECT cpu_millis, memory_bytes FROM resource_reservations WHERE owner_id = ${serverId}`;
    expect([held!.cpu_millis, Number(held!.memory_bytes)]).toEqual([2000, 1024 * MiB]);
    await t.sql`DELETE FROM resource_reservations WHERE owner_id = ${serverId}`;
    await t.sql`DELETE FROM database_servers WHERE id = ${serverId}`;
  });

  it("is idempotent for repeated submissions", async () => {
    const body = { kind: "runtime.info", params: {}, idempotencyKey: "info-check-001" };
    const a = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, body);
    const b = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, body);
    expect(a.body.id).toBe(b.body.id);
  });

  it("refuses operations on containers it doesn't manage and unknown kinds", async () => {
    const r = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "container.stop", params: { containerId: "dddddddddddd" } });
    expect(r.status).toBe(404);
    const k = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "host.exec", params: { cmd: "id" } });
    expect(k.status).toBe(400);
  });

  it("keeps queued work across a control-plane restart and reconnects", async () => {
    await gw.stop();
    await until(async () => (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.status === "offline");
    // While offline the node is "offline", never "stopped", and work queues up.
    const op = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "container.stop", params: { containerId: MANAGED.slice(0, 12) } });
    expect(op.body.status).toBe("queued");
    gw = await startGateway();
    const done = await until(async () => {
      const r = await owner.get(`/api/v1/operations/${op.body.id}`);
      return r.body.status === "succeeded" ? r.body : null;
    }, 20_000);
    expect(done.attempts).toBe(1);
    expect((await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.status).toBe("online");
  }, 30_000);

  it("rotates its certificate on request and keeps working with the new one", async () => {
    const before = (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.certificates.length;
    const op = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "agent.rotate-certificate", params: {} });
    const done = await until(async () => {
      const r = await owner.get(`/api/v1/operations/${op.body.id}`);
      return r.body.status === "succeeded" ? r.body : null;
    });
    const certs = (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.certificates;
    expect(certs.length).toBe(before + 1);
    expect(certs[0].issuedReason).toBe("rotation");
    expect(certs[0].serial.replace(/^0+/, "")).toBe(String(done.result.serial).replace(/^0+/, ""));
    // Reconnects using the rotated identity.
    await until(async () => (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.status === "online");
    const ping = await owner.post(`/api/v1/nodes/${node.nodeId}/operations`, { kind: "runtime.info", params: {} });
    await until(async () => (await owner.get(`/api/v1/operations/${ping.body.id}`)).body.status === "succeeded");
  }, 30_000);

  it("maintenance mode blocks scheduling and the scheduler explains why", async () => {
    const n = (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body;
    const m = await owner.patch(`/api/v1/nodes/${node.nodeId}`, { resourceVersion: n.resourceVersion, maintenance: true });
    expect(m.body.status).toBe("maintenance");
    const plan = await owner.post("/api/v1/scheduler/explain", { cpuMillis: 100, memoryBytes: 64 * 1024 ** 2 });
    const me = plan.body.candidates.find((c: { nodeId: string }) => c.nodeId === node.nodeId);
    expect(me.reasons).toContain("Node is in maintenance mode");
    const stale = await owner.patch(`/api/v1/nodes/${node.nodeId}`, { resourceVersion: n.resourceVersion, maintenance: false });
    expect(stale.status).toBe(409);
    await owner.patch(`/api/v1/nodes/${node.nodeId}`, { resourceVersion: m.body.resourceVersion, maintenance: false });
    const ok = await owner.post("/api/v1/scheduler/explain", { cpuMillis: 100, memoryBytes: 64 * 1024 ** 2, preferredRoles: ["minecraft"] });
    expect(ok.body.chosen.nodeId).toBe(node.nodeId);
  });

  it("revocation disconnects the agent and forces re-enrollment", async () => {
    const r = await owner.post(`/api/v1/nodes/${node.nodeId}/revoke`, { reason: "lost laptop test" });
    expect(r.status).toBe(204);
    await expect(agent.done).rejects.toBeInstanceOf(ReenrollRequired);
    await until(async () => (await owner.get(`/api/v1/nodes/${node.nodeId}`)).body.status === "offline");
    // Reconnecting with the revoked certificate is refused.
    const again = start(node.state);
    await expect(again.done).rejects.toBeInstanceOf(ReenrollRequired);
  }, 30_000);

  it("removing a node requires its name and records the action", async () => {
    expect((await owner.del(`/api/v1/nodes/${node.nodeId}`, { confirmName: "wrong" })).status).toBe(400);
    expect((await owner.del(`/api/v1/nodes/${node.nodeId}`, { confirmName: "mc-01" })).status).toBe(204);
    expect((await owner.get(`/api/v1/nodes/${node.nodeId}`)).status).toBe(404);
    const [a] = await t.sql`SELECT action FROM audit_events WHERE target_id = ${node.nodeId} ORDER BY occurred_at DESC LIMIT 1`;
    expect(a!.action).toBe("node.remove");
  });
});

describe("gateway security", () => {
  it("rejects a client certificate from a different CA", async () => {
    // A self-made CA and node cert: TLS must refuse it before any message is processed.
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const key = forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey;
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
    cert.serialNumber = "01";
    cert.validity.notBefore = new Date(Date.now() - 1000);
    cert.validity.notAfter = new Date(Date.now() + 3600_000);
    cert.setSubject([{ name: "commonName", value: "node:evil" }]);
    cert.setIssuer([{ name: "commonName", value: "Evil CA" }]);
    cert.sign(key, forge.md.sha256.create());

    const state = new State(mkdtempSync(path.join(tmpdir(), "agent-evil-")));
    state.ensureDir();
    state.write("key.pem", privateKey);
    state.write("cert.pem", forge.pki.certificateToPem(cert));
    state.write("ca.pem", t.ca.certPem); // trusts the real gateway
    writeFileSync(path.join(state.dir, "node.json"), JSON.stringify({ nodeId: "x", nodeName: "evil", controlPlaneUrl: "t", gatewayAddress: `localhost:${gw.port}` }));
    const ac = new AbortController();
    const errors: string[] = [];
    const done = runAgent({ state, protoPath: PROTO, diskPath: "/", runtime, signal: ac.signal, log: (m, e) => errors.push(`${m} ${JSON.stringify(e ?? {})}`) });
    await until(async () => errors.some((e) => /connection error|credentials rejected/.test(e)), 10_000);
    ac.abort();
    await done.catch(() => {});
    const [{ n }] = await t.sql`SELECT count(*)::int AS n FROM nodes WHERE connection_state = 'connected'`;
    expect(n).toBe(0);
  }, 20_000);
});
