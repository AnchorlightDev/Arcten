/**
 * Runs Minecraft servers on this node.
 *
 * Layout (all under the agent's state directory, owned by the agent user):
 *   minecraft/<serverId>/data/              server directory, mounted at /data in the container
 *   minecraft/<serverId>/data/.lodestar/    verified server jar (not visible in the file manager)
 *   minecraft/<serverId>/backups/<id>.tar.gz
 *
 * The container runs the Java image for the server's Java version, as the agent's
 * uid/gid, with all capabilities dropped and stdin open for console commands.
 * Graceful stop = "stop" on the console, then wait; the runtime only kills as a last resort.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FollowHandle, Runtime } from "./docker.js";
import { run, type Log } from "./workloads.js";

export const MC_LABEL = "lodestar.minecraft";
const ID = /^[0-9a-f-]{36}$/;
const CONTAINER_PORT = 25565;
const STOP_TIMEOUT_MS = 90_000;
/** Lines that mean the server finished starting (Paper, Purpur, Vanilla all print this). */
const READY = /Done \([\d.,]+s\)! For help, type/;
const SAVED = /Saved the game|Saved the world/;
const MAX_FILE_READ = 2 * 1024 * 1024;
const MAX_FILE_WRITE = 48 * 1024 * 1024;
const PROPERTY_KEY = /^[a-z0-9][a-z0-9.-]{0,63}$/;
/** Keys Lodestar owns: the container port is fixed; the host port is mapped by the runtime. */
const MANAGED_PROPERTIES: Record<string, string> = { "server-port": String(CONTAINER_PORT), "query.port": String(CONTAINER_PORT), "enable-rcon": "false" };

export interface ProvisionParams {
  serverId: string;
  slug: string;
  jarUrl: string;
  jarChecksum: string;       // "<sha256|sha1|md5>:<hex>"
  javaImage: string;
  memoryBytes: number;
  cpuMillis: number;
  hostPort: number;
  jvmPreset: "aikar" | "none";
  jvmExtraArgs: string;
  properties: Record<string, string>;
  eulaAcceptedAt: string;
  start: boolean;
}

export interface ConsoleLine { atUnixMs: number; stream: string; text: string }

export interface MinecraftStatus {
  serverId: string;
  containerState: string;
  ready: boolean;
  playersOnline: number;
  playersMax: number;
  version: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  exitCode: number;
  restartCount: number;
}

export interface FileEntry { name: string; type: "file" | "dir"; size: number; modifiedUnixMs: number }

export class Minecraft {
  private followers = new Map<string, { handle: FollowHandle; containerId: string }>();
  private lastSeen = new Map<string, number>();         // serverId → last console timestamp (unix seconds)
  private ready = new Map<string, boolean>();
  private startedAt = new Map<string, string>();
  private recent = new Map<string, ConsoleLine[]>();     // small ring for wait-for-line
  private waiters = new Set<{ serverId: string; re: RegExp; resolve: () => void }>();

  constructor(
    private runtime: Runtime,
    private stateDir: string,
    private opts: { allowHttpDownloads?: boolean; onConsole?: (serverId: string, lines: ConsoleLine[]) => void } = {},
  ) {}

  private base(serverId: string) {
    if (!ID.test(serverId)) throw new Error("Invalid server ID.");
    return path.join(this.stateDir, "minecraft", serverId);
  }
  dataDir(serverId: string) {
    return path.join(this.base(serverId), "data");
  }
  private backupFile(serverId: string, backupId: string) {
    if (!ID.test(backupId)) throw new Error("Invalid backup ID.");
    return path.join(this.base(serverId), "backups", `${backupId}.tar.gz`);
  }

  private async container(serverId: string) {
    const list = await this.runtime.listByLabel(`${MC_LABEL}=${serverId}`);
    return list[0] ?? null;
  }

  // ── Provision ───────────────────────────────────────────────────────────────

