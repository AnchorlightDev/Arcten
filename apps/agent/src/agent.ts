/**
 * The agent's connection loop: dial the gateway over mutual TLS (or WebSocket
 * tunnel for nodes behind restrictive firewalls), say hello, heartbeat, run
 * operations, rotate the certificate, and reconnect with backoff. Running
 * workloads never depend on this connection.
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { createSign } from "node:crypto";
import WebSocket from "ws";
import { persistentVolumeQuotaFacts } from "./volume-quota.js";
import { dockerRuntime, type Runtime } from "./docker.js";
import { buildxFacts, Workloads, writableLayerQuotaSupport } from "./workloads.js";
import { Minecraft, type ConsoleLine } from "./minecraft.js";
import { Executor } from "./operations.js";
import { newKeyAndCsr, shouldRotate, State, certValidity } from "./state.js";
import { facts, metricsSampler } from "./system.js";
import { RESTART_EXIT_CODE, Updater } from "./updates.js";
import { generateHostKey, SftpGateway } from "./sftp.js";
import { Databases } from "./database.js";
import { dockerRootDir, workloadDisk, WorkloadDiskUsage } from "./disk-usage.js";
import { WireGuard } from "./wireguard.js";
import { HostFirewall } from "./host-firewall.js";
import forge from "node-forge";

export const AGENT_VERSION = "1.4.0";

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface AgentOptions {
  state: State;
  protoPath: string;
  /** The disk to report, when the operator chose one. */
  diskPath: string | undefined;
  runtime?: Runtime;
  log?: Log;
  /** For tests: stop after this signal fires. */
  signal?: AbortSignal;
  /** Called when the agent must restart into another version (default: exit for the launcher). */
  restart?: (code: number) => void;
}

export class ReenrollRequired extends Error {}

interface StreamLike {
  write(msg: unknown): void;
  on(event: string, handler: (...args: any[]) => void): void;
  cancel(): void;
  end(): void;
}

