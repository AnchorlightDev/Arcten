/**
 * Real Docker: a proxy and two backends on a private network. Uses the Arcten test server jar in
 * both roles (in proxy mode it reads velocity.toml and probes every backend over the network).
 * Runs only with ARCTEN_DOCKER_TESTS=1 (TEST_JAVA_IMAGE, and the jar built).
 * Needs a node that can enforce disk limits (tests/ci/prepare-node.sh); ARCTEN_TEST_STATE_DIR is its state folder.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerRuntime } from "../src/docker.js";
import { containerName, Minecraft, slp, type ConsoleLine, type ProvisionParams } from "../src/minecraft.js";

const enabled = process.env.ARCTEN_DOCKER_TESTS === "1";
const JAVA = process.env.TEST_JAVA_IMAGE ?? "eclipse-temurin:21-jre";
const JAR = fileURLToPath(new URL("../../../tests/e2e/fixtures/mc-test-server/arcten-test-server.jar", import.meta.url));
const NET = "ls-net-agenttest01";
const SECRET = "Fwd_secret_0123456789abcdefABCDEF";
const SECRET_SHA = createHash("sha256").update(SECRET).digest("hex");
const PROXY = "7a000000-0000-4000-8000-0000000000a1";
const LOBBY = "7a000000-0000-4000-8000-0000000000b1";
const SURV = "7a000000-0000-4000-8000-0000000000b2";
const PORT = 25598;
const rt = dockerRuntime();
let mc: Minecraft;
let jarUrl = "", jarSha = "";
let srv: http.Server;
const lines: Record<string, ConsoleLine[]> = {};
const log = () => {};
const host = (slug: string, id: string) => `${containerName(slug, id)}:25565`;
const proxyCfg = (backends: [string, string, string][], tryOrder: string[]) => ({ motd: "CFC Network", maxPlayers: 300, backends: backends.map(([name, slug, id]) => ({ name, address: host(slug, id) })), try: tryOrder });
const base = (id: string, slug: string, over: Partial<ProvisionParams>): ProvisionParams => ({
  serverId: id, slug, jarUrl, jarChecksum: `sha256:${jarSha}`, javaImage: JAVA, memoryBytes: 768 * 1024 * 1024, cpuMillis: 500, diskBytes: 1024 ** 3,
  hostPort: 0, jvmPreset: "none", jvmExtraArgs: "", properties: {}, eulaAcceptedAt: new Date().toISOString(), start: true, ...over,
});
async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v)) { if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(v).slice(0, 400)}`); await new Promise((r) => setTimeout(r, 300)); v = await fn(); }
  return v;
}
const saw = (id: string, re: RegExp) => until(() => (lines[id] ?? []).some((l) => re.test(l.text)), Boolean, 30_000);
const ready = (id: string) => until(async () => (await mc.statuses()).find((s) => s.serverId === id)?.ready, Boolean, 90_000).catch((e) => { throw new Error(`${e.message}\n${(lines[id] ?? []).map((l) => l.text).join("\n")}`); });

describe.skipIf(!enabled)("Velocity network on real Docker", () => {
  beforeAll(async () => {
    const bytes = readFileSync(JAR);
    jarSha = createHash("sha256").update(bytes).digest("hex");
    srv = http.createServer((_q, r) => r.end(bytes));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    jarUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/server.jar`;
    mc = new Minecraft(rt, process.env.ARCTEN_TEST_STATE_DIR ?? mkdtempSync(path.join(tmpdir(), "arcten-net-")), { allowHttpDownloads: true, onConsole: (id, l) => (lines[id] ??= []).push(...l) });
  });
  afterAll(async () => {
    for (const id of [PROXY, LOBBY, SURV]) await mc?.remove(id, true, log).catch(() => {});
    await rt.removeNetwork(NET).catch(() => {});
    srv?.close();
  }, 120_000);

  it("refuses a backend with a public port, and a network member without a secret", async () => {
    await expect(mc.provision(base(LOBBY, "lobby", { hostPort: 25590, network: { dockerNetwork: NET, forwardingSecret: SECRET } }), log)).rejects.toThrow(/Invalid port/);
    await expect(mc.provision(base(LOBBY, "lobby", { network: { dockerNetwork: NET, forwardingSecret: "" } }), log)).rejects.toThrow(/forwarding secret/);
  });

  it("starts two private backends configured for Velocity forwarding", async () => {
    for (const [id, slug] of [[LOBBY, "lobby"], [SURV, "survival"]] as const) {
      await mc.provision(base(id, slug, { network: { dockerNetwork: NET, forwardingSecret: SECRET } }), log);
      await ready(id);
      const props = mc.readFile(id, "server.properties", false).text!;
      expect(props).toMatch(/^online-mode=false$/m);
      expect(mc.readFile(id, "config/paper-global.yml", false).text).toContain(`secret: ${SECRET}`);
      const [c] = await rt.listByLabel(`arcten.minecraft=${id}`);
      const ins = (await rt.inspect(c!.id))!;
      expect(Object.values(ins.hostPorts).filter((p) => p > 0)).toEqual([]); // no public port
      expect(ins.networks[NET]).toBeTruthy();
    }
    // Players are reported from the private IP.
    await until(async () => (await mc.statuses()).find((s) => s.serverId === LOBBY)?.playersMax ?? -1, (v) => v > 0);
  }, 240_000);

  it("starts the proxy, which reaches each backend by name over the private network", async () => {
    await mc.provision(base(PROXY, "proxy", { kind: "proxy", hostPort: PORT, network: { dockerNetwork: NET, forwardingSecret: SECRET, proxy: proxyCfg([["lobby", "lobby", LOBBY], ["survival", "survival", SURV]], ["lobby", "survival"]) } }), log);
    await ready(PROXY);
    await saw(PROXY, /\[server connection\] lobby \(ls-mc-lobby-7a000000:25565\) reachable \(1\.21\.4\)/);
    await saw(PROXY, /\[server connection\] survival .* reachable/);
    expect(readFileSync(path.join(mc.dataDir(PROXY), "forwarding.secret"), "utf8")).toBe(SECRET);
    expect(await slp("127.0.0.1", PORT, 2000)).toMatchObject({ version: "Velocity 3.4.0", max: 300, motd: "CFC Network" });
  }, 120_000);

  it("diagnostics pass for a healthy network", async () => {
    const d = await mc.diagnose({ proxyId: PROXY, dockerNetwork: NET, publicPort: PORT, secretSha256: SECRET_SHA, backends: [{ serverId: LOBBY, name: "lobby", host: host("lobby", LOBBY) }, { serverId: SURV, name: "survival", host: host("survival", SURV) }] });
    expect(d.checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(d.checks.length).toBeGreaterThanOrEqual(14);
  });

  it("diagnostics catch a mismatched secret and online-mode left on, with a fix", async () => {
    const f = path.join(mc.dataDir(SURV), "config", "paper-global.yml");
    writeFileSync(f, readFileSync(f, "utf8").replace(SECRET, "someone-elses-secret-value"));
    const p = path.join(mc.dataDir(SURV), "server.properties");
    writeFileSync(p, readFileSync(p, "utf8").replace("online-mode=false", "online-mode=true"));
    const d = await mc.diagnose({ proxyId: PROXY, dockerNetwork: NET, publicPort: PORT, secretSha256: SECRET_SHA, backends: [{ serverId: SURV, name: "survival", host: host("survival", SURV) }] });
    const bad = d.checks.filter((c) => c.status === "fail").map((c) => c.id);
    expect(bad).toEqual(expect.arrayContaining(["backend.forwarding", "backend.online-mode"]));
    expect(d.checks.find((c) => c.id === "backend.forwarding")!.fix).toMatch(/Apply the network/);
    expect(JSON.stringify(d)).not.toContain(SECRET); // only hashes are compared
  });

  it("reloads the proxy's backend list without restarting it", async () => {
    const before = (await rt.inspect((await rt.listByLabel(`arcten.minecraft=${PROXY}`))[0]!.id))!.state.startedAt;
    const r = await mc.reloadProxy(PROXY, proxyCfg([["lobby", "lobby", LOBBY]], ["lobby"]), SECRET, log);
    expect(r.reloaded).toBe(true);
    await saw(PROXY, /Configuration successfully reloaded/);
    expect(readFileSync(path.join(mc.dataDir(PROXY), "velocity.toml"), "utf8")).not.toContain("survival");
    expect((await rt.inspect((await rt.listByLabel(`arcten.minecraft=${PROXY}`))[0]!.id))!.state.startedAt).toBe(before);
  });

  it("stops the proxy with Velocity's own command", async () => {
    await mc.stop(PROXY, log);
    await saw(PROXY, /Shutting down the proxy/);
    const s = await until(async () => (await mc.statuses()).find((x) => x.serverId === PROXY), (x) => x?.containerState === "exited");
    expect(s!.exitCode).toBe(0);
    expect(existsSync(path.join(mc.dataDir(PROXY), "velocity.toml"))).toBe(true);
  }, 120_000);
});

describe.skipIf(!enabled)("private network creation", () => {
  it("tolerates several members creating the same network at once", async () => {
    const name = "ls-net-racetest0";
    await Promise.all(Array.from({ length: 6 }, () => rt.ensureNetwork(name)));
    await rt.removeNetwork(name);
  });
});
