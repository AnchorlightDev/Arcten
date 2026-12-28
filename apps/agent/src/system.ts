/** Host facts and metrics from the OS (Linux /proc, with portable fallbacks). */
import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import { systemDisk } from "./disk-usage.js";

export interface Facts {
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  memoryTotalBytes: number;
  diskTotalBytes: number;
  diskPath: string;
  systemDiskTotalBytes: number;
  dockerVersion: string;
  internalIps: string[];
  runtimeError: string;
}

export interface Metrics {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryAvailableBytes: number;
  diskFreeBytes: number;
  systemDiskFreeBytes: number;
  load1: number;
  uptimeSeconds: number;
  netRxBytes: number;
  netTxBytes: number;
  tcpEstablishedConnections: number;
  tcpSynReceivedConnections: number;
  connectionTelemetryAvailable: boolean;
}

function osName(): string {
  try {
    const rel = readFileSync("/etc/os-release", "utf8");
    return rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? `${os.type()} ${os.release()}`;
  } catch {
    return `${os.type()} ${os.release()}`;
  }
}

export function internalIps(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => !!i && !i.internal && i.family === "IPv4")
    .map((i) => i.address);
}

export function disk(path: string) {
  const s = statfsSync(path);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

export function facts(diskPath: string, dockerVersion: string, runtimeError: string): Facts {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    os: osName(),
    kernel: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model.trim() ?? "unknown",
    cpuCores: cpus.length,
    memoryTotalBytes: os.totalmem(),
    diskTotalBytes: disk(diskPath).total,
    diskPath,
    systemDiskTotalBytes: systemDisk(diskPath).total,
    dockerVersion,
    internalIps: internalIps(),
    runtimeError,
  };
}

function memAvailable(): number {
  try {
    const m = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB/m);
    if (m) return Number(m[1]) * 1024;
  } catch {
    /* not Linux */
  }
  return os.freemem();
}

function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle + t.irq * 0;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function netCounters(): { rx: number; tx: number } {
  try {
    let rx = 0, tx = 0;
    for (const line of readFileSync("/proc/net/dev", "utf8").split("\n").slice(2)) {
      const [iface, rest] = line.split(":");
      if (!rest || !iface) continue;
      const name = iface.trim();
      // Physical/virtual uplinks only: skip loopback and per-container veth/bridge noise.
      if (name === "lo" || name.startsWith("veth") || name.startsWith("docker") || name.startsWith("br-")) continue;
      const f = rest.trim().split(/\s+/).map(Number);
      rx += f[0] ?? 0;
      tx += f[8] ?? 0;
    }
    return { rx, tx };
  } catch {
    return { rx: 0, tx: 0 };
  }
}

/** Counts host TCP states from procfs. This is a host-wide signal, not per-service attribution. */
function tcpConnectionCounters(): { established: number; synReceived: number; available: boolean } {
  let established = 0;
  let synReceived = 0;
  let readable = 0;
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      for (const line of readFileSync(file, "utf8").split("\n").slice(1)) {
        const fields = line.trim().split(/\s+/);
        const state = fields[3];
        if (state === "01") established++;
        else if (state === "03") synReceived++;
      }
      readable++;
    } catch {
      // IPv6 may be disabled; keep useful IPv4 telemetry when available.
    }
  }
  return { established, synReceived, available: readable === 2 };
}

/** Samples CPU between calls; the first call reports load since boot. */
export function metricsSampler() {
  let prev = cpuTimes();
  return (diskPath: string): Metrics => {
    const cur = cpuTimes();
    const dTotal = cur.total - prev.total;
    const dIdle = cur.idle - prev.idle;
    prev = cur;
    const cpuPercent = dTotal > 0 ? Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100)) : 0;
    const total = os.totalmem();
    const avail = memAvailable();
    const net = netCounters();
    const tcp = tcpConnectionCounters();
    return {
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memoryUsedBytes: total - avail,
      memoryAvailableBytes: avail,
      diskFreeBytes: disk(diskPath).free,
      systemDiskFreeBytes: systemDisk(diskPath).free,
      load1: os.loadavg()[0] ?? 0,
      uptimeSeconds: os.uptime(),
      netRxBytes: net.rx,
      netTxBytes: net.tx,
      tcpEstablishedConnections: tcp.established,
      tcpSynReceivedConnections: tcp.synReceived,
      connectionTelemetryAvailable: tcp.available,
    };
  };
}