class TunnelStream implements StreamLike {
  private handlers = new Map<string, ((...args: any[]) => void)[]>();
  reenroll = false;
  closeCode = 0;
  closeReason = "";
  constructor(private ws: WebSocket) {
    // A connection can die without either end being told. Ask for an answer every 20 seconds and
    // give up after one goes missing, so that the agent reconnects. gRPC does the same by itself.
    let answered = true;
    ws.on("pong", () => { answered = true; });
    const keepalive = setInterval(() => {
      if (!answered) return ws.terminate();
      answered = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 20_000);
    ws.on("close", () => clearInterval(keepalive));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(typeof raw === "string" ? raw : (raw as Buffer).toString());
        for (const h of this.handlers.get("data") ?? []) h(msg);
      } catch { /* malformed */ }
    });
    ws.on("close", (code, reason) => {
      if (code === 4005) this.reenroll = true;
      this.closeCode = code;
      this.closeReason = reason?.toString() || "";
      for (const h of this.handlers.get("end") ?? []) h();
    });
    ws.on("error", (err) => {
      for (const h of this.handlers.get("error") ?? []) h(err);
    });
  }
  write(msg: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
  on(event: string, handler: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  cancel() { try { this.ws.close(); } catch { /* already closed */ } }
  end() { try { this.ws.close(); } catch { /* already closed */ } }
}

function connectTunnel(controlPlaneUrl: string, creds: { key: string; cert: string; ca: string }): Promise<TunnelStream> {
  return new Promise((resolve, reject) => {
    const base = controlPlaneUrl.replace(/\/$/, "");
    const wsUrl = base.replace(/^http/, "ws") + "/api/v1/agent/tunnel";
    const ws = new WebSocket(wsUrl);

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("Tunnel connection timeout"));
    }, 15_000);

    ws.on("open", () => {
      clearTimeout(timeout);
      // Build the auth handshake: sign a challenge with the agent's private key.
      const cert = forge.pki.certificateFromPem(creds.cert);
      const serial = cert.serialNumber.toLowerCase().replace(/^0+/, "");
      const timestamp = Math.floor(Date.now() / 1000);
      const payload = `arcten-tunnel:${serial}:${timestamp}`;
      const signer = createSign("RSA-SHA256");
      signer.update(payload);
      const signature = signer.sign(creds.key, "base64");
      ws.send(JSON.stringify({ type: "auth", certPem: creds.cert, timestamp, signature }));
      resolve(new TunnelStream(ws));
    });
    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

export async function runAgent(o: AgentOptions): Promise<void> {
  const log: Log = o.log ?? ((msg, extra) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra })));
  const runtime = o.runtime ?? dockerRuntime();
  const identity = o.state.identity();
  if (!identity || !o.state.credentials()) throw new Error("This node isn't enrolled. Run: arcten-agent enroll --url <panel> --token <token>");

  const def = protoLoader.loadSync(o.protoPath, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  const pkg = grpc.loadPackageDefinition(def) as unknown as { arcten: { agent: { v1: { AgentGateway: grpc.ServiceClientConstructor } } } };

  let pendingRenew: { keyPem: string; resolve: (serial: string) => void; reject: (e: Error) => void } | null = null;
  let stream: StreamLike | null = null;
  // The connection the control plane has accepted. An operation can outlast the connection it arrived on.
  let live: StreamLike | null = null;
  let reportedFacts: Record<string, unknown> | null = null;
  let forceReconnect = false;

  const rotate = (): Promise<string> =>
    new Promise((resolve, reject) => {
      if (!stream) return reject(new Error("Not connected"));
      if (pendingRenew) return reject(new Error("A rotation is already in progress"));
      const { keyPem, csrPem } = newKeyAndCsr(identity.nodeName);
      pendingRenew = { keyPem, resolve, reject };
      stream.write({ renewRequest: { csrPem } });
      setTimeout(() => {
        if (pendingRenew?.keyPem === keyPem) {
          pendingRenew = null;
          reject(new Error("Certificate renewal timed out"));
        }
      }, 30_000);
    });

  const restart = o.restart ?? ((code: number) => process.exit(code));
  const updater = new Updater(o.state.dir, AGENT_VERSION);
  // A freshly installed version must reach the control plane in time, or it puts the old one back.
  const pending = updater.pendingForMe();
  let confirmTimer: NodeJS.Timeout | undefined;
  if (pending) {
    const left = Math.max(5_000, Date.parse(pending.stagedAt) + pending.confirmWithinSeconds * 1000 - Date.now());
    log("new version waiting to confirm", { version: AGENT_VERSION, from: pending.from, seconds: Math.round(left / 1000) });
    confirmTimer = setTimeout(() => {
      const rec = updater.rollback(`Version ${AGENT_VERSION} couldn't reach the control plane within ${pending.confirmWithinSeconds} s after updating.`);
      log("update rolled back", { ...rec });
      restart(RESTART_EXIT_CODE);
    }, left);
  }

  const workloads = new Workloads(runtime, o.state.dir, { allowLocalGit: process.env.ARCTEN_AGENT_ALLOW_LOCAL_GIT === "1" });
  // Console lines are sent on whichever stream is live; while disconnected they're kept (bounded) and sent on reconnect.
  let consoleBacklog: { serverId: string; lines: ConsoleLine[] }[] = [];
  const sendConsole = (serverId: string, lines: ConsoleLine[]) => {
    if (stream) stream.write({ consoleOutput: { serverId, lines } });
    else {
      consoleBacklog.push({ serverId, lines });
      if (consoleBacklog.length > 200) consoleBacklog = consoleBacklog.slice(-200);
    }
  };
  const minecraft = new Minecraft(runtime, o.state.dir, { allowHttpDownloads: process.env.ARCTEN_AGENT_ALLOW_HTTP_DOWNLOADS === "1", controlPlaneUrl: identity.controlPlaneUrl, onConsole: sendConsole });

  // Per-node SFTP gateway. Its host key is generated once and persisted so the
  // fingerprint is stable. A failure to bind never stops the agent.
  let sftp: SftpGateway | undefined;
  let sftpPort = 0;
  if (process.env.ARCTEN_AGENT_SFTP !== "0") {
    try {
      if (!o.state.read("sftp-host-key.pem")) o.state.write("sftp-host-key.pem", generateHostKey(), 0o600);
      const g = new SftpGateway({ hostKeyPem: o.state.read("sftp-host-key.pem")!, rootFor: (id) => {
        if (/^[0-9a-f-]{36}$/i.test(id)) return minecraft.dataDir(id);
        const volumeMatch = /^service:([0-9a-f-]{36})$/i.exec(id);
        if (volumeMatch) return workloads.sftpServiceVolumeDir(volumeMatch[1]!);
        const match = /^service:([0-9a-f-]{36}):([0-9a-f-]{36})$/i.exec(id);
        if (match) return workloads.sftpDataDir(match[1]!, match[2]!);
        throw new Error("Invalid SFTP storage target.");
      }, log: (m) => log(m) });
      sftpPort = await g.listen(Number(process.env.ARCTEN_AGENT_SFTP_PORT ?? 2022), process.env.ARCTEN_AGENT_SFTP_HOST ?? "0.0.0.0");
      sftp = g;
      log("sftp gateway listening", { port: sftpPort, fingerprint: g.fingerprint() });
    } catch (e) {
      log("sftp gateway failed to start", { error: (e as Error).message });
    }
  }

  const databases = new Databases(runtime);
  const wireguard = new WireGuard(o.state);
  const hostFirewall = new HostFirewall(o.state);
  try {
    await hostFirewall.refresh();
    if (o.state.read("minecraft-spectrum-firewall.json")) log("restored Minecraft Cloudflare source firewall policies");
  } catch (error) {
    log("Minecraft Cloudflare source firewall restore failed", { error: (error as Error).message });
  }
  try {
    if (await wireguard.restoreStoredConfiguration()) log("restored saved WireGuard overlay configuration");
  } catch (error) {
    log("WireGuard overlay restore failed", { error: (error as Error).message });
  }
  const executor = new Executor(runtime, o.state, { rotateCertificate: rotate, stageUpdate: (pkg) => updater.stage(pkg) }, workloads, minecraft, sftp, databases, wireguard, hostFirewall);
  // Periodic Docker cleanup: prune build cache and leftover untagged images older than 7 days.
  const PRUNE_INTERVAL_MS = 6 * 60 * 60_000; // every 6 hours
  let lastPruneAt = 0;
  const maybeDockerPrune = async () => {
    if (Date.now() - lastPruneAt < PRUNE_INTERVAL_MS) return;
    lastPruneAt = Date.now();
    try {
      const cacheBytes = await runtime.pruneBuilderCache?.({ until: "168h" }) ?? 0;
      const imageBytes = await runtime.pruneLeftoverImages?.(7 * 24 * 60 * 60_000) ?? 0;
      const totalMB = Math.round((cacheBytes + imageBytes) / 1024 / 1024);
      if (totalMB > 0) log("docker cleanup", { reclaimedMB: totalMB, buildCacheMB: Math.round(cacheBytes / 1024 / 1024), imagesMB: Math.round(imageBytes / 1024 / 1024) });
    } catch (e) {
      log("docker cleanup failed", { error: (e as Error).message });
    }
  };

  const sample = metricsSampler();
  let dockerRoot: string | undefined;
  let diskPath = workloadDisk(o.diskPath, o.state.dir, dockerRoot);
  const diskUsage = new WorkloadDiskUsage(o.state.dir, runtime);
  let serviceMetricCursor = 0;
  const serviceNetworkCounters = new Map<string, { rx: number; tx: number; at: number }>();
  let databaseMetricCursor = 0;
  const databaseNetworkCounters = new Map<string, { rx: number; tx: number; at: number }>();
  let backoff = 1000;

  while (!o.signal?.aborted) {
    const creds = o.state.credentials()!;
    const useTunnel = identity.tunnel === true;

    let client: { close(): void } | null = null;
    let s: StreamLike;
    try {
      if (useTunnel) {
        s = await connectTunnel(identity.controlPlaneUrl, creds);
      } else {
        const grpcClient = new pkg.arcten.agent.v1.AgentGateway(
          identity.gatewayAddress,
          grpc.credentials.createSsl(Buffer.from(creds.ca), Buffer.from(creds.key), Buffer.from(creds.cert)),
          { "grpc.keepalive_time_ms": 20_000, "grpc.keepalive_timeout_ms": 10_000, "grpc.max_receive_message_length": 80 * 1024 * 1024, "grpc.max_send_message_length": 80 * 1024 * 1024 },
        );
        client = grpcClient;
        s = (grpcClient as any).connect() as grpc.ClientDuplexStream<unknown, Record<string, any>>;
      }
    } catch (err) {
      log("connection failed", { error: (err as Error).message, tunnel: useTunnel });
      const wait = Math.min(60_000, backoff) * (0.5 + Math.random() / 2);
      backoff = Math.min(60_000, backoff * 2);
      log("reconnecting", { inSeconds: Math.round(wait / 1000) });
      await new Promise((r) => {
        const t = setTimeout(r, wait);
        o.signal?.addEventListener("abort", () => { clearTimeout(t); r(undefined); }, { once: true });
      });
      continue;
    }

    const outcome = await new Promise<"retry" | "reenroll" | "stopped">((resolve) => {
      let heartbeat: NodeJS.Timeout | undefined;
      let welcomed = false;
      stream = s;
      const finish = (r: "retry" | "reenroll" | "stopped") => {
        clearInterval(heartbeat);
        stream = null;
        live = null;
        try { s.cancel(); } catch { /* already closed */ }
        client?.close();
        resolve(r);
      };
      o.signal?.addEventListener("abort", () => finish("stopped"), { once: true });

      let lastFirewallError = "";
      let lastFirewallErrorAt = 0;
      const sendHeartbeat = async () => {
        void wireguard.refreshWorkloadRouting().catch((error) => log("WireGuard workload-route refresh failed", { error: (error as Error).message }));
        void hostFirewall.refresh().catch((error) => {
          // Runs every heartbeat: log a repeated failure once an hour, not every 10 seconds.
          const message = (error as Error).message;
          if (message === lastFirewallError && Date.now() - lastFirewallErrorAt < 60 * 60_000) return;
          lastFirewallError = message; lastFirewallErrorAt = Date.now();
          log("Minecraft Cloudflare source firewall reconcile failed", { error: message });
        });
        let containers: Awaited<ReturnType<typeof runtime.list>> = [];
        let runtimeAvailable = true;
        try {
          containers = await runtime.list();
        } catch {
          runtimeAvailable = false;
        }
        const currentServices = new Map<string, (typeof containers)[number]>();
        if (runtimeAvailable) for (const container of containers) {
          if (!container.managed || !container.serviceId || container.kind === "scheduled_job" || container.state !== "running") continue;
          const revision = Number(container.revision ?? 0);
          const previous = currentServices.get(container.serviceId);
          if (!previous || revision > Number(previous.revision ?? 0)) currentServices.set(container.serviceId, container);
        }
        const serviceContainers = [...currentServices.values()];
        const activeServiceContainerIds = new Set(serviceContainers.map((container) => container.id));
        for (const id of serviceNetworkCounters.keys()) if (!activeServiceContainerIds.has(id)) serviceNetworkCounters.delete(id);
        const metricBatch = serviceContainers.length > 24
          ? Array.from({ length: 24 }, (_, index) => serviceContainers[(serviceMetricCursor + index) % serviceContainers.length]!)
          : serviceContainers;
        if (serviceContainers.length > 24) serviceMetricCursor = (serviceMetricCursor + metricBatch.length) % serviceContainers.length;
        else serviceMetricCursor = 0;
        const serviceMetrics = await Promise.all(metricBatch.map(async (container) => {
          const [usage, health] = await Promise.all([
            runtime.stats(container.id).catch(() => null),
            workloads.probeHealth(container.id),
          ]);
          const revision = Number(container.revision ?? 0);
          if (!usage || !container.serviceId || !Number.isSafeInteger(revision) || revision < 1 ||
              !Number.isFinite(usage.cpuPercent) || usage.cpuPercent < 0 || !Number.isFinite(usage.memoryUsedBytes) || usage.memoryUsedBytes < 0) return null;
          let networkTelemetryAvailable = false;
          let networkRxBytesPerSecond = 0;
          let networkTxBytesPerSecond = 0;
          if (Number.isSafeInteger(usage.netRxBytes) && usage.netRxBytes! >= 0 && Number.isSafeInteger(usage.netTxBytes) && usage.netTxBytes! >= 0) {
            const now = Date.now();
            const previous = serviceNetworkCounters.get(container.id);
            serviceNetworkCounters.set(container.id, { rx: usage.netRxBytes!, tx: usage.netTxBytes!, at: now });
            const elapsedSeconds = previous ? (now - previous.at) / 1000 : 0;
            if (previous && elapsedSeconds >= 1 && elapsedSeconds <= 600 && usage.netRxBytes! >= previous.rx && usage.netTxBytes! >= previous.tx) {
              networkRxBytesPerSecond = (usage.netRxBytes! - previous.rx) / elapsedSeconds;
              networkTxBytesPerSecond = (usage.netTxBytes! - previous.tx) / elapsedSeconds;
              networkTelemetryAvailable = Number.isFinite(networkRxBytesPerSecond) && Number.isFinite(networkTxBytesPerSecond);
            }
          }
          return { serviceId: container.serviceId, revision, cpuPercent: usage.cpuPercent, memoryUsedBytes: usage.memoryUsedBytes,
            healthCheckAvailable: health.available, healthCheckOk: health.healthy, networkTelemetryAvailable,
            networkRxBytesPerSecond, networkTxBytesPerSecond };
        }));
        const databaseContainers = runtimeAvailable ? containers.filter((container) => container.managed && container.databaseId && container.state === "running") : [];
        const activeDatabaseContainerIds = new Set(databaseContainers.map((container) => container.id));
        for (const id of databaseNetworkCounters.keys()) if (!activeDatabaseContainerIds.has(id)) databaseNetworkCounters.delete(id);
        const databaseMetricBatch = databaseContainers.length > 24
          ? Array.from({ length: 24 }, (_, index) => databaseContainers[(databaseMetricCursor + index) % databaseContainers.length]!)
          : databaseContainers;
        if (databaseContainers.length > 24) databaseMetricCursor = (databaseMetricCursor + databaseMetricBatch.length) % databaseContainers.length;
        else databaseMetricCursor = 0;
        const databaseMetrics = await Promise.all(databaseMetricBatch.map(async (container) => {
          const usage = await runtime.stats(container.id).catch(() => null);
          if (!usage || !container.databaseId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(container.databaseId)) return null;
          let networkTelemetryAvailable = false;
          let networkRxBytesPerSecond = 0;
          let networkTxBytesPerSecond = 0;
          if (Number.isSafeInteger(usage.netRxBytes) && usage.netRxBytes! >= 0 && Number.isSafeInteger(usage.netTxBytes) && usage.netTxBytes! >= 0) {
            const now = Date.now();
            const previous = databaseNetworkCounters.get(container.id);
            databaseNetworkCounters.set(container.id, { rx: usage.netRxBytes!, tx: usage.netTxBytes!, at: now });
            const elapsedSeconds = previous ? (now - previous.at) / 1000 : 0;
            if (previous && elapsedSeconds >= 1 && elapsedSeconds <= 600 && usage.netRxBytes! >= previous.rx && usage.netTxBytes! >= previous.tx) {
              networkRxBytesPerSecond = (usage.netRxBytes! - previous.rx) / elapsedSeconds;
              networkTxBytesPerSecond = (usage.netTxBytes! - previous.tx) / elapsedSeconds;
              networkTelemetryAvailable = Number.isFinite(networkRxBytesPerSecond) && networkRxBytesPerSecond <= 1e12
                && Number.isFinite(networkTxBytesPerSecond) && networkTxBytesPerSecond <= 1e12;
            }
          }
          return { databaseId: container.databaseId, networkTelemetryAvailable, networkRxBytesPerSecond, networkTxBytesPerSecond };
        }));
        const mc = runtimeAvailable ? await minecraft.statuses() : [];
        const wgTelemetry = await wireguard.handshakeTelemetry();
        const workloadDisks = diskUsage.report(diskPath, dockerRoot);
        s.write({ heartbeat: { metrics: sample(diskPath), ...(workloadDisks ? { diskUsage: { workloads: workloadDisks } } : {}), containers, runtimeAvailable, minecraft: mc, serviceMetrics: serviceMetrics.filter((metric) => metric !== null), databaseMetrics: databaseMetrics.filter((metric) => metric !== null), wireguard: wgTelemetry } });
        void maybeDockerPrune().catch(() => {});
        // Rotate in the background when 2/3 of the certificate's lifetime has passed.
        if (!pendingRenew && shouldRotate(o.state.credentials()!.cert)) {
          rotate().then((serial) => log("certificate rotated", { serial }), (e) => log("certificate rotation failed", { error: e.message }));
        }
      };

      s.on("data", async (m: Record<string, any>) => {
        if (m.welcome) {
          welcomed = true;
          backoff = 1000;
          log("connected", { nodeId: m.welcome.nodeId, gateway: useTunnel ? identity.controlPlaneUrl : identity.gatewayAddress, tunnel: useTunnel });
          if (updater.pinIfNone(m.welcome.releasePublicKeys ?? [])) log("pinned release signing keys", { count: m.welcome.releasePublicKeys.length });
          if (pending) {
            clearTimeout(confirmTimer);
            updater.confirm();
            log("update confirmed", { version: AGENT_VERSION, from: pending.from });
          }
          let dockerVersion = "", runtimeError = "";
          try {
            dockerVersion = await runtime.version();
            dockerRoot = await dockerRootDir(runtime);
          } catch (e) {
            runtimeError = (e as Error).message;
          }
          const storageQuota = await writableLayerQuotaSupport(runtime);
          const persistentQuota = await persistentVolumeQuotaFacts();
          // Chosen once per connection, so that the free space in heartbeats is always for the disk in the facts.
          diskPath = workloadDisk(o.diskPath, o.state.dir, dockerRoot);
          const f = { ...facts(diskPath, dockerVersion, runtimeError), ...await buildxFacts(), ...await wireguard.facts(), storageQuotaSupported: storageQuota.supported,
            storageQuotaReason: storageQuota.reason, ...persistentQuota, autoUpdate: updater.supported, releaseKeys: updater.trustedKeys().length,
            lastRollbackJson: updater.lastRollback() ? JSON.stringify(updater.lastRollback()) : "", sftpPort: sftp ? sftpPort : 0, sftpFingerprint: sftp ? sftp.fingerprint() : "" };
          reportedFacts = f;
          s.write({ hello: { agentVersion: AGENT_VERSION, facts: f, completedOperationIds: executor.completedIds().slice(-100) } });
          if (stream === s) live = s;
          for (const b of consoleBacklog.splice(0)) s.write({ consoleOutput: b });
          await sendHeartbeat();
          heartbeat = setInterval(() => void sendHeartbeat().catch(() => {}), Math.max(2, m.welcome.heartbeatIntervalSeconds) * 1000);
        } else if (m.operation) {
          log("operation received", { id: m.operation.id, kind: m.operation.kind });
          // Batch streamed output into OperationLog messages (at most every 300 ms / 200 lines).
          const opId = m.operation.id as string;
          let buf: { atUnixMs: number; stream: string; text: string }[] = [];
          let timer: NodeJS.Timeout | undefined;
          const flush = () => {
            clearTimeout(timer);
            timer = undefined;
            if (!buf.length) return;
            if (!live) { // Between connections: keep the newest lines until the next one.
              buf = buf.slice(-5000);
              timer = setTimeout(flush, 1000);
              return;
            }
            for (let i = 0; i < buf.length; i += 200) live.write({ operationLog: { operationId: opId, lines: buf.slice(i, i + 200) } });
            buf = [];
          };
          const emit = (text: string, st: "stdout" | "stderr" | "system" = "stdout") => {
            buf.push({ atUnixMs: Date.now(), stream: st, text: text.slice(0, 4000) });
            if (buf.length >= 200) flush();
            else timer ??= setTimeout(flush, 300);
          };
          const r = await executor.execute(m.operation, emit);
          flush();
          if (r) {
            // While disconnected this isn't sent; the control plane asks again after reconnecting and gets the stored result.
            live?.write({ operationResult: r });
            log("operation finished", { id: r.operationId, success: r.success, message: r.message });
            if (r.success && m.operation.kind === "network.wireguard.apply" && reportedFacts && live) {
              reportedFacts = { ...reportedFacts, ...await wireguard.facts() };
              live?.write({ hello: { agentVersion: AGENT_VERSION, facts: reportedFacts, completedOperationIds: executor.completedIds().slice(-100) } });
            }
            // Only restart for a fresh install (a replayed result after the restart must not loop).
            if (m.operation.kind === "agent.update" && r.success && JSON.parse(r.resultJson || "{}").version !== AGENT_VERSION) {
              // Give the result time to reach the control plane, then hand over to the launcher.
              log("restarting into the new version", { version: JSON.parse(r.resultJson || "{}").version });
              setTimeout(() => { try { (stream ?? s).end(); } catch { /* closed */ } restart(RESTART_EXIT_CODE); }, 750);
              return;
            }
            if (m.operation.kind.startsWith("container.") || /^mc\.(provision|start|stop|restart|kill|restore|remove)$/.test(m.operation.kind)) void sendHeartbeat().catch(() => {});
          }
        } else if (m.renewResponse) {
          const p = pendingRenew;
          pendingRenew = null;
          if (!p) return;
          if (m.renewResponse.error) return p.reject(new Error(m.renewResponse.error));
          // Persist new key + certificate, then reconnect so the gateway sees the new identity.
          o.state.write("key.pem", p.keyPem);
          o.state.write("cert.pem", m.renewResponse.certificatePem);
          p.resolve(certValidity(m.renewResponse.certificatePem).serial);
          forceReconnect = true;
          setTimeout(() => finish("retry"), 500);
        } else if (m.disconnect) {
          log("disconnected by control plane", { reason: m.disconnect.reason });
          finish(m.disconnect.reenrollRequired ? "reenroll" : "retry");
        }
      });
      s.on("error", (e: any) => {
        if (!useTunnel && (e.code === grpc.status.PERMISSION_DENIED || e.code === grpc.status.UNAUTHENTICATED)) {
          log("credentials rejected", { error: e.details });
          return finish("reenroll");
        }
        if (!o.signal?.aborted) log("connection error", { error: e.details || e.message, welcomed });
        finish("retry");
      });
      s.on("end", () => {
        if (useTunnel) {
          const ts = s as TunnelStream;
          if (ts.closeCode) log("tunnel closed", { code: ts.closeCode, reason: ts.closeReason });
        }
        finish(useTunnel && (s as TunnelStream).reenroll ? "reenroll" : "retry");
      });
    });

    if (outcome === "stopped") return;
    if (outcome === "reenroll") throw new ReenrollRequired("This node's credentials were revoked or the node was removed. Re-enroll it with a new token.");
    if (forceReconnect) {
      forceReconnect = false;
      continue;
    }
    // Exponential backoff with jitter, capped at 60 s.
    const wait = Math.min(60_000, backoff) * (0.5 + Math.random() / 2);
    backoff = Math.min(60_000, backoff * 2);
    log("reconnecting", { inSeconds: Math.round(wait / 1000) });
    await new Promise((r) => {
      const t = setTimeout(r, wait);
      o.signal?.addEventListener("abort", () => { clearTimeout(t); r(undefined); }, { once: true });
    });
  }
}
