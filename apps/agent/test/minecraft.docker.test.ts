/**
 * Real Docker: provision a Minecraft-style server in a Java container, follow its console,
 * ping it over the real Server List Ping protocol, send commands, manage files, back up
 * live, restore, and stop gracefully.
 *
 * Runs only with ARCTEN_DOCKER_TESTS=1. Needs TEST_JAVA_IMAGE (default eclipse-temurin:21-jre)
 * and the test server jar (tests/e2e/fixtures/mc-test-server/build.sh). The jar is a stand-in
 * for Paper where Paper can't be downloaded; it speaks the status protocol and Paper's console
 * lines but isn't a playable server.
 * Needs a node that can enforce disk limits (tests/ci/prepare-node.sh); ARCTEN_TEST_STATE_DIR is its state folder.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerRuntime } from "../src/docker.js";
import { Minecraft, slp, type ConsoleLine } from "../src/minecraft.js";

const enabled = process.env.ARCTEN_DOCKER_TESTS === "1";
const JAVA = process.env.TEST_JAVA_IMAGE ?? "eclipse-temurin:21-jre";
const JAR = fileURLToPath(new URL("../../../tests/e2e/fixtures/mc-test-server/arcten-test-server.jar", import.meta.url));
const ID = "6d1c2b3a-0000-4000-8000-000000000c01";
const BACKUP = "7e2d3c4b-0000-4000-8000-000000000b01";
const PORT = 25599;

const rt = dockerRuntime();
let stateDir: string;
let mc: Minecraft;
let jarServer: http.Server;
let jarUrl = "";
let jarSha = "";
const consoleLines: ConsoleLine[] = [];
const ops: string[] = [];
const log = (t: string) => void ops.push(t);

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v)) {
    if (Date.now() > end) throw new Error(`timed out; last value ${JSON.stringify(v)?.slice(0, 300)}\nconsole:\n${consoleLines.slice(-15).map((l) => l.text).join("\n")}`);
    await new Promise((r) => setTimeout(r, 300));
    v = await fn();
  }
  return v;
}
const status = async () => (await mc.statuses()).find((s) => s.serverId === ID);
const sawLine = (re: RegExp) => until(() => consoleLines.some((l) => re.test(l.text)), Boolean, 20_000);

const params = (over: Record<string, unknown> = {}) => ({
  serverId: ID, slug: "survival", jarUrl, jarChecksum: `sha256:${jarSha}`, javaImage: JAVA, memoryBytes: 768 * 1024 * 1024, cpuMillis: 1000, diskBytes: 1024 ** 3,
  hostPort: PORT, jvmPreset: "aikar" as const, jvmExtraArgs: "", properties: { motd: "Arcten test", "max-players": "12" },
  eulaAcceptedAt: new Date().toISOString(), start: true, ...over,
});

describe.skipIf(!enabled)("Minecraft on real Docker", () => {
  beforeAll(async () => {
    if (!existsSync(JAR)) throw new Error("Build the test server jar first: tests/e2e/fixtures/mc-test-server/build.sh");
    const bytes = readFileSync(JAR);
    jarSha = createHash("sha256").update(bytes).digest("hex");
    jarServer = http.createServer((_req, res) => res.end(bytes));
    await new Promise<void>((r) => jarServer.listen(0, "127.0.0.1", () => r()));
    jarUrl = `http://127.0.0.1:${(jarServer.address() as AddressInfo).port}/server.jar`;
    stateDir = process.env.ARCTEN_TEST_STATE_DIR ?? mkdtempSync(path.join(tmpdir(), "arcten-mc-test-"));
    mc = new Minecraft(rt, stateDir, { allowHttpDownloads: true, onConsole: (_id, l) => consoleLines.push(...l) });
  }, 30_000);

  afterAll(async () => {
    await mc?.remove(ID, true, log).catch(() => {});
    jarServer?.close();
  }, 120_000);

  it("refuses a jar whose checksum doesn't match, without changing anything", async () => {
    await expect(mc.provision(params({ jarChecksum: `sha256:${"0".repeat(64)}` }), log)).rejects.toThrow(/Checksum mismatch/);
    expect((await rt.listByLabel(`arcten.minecraft=${ID}`)).length).toBe(0);
  }, 60_000);

  it("refuses plain-http downloads unless explicitly allowed", async () => {
    const strict = new Minecraft(rt, stateDir, {});
    await expect(strict.provision(params(), log)).rejects.toThrow(/https/);
  });

  it("provisions, starts, and becomes ready; answers the real status ping on its port", async () => {
    await mc.provision(params(), log);
    const s = await until(status, (x) => !!x?.ready, 90_000);
    expect(s!.containerState).toBe("running");
    const ping = await until(() => slp("127.0.0.1", PORT, 2000), (p) => !!p);
    expect(ping).toMatchObject({ online: 0, max: 12, version: "1.21.4", motd: "Arcten test" });
    const st = await until(status, (x) => (x?.playersMax ?? -1) === 12);
    expect(st!.memoryUsedBytes).toBeGreaterThan(0);
    // server.properties: our managed keys win, the operator's settings are kept.
    const props = mc.readFile(ID, "server.properties", false).text!;
    expect(props).toMatch(/^server-port=25565$/m);
    expect(props).toMatch(/^enable-rcon=false$/m);
    expect(props).toMatch(/^motd=Arcten test$/m);
    expect(mc.readFile(ID, "eula.txt", false).text).toMatch(/^eula=true$/m);
  }, 120_000);

  it("runs as the agent's user with no capabilities", async () => {
    const [c] = await rt.listByLabel(`arcten.minecraft=${ID}`);
    const res = await fetchInspect(c!.id);
    expect(res.Config.User).toBe(`${process.getuid!()}:${process.getgid!()}`);
    expect(res.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(res.HostConfig.SecurityOpt).toContain("no-new-privileges:true");
  });

  it("sends console commands and streams their output", async () => {
    await mc.command(ID, "/say Kia ora from Arcten");
    await sawLine(/\[Server\] Kia ora from Arcten/);
    expect(consoleLines.some((l) => l.stream === "input" && l.text === "> say Kia ora from Arcten")).toBe(true);
    await expect(mc.command(ID, "say a\nop attacker")).rejects.toThrow(/single line/);
  }, 30_000);

  it("manages files inside the server folder and nowhere else", () => {
    mc.mkdir(ID, "plugins");
    mc.writeFile(ID, "plugins/hello.txt", { text: "hi" });
    expect(mc.listFiles(ID, "plugins").entries.map((e) => e.name)).toEqual(["hello.txt"]);
    const root = mc.listFiles(ID, "").entries.map((e) => e.name);
    expect(root).toContain("world");
    expect(root).not.toContain(".arcten");
    for (const bad of ["../../etc/passwd", "/../x", ".arcten/server.jar", "plugins/../../x"]) {
      expect(() => mc.readFile(ID, bad, false), bad).toThrow();
    }
    const before = mc.readFile(ID, "plugins/hello.txt", false);
    expect(() => mc.writeFile(ID, "plugins/hello.txt", { text: "x" }, (before.modifiedUnixMs ?? 0) - 5000)).toThrow(/changed on the server/);
    mc.renamePath(ID, "plugins/hello.txt", "plugins/renamed.txt");
    mc.deletePath(ID, "plugins/renamed.txt");
    expect(mc.listFiles(ID, "plugins").entries).toEqual([]);
  });

  it("backs up a live server with autosave paused and resumed", async () => {
    const level = mc.readFile(ID, "world/level.dat", true).base64;
    const r = await mc.backup(ID, BACKUP, undefined, log);
    expect(r.live).toBe(true);
    expect(r.sizeBytes).toBeGreaterThan(1000);
    await sawLine(/Automatic saving is now disabled/);
    await sawLine(/Saved the game/);
    await sawLine(/Automatic saving is now enabled/);
    // Damage the world, then restore.
    mc.deletePath(ID, "world/level.dat");
    mc.writeFile(ID, "griefed.txt", { text: "oops" });
    await mc.restore(ID, BACKUP, r.sha256, undefined, log);
    expect(mc.readFile(ID, "world/level.dat", true).base64).toBe(level);
    expect(() => mc.readFile(ID, "griefed.txt", false)).toThrow(/Not found/);
    // It came back up after the restore.
    await until(status, (x) => !!x?.ready, 90_000);
    await expect(mc.restore(ID, BACKUP, "f".repeat(64), undefined, log)).rejects.toThrow(/checksum/);
  }, 240_000);

  it("stops gracefully: the server saves and exits cleanly, and stays stopped", async () => {
    const n = consoleLines.length;
    await mc.stop(ID, log);
    expect(consoleLines.slice(n).some((l) => /Stopping the server/.test(l.text))).toBe(true);
    const s = await until(status, (x) => x?.containerState === "exited");
    expect(s!.exitCode).toBe(0);
    await new Promise((r) => setTimeout(r, 3000));
    expect((await status())!.containerState).toBe("exited"); // the restart policy didn't bring it back
  }, 120_000);

  it("removes the container and its files", async () => {
    await mc.remove(ID, true, log);
    expect(await rt.listByLabel(`arcten.minecraft=${ID}`)).toHaveLength(0);
    expect(existsSync(path.join(stateDir, "minecraft", ID))).toBe(false);
  }, 60_000);
});

function fetchInspect(id: string): Promise<{ Config: { User: string }; HostConfig: { CapDrop: string[]; SecurityOpt: string[] } }> {
  return new Promise((resolve, reject) => {
    http.get({ socketPath: "/var/run/docker.sock", path: `/v1.41/containers/${id}/json` }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve(JSON.parse(b)));
    }).on("error", reject);
  });
}
