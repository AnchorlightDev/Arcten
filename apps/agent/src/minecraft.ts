/**
 * Runs Minecraft servers on this node.
 *
 * Layout (all under the agent's state directory, owned by the agent user):
 *   minecraft/<serverId>/data/              server directory, mounted at /data in the container
 *   minecraft/<serverId>/data/.arcten/    verified server jar (not visible in the file manager)
 *   minecraft/<serverId>/backups/<id>.tar.gz
 *
 * The container runs the Java image for the server's Java version, as the agent's
 * uid/gid, with all capabilities dropped and stdin open for console commands.
 * Graceful stop = "stop" on the console, then wait; the runtime only kills as a last resort.
 */
import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FollowHandle, Runtime } from "./docker.js";
import { run, writableLayerQuotaSupport, type Log } from "./workloads.js";
import { disablePaperVelocity, mergePaperGlobal, readPaperVelocity, readVelocityServers, velocityToml, type VelocityOptions } from "./network-config.js";
import { BEDROCK_PORT, BEDROCK_PORTV6, bedrockServerProperties, extractBedrock } from "./bedrock.js";
import { applyMinecraftDataQuota, clearMinecraftDataQuota, minecraftDataQuotaUsage } from "./volume-quota.js";
import { METRICS_PLUGIN_FILE, METRICS_PLUGIN_JAR_BASE64, METRICS_PLUGIN_SHA256 } from "./metrics-plugin.js";

export const MC_LABEL = "arcten.minecraft";
const ID = /^[0-9a-f-]{36}$/;
const CONTAINER_PORT = 25565;
const STOP_TIMEOUT_MS = 90_000;
/** Lines that mean the server finished starting (Paper, Purpur, Vanilla all print this). */
/** Paper, Purpur, Vanilla ("Done (3.2s)! For help, type …") and Velocity ("Done (1.2s)!") all print this when ready. */
const READY = /Done \([\d.,]+s\)!|Server started\./;
const SAVED = /Saved the game|Saved the world/;
/** Printed when a shutdown begins, however it was triggered (panel, console, in-game /stop, a plugin). */
const STOPPING = /\bStopping (?:the )?server\b|Shutting down the proxy/;
const MAX_FILE_READ = 2 * 1024 * 1024;
const MAX_FILE_WRITE = 48 * 1024 * 1024;
const PROPERTY_KEY = /^[a-z0-9][a-z0-9.-]{0,63}$/;
/** Keys Arcten owns: the container port is fixed; the host port is mapped by the runtime. */
const MANAGED_PROPERTIES: Record<string, string> = { "server-port": String(CONTAINER_PORT), "query.port": String(CONTAINER_PORT), "enable-rcon": "false" };

/** Java servers (not proxies or Bedrock) on Paper or Purpur get the ArctenMetrics plugin. */
function usesMetricsPlugin(labels: Record<string, string> | undefined): boolean {
  const software = labels?.["arcten.minecraft.software"];
  return labels?.["arcten.minecraft.kind"] === "server" && labels["arcten.minecraft.edition"] !== "bedrock" && (software === "paper" || software === "purpur");
}

export interface ProvisionParams {
  serverId: string;
  slug: string;
  software?: "paper" | "purpur" | "vanilla" | "fabric" | "forge" | "neoforge" | "custom";
  jarUrl: string;
  jarChecksum: string;       // "<sha256|sha1|md5>:<hex>"
  javaImage: string;
  memoryBytes: number;
  cpuMillis: number;
  /** Reserved capacity and hard byte limit for the server's persistent data directory. */
  diskBytes: number;
  hostPort: number;
  jvmPreset: "aikar" | "none";
  jvmExtraArgs: string;
  properties: Record<string, string>;
  eulaAcceptedAt: string;
  start: boolean;
  /** "bedrock" = native Bedrock Dedicated Server (UDP, no Java). Defaults to "java". */
  edition?: "java" | "bedrock";
  /** Linux image for the Bedrock binary (edition = "bedrock" only). */
  bedrockImage?: string;
  /** Additional user-managed ports (spec §17), published alongside the game port. */
  extraPorts?: { container: number; host: number; protocol: "tcp" | "udp"; hostIp?: string }[];
  /** "proxy" = Velocity. Defaults to "server". */
  kind?: "server" | "proxy";
  /** Set when the server belongs to a network. hostPort is 0 for backends (no public port). */
  network?: {
    dockerNetwork: string;
    forwardingSecret: string;          // injected at dispatch; never stored in the operation
    bindIp?: string;                   // remote backend only: publish on this node's WireGuard IP
    proxy?: VelocityOptions;           // only for the proxy
  };
}

export const containerName = (slug: string, serverId: string) => `ls-mc-${slug}-${serverId.slice(0, 8)}`;
const DOCKER_NET = /^ls-net-[a-z0-9-]{4,60}$/;

function validateExtraPorts(ports: NonNullable<ProvisionParams["extraPorts"]>, requirePrivate: boolean) {
  if (!Array.isArray(ports) || ports.length > 10) throw new Error("Invalid additional port list.");
  const hostBindings = new Set<string>();
  for (const port of ports) {
    if (!port || typeof port !== "object"
      || !Number.isInteger(port.container) || port.container < 1 || port.container > 65535
      || !Number.isInteger(port.host) || port.host < 1024 || port.host > 65535
      || port.protocol !== "tcp" && port.protocol !== "udp") {
      throw new Error("An additional port has invalid host/container port or protocol values.");
    }
    const binding = `${port.host}/${port.protocol}`;
    if (hostBindings.has(binding)) throw new Error("An additional host port is allocated more than once.");
    hostBindings.add(binding);
    if (port.hostIp !== undefined && port.hostIp !== "127.0.0.1") {
      throw new Error("A private additional port must bind only to 127.0.0.1.");
    }
    if (requirePrivate && port.hostIp !== "127.0.0.1") {
      throw new Error("Additional ports on a Minecraft network backend must stay private.");
    }
  }
}

export interface ConsoleLine { atUnixMs: number; stream: string; text: string }

export interface MinecraftStatus {
  serverId: string;
  containerState: string;
  ready: boolean;
  stopping: boolean;
  playersOnline: number;
  playersMax: number;
  version: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  exitCode: number;
  restartCount: number;
  tpsOneMinute: number;
  tpsFiveMinutes: number;
  tpsFifteenMinutes: number;
  msptMean: number;
  msptMedian: number;
  msptMedianAvailable: boolean;
  msptP95: number;
  msptP95Available: boolean;
  msptMin: number;
  msptMinAvailable: boolean;
  msptMax: number;
  msptMaxAvailable: boolean;
  tickMetricsAvailable: boolean;
  dataUsedBytes: number;
  dataInodeCount: number;
  dataUsageSampledAtUnixMs: number;
  tickMetricsSampledAtUnixMs: number;
  dataUsageAvailable: boolean;
  networkTelemetryAvailable: boolean;
  networkRxBytesPerSecond: number;
  networkTxBytesPerSecond: number;
}

