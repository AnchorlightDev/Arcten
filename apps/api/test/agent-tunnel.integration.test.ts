/**
 * Real agent over the WebSocket tunnel, against a real listening server: the paths that Fastify's
 * inject() can't reach, because Node's own connection timeouts are what they are about.
 */
import { mkdtempSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAgent } from "../../agent/src/agent.js";
import type { Runtime } from "../../agent/src/docker.js";
import { newKeyAndCsr, State } from "../../agent/src/state.js";
import { AgentGateway } from "../src/gateway.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

const PROTO = fileURLToPath(new URL("../../../packages/contracts/agent.proto", import.meta.url));
const CONTAINER = "c0ffee".padEnd(64, "0");
const silent = () => {};

let t: Awaited<ReturnType<typeof setupTestApp>>;
let gw: AgentGateway;
let owner: ReturnType<typeof client>;
let port: number;
let nodeId: string;
let failStop: (() => void) | undefined;
const agentLog: string[] = [];
const ac = new AbortController();
let agentDone: Promise<void>;

const runtime = {
  version: async () => "27.0-test",
  info: async () => ({ ServerVersion: "27.0-test", Containers: 1, Driver: "btrfs" }),
  list: async () => [{ id: CONTAINER, name: "web", image: "probe", state: "running", status: "Up", managed: true, createdUnix: 1 }],
  isManaged: async () => true,
  stop: () => new Promise<void>((_, reject) => { failStop = () => reject(new Error("stopped badly")); }),
  listByLabel: async () => [],
  inspect: async () => ({ state: { running: true } }),
} as unknown as Runtime;

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out; agent log:\n${agentLog.slice(-15).join("\n")}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const connections = () => agentLog.filter((l) => l.startsWith("connected ")).length;

/** Sends raw bytes and returns everything the server answers until it closes the connection. */
const raw = (request: string) => new Promise<string>((resolve, reject) => {
  let out = "";
  const s = connect(port, "127.0.0.1", () => s.write(request));
  s.on("data", (d) => { out += d; }).on("close", () => resolve(out)).on("error", reject);
  s.setTimeout(5000, () => { s.destroy(); reject(new Error(`no answer: ${out}`)); });
});

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  gw = new AgentGateway({ sql: t.sql, config: { ...t.config, heartbeatIntervalS: 2 }, bus: t.bus, ca: t.ca, mk: t.mk, log: { info: silent, warn: silent, error: silent } as never });
  await gw.start(0, "127.0.0.1");
  t.app.deps.gateway = gw;
  // Node looks for overdue requests every 30 seconds, so this makes the first look the deciding one.
  t.app.server.headersTimeout = 1000;
  await t.app.listen({ port: 0, host: "127.0.0.1" });
  port = (t.app.server.address() as AddressInfo).port;

  const tok = await owner.post("/api/v1/nodes/enrollment-tokens", { name: "tunnel-01" });
  const { keyPem, csrPem } = newKeyAndCsr("tunnel-01");
  const res = await client(t.app).post("/api/v1/agent/enroll", { token: tok.body.token, csrPem, facts: { hostname: "tunnel-01" } });
  nodeId = res.body.nodeId;
  const state = new State(mkdtempSync(path.join(tmpdir(), "agent-tunnel-")));
  state.ensureDir();
  state.write("key.pem", keyPem);
  state.write("cert.pem", res.body.certificatePem);
  state.write("ca.pem", res.body.caCertificatePem);
  state.write("node.json", JSON.stringify({ nodeId, nodeName: "tunnel-01", controlPlaneUrl: `http://127.0.0.1:${port}`, gatewayAddress: "", tunnel: true }));
  agentDone = runAgent({ state, protoPath: PROTO, diskPath: "/", runtime, signal: ac.signal, log: (m, extra) => void agentLog.push(`${m} ${JSON.stringify(extra ?? {})}`) });
  agentDone.catch(() => {});
  await until(async () => (await owner.get(`/api/v1/nodes/${nodeId}`)).body.status === "online", 40_000);
}, 60_000);

afterAll(async () => {
  ac.abort();
  await agentDone?.catch(() => {});
  await gw?.stop();
  await t?.close();
});

describe("agent tunnel", () => {
  it("answers ordinary requests that ask for an upgrade", async () => {
    const health = await raw("GET /api/v1/health HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n");
    expect(health).toContain("200 OK");
    expect(health).toContain('"status"');
    const noKey = await raw("GET /api/v1/agent/tunnel HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n");
    expect(noKey).toContain("426");
    expect(await raw("POST /api/v1/health HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")).toContain("400");
  });

  it("survives a client that resets the connection while upgrading", async () => {
    await Promise.all(Array.from({ length: 20 }, () => new Promise<void>((resolve) => {
      const s = connect(port, "127.0.0.1", () => {
        s.write("GET /api/v1/agent/tunnel HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", () => { s.resetAndDestroy(); resolve(); });
      });
      s.on("error", () => resolve());
    })));
    expect(await raw("GET /api/v1/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).toContain("200 OK");
  });

  it("stays connected past Node's request timeout", async () => {
    const before = connections();
    await new Promise((r) => setTimeout(r, 33_000));
    expect(connections()).toBe(before);
    expect(agentLog.filter((l) => l.startsWith("tunnel closed"))).toEqual([]);
  }, 45_000);

  it("delivers the log and result of an operation that outlasts its connection", async () => {
    const op = await owner.post(`/api/v1/nodes/${nodeId}/operations`, { kind: "container.stop", params: { containerId: CONTAINER } });
    await until(async () => failStop);
    const before = connections();
    const sessions = (gw as unknown as { sessions: Map<string, { transport: { end(): void } }> }).sessions;
    sessions.get(nodeId)!.transport.end();
    await until(async () => connections() > before);
    await until(async () => sessions.has(nodeId));
    failStop!();
    const done = await until(async () => {
      const r = (await owner.get(`/api/v1/operations/${op.body.id}`)).body;
      return r.status === "failed" ? r : null;
    }, 10_000);
    expect(done.error).toContain("stopped badly");
    const lines = await until(async () => {
      const rows = await t.sql<{ line: string }[]>`SELECT line FROM operation_logs WHERE operation_id = ${op.body.id}`;
      return rows.length ? rows.map((r) => r.line) : null;
    }, 5000);
    expect(lines.join("\n")).toContain("stopped badly");
  }, 40_000);
});