  async provision(p: ProvisionParams, log: Log) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.slug)) throw new Error("Invalid slug.");
    if (!Number.isInteger(p.hostPort) || p.hostPort < 1024 || p.hostPort > 65535) throw new Error("Invalid port.");
    if (!/^[\w.\-/:@]+$/.test(p.javaImage)) throw new Error("Invalid Java image reference.");
    const data = this.dataDir(p.serverId);
    mkdirSync(path.join(data, ".lodestar"), { recursive: true, mode: 0o750 });
    mkdirSync(path.join(this.base(p.serverId), "backups"), { recursive: true, mode: 0o700 });

    const jar = await this.ensureJar(p.serverId, p.jarUrl, p.jarChecksum, log);

    // EULA: only written because a person accepted it in the panel (recorded with time and user).
    writeFileSync(path.join(data, "eula.txt"), `# Accepted in Lodestar at ${p.eulaAcceptedAt} (https://aka.ms/MinecraftEULA)\neula=true\n`);
    this.writeProperties(data, p.properties);
    log("Wrote eula.txt and server.properties", "system");

    if (!(await this.runtime.imageExists(p.javaImage))) {
      log(`Pulling ${p.javaImage}`, "system");
      await run("docker", ["pull", p.javaImage], (t) => log(t, "stdout"), { timeoutMs: 600_000 });
    }

    // Replace the container (settings are baked into it). Stop gracefully first.
    const existing = await this.container(p.serverId);
    if (existing) {
      if (existing.state === "running") await this.gracefulStop(p.serverId, existing.id, log);
      await this.runtime.remove(existing.id);
    }
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const heap = heapBytes(p.memoryBytes);
    const flags = p.jvmPreset === "aikar" ? aikarFlags(heap) : [];
    const extra = splitArgs(p.jvmExtraArgs);
    const cmd = ["java", `-Xms${mib(heap)}M`, `-Xmx${mib(heap)}M`, ...flags, ...extra, "-jar", `/data/.lodestar/${path.basename(jar)}`, "nogui"];
    const id = await this.runtime.create({
      name: `ls-mc-${p.slug}-${p.serverId.slice(0, 8)}`,
      image: p.javaImage,
      cmd,
      env: { HOME: "/data" },
      labels: { [MC_LABEL]: p.serverId },
      network: "bridge",
      cpuMillis: p.cpuMillis,
      memoryBytes: p.memoryBytes,
      ports: [{ container: CONTAINER_PORT, host: p.hostPort, protocol: "tcp" }],
      mounts: [{ source: data, target: "/data", readOnly: false }],
      openStdin: true,
      user: `${uid}:${gid}`,
      workingDir: "/data",
      restartPolicy: p.start ? "unless-stopped" : "no",
      stopTimeoutSeconds: 60,
    });
    log(`Created container (Java image ${p.javaImage}, heap ${mib(heap)} MiB, port ${p.hostPort})`, "system");
    if (p.start) {
      await this.start(p.serverId, log);
    }
    return { containerId: id };
  }

  private writeProperties(data: string, overrides: Record<string, string>) {
    const file = path.join(data, "server.properties");
    const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : ["#Minecraft server properties"];
    const want: Record<string, string> = {};
    for (const [k, v] of Object.entries(overrides ?? {})) {
      if (!PROPERTY_KEY.test(k) || k in MANAGED_PROPERTIES) continue;
      want[k] = String(v).replace(/[\r\n]/g, " ");
    }
    Object.assign(want, MANAGED_PROPERTIES);
    const seen = new Set<string>();
    const out = lines.map((l) => {
      const m = /^([^#=\s][^=]*)=(.*)$/.exec(l);
      if (!m) return l;
      const k = m[1]!.trim();
      if (k in want) {
        seen.add(k);
        return `${k}=${escapeProp(want[k]!)}`;
      }
      return l;
    });
    for (const [k, v] of Object.entries(want)) if (!seen.has(k)) out.push(`${k}=${escapeProp(v)}`);
    writeFileSync(file, out.filter((l, i) => l !== "" || i < out.length - 1).join("\n") + "\n");
  }

  private async ensureJar(serverId: string, url: string, checksum: string, log: Log): Promise<string> {
    const m = /^(sha256|sha1|md5):([0-9a-f]{32,64})$/.exec(checksum);
    if (!m) throw new Error("A checksum (sha256, sha1 or md5) is required for the server jar.");
    const [, algo, hex] = m as unknown as [string, string, string];
    const u = new URL(url);
    if (u.protocol !== "https:" && !(this.opts.allowHttpDownloads && u.protocol === "http:")) throw new Error("Server jars must be downloaded over https://.");
    if (u.username || u.password) throw new Error("Download URLs can't contain credentials.");
    const dir = path.join(this.dataDir(serverId), ".lodestar");
    const target = path.join(dir, `server-${hex.slice(0, 16)}.jar`);
    if (existsSync(target) && (await hashFile(target, algo)) === hex) {
      log(`Server jar already present (${algo} verified)`, "system");
      return target;
    }
    log(`Downloading ${u.origin}${u.pathname}`, "system");
    const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const tmp = `${target}.part`;
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp, { mode: 0o640 }));
    const got = await hashFile(tmp, algo);
    if (got !== hex) {
      rmSync(tmp, { force: true });
      throw new Error(`Checksum mismatch for the server jar (expected ${algo} ${hex.slice(0, 16)}…, got ${got.slice(0, 16)}…). Nothing was changed.`);
    }
    // Keep only the current jar.
    for (const f of readdirSync(dir)) if (f.endsWith(".jar") && path.join(dir, f) !== target) rmSync(path.join(dir, f), { force: true });
    renameSync(tmp, target);
    log(`Verified ${algo} ${hex.slice(0, 16)}… (${statSync(target).size} bytes)`, "system");
    return target;
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  async start(serverId: string, log: Log) {
    const c = await this.container(serverId);
    if (!c) throw new Error("This server hasn't been set up on the node yet.");
    this.ready.set(serverId, false);
    await this.runtime.setRestartPolicy(c.id, "unless-stopped");
    await this.runtime.start(c.id);
    const ins = await this.runtime.inspect(c.id);
    if (ins) this.startedAt.set(serverId, ins.state.startedAt);
    log("Server process started", "system");
    this.ensureFollowing(serverId, c.id);
    return { containerId: c.id };
  }

  async stop(serverId: string, log: Log) {
    const c = await this.container(serverId);
    if (!c) return { stopped: true };
    if (c.state !== "running" && c.state !== "restarting") {
      await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
      return { stopped: true };
    }
    await this.gracefulStop(serverId, c.id, log);
    return { stopped: true };
  }

  async restart(serverId: string, log: Log) {
    await this.stop(serverId, log);
    return this.start(serverId, log);
  }

  async kill(serverId: string, log: Log) {
    const c = await this.container(serverId);
    if (!c) return { stopped: true };
    await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
    await this.runtime.stop(c.id, 0);
    log("Server process killed (no save)", "system");
    return { stopped: true };
  }

  private async gracefulStop(serverId: string, containerId: string, log: Log) {
    // Stop the runtime from restarting it when the process exits cleanly.
    await this.runtime.setRestartPolicy(containerId, "no");
    log("Sending \"stop\" to the server console", "system");
    try {
      await this.runtime.writeStdin(containerId, "stop\n");
    } catch (e) {
      log(`Couldn't write to the console (${(e as Error).message}); asking the runtime to stop it`, "system");
    }
    if (await this.runtime.waitStopped(containerId, STOP_TIMEOUT_MS)) {
      log("Server stopped cleanly", "system");
    } else {
      log(`Server didn't stop within ${STOP_TIMEOUT_MS / 1000} s; stopping the container (SIGTERM, then SIGKILL)`, "system");
      await this.runtime.stop(containerId, 20);
    }
    this.ready.set(serverId, false);
  }

  async command(serverId: string, command: string) {
    const cmd = command.replace(/^\//, "");
    if (!cmd.trim() || cmd.length > 1000 || /[\x00-\x1f\x7f]/.test(cmd)) throw new Error("Commands must be a single line of up to 1000 characters.");
    const c = await this.container(serverId);
    if (!c || c.state !== "running") throw new Error("The server isn't running.");
    await this.runtime.writeStdin(c.id, `${cmd}\n`);
    this.opts.onConsole?.(serverId, [{ atUnixMs: Date.now(), stream: "input", text: `> ${cmd}` }]);
    return { sent: true };
  }

  async remove(serverId: string, deleteData: boolean, log: Log) {
    const c = await this.container(serverId);
    if (c) {
      if (c.state === "running") await this.gracefulStop(serverId, c.id, log);
      await this.runtime.remove(c.id);
    }
    this.followers.get(serverId)?.handle.stop();
    this.followers.delete(serverId);
    if (deleteData) {
      rmSync(this.base(serverId), { recursive: true, force: true });
      log("Deleted server files and backups from the node", "system");
    }
    return { removed: true };
  }

  // ── Console following ────────────────────────────────────────────────────────

  private ensureFollowing(serverId: string, containerId: string) {
    const f = this.followers.get(serverId);
    if (f && f.containerId === containerId) return;
    f?.handle.stop();
    const since = this.lastSeen.get(serverId) ?? Date.now() / 1000 - 1;
    let batch: ConsoleLine[] = [];
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (batch.length) this.opts.onConsole?.(serverId, batch);
      batch = [];
    };
    const handle = this.runtime.follow(containerId, since, (l) => {
      const at = l.at ? Date.parse(l.at) : Date.now();
      this.lastSeen.set(serverId, at / 1000 + 0.000001);
      const line = { atUnixMs: at, stream: l.stream, text: l.text.slice(0, 4000) };
      if (READY.test(l.text)) this.ready.set(serverId, true);
      const ring = this.recent.get(serverId) ?? [];
      ring.push(line);
      if (ring.length > 200) ring.shift();
      this.recent.set(serverId, ring);
      for (const w of this.waiters) if (w.serverId === serverId && w.re.test(l.text)) { this.waiters.delete(w); w.resolve(); }
      batch.push(line);
      if (batch.length >= 200) flush();
      else timer ??= setTimeout(flush, 250);
    });
    this.followers.set(serverId, { handle, containerId });
    void handle.done.then(() => {
      flush();
      if (this.followers.get(serverId)?.handle === handle) this.followers.delete(serverId);
    });
  }

  private waitForLine(serverId: string, re: RegExp, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const w = { serverId, re, resolve: () => { clearTimeout(t); resolve(true); } };
      const t = setTimeout(() => { this.waiters.delete(w); resolve(false); }, timeoutMs);
      this.waiters.add(w);
    });
  }

  /** Called on every heartbeat: follow running consoles, ping servers, sample usage. */
  async statuses(): Promise<MinecraftStatus[]> {
    let list;
    try {
      list = await this.runtime.listByLabel(MC_LABEL);
    } catch {
      return [];
    }
    return Promise.all(list.map(async (c) => {
      const ins = await this.runtime.inspect(c.id);
      const serverId = ins?.labels[MC_LABEL] ?? "";
      const running = c.state === "running";
      if (running && ID.test(serverId) && ins) {
        const prevStart = this.startedAt.get(serverId);
        if (prevStart && prevStart !== ins.state.startedAt) this.ready.set(serverId, false); // restarted (crash or runtime restart)
        this.startedAt.set(serverId, ins.state.startedAt);
        if (!this.ready.has(serverId)) {
          // Agent restarted while the server was running: learn readiness from recent output.
          this.ready.set(serverId, false);
          void this.runtime.logs(c.id, 3000).then((ls) => { if (ls.some((l) => READY.test(l.text))) this.ready.set(serverId, true); }).catch(() => {});
        }
        this.ensureFollowing(serverId, c.id);
      }
      let ping: Awaited<ReturnType<typeof slp>> = null;
      let usage: { cpuPercent: number; memoryUsedBytes: number } | null = null;
      if (running) {
        const port = ins?.hostPorts[`${CONTAINER_PORT}/tcp`] ?? 0;
        [ping, usage] = await Promise.all([this.ready.get(serverId) ? slp("127.0.0.1", port, 1500) : Promise.resolve(null), this.runtime.stats(c.id)]);
      }
      return {
        serverId,
        containerState: c.state,
        ready: running && !!this.ready.get(serverId),
        playersOnline: ping?.online ?? -1,
        playersMax: ping?.max ?? -1,
        version: ping?.version ?? "",
        cpuPercent: usage?.cpuPercent ?? 0,
        memoryUsedBytes: usage?.memoryUsedBytes ?? 0,
        exitCode: ins?.state.exitCode ?? 0,
        restartCount: ins?.state.restartCount ?? 0,
      };
    })).then((r) => r.filter((s) => ID.test(s.serverId)));
  }

  // ── Files ───────────────────────────────────────────────────────────────────

  /** Resolves a user path inside the server directory. Refuses traversal, symlinks and the .lodestar folder. */
  resolve(serverId: string, rel: string, opts: { mustExist?: boolean; allowRoot?: boolean } = {}): string {
    const root = this.dataDir(serverId);
    if (!existsSync(root)) throw new Error("This server has no files on the node yet.");
    const clean = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (clean.length > 500) throw new Error("Path too long.");
    const parts = clean === "" ? [] : clean.split("/");
    if (parts.some((p) => p === ".." || p === "." || p === "" || /[\x00-\x1f]/.test(p))) throw new Error("Invalid path.");
    if (parts[0] === ".lodestar") throw new Error("That folder is managed by Lodestar.");
    if (!parts.length && !opts.allowRoot) throw new Error("Choose a file or folder.");
    let cur = root;
    for (const p of parts) {
      cur = path.join(cur, p);
      if (!existsSync(cur)) {
        if (opts.mustExist) throw new Error("Not found.");
        continue;
      }
      if (lstatSync(cur).isSymbolicLink()) throw new Error("Symbolic links aren't followed.");
    }
    if (!(cur === root || cur.startsWith(root + path.sep))) throw new Error("Invalid path.");
    return cur;
  }

  listFiles(serverId: string, rel: string): { path: string; entries: FileEntry[] } {
    const dir = this.resolve(serverId, rel, { mustExist: true, allowRoot: true });
    if (!statSync(dir).isDirectory()) throw new Error("Not a folder.");
    const entries: FileEntry[] = [];
    for (const name of readdirSync(dir)) {
      if (dir === this.dataDir(serverId) && name === ".lodestar") continue;
      const st = lstatSync(path.join(dir, name));
      if (st.isSymbolicLink()) continue;
      entries.push({ name, type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? 0 : st.size, modifiedUnixMs: st.mtimeMs });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { path: rel.replace(/^\/+|\/+$/g, ""), entries: entries.slice(0, 2000) };
  }

  readFile(serverId: string, rel: string, asBase64: boolean) {
    const f = this.resolve(serverId, rel, { mustExist: true });
    const st = statSync(f);
    if (!st.isFile()) throw new Error("Not a file.");
    const limit = asBase64 ? MAX_FILE_WRITE : MAX_FILE_READ;
    if (st.size > limit) throw new Error(`File is larger than ${Math.round(limit / 1024 / 1024)} MiB.`);
    const buf = readFileSync(f);
    if (asBase64) return { size: st.size, base64: buf.toString("base64") };
    const binary = buf.subarray(0, 8000).includes(0);
    return { size: st.size, binary, text: binary ? null : buf.toString("utf8"), modifiedUnixMs: st.mtimeMs };
  }

  writeFile(serverId: string, rel: string, content: { text?: string; base64?: string }, expectedModifiedUnixMs?: number) {
    const f = this.resolve(serverId, rel);
    const buf = content.base64 != null ? Buffer.from(content.base64, "base64") : Buffer.from(content.text ?? "", "utf8");
    if (buf.length > MAX_FILE_WRITE) throw new Error("File too large (max 48 MiB).");
    if (existsSync(f)) {
      const st = statSync(f);
      if (!st.isFile()) throw new Error("A folder with that name exists.");
      if (expectedModifiedUnixMs && Math.abs(st.mtimeMs - expectedModifiedUnixMs) > 1) throw new Error("This file changed on the server since you opened it. Reload it and try again.");
    }
    mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.lodestar-tmp`;
    writeFileSync(tmp, buf, { mode: 0o640 });
    renameSync(tmp, f);
    return { size: buf.length, modifiedUnixMs: statSync(f).mtimeMs };
  }

  mkdir(serverId: string, rel: string) {
    mkdirSync(this.resolve(serverId, rel), { recursive: true });
    return { created: true };
  }

  deletePath(serverId: string, rel: string) {
    const f = this.resolve(serverId, rel, { mustExist: true });
    rmSync(f, { recursive: true, force: true });
    return { deleted: true };
  }

  renamePath(serverId: string, from: string, to: string) {
    const a = this.resolve(serverId, from, { mustExist: true });
    const b = this.resolve(serverId, to);
    if (existsSync(b)) throw new Error("Something with that name already exists.");
    mkdirSync(path.dirname(b), { recursive: true });
    renameSync(a, b);
    return { renamed: true };
  }

  // ── Backups ─────────────────────────────────────────────────────────────────

  async backup(serverId: string, backupId: string, log: Log) {
    const data = this.dataDir(serverId);
    if (!existsSync(data)) throw new Error("This server has no files on the node yet.");
    const file = this.backupFile(serverId, backupId);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const c = await this.container(serverId);
    const live = c?.state === "running";
    try {
      if (live) {
        // Flush the world to disk and pause autosave so files don't change while we copy them.
        log("Pausing autosave and saving the world", "system");
        await this.runtime.writeStdin(c!.id, "save-off\n");
        const saved = this.waitForLine(serverId, SAVED, 60_000);
        await this.runtime.writeStdin(c!.id, "save-all flush\n");
        if (!(await saved)) throw new Error("The server didn't confirm the save within 60 s; backup not taken.");
      }
      log("Archiving server files", "system");
      await run("tar", ["-czf", `${file}.part`, "--exclude=./.lodestar", "--exclude=./session.lock", "-C", data, "."], (t) => log(t, "stdout"), { timeoutMs: 1_800_000 });
      renameSync(`${file}.part`, file);
    } catch (e) {
      rmSync(`${file}.part`, { force: true });
      throw e;
    } finally {
      if (live) await this.runtime.writeStdin(c!.id, "save-on\n").catch(() => log("Couldn't re-enable autosave; run save-on in the console", "stderr"));
    }
    const sha256 = await hashFile(file, "sha256");
    const size = statSync(file).size;
    log(`Backup complete: ${(size / 1024 / 1024).toFixed(1)} MiB, sha256 ${sha256.slice(0, 16)}…`, "system");
    return { sizeBytes: size, sha256, live };
  }

  async restore(serverId: string, backupId: string, sha256: string, log: Log) {
    const file = this.backupFile(serverId, backupId);
    if (!existsSync(file)) throw new Error("That backup file is missing on the node.");
    log("Verifying backup checksum", "system");
    if ((await hashFile(file, "sha256")) !== sha256) throw new Error("Backup checksum doesn't match; refusing to restore a damaged archive.");
    const c = await this.container(serverId);
    const wasRunning = c?.state === "running";
    if (wasRunning) await this.gracefulStop(serverId, c!.id, log);
    const data = this.dataDir(serverId);
    const old = `${data}.before-restore`;
    rmSync(old, { recursive: true, force: true });
    renameSync(data, old);
    try {
      mkdirSync(data, { recursive: true, mode: 0o750 });
      log("Extracting backup", "system");
      await run("tar", ["-xzf", file, "-C", data, "--no-same-owner"], (t) => log(t, "stdout"), { timeoutMs: 1_800_000 });
      // The verified jar and EULA acceptance aren't part of backups; carry them over.
      renameSync(path.join(old, ".lodestar"), path.join(data, ".lodestar"));
      if (existsSync(path.join(old, "eula.txt"))) writeFileSync(path.join(data, "eula.txt"), readFileSync(path.join(old, "eula.txt")));
      rmSync(old, { recursive: true, force: true });
    } catch (e) {
      log("Restore failed; putting the previous files back", "stderr");
      rmSync(data, { recursive: true, force: true });
      renameSync(old, data);
      if (wasRunning) await this.start(serverId, log).catch(() => {});
      throw e;
    }
    log("Files restored", "system");
    if (wasRunning) await this.start(serverId, log);
    return { restored: true, restarted: wasRunning };
  }

  deleteBackup(serverId: string, backupId: string) {
    rmSync(this.backupFile(serverId, backupId), { force: true });
    return { deleted: true };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const mib = (b: number) => Math.floor(b / 1024 / 1024);

/** Heap = container limit minus headroom for metaspace, threads and native memory. */
export function heapBytes(limit: number) {
  const headroom = Math.max(384 * 1024 * 1024, Math.floor(limit * 0.15));
  return Math.max(256 * 1024 * 1024, limit - headroom);
}

/** Aikar's flags (https://docs.papermc.io/paper/aikars-flags), with the >12 GB variant. */
export function aikarFlags(heap: number): string[] {
  const big = heap >= 12 * 1024 * 1024 * 1024;
  return [
    "-XX:+UseG1GC", "-XX:+ParallelRefProcEnabled", "-XX:MaxGCPauseMillis=200", "-XX:+UnlockExperimentalVMOptions",
    "-XX:+DisableExplicitGC", "-XX:+AlwaysPreTouch",
    `-XX:G1NewSizePercent=${big ? 40 : 30}`, `-XX:G1MaxNewSizePercent=${big ? 50 : 40}`, `-XX:G1HeapRegionSize=${big ? "16M" : "8M"}`,
    `-XX:G1ReservePercent=${big ? 15 : 20}`, "-XX:G1HeapWastePercent=5", "-XX:G1MixedGCCountTarget=4",
    `-XX:InitiatingHeapOccupancyPercent=${big ? 20 : 15}`, "-XX:G1MixedGCLiveThresholdPercent=90", "-XX:G1RSetUpdatingPauseTimePercent=5",
    "-XX:SurvivorRatio=32", "-XX:+PerfDisableSharedMem", "-XX:MaxTenuringThreshold=1",
    "-Dusing.aikars.flags=https://mcflags.emc.gs", "-Daikars.new.flags=true",
  ];
}

/** Extra JVM args: whitespace-separated -X/-D flags only (no shell, no -jar/-cp overrides). */
export function splitArgs(s: string): string[] {
  const args = (s ?? "").trim().split(/\s+/).filter(Boolean);
  for (const a of args) {
    if (!/^-(X|D)[\w.:+=\-/%,]+$/.test(a) || /^-(Xmx|Xms)/.test(a)) throw new Error(`JVM argument not allowed: ${a.slice(0, 40)}`);
  }
  return args;
}

function escapeProp(v: string) {
  return v.replace(/\\/g, "\\\\");
}

async function hashFile(file: string, algo: string): Promise<string> {
  const h = createHash(algo);
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/** Minecraft Server List Ping (handshake → status). Works with every Java edition server since 1.7. */
export function slp(host: string, port: number, timeoutMs: number): Promise<{ online: number; max: number; version: string; motd: string } | null> {
  return new Promise((resolve) => {
    if (!port) return resolve(null);
    const sock = net.connect({ host, port });
    const done = (v: Awaited<ReturnType<typeof slp>>) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(null));
    sock.on("error", () => done(null));
    const varint = (n: number) => { const b: number[] = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x); } while (n); return Buffer.from(b); };
    const packet = (id: number, body: Buffer) => { const p = Buffer.concat([varint(id), body]); return Buffer.concat([varint(p.length), p]); };
    sock.on("connect", () => {
      const hostB = Buffer.from(host);
      const portB = Buffer.alloc(2); portB.writeUInt16BE(port);
      sock.write(packet(0, Buffer.concat([varint(769), varint(hostB.length), hostB, portB, varint(1)])));
      sock.write(packet(0, Buffer.alloc(0)));
    });
    let buf = Buffer.alloc(0);
    sock.on("data", (c) => {
      buf = Buffer.concat([buf, c]);
      const read = (b: Buffer, o: number) => { let v = 0, i = 0, by; do { if (o >= b.length) return null; by = b[o++]!; v |= (by & 0x7f) << (7 * i++); } while (by & 0x80); return [v, o] as const; };
      const len = read(buf, 0); if (!len) return;
      if (buf.length < len[1] + len[0]) return;
      const id = read(buf, len[1]); if (!id || id[0] !== 0) return done(null);
      const sl = read(buf, id[1]); if (!sl) return;
      try {
        const j = JSON.parse(buf.subarray(sl[1], sl[1] + sl[0]).toString("utf8"));
        const motd = typeof j.description === "string" ? j.description : (j.description?.text ?? "");
        done({ online: j.players?.online ?? 0, max: j.players?.max ?? 0, version: String(j.version?.name ?? ""), motd });
      } catch {
        done(null);
      }
    });
  });
}