/** The first `length` bytes of a file, or all of it when it has become shorter. */
function readStart(file: string, length: number): Buffer {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    let at = 0;
    for (let n = 1; at < length && n > 0; at += n) n = readSync(fd, buf, at, length - at, at);
    return buf.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

export interface FileEntry { name: string; type: "file" | "dir"; size: number; modifiedUnixMs: number }

export class Minecraft {
  private followers = new Map<string, { handle: FollowHandle; containerId: string }>();
  private lastSeen = new Map<string, number>();         // serverId → last console timestamp (unix seconds)
  private ready = new Map<string, boolean>();
  private stoppingSince = new Map<string, number>(); // serverId → when its shutdown began (ms)
  private panelStopping = new Set<string>();          // gracefulStop in flight; it enforces its own timeout
  private forceStopping = new Set<string>();
  private startedAt = new Map<string, string>();
  private recent = new Map<string, ConsoleLine[]>();     // small ring for wait-for-line
  private waiters = new Set<{ serverId: string; re: RegExp; resolve: () => void }>();
  private tickQueryAt = new Map<string, number>();
  private tickMetricsUnsupported = new Set<string>();
  private tickMetrics = new Map<string, { tps1m: number; tps5m: number; tps15m: number; msptMean: number; msptMin: number; msptMedian: number; msptP95: number; msptMax: number; sampledAt: number }>();
  private networkCounters = new Map<string, { containerId: string; rx: number; tx: number; at: number }>();
  private minecraftDataUsage = new Map<string, { usedBytes: number; inodeCount: number; sampledAtUnixMs: number }>();
  private minecraftDataUsageQueryAt = new Map<string, number>();

  constructor(
    private runtime: Runtime,
    private stateDir: string,
    private opts: { allowHttpDownloads?: boolean; controlPlaneUrl?: string; onConsole?: (serverId: string, lines: ConsoleLine[]) => void } = {},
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
    const kind = p.kind ?? "server";
    validateExtraPorts(p.extraPorts ?? [], kind === "server" && !!p.network);
    if (!Number.isSafeInteger(p.diskBytes) || p.diskBytes < 256 * 1024 * 1024) throw new Error("Invalid Minecraft writable-layer disk limit.");
    const quota = await writableLayerQuotaSupport(this.runtime);
    if (!quota.supported) throw new Error(`Minecraft provisioning stopped because this node cannot enforce the configured ${p.diskBytes}-byte Docker writable-layer limit: ${quota.reason}`);
    const storageBytes = p.diskBytes;
    log(`Docker writable-layer limit enabled: ${storageBytes} bytes; the Minecraft data volume is separately mounted.`, "system");
    if (p.edition === "bedrock") return this.provisionBedrock(p, log, storageBytes);
    const backend = kind === "server" && !!p.network;
    const overlayBackend = backend && !!p.network?.bindIp;
    if (backend ? (overlayBackend ? !Number.isInteger(p.hostPort) || p.hostPort < 1024 || p.hostPort > 65535 : p.hostPort !== 0) : !Number.isInteger(p.hostPort) || p.hostPort < 1024 || p.hostPort > 65535) throw new Error("Invalid port.");
    if (p.network && !DOCKER_NET.test(p.network.dockerNetwork)) throw new Error("Invalid network name.");
    if (p.network && !/^[A-Za-z0-9_-]{16,128}$/.test(p.network.forwardingSecret ?? "")) throw new Error("The forwarding secret is missing or malformed.");
    if (overlayBackend) {
      const octets = p.network!.bindIp!.split(".").map(Number);
      if (octets.length !== 4 || octets[0] !== 10 || octets[1] !== 254 || octets.slice(2).some((octet) => !Number.isInteger(octet) || octet < 1 || octet > 253)) {
        throw new Error("A cross-node backend must bind only to its Arcten WireGuard address.");
      }
    }
    if (kind === "proxy" && !p.network?.proxy) throw new Error("A proxy needs its network configuration.");
    if (!/^[\w.\-/:@]+$/.test(p.javaImage)) throw new Error("Invalid Java image reference.");
    const data = this.dataDir(p.serverId);
    mkdirSync(path.join(data, ".arcten"), { recursive: true, mode: 0o750 });
    mkdirSync(path.join(this.base(p.serverId), "backups"), { recursive: true, mode: 0o700 });
    await applyMinecraftDataQuota(p.serverId, p.diskBytes);
    log(`Minecraft data-volume quotas enforced: ${p.diskBytes} bytes and 10,000,000 inodes`, "system");

    const jar = await this.ensureJar(p.serverId, p.jarUrl, p.jarChecksum, log);

    if (kind === "proxy") {
      this.writeProxyConfig(data, p.network!.proxy!, p.network!.forwardingSecret);
      log("Wrote velocity.toml and forwarding.secret (modern forwarding)", "system");
    } else {
      // EULA: only written because a person accepted it in the panel (recorded with time and user).
      writeFileSync(path.join(data, "eula.txt"), `# Accepted in Arcten at ${p.eulaAcceptedAt} (https://aka.ms/MinecraftEULA)\neula=true\n`);
      // Behind Velocity, the proxy authenticates players; the backend must not.
      this.writeProperties(data, backend ? { ...p.properties, "online-mode": "false" } : p.properties);
      if (backend) {
        const f = path.join(data, "config", "paper-global.yml");
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, mergePaperGlobal(existsSync(f) ? readFileSync(f, "utf8") : null, p.network!.forwardingSecret), { mode: 0o640 });
        log("Wrote eula.txt, server.properties (online-mode=false) and Velocity forwarding in config/paper-global.yml", "system");
      } else {
        const f = path.join(data, "config", "paper-global.yml");
        const off = existsSync(f) ? disablePaperVelocity(readFileSync(f, "utf8")) : null;
        if (off) writeFileSync(f, off);
        log(off ? "Wrote eula.txt and server.properties; turned off Velocity forwarding (no longer in a network)" : "Wrote eula.txt and server.properties", "system");
      }
    }
    if (p.network) await this.runtime.ensureNetwork(p.network.dockerNetwork);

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
    const javaArgs = [`-Xms${mib(heap)}M`, `-Xmx${mib(heap)}M`, ...flags, ...extra];
    const loaderInstaller = p.software === "forge" || p.software === "neoforge";
    const checksumHash = loaderInstaller ? /^sha256:([0-9a-f]{64})$/.exec(p.jarChecksum)?.[1] : null;
    if (loaderInstaller && !checksumHash) throw new Error("Forge and NeoForge installers require a verified SHA-256 checksum.");
    const cmd = loaderInstaller
      ? [`if [ ! -f /data/.arcten/${p.software}-${checksumHash}.installed ]; then java -jar /data/.arcten/${path.basename(jar)} --installServer; test -f /data/run.sh; chmod +x /data/run.sh; touch /data/.arcten/${p.software}-${checksumHash}.installed; fi; printf '%s\\n' "$@" > /data/user_jvm_args.txt; exec /bin/sh /data/run.sh nogui`, ...javaArgs]
      : ["java", ...javaArgs, "-jar", `/data/.arcten/${path.basename(jar)}`, "nogui"];
    const id = await this.runtime.create({
      name: containerName(p.slug, p.serverId),
      image: p.javaImage,
      ...(loaderInstaller ? { entrypoint: ["/bin/sh", "-ec"] } : {}),
      cmd,
      env: { HOME: "/data" },
      labels: { [MC_LABEL]: p.serverId, "arcten.minecraft.kind": kind, ...(p.software ? { "arcten.minecraft.software": p.software } : {}) },
      // Network members share a private bridge; only the proxy (or a standalone server) publishes a port.
      network: p.network?.dockerNetwork ?? "bridge",
      cpuMillis: p.cpuMillis,
      memoryBytes: p.memoryBytes,
      ...(storageBytes ? { storageBytes } : {}),
      ports: [
        ...(overlayBackend ? [{ container: CONTAINER_PORT, host: p.hostPort, protocol: "tcp" as const, hostIp: p.network!.bindIp! }] : backend ? [] : [{ container: CONTAINER_PORT, host: p.hostPort, protocol: "tcp" as const }]),
        ...(p.extraPorts ?? []),
      ],
      mounts: [{ source: data, target: "/data", readOnly: false }],
      openStdin: true,
      user: `${uid}:${gid}`,
      workingDir: "/data",
      restartPolicy: p.start ? "unless-stopped" : "no",
      stopTimeoutSeconds: 60,
    });
    log(`Created container (Java image ${p.javaImage}, heap ${mib(heap)} MiB, ${overlayBackend ? `private on WireGuard ${p.network!.bindIp}:${p.hostPort}` : backend ? `private on ${p.network!.dockerNetwork}, no public port` : `port ${p.hostPort}`})`, "system");
    if (p.start) {
      await this.start(p.serverId, log);
    }
    return { containerId: id };
  }

  /** Provisions a native Bedrock Dedicated Server (UDP, no Java runtime). */
  private async provisionBedrock(p: ProvisionParams, log: Log, storageBytes?: number) {
    if (!Number.isInteger(p.hostPort) || p.hostPort < 1024 || p.hostPort > 65535) throw new Error("Invalid port.");
    const image = p.bedrockImage ?? "ubuntu:24.04";
    if (!/^[\w.\-/:@]+$/.test(image)) throw new Error("Invalid Bedrock image reference.");
    const data = this.dataDir(p.serverId);
    mkdirSync(path.join(data, ".arcten"), { recursive: true, mode: 0o750 });
    mkdirSync(path.join(this.base(p.serverId), "backups"), { recursive: true, mode: 0o700 });

    if (storageBytes == null) throw new Error("Minecraft data-volume quota is missing.");
    await applyMinecraftDataQuota(p.serverId, storageBytes);
    log(`Minecraft data-volume quotas enforced: ${storageBytes} bytes and 10,000,000 inodes`, "system");
    await this.ensureBedrock(p.serverId, p.jarUrl, p.jarChecksum, data, log);
    writeFileSync(path.join(data, "server.properties"), bedrockServerProperties(p.properties, { port: BEDROCK_PORT, portV6: BEDROCK_PORTV6 }), { mode: 0o640 });
    log("Extracted Bedrock server and wrote server.properties", "system");

    if (!(await this.runtime.imageExists(image))) {
      log(`Pulling ${image}`, "system");
      await run("docker", ["pull", image], (t) => log(t, "stdout"), { timeoutMs: 600_000 });
    }
    const existing = await this.container(p.serverId);
    if (existing) {
      if (existing.state === "running") await this.gracefulStop(p.serverId, existing.id, log);
      await this.runtime.remove(existing.id);
    }
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const id = await this.runtime.create({
      name: containerName(p.slug, p.serverId),
      image,
      cmd: ["./bedrock_server"],
      // The binary loads its shared libraries from the working directory.
      env: { HOME: "/data", LD_LIBRARY_PATH: "." },
      labels: { [MC_LABEL]: p.serverId, "arcten.minecraft.kind": "server", "arcten.minecraft.edition": "bedrock" },
      network: "bridge",
      cpuMillis: p.cpuMillis,
      memoryBytes: p.memoryBytes,
      ...(storageBytes ? { storageBytes } : {}),
      ports: [
        { container: BEDROCK_PORT, host: p.hostPort, protocol: "udp" as const },
        ...(p.extraPorts ?? []),
      ],
      mounts: [{ source: data, target: "/data", readOnly: false }],
      openStdin: true,
      user: `${uid}:${gid}`,
      workingDir: "/data",
      restartPolicy: p.start ? "unless-stopped" : "no",
      stopTimeoutSeconds: 60,
    });
    log(`Created Bedrock container (${image}, UDP ${p.hostPort})`, "system");
    if (p.start) await this.start(p.serverId, log);
    return { containerId: id };
  }

  /** Downloads and verifies the Bedrock server zip, then extracts it (worlds/configs preserved). */
  private async ensureBedrock(serverId: string, url: string, checksum: string, data: string, log: Log): Promise<void> {
    const m = /^(sha256|sha1|md5):([0-9a-f]{32,64})$/.exec(checksum);
    if (!m) throw new Error("A checksum is required for the Bedrock server download.");
    const [, algo, hex] = m as unknown as [string, string, string];
    const u = new URL(url);
    if (u.protocol !== "https:" && !(this.opts.allowHttpDownloads && u.protocol === "http:")) throw new Error("The Bedrock server must be downloaded over https://.");
    if (u.username || u.password) throw new Error("Download URLs can't contain credentials.");
    const dir = path.join(data, ".arcten");
    const zipPath = path.join(dir, `bedrock-${hex.slice(0, 16)}.zip`);
    if (!(existsSync(zipPath) && (await hashFile(zipPath, algo)) === hex)) {
      log(`Downloading Bedrock server from ${u.origin}${u.pathname}`, "system");
      const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
      if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
      const tmp = `${zipPath}.part`;
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp, { mode: 0o640 }));
      const got = await hashFile(tmp, algo);
      if (got !== hex) {
        rmSync(tmp, { force: true });
        throw new Error(`Checksum mismatch for the Bedrock download (expected ${algo} ${hex.slice(0, 16)}…, got ${got.slice(0, 16)}…).`);
      }
      for (const f of readdirSync(dir)) if (f.endsWith(".zip") && path.join(dir, f) !== zipPath) rmSync(path.join(dir, f), { force: true });
      renameSync(tmp, zipPath);
      log(`Verified ${algo} ${hex.slice(0, 16)}… (${statSync(zipPath).size} bytes)`, "system");
    }
    extractBedrock(zipPath, data);
  }

  // ── Plugins / mods (spec §11.6) ──────────────────────────────────────────────

  /** Absolute path to a server's plugin/mod directory, or a file within it. */
  private pluginTarget(serverId: string, dir: string, filename?: string): string {
    if (dir !== "plugins" && dir !== "mods") throw new Error("Invalid plugin directory.");
    const base = path.join(this.dataDir(serverId), dir);
    if (filename === undefined) return base;
    if (!/^[\w.\-+ ()]{1,120}\.jar$/i.test(filename)) throw new Error("Invalid plugin filename (must be a .jar).");
    return path.join(base, filename);
  }

  /** Jars in the plugin/mod folder; with `hashes`, each one's SHA-512 so the panel can match it to Modrinth. */
  listPlugins(serverId: string, dir: string, hashes = false): { plugins: (FileEntry & { sha512?: string })[] } {
    const d = this.pluginTarget(serverId, dir);
    if (!existsSync(d)) return { plugins: [] };
    const plugins = readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".jar"))
      .map((e) => {
        const s = statSync(path.join(d, e.name));
        const sha512 = hashes && s.size <= 256 * 1024 * 1024 ? createHash("sha512").update(readFileSync(path.join(d, e.name))).digest("hex") : undefined;
        return { name: e.name, type: "file" as const, size: s.size, modifiedUnixMs: Math.floor(s.mtimeMs), ...(sha512 ? { sha512 } : {}) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { plugins };
  }

  async installPlugin(serverId: string, dir: string, url: string, checksum: string, filename: string, log: Log) {
    const target = this.pluginTarget(serverId, dir, filename);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o750 });
    await this.downloadVerified(url, checksum, target, log);
    return { filename, size: statSync(target).size };
  }

  deletePlugin(serverId: string, dir: string, filename: string) {
    const target = this.pluginTarget(serverId, dir, filename);
    if (existsSync(target)) rmSync(target, { force: true });
    return { deleted: true };
  }

  /** Downloads a file over https and refuses it unless the checksum matches. */
  private async downloadVerified(url: string, checksum: string, target: string, log: Log): Promise<void> {
    const m = /^(sha512|sha256|sha1|md5):([0-9a-fA-F]{32,128})$/.exec(checksum);
    if (!m) throw new Error("A checksum (sha512, sha256, sha1 or md5) is required.");
    const [, algo, hexRaw] = m as unknown as [string, string, string];
    const hex = hexRaw.toLowerCase();
    const u = new URL(url);
    if (u.protocol !== "https:" && !(this.opts.allowHttpDownloads && u.protocol === "http:")) throw new Error("Downloads must use https://.");
    if (u.username || u.password) throw new Error("Download URLs can't contain credentials.");
    log(`Downloading ${u.origin}${u.pathname}`, "system");
    const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const tmp = `${target}.part`;
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp, { mode: 0o640 }));
    const got = await hashFile(tmp, algo);
    if (got !== hex) {
      rmSync(tmp, { force: true });
      throw new Error(`Checksum mismatch (expected ${algo} ${hex.slice(0, 16)}…, got ${got.slice(0, 16)}…). Nothing was changed.`);
    }
    renameSync(tmp, target);
    log(`Verified ${algo} ${hex.slice(0, 16)}…`, "system");
  }

  private writeProxyConfig(data: string, o: VelocityOptions, secret: string) {
    writeFileSync(path.join(data, "velocity.toml"), velocityToml(o), { mode: 0o640 });
    writeFileSync(path.join(data, "forwarding.secret"), secret, { mode: 0o600 });
  }

  /** Rewrites velocity.toml and asks a running proxy to reload it: backends change without disconnecting players. */
  async reloadProxy(serverId: string, o: VelocityOptions, secret: string, log: Log) {
    const data = this.dataDir(serverId);
    if (!existsSync(data)) throw new Error("This proxy has no files on the node yet.");
    this.writeProxyConfig(data, o, secret);
    log(`Wrote velocity.toml (${o.backends.length} backend${o.backends.length === 1 ? "" : "s"}; try ${o.try.join(", ") || "none"})`, "system");
    const c = await this.container(serverId);
    if (c?.state === "running") {
      const done = this.waitForLine(serverId, /reload|Reload/, 15_000);
      await this.runtime.writeStdin(c.id, "velocity reload\n");
      log((await done) ? "Proxy reloaded its configuration" : "Sent \"velocity reload\"; the proxy didn't confirm within 15 s. Check its console.", "system");
      return { reloaded: true };
    }
    return { reloaded: false };
  }

  /**
   * Checks a network from the node: containers attached to the private network, backends answering on it,
   * forwarding settings consistent (compares secret hashes, never prints secrets), and the public port answering.
   */
  async diagnose(p: { proxyId: string; dockerNetwork: string; publicPort: number; secretSha256: string; backends: { serverId: string; name: string; host: string; remote?: boolean }[] }) {
    type Check = { id: string; target: string; label: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };
    const checks: Check[] = [];
    const add = (c: Check) => checks.push(c);
    const sha = (s: string) => createHash("sha256").update(s.trim()).digest("hex");
    const proxyC = await this.container(p.proxyId);
    const proxyIns = proxyC ? await this.runtime.inspect(proxyC.id) : null;
    const proxyData = this.dataDir(p.proxyId);
    const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : null);

    if (!proxyIns) add({ id: "proxy.container", target: "proxy", label: "Proxy container exists", status: "fail", detail: "The proxy hasn't been set up on this node.", fix: "Start the proxy (it's set up on first start)." });
    else {
      add({ id: "proxy.running", target: "proxy", label: "Proxy is running", status: proxyIns.state.running ? "ok" : "fail", detail: proxyIns.state.running ? "Running." : `State: ${proxyIns.state.status}.`, fix: proxyIns.state.running ? undefined : "Start the proxy." });
      add({ id: "proxy.network", target: "proxy", label: "Proxy is on the private network", status: p.dockerNetwork in proxyIns.networks ? "ok" : "fail", detail: p.dockerNetwork in proxyIns.networks ? `Attached to ${p.dockerNetwork}.` : `Not attached to ${p.dockerNetwork}.`, fix: p.dockerNetwork in proxyIns.networks ? undefined : "Apply the network (restarts the proxy)." });
    }
    const toml = read(path.join(proxyData, "velocity.toml"));
    const v = readVelocityServers(toml);
    add({ id: "proxy.forwarding", target: "proxy", label: "Modern forwarding enabled on the proxy", status: v.mode === "modern" ? "ok" : "fail", detail: v.mode ? `player-info-forwarding-mode = ${v.mode}` : "velocity.toml is missing.", fix: v.mode === "modern" ? undefined : "Apply the network to regenerate velocity.toml." });
    const fs = read(path.join(proxyData, "forwarding.secret"));
    add({ id: "proxy.secret", target: "proxy", label: "Proxy has the network's forwarding secret", status: fs && sha(fs) === p.secretSha256 ? "ok" : "fail", detail: !fs ? "forwarding.secret is missing." : sha(fs) === p.secretSha256 ? "Matches." : "Doesn't match the secret Arcten holds.", fix: fs && sha(fs) === p.secretSha256 ? undefined : "Apply the network so every member gets the same secret." });

    for (const b of p.backends) {
      const t = `backend:${b.name}`;
      const c = await this.container(b.serverId);
      const ins = c ? await this.runtime.inspect(c.id) : null;
      if (b.remote) {
        const split = b.host.lastIndexOf(":");
        const host = split > 0 ? b.host.slice(0, split) : "";
        const port = split > 0 ? Number(b.host.slice(split + 1)) : 0;
        const ping = host && Number.isInteger(port) ? await slp(host, port, 2500) : null;
        add({ id: "backend.container", target: t, label: `${b.name}: remote backend reachable`, status: ping ? "ok" : "fail", detail: ping ? `Reached ${b.host} over the WireGuard overlay (${ping.version}).` : `No Minecraft response from ${b.host} over the WireGuard overlay.`, fix: ping ? undefined : "Check both nodes' WireGuard routing, host firewall, and backend process." });
        add({ id: "backend.private", target: t, label: `${b.name}: private overlay binding`, status: "warn", detail: "Arcten requests a WireGuard-only Docker binding, but this proxy-node diagnostic cannot inspect the remote node's Docker port binding.", fix: "Confirm the backend node has applied the network configuration and its port is not bound to a public interface." });
        add({ id: "backend.forwarding", target: t, label: `${b.name}: forwarding configuration`, status: "warn", detail: "This proxy-node diagnostic cannot read files on the remote backend. The backend must have online-mode=false and Paper Velocity modern forwarding enabled with the network secret.", fix: "Run diagnostics on the backend node or re-apply the network." });
        if (v.servers[b.name] !== b.host) add({ id: "proxy.route", target: t, label: `Proxy routes ${b.name}`, status: "fail", detail: v.servers[b.name] ? `velocity.toml points ${b.name} at ${v.servers[b.name]}.` : `${b.name} isn't in velocity.toml.`, fix: "Reload the proxy configuration." });
        continue;
      }
      if (!ins) { add({ id: "backend.container", target: t, label: `${b.name}: container exists`, status: "fail", detail: "Not set up on this node yet.", fix: `Start ${b.name}.` }); continue; }
      const ip = ins.networks[p.dockerNetwork];
      add({ id: "backend.network", target: t, label: `${b.name}: on the private network`, status: ip ? "ok" : "fail", detail: ip ? `Reachable from the proxy as ${b.host}.` : `Not attached to ${p.dockerNetwork}.`, fix: ip ? undefined : `Restart ${b.name} so it's recreated on the network.` });
      const published = Object.values(ins.hostPortBindings).flat().some((binding) => binding.hostPort > 0 && binding.hostIp !== "127.0.0.1" && binding.hostIp !== "::1");
      add({ id: "backend.private", target: t, label: `${b.name}: no public port`, status: published ? "fail" : "ok", detail: published ? "This backend is reachable from outside, bypassing the proxy's authentication." : "Only reachable through the proxy.", fix: published ? `Restart ${b.name} to recreate it without a public port.` : undefined });
      if (ins.state.running && ip) {
        const ping = await slp(ip, CONTAINER_PORT, 2500);
        add({ id: "backend.ping", target: t, label: `${b.name}: answers on the network`, status: ping ? "ok" : this.ready.get(b.serverId) === false ? "warn" : "fail", detail: ping ? `${ping.version}, ${ping.online}/${ping.max} players.` : "No answer from the server on port 25565.", fix: ping ? undefined : `Check ${b.name}'s console; it may still be starting.` });
      } else {
        add({ id: "backend.running", target: t, label: `${b.name}: running`, status: "warn", detail: `State: ${ins.state.status}. Players sent here will be moved to the next server in the try list.`, fix: `Start ${b.name}.` });
      }
      const data = this.dataDir(b.serverId);
      const props = read(path.join(data, "server.properties")) ?? "";
      const offline = /^online-mode=false$/m.test(props);
      add({ id: "backend.online-mode", target: t, label: `${b.name}: online-mode off`, status: offline ? "ok" : "fail", detail: offline ? "The proxy authenticates players." : "online-mode is on; players coming through the proxy will be rejected.", fix: offline ? undefined : `Apply the network, or set online-mode=false in ${b.name}'s server.properties.` });
      const pg = readPaperVelocity(read(path.join(data, "config", "paper-global.yml")));
      const ok = pg.enabled && pg.secret != null && sha(pg.secret) === p.secretSha256;
      add({ id: "backend.forwarding", target: t, label: `${b.name}: accepts the proxy's forwarding`, status: ok ? "ok" : "fail",
        detail: !pg.enabled ? "Velocity support is off in config/paper-global.yml." : ok ? "Velocity forwarding on, secret matches." : "The forwarding secret differs from the proxy's.",
        fix: ok ? undefined : `Apply the network (restarts ${b.name}).` });
      if (v.servers[b.name] !== b.host) add({ id: "proxy.route", target: t, label: `Proxy routes ${b.name}`, status: "fail", detail: v.servers[b.name] ? `velocity.toml points ${b.name} at ${v.servers[b.name]}.` : `${b.name} isn't in velocity.toml.`, fix: "Reload the proxy configuration." });
    }
    if (proxyIns?.state.running) {
      const ping = await slp("127.0.0.1", p.publicPort, 2500);
      add({ id: "proxy.public", target: "proxy", label: "Proxy answers on its public port", status: ping ? "ok" : "fail", detail: ping ? `Port ${p.publicPort}: ${ping.version}, ${ping.online}/${ping.max} players.` : `Nothing answered on port ${p.publicPort} on the node.`, fix: ping ? undefined : "Check the proxy's console, and that the port is open in the node's firewall." });
    }
    return { checks, checkedAt: new Date().toISOString() };
  }

  /** Inspects a cross-node network backend locally so the proxy node never guesses its bind or forwarding state. */
  async diagnoseNetworkBackend(p: { serverId: string; name: string; dockerNetwork: string; expectedBindIp: string; expectedPort: number; secretSha256: string }) {
    type Check = { id: string; target: string; label: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };
    const target = `backend:${p.name}`;
    const checks: Check[] = [];
    const add = (c: Omit<Check, "target">) => checks.push({ ...c, target });
    const container = await this.container(p.serverId);
    const inspected = container ? await this.runtime.inspect(container.id) : null;
    if (!inspected) {
      add({ id: "backend.container", label: `${p.name}: container exists on its node`, status: "fail", detail: "The backend container is not present on its assigned node.", fix: `Start or re-apply ${p.name} on its assigned node.` });
      add({ id: "backend.private", label: `${p.name}: private overlay binding`, status: "fail", detail: "The backend binding cannot be verified because its container is missing.", fix: `Start or re-apply ${p.name} on its assigned node.` });
      add({ id: "backend.network", label: `${p.name}: on its private network`, status: "fail", detail: "The backend container is not present on its assigned node.", fix: `Start or re-apply ${p.name} on its assigned node.` });
      add({ id: "backend.online-mode", label: `${p.name}: online-mode off`, status: "fail", detail: "The backend configuration cannot be verified because its files are unavailable.", fix: `Apply the network to ${p.name}.` });
      add({ id: "backend.forwarding", label: `${p.name}: forwarding configuration`, status: "fail", detail: "The backend configuration cannot be verified because its files are unavailable.", fix: `Apply the network to ${p.name}.` });
      return { checks, checkedAt: new Date().toISOString() };
    }

    const bindings = Object.values(inspected.hostPortBindings).flat();
    const expected = bindings.filter((binding) => binding.hostPort === p.expectedPort && binding.hostIp === p.expectedBindIp);
    const other = bindings.filter((binding) => binding.hostIp !== p.expectedBindIp && binding.hostIp !== "127.0.0.1" && binding.hostIp !== "::1");
    const privateOk = expected.length > 0 && other.length === 0;
    add({ id: "backend.private", label: `${p.name}: port bound only to WireGuard`, status: privateOk ? "ok" : "fail",
      detail: privateOk ? `Port ${p.expectedPort} is bound only to ${p.expectedBindIp}.` : other.length
        ? `Published port bindings include an address other than ${p.expectedBindIp}.`
        : `No published binding for port ${p.expectedPort} was found on ${p.expectedBindIp}.`,
      fix: privateOk ? undefined : `Re-apply the network so ${p.name} is published only on its WireGuard address.` });

    const networkIp = inspected.networks[p.dockerNetwork];
    add({ id: "backend.network", label: `${p.name}: on its private network`, status: networkIp ? "ok" : "fail",
      detail: networkIp ? `Attached to ${p.dockerNetwork} as ${networkIp}.` : `Not attached to ${p.dockerNetwork}.`,
      fix: networkIp ? undefined : `Re-apply the network to recreate ${p.name} on its private bridge.` });

    const dataDir = this.dataDir(p.serverId);
    const properties = existsSync(path.join(dataDir, "server.properties")) ? readFileSync(path.join(dataDir, "server.properties"), "utf8") : "";
    const offline = /^online-mode=false$/m.test(properties);
    add({ id: "backend.online-mode", label: `${p.name}: online-mode off`, status: offline ? "ok" : "fail",
      detail: offline ? "The proxy authenticates players." : "online-mode is on or server.properties is missing.",
      fix: offline ? undefined : `Apply the network, or set online-mode=false in ${p.name}'s server.properties.` });

    const velocity = readPaperVelocity(existsSync(path.join(dataDir, "config", "paper-global.yml")) ? readFileSync(path.join(dataDir, "config", "paper-global.yml"), "utf8") : null);
    const secretMatches = velocity.secret != null && createHash("sha256").update(velocity.secret.trim()).digest("hex") === p.secretSha256;
    const forwardingOk = velocity.enabled && secretMatches;
    add({ id: "backend.forwarding", label: `${p.name}: accepts the proxy's forwarding`, status: forwardingOk ? "ok" : "fail",
      detail: !velocity.enabled ? "Paper Velocity support is off or missing in config/paper-global.yml." : forwardingOk ? "Velocity forwarding is enabled and the secret matches." : "The configured forwarding secret differs from the network secret.",
      fix: forwardingOk ? undefined : `Apply the network (restarts ${p.name}).` });
    return { checks, checkedAt: new Date().toISOString() };
  }

  async removeNetwork(dockerNetwork: string) {
    if (!DOCKER_NET.test(dockerNetwork)) throw new Error("Invalid network name.");
    // Members may still be stopping; Docker refuses to remove a network with attached containers.
    for (let i = 0; ; i++) {
      try {
        await this.runtime.removeNetwork(dockerNetwork);
        return { removed: true };
      } catch (e) {
        if (i >= 60 || !/active endpoints|in use/i.test((e as Error).message)) throw e;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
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
    // "cp:/api/v1/agent/jars/…" = an uploaded jar served by the control plane this node enrolled with (signed, short-lived link).
    const fromControlPlane = url.startsWith("cp:");
    if (fromControlPlane && !this.opts.controlPlaneUrl) throw new Error("This agent doesn't know its control plane URL; re-enroll it to use uploaded jars.");
    const u = fromControlPlane ? new URL(url.slice(3), this.opts.controlPlaneUrl) : new URL(url);
    if (fromControlPlane && (u.origin !== new URL(this.opts.controlPlaneUrl!).origin || !u.pathname.startsWith("/api/v1/agent/jars/"))) throw new Error("Invalid uploaded-jar link.");
    // The control plane's own URL is trusted as enrolled (it may be http:// on a private network); anything else must be https.
    if (u.protocol !== "https:" && !fromControlPlane && !(this.opts.allowHttpDownloads && u.protocol === "http:")) throw new Error("Server jars must be downloaded over https://.");
    if (u.username || u.password) throw new Error("Download URLs can't contain credentials.");
    const dir = path.join(this.dataDir(serverId), ".arcten");
    const target = path.join(dir, `server-${hex.slice(0, 16)}.jar`);
    if (existsSync(target) && (await hashFile(target, algo)) === hex) {
      log(`Server jar already present (${algo} verified)`, "system");
      return target;
    }
    log(fromControlPlane ? "Downloading the uploaded jar from the control plane" : `Downloading ${u.origin}${u.pathname}`, "system");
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
    this.stoppingSince.delete(serverId);
    const before = await this.runtime.inspect(c.id);
    if (usesMetricsPlugin(before?.labels)) this.installMetricsPlugin(serverId, log);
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
    this.panelStopping.add(serverId);
    this.ready.set(serverId, false);
    if (!this.stoppingSince.has(serverId)) this.stoppingSince.set(serverId, Date.now());
    try {
      await this.gracefulStopInner(containerId, log);
    } finally {
      this.panelStopping.delete(serverId);
      this.stoppingSince.delete(serverId);
      this.ready.set(serverId, false);
    }
  }

  private async gracefulStopInner(containerId: string, log: Log) {
    // Stop the runtime from restarting it when the process exits cleanly.
    await this.runtime.setRestartPolicy(containerId, "no");
    // Velocity's shutdown command is "end"; Minecraft servers use "stop".
    const cmd = (await this.runtime.inspect(containerId))?.labels["arcten.minecraft.kind"] === "proxy" ? "end" : "stop";
    log(`Sending "${cmd}" to the console`, "system");
    try {
      await this.runtime.writeStdin(containerId, `${cmd}\n`);
    } catch (e) {
      log(`Couldn't write to the console (${(e as Error).message}); asking the runtime to stop it`, "system");
    }
    if (await this.runtime.waitStopped(containerId, STOP_TIMEOUT_MS)) {
      log("Server stopped cleanly", "system");
    } else {
      log(`Server didn't stop within ${STOP_TIMEOUT_MS / 1000} s; stopping the container (SIGTERM, then SIGKILL)`, "system");
      await this.runtime.stop(containerId, 20);
    }
  }

  /**
   * A shutdown Arcten didn't start (console "stop", in-game /stop, a plugin) that never finishes leaves the
   * process alive and unjoinable. Treat it like gracefulStop's timeout, then start it again: a clean exit
   * would have been restarted by the "unless-stopped" policy anyway.
   */
  private async forceStopHung(serverId: string, containerId: string) {
    if (this.forceStopping.has(serverId)) return;
    this.forceStopping.add(serverId);
    const say = (text: string) => this.opts.onConsole?.(serverId, [{ atUnixMs: Date.now(), stream: "system", text }]);
    try {
      say(`Server has been shutting down for over ${STOP_TIMEOUT_MS / 1000} s; stopping the container (SIGTERM, then SIGKILL)`);
      await this.runtime.stop(containerId, 20);
      this.stoppingSince.delete(serverId);
      this.ready.set(serverId, false);
      await this.runtime.start(containerId);
      const ins = await this.runtime.inspect(containerId);
      if (ins) this.startedAt.set(serverId, ins.state.startedAt);
      say("Server process started again after the hung shutdown");
      this.ensureFollowing(serverId, containerId);
    } catch (e) {
      say(`Couldn't recover the hung shutdown: ${(e as Error).message}`);
    } finally {
      this.forceStopping.delete(serverId);
    }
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
    this.tickQueryAt.delete(serverId);
    this.tickMetrics.delete(serverId);
    if (deleteData) {
      await clearMinecraftDataQuota(serverId);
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
      if (READY.test(l.text)) {
        this.ready.set(serverId, true);
        this.stoppingSince.delete(serverId);
      } else if (STOPPING.test(stripConsoleFormatting(l.text)) && !this.stoppingSince.has(serverId)) {
        this.ready.set(serverId, false);
        this.stoppingSince.set(serverId, Date.now());
      }
      const ring = this.recent.get(serverId) ?? [];
      ring.push(line);
      if (ring.length > 200) ring.shift();
      this.recent.set(serverId, ring);
      const plainText = stripConsoleFormatting(l.text);
      for (const w of this.waiters) if (w.serverId === serverId && w.re.test(plainText)) { this.waiters.delete(w); w.resolve(); }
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

  private async sampleMinecraftDataUsage(serverId: string) {
    const now = Date.now();
    const cached = this.minecraftDataUsage.get(serverId);
    if (now - (this.minecraftDataUsageQueryAt.get(serverId) ?? 0) < 60_000) return cached && now - cached.sampledAtUnixMs < 15 * 60_000 ? cached : undefined;
    this.minecraftDataUsageQueryAt.set(serverId, now);
    try {
      const sample = await minecraftDataQuotaUsage(serverId);
      if (!sample.initialized || sample.usedBytes == null || sample.inodeCount == null) return undefined;
      const result = { usedBytes: sample.usedBytes, inodeCount: sample.inodeCount, sampledAtUnixMs: now };
      this.minecraftDataUsage.set(serverId, result);
      return result;
    } catch {
      // Retain a recent sample through a transient helper error; never make it look current indefinitely.
      return cached && now - cached.sampledAtUnixMs < 15 * 60_000 ? cached : undefined;
    }
  }

  /**
   * Paper/Purpur: install ArctenMetrics, which writes tick health to .arcten/metrics.json through
   * Paper's API, so TPS and MSPT never need console commands. Re-installed on every start, so an
   * update ships with the agent and a deleted copy comes back.
   */
  private installMetricsPlugin(serverId: string, log: Log) {
    try {
      const data = this.dataDir(serverId);
      const plugins = path.join(data, "plugins");
      mkdirSync(plugins, { recursive: true });
      const jar = path.join(plugins, METRICS_PLUGIN_FILE);
      const current = existsSync(jar) && !lstatSync(jar).isSymbolicLink() ? createHash("sha256").update(readFileSync(jar)).digest("hex") : null;
      if (current !== METRICS_PLUGIN_SHA256) {
        if (existsSync(jar)) rmSync(jar, { force: true });
        writeFileSync(jar, Buffer.from(METRICS_PLUGIN_JAR_BASE64, "base64"));
        log(`Installed ${METRICS_PLUGIN_FILE} (reports TPS and MSPT to Arcten without console commands)`, "system");
      }
      rmSync(path.join(data, ".arcten", "metrics.json"), { force: true }); // never report the previous run's numbers
    } catch (error) {
      log(`Couldn't install ${METRICS_PLUGIN_FILE}: ${(error as Error).message}. TPS and MSPT won't be reported for this run.`, "stderr");
    }
  }

  /** Tick health written by ArctenMetrics; undefined when the file is missing or older than 30 s. */
  private readPluginMetrics(serverId: string) {
    const cached = this.tickMetrics.get(serverId);
    try {
      const file = path.join(this.dataDir(serverId), ".arcten", "metrics.json");
      if (!existsSync(file) || statSync(file).size > 4096) return undefined;
      const j = JSON.parse(readFileSync(file, "utf8")) as { v?: number; at?: number; tps?: number[]; mspt?: { mean?: number; min?: number; median?: number; p95?: number; max?: number } };
      const at = Number(j.at);
      if (j.v !== 1 || !Number.isFinite(at) || Date.now() - at > 30_000) return undefined;
      if (cached && cached.sampledAt === at) return cached;
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e6 ? v : -1);
      const result = {
        tps1m: n(j.tps?.[0]), tps5m: n(j.tps?.[1]), tps15m: n(j.tps?.[2]),
        msptMean: n(j.mspt?.mean), msptMin: n(j.mspt?.min), msptMedian: n(j.mspt?.median), msptP95: n(j.mspt?.p95), msptMax: n(j.mspt?.max),
        sampledAt: at,
      };
      this.tickMetrics.set(serverId, result);
      return result;
    } catch {
      return undefined;
    }
  }

  private async sampleSparkTicks(serverId: string, containerId: string, legacyFallback: boolean) {
    const now = Date.now();
    const cached = this.tickMetrics.get(serverId);
    const fresh = cached && now - cached.sampledAt <= 90_000 ? cached : undefined;
    if (this.tickMetricsUnsupported.has(serverId)) return fresh;
    if (now - (this.tickQueryAt.get(serverId) ?? 0) < 60_000) return fresh;
    this.tickQueryAt.set(serverId, now);
    // Spark is Paper/Purpur's richer tick reporter. Its command prints the TPS
    // header and values on separate lines on current versions, so watch for both.
    // Register waiters before writing so a fast server response cannot race them.
    const tpsHeaderResponse = this.waitForLine(serverId, /TPS from last/i, 4_000);
    const tpsValuesResponse = this.waitForLine(serverId, /\*?\d+(?:\.\d+)?(?:\s*,\s*\*?\d+(?:\.\d+)?){2,}/, 4_000);
    const tickDurationHeaderResponse = this.waitForLine(serverId, /Tick durations.*95%ile/i, 4_000);
    const tickDurationValuesResponse = this.waitForLine(serverId, /\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/, 4_000);
    const msptResponse = this.waitForLine(serverId, /(?:Average|Mean):\s*[\d.]+\s*ms/i, 4_000);
    try {
      await this.runtime.writeStdin(containerId, "spark tps\nmspt\n");
    } catch {
      return fresh;
    }
    const [gotTpsHeader, gotTpsValues, gotDurationHeader, gotDurationValues, gotMspt] = await Promise.all([
      tpsHeaderResponse, tpsValuesResponse, tickDurationHeaderResponse, tickDurationValuesResponse, msptResponse,
    ]);
    const recent = this.recent.get(serverId) ?? [];
    const tpsHeadingIndex = gotTpsHeader ? [...recent].reverse().findIndex((entry) => /TPS from last/i.test(stripConsoleFormatting(entry.text))) : -1;
    const tpsLine = tpsHeadingIndex >= 0
      ? recent.slice(Math.max(0, recent.length - 1 - tpsHeadingIndex), Math.min(recent.length, recent.length + 1 - tpsHeadingIndex))
        .map((entry) => entry.text).join(" ")
      : undefined;
    const msptLine = gotMspt ? [...recent].reverse().find((entry) => /(?:Average|Mean):\s*[\d.]+\s*ms/i.test(stripConsoleFormatting(entry.text)))?.text : undefined;
    const sparkTps = tpsLine && (gotTpsHeader || gotTpsValues) ? parsePaperTps(tpsLine) : null;
    let tps1m = sparkTps?.get("1m") ?? null;
    const durationHeaderIndex = gotDurationHeader ? [...recent].reverse().findIndex((entry) => /Tick durations.*95%ile/i.test(stripConsoleFormatting(entry.text))) : -1;
    const durationLine = durationHeaderIndex >= 0 && gotDurationValues
      ? recent.slice(Math.max(0, recent.length - 1 - durationHeaderIndex), Math.min(recent.length, recent.length + 1 - durationHeaderIndex))
        .map((entry) => entry.text).join(" ")
      : undefined;
    const msptP95 = durationLine ? parseSparkMsptP95(durationLine) : null;
    const msptMedian = durationLine ? parseSparkMsptMedian(durationLine) : null;
    const msptMin = durationLine ? parseSparkMsptMin(durationLine) : null;
    const msptMax = durationLine ? parseSparkMsptMax(durationLine) : null;
    const msptMean = msptLine ? parsePaperMsptMean(msptLine) : null;
    // Older Paper/Purpur builds may not bundle Spark. Keep their native command
    // as a compatibility fallback, while preferring Spark wherever available.
    if (legacyFallback && tps1m == null) {
      const fallbackHeader = this.waitForLine(serverId, /TPS from last/i, 4_000);
      const fallbackValues = this.waitForLine(serverId, /\*?\d+(?:\.\d+)?(?:\s*,\s*\*?\d+(?:\.\d+)?){2,}/, 4_000);
      try {
        await this.runtime.writeStdin(containerId, "tps\n");
        const [gotHeader, gotValues] = await Promise.all([fallbackHeader, fallbackValues]);
        const lines = this.recent.get(serverId) ?? [];
        const headerIndex = gotHeader ? [...lines].reverse().findIndex((entry) => /TPS from last/i.test(stripConsoleFormatting(entry.text))) : -1;
        if (headerIndex >= 0 && gotValues) {
          const header = lines.length - 1 - headerIndex;
          tps1m = parsePaperTps(lines.slice(header, header + 2).map((entry) => entry.text).join(" "))?.get("1m") ?? null;
        }
      } catch {
        // Keep the last fresh sample if the legacy command cannot be written.
      }
    }
    const sparkReported = sparkTps != null || msptMin != null || msptMedian != null || msptP95 != null || msptMax != null;
    if (!legacyFallback && !sparkReported && !gotTpsHeader && !gotDurationHeader && !gotDurationValues) this.tickMetricsUnsupported.add(serverId);
    if (tps1m == null && sparkTps?.get("5m") == null && sparkTps?.get("15m") == null && msptMean == null && msptMin == null && msptMedian == null && msptP95 == null && msptMax == null) return fresh;
    const result = {
      tps1m: tps1m ?? fresh?.tps1m ?? -1,
      tps5m: sparkTps?.get("5m") ?? fresh?.tps5m ?? -1,
      tps15m: sparkTps?.get("15m") ?? fresh?.tps15m ?? -1,
      msptMean: msptMean ?? fresh?.msptMean ?? -1,
      msptMin: msptMin ?? fresh?.msptMin ?? -1,
      msptMedian: msptMedian ?? fresh?.msptMedian ?? -1,
      msptP95: msptP95 ?? fresh?.msptP95 ?? -1,
      msptMax: msptMax ?? fresh?.msptMax ?? -1,
      sampledAt: now,
    };
    this.tickMetrics.set(serverId, result);
    return result;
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
        if (prevStart && prevStart !== ins.state.startedAt) {
          this.ready.set(serverId, false); // restarted (crash or runtime restart)
          this.stoppingSince.delete(serverId);
          this.tickQueryAt.delete(serverId);
          this.tickMetricsUnsupported.delete(serverId);
          this.tickMetrics.delete(serverId);
        }
        this.startedAt.set(serverId, ins.state.startedAt);
        if (!this.ready.has(serverId)) {
          // Agent restarted while the server was running: learn readiness from recent output.
          this.ready.set(serverId, false);
          void this.runtime.logs(c.id, 3000).then((ls) => { if (ls.some((l) => READY.test(l.text))) this.ready.set(serverId, true); }).catch(() => {});
        }
        this.ensureFollowing(serverId, c.id);
        const since = this.stoppingSince.get(serverId);
        if (since && !this.panelStopping.has(serverId) && Date.now() - since > STOP_TIMEOUT_MS) void this.forceStopHung(serverId, c.id);
      } else if (!running && !this.panelStopping.has(serverId)) {
        this.stoppingSince.delete(serverId);
      }
      let ping: Awaited<ReturnType<typeof slp>> = null;
      let usage: Awaited<ReturnType<Runtime["stats"]>> = null;
      if (running) {
        // Standalone servers and proxies: their published port. Network backends: their private IP.
        const port = ins?.hostPorts[`${CONTAINER_PORT}/tcp`] ?? 0;
        const privateIp = port ? null : Object.values(ins?.networks ?? {}).find(Boolean) ?? null;
        const target = port ? slp("127.0.0.1", port, 1500) : privateIp ? slp(privateIp, CONTAINER_PORT, 1500) : Promise.resolve(null);
        [ping, usage] = await Promise.all([this.ready.get(serverId) ? target : Promise.resolve(null), this.runtime.stats(c.id)]);
      }
      let networkTelemetryAvailable = false;
      let networkRxBytesPerSecond = -1;
      let networkTxBytesPerSecond = -1;
      const networkRx = usage?.netRxBytes;
      const networkTx = usage?.netTxBytes;
      if (running && networkRx != null && networkTx != null && Number.isSafeInteger(networkRx) && networkRx >= 0
          && Number.isSafeInteger(networkTx) && networkTx >= 0) {
        const now = Date.now();
        const previous = this.networkCounters.get(serverId);
        this.networkCounters.set(serverId, { containerId: c.id, rx: networkRx, tx: networkTx, at: now });
        const elapsedSeconds = previous && previous.containerId === c.id ? (now - previous.at) / 1000 : 0;
        if (previous && previous.containerId === c.id && elapsedSeconds >= 1 && elapsedSeconds <= 600
            && networkRx >= previous.rx && networkTx >= previous.tx) {
          networkRxBytesPerSecond = (networkRx - previous.rx) / elapsedSeconds;
          networkTxBytesPerSecond = (networkTx - previous.tx) / elapsedSeconds;
          networkTelemetryAvailable = Number.isFinite(networkRxBytesPerSecond) && networkRxBytesPerSecond <= 1e12
            && Number.isFinite(networkTxBytesPerSecond) && networkTxBytesPerSecond <= 1e12;
        }
      } else if (!running) {
        this.networkCounters.delete(serverId);
      }
      const software = ins?.labels["arcten.minecraft.software"];
      const dataUsage = ID.test(serverId) ? await this.sampleMinecraftDataUsage(serverId) : undefined;
      const isJavaServerWithTickSource = ins?.labels["arcten.minecraft.kind"] === "server" && ins.labels["arcten.minecraft.edition"] !== "bedrock"
        && (software === "paper" || software === "purpur" || software === "fabric" || software === "forge" || software === "neoforge" || software === "custom");
      // Paper/Purpur report through the ArctenMetrics plugin (quiet). Other loaders still need Spark's console command.
      const tick = !(running && this.ready.get(serverId) && isJavaServerWithTickSource && ins)
        ? this.tickMetrics.get(serverId)
        : usesMetricsPlugin(ins.labels)
          ? this.readPluginMetrics(serverId)
          : await this.sampleSparkTicks(serverId, c.id, false);
      return {
        serverId,
        containerState: c.state,
        ready: running && !!this.ready.get(serverId),
        stopping: running && this.stoppingSince.has(serverId),
        playersOnline: ping?.online ?? -1,
        playersMax: ping?.max ?? -1,
        version: ping?.version ?? "",
        cpuPercent: usage?.cpuPercent ?? 0,
        memoryUsedBytes: usage?.memoryUsedBytes ?? 0,
        exitCode: ins?.state.exitCode ?? 0,
        restartCount: ins?.state.restartCount ?? 0,
        tpsOneMinute: tick?.tps1m ?? -1,
        tpsFiveMinutes: tick?.tps5m ?? -1,
        tpsFifteenMinutes: tick?.tps15m ?? -1,
        msptMean: tick?.msptMean ?? -1,
        msptMin: tick?.msptMin ?? -1,
        msptMinAvailable: !!tick && tick.msptMin >= 0,
        msptMedian: tick?.msptMedian ?? -1,
        msptMedianAvailable: !!tick && tick.msptMedian >= 0,
        msptP95: tick?.msptP95 ?? -1,
        msptP95Available: !!tick && tick.msptP95 >= 0,
        msptMax: tick?.msptMax ?? -1,
        msptMaxAvailable: !!tick && tick.msptMax >= 0,
        tickMetricsAvailable: !!tick && (tick.tps1m >= 0 || tick.tps5m >= 0 || tick.tps15m >= 0 || tick.msptMean >= 0 || tick.msptMin >= 0 || tick.msptMedian >= 0 || tick.msptP95 >= 0 || tick.msptMax >= 0),
        tickMetricsSampledAtUnixMs: tick?.sampledAt ?? 0,
        dataUsedBytes: dataUsage?.usedBytes ?? -1,
        dataInodeCount: dataUsage?.inodeCount ?? -1,
        dataUsageSampledAtUnixMs: dataUsage?.sampledAtUnixMs ?? 0,
        dataUsageAvailable: !!dataUsage,
        networkTelemetryAvailable,
        networkRxBytesPerSecond,
        networkTxBytesPerSecond,
      };
    })).then((r) => r.filter((s) => ID.test(s.serverId)));
  }

  // ── Files ───────────────────────────────────────────────────────────────────

  /** Resolves a user path inside the server directory. Refuses traversal, symlinks and the .arcten folder. */
  resolve(serverId: string, rel: string, opts: { mustExist?: boolean; allowRoot?: boolean } = {}): string {
    const root = this.dataDir(serverId);
    if (!existsSync(root)) throw new Error("This server has no files on the node yet.");
    const clean = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (clean.length > 500) throw new Error("Path too long.");
    const parts = clean === "" ? [] : clean.split("/");
    if (parts.some((p) => p === ".." || p === "." || p === "" || /[\x00-\x1f]/.test(p))) throw new Error("Invalid path.");
    if (parts[0] === ".arcten") throw new Error("That folder is managed by Arcten.");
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
      if (dir === this.dataDir(serverId) && name === ".arcten") continue;
      const st = lstatSync(path.join(dir, name));
      if (st.isSymbolicLink()) continue;
      entries.push({ name, type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? 0 : st.size, modifiedUnixMs: st.mtimeMs });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { path: rel.replace(/^\/+|\/+$/g, ""), entries: entries.slice(0, 2000) };
  }

  /** `maxBytes` refuses a bigger file. With `head`, only that much of the file's start is read. */
  readFile(serverId: string, rel: string, asBase64: boolean, opts: { maxBytes?: number; head?: number } = {}) {
    const f = this.resolve(serverId, rel, { mustExist: true });
    const st = statSync(f);
    if (!st.isFile()) throw new Error("Not a file.");
    const most = asBase64 ? MAX_FILE_WRITE : MAX_FILE_READ;
    const wanted = opts.head === undefined ? st.size : Math.min(st.size, opts.head);
    // Only what is sent has to fit in one message. The file itself may be bigger when just its start is asked for.
    const limit = opts.maxBytes ?? (opts.head === undefined ? most : Infinity);
    if (st.size > limit || wanted > most) throw new Error(`File is larger than ${Math.max(1, Math.round(Math.min(limit, most) / 1024 / 1024))} MiB.`);
    const buf = opts.head === undefined ? readFileSync(f) : readStart(f, wanted);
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
    const tmp = `${f}.arcten-tmp`;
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

  async backup(serverId: string, backupId: string, remote: { key: string; uploadUrl?: string } | undefined, log: Log) {
    const data = this.dataDir(serverId);
    if (!existsSync(data)) throw new Error("This server has no files on the node yet.");
    const file = this.backupFile(serverId, backupId);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const c = await this.container(serverId);
    // Proxies have no world to save: copy their files as they are.
    const inspect = c ? await this.runtime.inspect(c.id) : null;
    const isProxy = inspect?.labels["arcten.minecraft.kind"] === "proxy";
    const isBedrock = inspect?.labels["arcten.minecraft.edition"] === "bedrock";
    const live = c?.state === "running" && !isProxy;
    let stoppedForBackup = false;
    try {
      if (live) {
        if (isBedrock) {
          // Bedrock has no equivalent to Java's save-off/save-all flush sequence.
          // Stop it cleanly to get a consistent world snapshot, then restore its
          // prior running state after the archive has been made.
          log("Stopping the Bedrock server cleanly for a consistent backup", "system");
          stoppedForBackup = true;
          await this.gracefulStop(serverId, c!.id, log);
        } else {
          // Flush the Java world to disk and pause autosave while files are copied.
          log("Pausing autosave and saving the world", "system");
          await this.runtime.writeStdin(c!.id, "save-off\n");
          const saved = this.waitForLine(serverId, SAVED, 60_000);
          await this.runtime.writeStdin(c!.id, "save-all flush\n");
          if (!(await saved)) throw new Error("The server didn't confirm the save within 60 s; backup not taken.");
        }
      }
      log("Archiving server files", "system");
      await run("tar", ["-czf", `${file}.part`, "--exclude=./.arcten", "--exclude=./session.lock", "-C", data, "."], (t) => log(t, "stdout"), { timeoutMs: 1_800_000 });
      renameSync(`${file}.part`, file);
    } catch (e) {
      rmSync(`${file}.part`, { force: true });
      throw e;
    } finally {
      if (stoppedForBackup) {
        const afterBackup = await this.container(serverId);
        if (afterBackup && ["running", "restarting"].includes(afterBackup.state)) {
          await this.runtime.setRestartPolicy(afterBackup.id, "unless-stopped");
        } else {
          await this.start(serverId, log);
        }
      }
      else if (live) await this.runtime.writeStdin(c!.id, "save-on\n").catch(() => log("Couldn't re-enable autosave; run save-on in the console", "stderr"));
    }
    const sha256 = await hashFile(file, "sha256");
    const size = statSync(file).size;
    if (remote) {
      if (!remote.uploadUrl || !remote.key) throw new Error("Off-node backup upload instructions are incomplete.");
      log("Uploading the verified archive to off-node storage", "system");
      await putRemoteBackup(remote.uploadUrl, file, size);
    }
    log(`Backup complete: ${(size / 1024 / 1024).toFixed(1)} MiB, sha256 ${sha256.slice(0, 16)}…`, "system");
    return { sizeBytes: size, sha256, live, ...(remote ? { storageKey: remote.key } : {}) };
  }

  async restore(serverId: string, backupId: string, sha256: string, remote: { key: string; downloadUrl?: string } | undefined, log: Log) {
    const file = this.backupFile(serverId, backupId);
    if (!existsSync(file)) {
      if (!remote?.downloadUrl || !remote.key) throw new Error("That backup file is missing on the node and no off-node copy is available.");
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      log("Downloading the off-node backup archive", "system");
      await getRemoteBackup(remote.downloadUrl, `${file}.part`);
      if ((await hashFile(`${file}.part`, "sha256")) !== sha256) {
        rmSync(`${file}.part`, { force: true });
        throw new Error("Off-node backup checksum doesn't match; refusing to restore a damaged archive.");
      }
      renameSync(`${file}.part`, file);
    }
    log("Verifying backup checksum", "system");
    if ((await hashFile(file, "sha256")) !== sha256) throw new Error("Backup checksum doesn't match; refusing to restore a damaged archive.");
    const data = this.dataDir(serverId);
    const old = `${data}.before-restore`;
    if (existsSync(old)) {
      throw new Error(`A previous restore recovery directory already exists at ${old}; preserve it and resolve that interrupted restore before retrying.`);
    }
    const c = await this.container(serverId);
    const wasRunning = c?.state === "running";
    if (wasRunning) await this.gracefulStop(serverId, c!.id, log);
    renameSync(data, old);
    try {
      mkdirSync(data, { recursive: true, mode: 0o750 });
      log("Extracting backup", "system");
      await run("tar", ["-xzf", file, "-C", data, "--no-same-owner"], (t) => log(t, "stdout"), { timeoutMs: 1_800_000 });
      // The verified jar and EULA acceptance aren't part of backups; carry them over.
      renameSync(path.join(old, ".arcten"), path.join(data, ".arcten"));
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

  async deleteBackup(serverId: string, backupId: string, remote: { key: string; deleteUrl?: string } | undefined) {
    if (remote) {
      if (!remote.deleteUrl || !remote.key) throw new Error("Off-node backup delete instructions are incomplete.");
      await deleteRemoteBackup(remote.deleteUrl);
    }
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

function parsePaperTps(text: string): Map<string, number> | null {
  const clean = stripConsoleFormatting(text);
  const match = /TPS from last\s+([^:]+):\s*([^|]+)/i.exec(clean);
  if (!match) return null;
  const periods = match[1]!.match(/\b\d+\s*[smh]\b/gi)?.map((period) => period.replace(/\s+/g, "").toLowerCase()) ?? [];
  const values = match[2]!.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const parsed = new Map<string, number>();
  for (const period of ["1m", "5m", "15m"]) {
    const value = values[periods.indexOf(period)];
    if (value != null && Number.isFinite(value) && value >= 0 && value <= 1000) parsed.set(period, value);
  }
  return parsed.size ? parsed : null;
}

function parsePaperMsptMean(text: string): number | null {
  const clean = stripConsoleFormatting(text);
  const value = /\b(?:Average|Mean):\s*(\d+(?:\.\d+)?)\s*ms\b/i.exec(clean)?.[1];
  const number = value == null ? NaN : Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 360000 ? number : null;
}

function parseSparkMsptP95(text: string): number | null {
  const value = parseSparkTickDurations(text)?.[2];
  return value == null ? null : value;
}

function parseSparkMsptMin(text: string): number | null {
  const value = parseSparkTickDurations(text)?.[0];
  return value == null ? null : value;
}

function parseSparkMsptMax(text: string): number | null {
  const value = parseSparkTickDurations(text)?.[3];
  return value == null ? null : value;
}

function parseSparkMsptMedian(text: string): number | null {
  const value = parseSparkTickDurations(text)?.[1];
  return value == null ? null : value;
}

function parseSparkTickDurations(text: string): number[] | null {
  const clean = stripConsoleFormatting(text);
  const header = /Tick durations\s*\(min\/med\/95%ile\/max ms\)\s*from last\s+([^:]+):/i.exec(clean);
  const values = header ? clean.slice(header.index + header[0].length).match(/[\d.]+(?:\s*\/\s*[\d.]+){3}/g) : null;
  if (!header || !values) return null;
  const periods = header[1]!.match(/\b\d+\s*[smh]\b/gi)?.map((period) => period.replace(/\s+/g, "").toLowerCase()) ?? [];
  const oneMinute = values[periods.indexOf("1m")];
  if (!oneMinute) return null;
  const durations = oneMinute.split("/").map((value) => Number(value.trim()));
  return durations.length === 4 && durations.every((value) => Number.isFinite(value) && value >= 0 && value <= 360000)
    ? durations
    : null;
}

function stripConsoleFormatting(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "").replace(/§[0-9A-FK-OR]/gi, "");
}

async function hashFile(file: string, algo: string): Promise<string> {
  const h = createHash(algo);
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

function requirePresignedHttps(raw: string) {
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username || u.password || !u.searchParams.has("X-Amz-Signature")) throw new Error("Invalid off-node backup URL.");
  return u;
}

async function putRemoteBackup(url: string, file: string, size: number) {
  const u = requirePresignedHttps(url);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(u, { method: "PUT", headers: { "content-length": size, "content-type": "application/gzip" }, timeout: 1_800_000 }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Off-node backup upload returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node backup upload timed out.")));
    req.on("error", reject);
    void pipeline(createReadStream(file), req).catch(reject);
  });
}

async function getRemoteBackup(url: string, file: string) {
  const u = requirePresignedHttps(url);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(u, { method: "GET", timeout: 1_800_000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Off-node backup download returned HTTP ${res.statusCode ?? "unknown"}.`)); return; }
      void pipeline(res, createWriteStream(file, { mode: 0o600 })).then(resolve, reject);
    });
    req.on("timeout", () => req.destroy(new Error("Off-node backup download timed out.")));
    req.on("error", reject);
    req.end();
  });
}

async function deleteRemoteBackup(url: string) {
  const u = requirePresignedHttps(url);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(u, { method: "DELETE", timeout: 30_000 }, (res) => {
      res.resume();
      if (res.statusCode && (res.statusCode >= 200 && res.statusCode < 300 || res.statusCode === 404)) resolve();
      else reject(new Error(`Off-node backup delete returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node backup delete timed out.")));
    req.on("error", reject);
    req.end();
  });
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
