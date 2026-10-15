import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Runtime } from "../src/docker.js";
import { Executor, type OpRequest } from "../src/operations.js";
import { newKeyAndCsr, shouldRotate, State } from "../src/state.js";

const MANAGED = "a".repeat(64);
const UNMANAGED = "b".repeat(64);

function fakeRuntime() {
  const log: string[] = [];
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const rt: Runtime = {
    version: async () => "test",
    info: async () => ({ ServerVersion: "test" }),
    list: async () => [],
    isManaged: async (id) => id.startsWith("a"),
    start: async (id) => { await delay(5); log.push(`start ${id.slice(0, 4)}`); },
    stop: async (id) => { await delay(30); log.push(`stop ${id.slice(0, 4)}`); }, // slow on purpose
    restart: async (id) => { await delay(5); log.push(`restart ${id.slice(0, 4)}`); },
  };
  return { rt, log };
}

const state = () => {
  const s = new State(mkdtempSync(path.join(tmpdir(), "agent-test-")));
  s.ensureDir();
  return s;
};
const op = (id: string, kind: string, params: object = {}, deadline = Date.now() + 60_000): OpRequest => ({
  id, kind, paramsJson: JSON.stringify(params), deadlineUnixMs: deadline,
});
const noRotate = { rotateCertificate: async () => "serial" };

describe("operation executor", () => {
  it("runs operations on the same container strictly in arrival order", async () => {
    const { rt, log } = fakeRuntime();
    const ex = new Executor(rt, state(), noRotate);
    // Delivered back-to-back: a slow stop must finish before the start runs.
    const results = await Promise.all([
      ex.execute(op("1", "container.stop", { containerId: MANAGED })),
      ex.execute(op("2", "container.start", { containerId: MANAGED })),
    ]);
    expect(log).toEqual(["stop aaaa", "start aaaa"]);
    expect(results.every((r) => r?.success)).toBe(true);
  });

  it("replays the stored result instead of re-running a completed operation", async () => {
    const { rt, log } = fakeRuntime();
    const s = state();
    const first = await new Executor(rt, s, noRotate).execute(op("x", "container.restart", { containerId: MANAGED }));
    // A fresh executor (agent restart) reads the journal from disk.
    const again = await new Executor(rt, s, noRotate).execute(op("x", "container.restart", { containerId: MANAGED }));
    expect(again).toEqual(first);
    expect(log).toEqual(["restart aaaa"]);
  });

  it("ignores a duplicate delivery while the first is still running", async () => {
    const { rt, log } = fakeRuntime();
    const ex = new Executor(rt, state(), noRotate);
    const [a, b] = await Promise.all([
      ex.execute(op("d", "container.stop", { containerId: MANAGED })),
      ex.execute(op("d", "container.stop", { containerId: MANAGED })),
    ]);
    expect(a?.success).toBe(true);
    expect(b).toBeNull();
    expect(log).toEqual(["stop aaaa"]);
  });

  it("refuses containers Lodestar doesn't manage, even if asked", async () => {
    const { rt, log } = fakeRuntime();
    const r = await new Executor(rt, state(), noRotate).execute(op("u", "container.stop", { containerId: UNMANAGED }));
    expect(r?.success).toBe(false);
    expect(r?.message).toMatch(/not managed by Lodestar/);
    expect(log).toEqual([]);
  });

  it("rejects invalid IDs, unknown kinds and expired deadlines", async () => {
    const { rt } = fakeRuntime();
    const ex = new Executor(rt, state(), noRotate);
    expect((await ex.execute(op("i", "container.start", { containerId: "../../etc" })))?.message).toMatch(/Invalid container ID/);
    expect((await ex.execute(op("k", "host.shell", { cmd: "rm -rf /" })))?.message).toMatch(/Unsupported operation/);
    expect((await ex.execute(op("t", "runtime.info", {}, Date.now() - 1)))?.message).toMatch(/Deadline passed/);
  });
});

describe("certificates", () => {
  it("generates an RSA-2048 key and a CSR", () => {
    const { keyPem, csrPem } = newKeyAndCsr("node");
    expect(keyPem).toMatch(/BEGIN RSA PRIVATE KEY/);
    expect(csrPem).toMatch(/BEGIN CERTIFICATE REQUEST/);
  });
});

describe("state", () => {
  it("writes the private key with mode 0600", async () => {
    const s = state();
    s.write("key.pem", "secret");
    const { statSync } = await import("node:fs");
    expect(statSync(path.join(s.dir, "key.pem")).mode & 0o777).toBe(0o600);
  });
});

void shouldRotate;
