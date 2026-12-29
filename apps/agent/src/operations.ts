/**
 * Executes validated operations from the control plane. Defence in depth: the
 * agent re-validates parameters and refuses to touch containers Arcten
 * doesn't manage, even if the control plane asks.
 *
 * Idempotency: results are journalled by operation ID. A replayed operation
 * (e.g. after a reconnect) returns the stored result instead of running again.
 */
import type { Runtime } from "./docker.js";
import type { Workloads, Log, ScheduledDataBackupDeleteParams, ScheduledDataBackupParams, ScheduledDataRestoreParams, ScheduledDataUsageParams, ServiceVolumeBackupParams, ServiceVolumeRestoreParams } from "./workloads.js";
import type { State } from "./state.js";
import type { Minecraft } from "./minecraft.js";
import type { ReleasePackage } from "./release-format.js";
import type { SftpCredential, SftpGateway } from "./sftp.js";
import type { Databases, DatabaseBackupDeleteParams, DatabaseBackupParams, DatabaseRestoreParams, DbEngine } from "./database.js";
import type { WireGuard } from "./wireguard.js";
import type { HostFirewall } from "./host-firewall.js";
import { listeningPorts } from "./listening-ports.js";
import { probePorts } from "./port-reach.js";
import { isOperationKind, type OperationKind } from "@arcten/core/operations";
import { collectSecrets, redactSecrets } from "./redact.js";

export interface OpRequest {
  id: string;
  kind: string;
  paramsJson: string;
  deadlineUnixMs: number;
}

export interface OpResult {
  operationId: string;
  success: boolean;
  message: string;
  resultJson: string;
}

const JOURNAL = "operations-journal.json";
const JOURNAL_MAX = 500;
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;

export class Executor {
  private journal: Map<string, OpResult>;
  private inFlight = new Set<string>();
  /** Per-target FIFO: operations on the same container (or the agent) never overlap or reorder. */
  private lanes = new Map<string, Promise<unknown>>();

  constructor(
    private runtime: Runtime,
    private state: State,
    private hooks: { rotateCertificate: () => Promise<string>; stageUpdate?: (pkg: ReleasePackage) => { version: string; from: string } },
    private workloads?: Workloads,
    private minecraft?: Minecraft,
    private sftp?: SftpGateway,
    private databases?: Databases,
    private wireguard?: WireGuard,
    private hostFirewall?: HostFirewall,
  ) {
    const raw = state.read(JOURNAL);
    this.journal = new Map(raw ? (JSON.parse(raw) as [string, OpResult][]) : []);
  }

  completedIds(): string[] {
    return [...this.journal.keys()];
  }

  private record(r: OpResult) {
    // Large payloads (file contents) aren't kept in the journal; a replay returns a marker instead.
    this.journal.set(r.operationId, r.resultJson.length > 64 * 1024 ? { ...r, resultJson: JSON.stringify({ replayed: true, truncated: true }) } : r);
    while (this.journal.size > JOURNAL_MAX) this.journal.delete(this.journal.keys().next().value!);
    this.state.write(JOURNAL, JSON.stringify([...this.journal]));
    return r;
  }

  /** Returns null when the operation is already queued or running (a duplicate delivery). */
  async execute(op: OpRequest, log: Log = () => {}): Promise<OpResult | null> {
    const prior = this.journal.get(op.id);
    if (prior) {
      if (op.kind === "service.run-job") await this.cleanupScheduledJob(prior.resultJson);
      return prior;
    }
    if (this.inFlight.has(op.id)) return null;
    this.inFlight.add(op.id);
    let lane = "agent";
    try {
      const prm = JSON.parse(op.paramsJson || "{}");
      // Console commands run in their own lane so they never wait behind (or hold up) a deploy.
      if (typeof prm.serviceId === "string") lane = op.kind === "service.exec" ? `svcexec:${prm.serviceId}` : `service:${prm.serviceId}`;
      else if (typeof prm.serverId === "string" && op.kind.startsWith("db.")) lane = `dbserver:${prm.serverId}`;
      // Console commands and file reads shouldn't queue behind a long backup; everything else on a server is ordered.
      else if (typeof prm.serverId === "string") lane = op.kind === "mc.command" || op.kind.startsWith("mc.files.") || op.kind.startsWith("mc.plugins.") ? `mcfast:${prm.serverId}` : `mc:${prm.serverId}`;
      else if (typeof prm.databaseId === "string") lane = `db:${prm.databaseId}`;
      else if (typeof prm.containerId === "string") lane = `container:${prm.containerId.slice(0, 12)}`;
    } catch {
      /* validated below */
    }
    const run = (this.lanes.get(lane) ?? Promise.resolve()).then(() => this.executeNow(op, log));
    this.lanes.set(lane, run.catch(() => {}));
    return run;
  }

  private async executeNow(op: OpRequest, log: Log): Promise<OpResult> {
    let secrets: string[] = [];
    try {
      if (Date.now() > op.deadlineUnixMs) return this.record(fail(op.id, "Deadline passed before the agent received this operation."));
      let params: Record<string, unknown>;
      try {
        params = JSON.parse(op.paramsJson || "{}");
      } catch {
        return this.record(fail(op.id, "Malformed operation parameters."));
      }
      secrets = collectSecrets(params);
      const safeLog: Log = secrets.length ? (msg, stream) => log(redactSecrets(msg, secrets), stream) : log;
      const result = await this.run(op.kind, params, safeLog);
      const recorded = this.record({ operationId: op.id, success: true, message: result.message, resultJson: JSON.stringify(result.data ?? null) });
      if (op.kind === "service.run-job") await this.cleanupScheduledJob(recorded.resultJson);
      return recorded;
    } catch (err) {
      const e = err as Error & { previousKept?: boolean; scheduledJobContainerId?: string };
      const safeMessage = secrets.length ? redactSecrets(e.message, secrets) : e.message;
      log(safeMessage, "stderr");
      const resultJson = e.scheduledJobContainerId ? JSON.stringify({ containerId: e.scheduledJobContainerId }) : e.previousKept !== undefined ? JSON.stringify({ previousKept: e.previousKept }) : "";
      const recorded = this.record({ ...fail(op.id, safeMessage), resultJson });
      if (op.kind === "service.run-job") await this.cleanupScheduledJob(recorded.resultJson);
      return recorded;
    } finally {
      this.inFlight.delete(op.id);
    }
  }

  private async cleanupScheduledJob(resultJson: string) {
    try {
      const id = (JSON.parse(resultJson || "null") as { containerId?: unknown } | null)?.containerId;
      if (typeof id === "string") await this.workloads?.cleanupScheduledJobContainer(id);
    } catch { /* Cleanup is retried when the operation result is replayed. */ }
  }

  private async run(kind: string, p: Record<string, unknown>, log: Log): Promise<{ message: string; data?: unknown }> {
    const w = this.workloads;
    const sid = () => {
      const id = String(p.serviceId ?? "");
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid service ID.");
      return id;
    };
    if (kind.startsWith("service.") || kind === "image.build" || kind === "edge.ensure") {
      if (!w) throw new Error("Workload support is not enabled on this agent.");
    }
    if (kind.startsWith("mc.")) return this.runMinecraft(kind, p, log);
    if (kind.startsWith("db.")) return this.runDatabase(kind, p, log);
    if (kind.startsWith("sftp.")) return this.runSftp(kind, p);
    switch (kind) {
      case "image.build": {
        sid();
        const r = await w!.build(p as never, log);
        return { message: "Build complete", data: r };
      }
      case "service.deploy": {
        sid();
        const r = await w!.deploy(p as never, log);
        return { message: p.kind === "background_worker" ? `Worker revision ${r.revision} is running` : p.kind === "scheduled_job" ? `Scheduled workload revision ${r.revision} is ready` : `Revision ${r.revision} is live`, data: r };
      }
      case "service.run-job": {
        sid();
        const r = await w!.runScheduledJob(p as never, log);
        return { message: "Scheduled command completed", data: r };
      }
      case "service.schedule.backup": {
        sid();
        const r = await w!.backupScheduledData(p as unknown as ScheduledDataBackupParams, log);
        return { message: "Scheduled workload data backup complete", data: r };
      }
      case "service.schedule.restore": {
        sid();
        const r = await w!.restoreScheduledData(p as unknown as ScheduledDataRestoreParams, log);
        return { message: "Scheduled workload data restore complete", data: r };
      }
      case "service.schedule.backup.delete": {
        sid();
        const r = await w!.deleteScheduledDataBackup(p as unknown as ScheduledDataBackupDeleteParams);
        return { message: "Scheduled workload data backup deleted", data: r };
      }
      case "service.volume.backup": {
        sid();
        const r = await w!.backupServiceVolume(p as unknown as ServiceVolumeBackupParams, log);
        return { message: "Service persistent-volume backup complete", data: r };
      }
      case "service.volume.restore": {
        sid();
        const r = await w!.restoreServiceVolume(p as unknown as ServiceVolumeRestoreParams, log);
        return { message: "Service persistent-volume restore complete", data: r };
      }
      case "service.volume.backup.delete": {
        sid();
        const r = await w!.deleteServiceVolumeBackup(p as unknown as ScheduledDataBackupDeleteParams);
        return { message: "Service persistent-volume backup deleted", data: r };
      }
      case "service.schedule.data-usage": {
        sid();
        const r = w!.scheduledDataUsage(p as unknown as ScheduledDataUsageParams);
        return { message: "Scheduled workload data usage sampled", data: r };
      }
      case "service.start":
      case "service.stop":
      case "service.restart": {
        const r = await w!.lifecycle(sid(), kind.split(".")[1] as "start");
        return { message: `${kind.split(".")[1]} complete`, data: r };
      }
      case "service.failover.stop":
      case "service.failover.start": {
        if (!/^[0-9a-f-]{36}$/i.test(String(p.failoverAttemptId ?? ""))) throw new Error("Invalid service failover operation.");
        const action = kind.endsWith(".stop") ? "stop" : "start";
        const r = await w!.lifecycle(sid(), action);
        return { message: `Failover source ${action} complete`, data: r };
      }
      case "service.routes": {
        const r = await w!.routes(sid(), (p.domains as never) ?? [], String(p.healthPath ?? "/"), p.edge as never, log);
        return { message: "Routes updated", data: r };
      }
      case "service.route_info": {
        const r = await w!.routeInfo(sid());
        return { message: r.upstream ? `Edge forwards to ${r.upstream}` : "No edge route for this service", data: r };
      }
      case "service.exec": {
        const r = await w!.exec(sid(), String(p.command ?? ""), Number(p.timeoutSeconds ?? 300), log);
        return { message: r.exitCode == null ? "Command finished" : `Command exited with code ${r.exitCode}`, data: r };
      }
      case "service.logs": {
        const r = await w!.logs(sid(), Number(p.tail ?? 200));
        return { message: "Logs collected", data: r };
      }
      case "service.remove": {
        const r = await w!.remove(sid(), log);
        return { message: "Service removed from node", data: r };
      }
      case "edge.ensure": {
        await w!.ensureEdge(p.edge as never, log);
        return { message: "Edge proxy ready" };
      }
      case "runtime.info": {
        const info = (await this.runtime.info()) as Record<string, unknown>;
        return {
          message: "Runtime reachable",
          data: {
            serverVersion: info.ServerVersion, containers: info.Containers, running: info.ContainersRunning, images: info.Images,
            storageDriver: info.Driver, cgroupVersion: info.CgroupVersion, securityOptions: info.SecurityOptions,
          },
        };
      }
      case "container.start":
      case "container.stop":
      case "container.restart": {
        const id = String(p.containerId ?? "");
        if (!CONTAINER_ID.test(id)) throw new Error("Invalid container ID.");
        if (!(await this.runtime.isManaged(id))) throw new Error("Refused: this container is not managed by Arcten.");
        const t = Math.max(0, Math.min(300, Number(p.timeoutSeconds ?? 30)));
        if (kind === "container.start") await this.runtime.start(id);
        if (kind === "container.stop") await this.runtime.stop(id, t);
        if (kind === "container.restart") await this.runtime.restart(id, t);
        return { message: `${kind.split(".")[1]} complete`, data: { containerId: id } };
      }
      case "agent.update": {
        if (!this.hooks.stageUpdate) throw new Error("Self-update isn't available in this agent.");
        const pkg = p.package as ReleasePackage | undefined;
        if (!pkg) throw new Error("The control plane didn't include the release package.");
        const r = this.hooks.stageUpdate(pkg);
        return { message: `Installed ${r.version}; restarting`, data: r };
      }
      case "agent.rotate-certificate": {
        const serial = await this.hooks.rotateCertificate();
        return { message: "Certificate rotated", data: { serial } };
      }
      case "network.wireguard.apply": {
        if (!this.wireguard) throw new Error("WireGuard support is not enabled on this agent.");
        const applied = await this.wireguard.apply(p.config);
        return { message: `Applied WireGuard peer configuration (${applied.peers} peers)`, data: applied };
      }
      case "network.spectrum.firewall":
      case "network.spectrum.firewall.udp": {
        if (!this.hostFirewall) throw new Error("Host firewall management is not available on this agent.");
        const serverId = String(p.serverId ?? "");
        if (!/^[0-9a-f-]{36}$/i.test(serverId)) throw new Error("Invalid Minecraft server ID.");
        const port = Number(p.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid Minecraft TCP/UDP port.");
        const protocol = kind === "network.spectrum.firewall.udp" ? "udp" : "tcp";
        if (p.protocol != null && p.protocol !== protocol) throw new Error("The Minecraft firewall protocol does not match this operation version.");
        const enabled = p.enabled === true;
        const ranges = Array.isArray(p.ranges) && p.ranges.every((range) => typeof range === "string") ? p.ranges as string[] : [];
        const fetchedAtUnixMs = Number(p.fetchedAtUnixMs);
        const applied = await this.hostFirewall.setMinecraftCloudflarePolicy({ serverId, port, protocol, enabled, ranges, fetchedAtUnixMs });
        return { message: enabled ? `Restricted Minecraft ${protocol.toUpperCase()} port ${port} to Cloudflare source ranges` : `Removed Cloudflare source restriction from Minecraft port ${port}`, data: applied };
      }
      case "node.port_reachable": {
        const ports = Array.isArray(p.ports) ? (p.ports as unknown[]).filter((x): x is number => Number.isInteger(x)) : [];
        const results = await probePorts(ports, { probeUrl: typeof p.probeUrl === "string" ? p.probeUrl : undefined, stopAtFirst: p.stopAtFirst === true, stopAfter: Number.isInteger(p.stopAfter) ? Number(p.stopAfter) : undefined });
        return { message: results.map((r) => `${r.port}: ${r.reachable === null ? "unknown" : r.reachable ? "reachable" : "not reachable"}`).join(", ") || "No ports", data: { results } };
      }
      case "node.listening_ports": {
        const ports = listeningPorts();
        return { message: `${ports.tcp.length} TCP and ${ports.udp.length} UDP ports in use`, data: ports };
      }
      default:
        throw new Error(`Unsupported operation "${kind}" for agent ${process.env.npm_package_version ?? ""}`.trim());
    }
  }

  private async runSftp(kind: string, p: Record<string, unknown>): Promise<{ message: string; data?: unknown }> {
    const g = this.sftp;
    if (!g) throw new Error("SFTP is not enabled on this agent.");
    switch (kind) {
      case "sftp.sync": {
        const creds = Array.isArray(p.credentials) ? (p.credentials as SftpCredential[]) : [];
        g.configure(creds);
        return { message: `Synced ${creds.length} SFTP credentials`, data: { count: creds.length, port: g.port(), fingerprint: g.fingerprint() } };
      }
      case "sftp.status": {
        const serverId = typeof p.serverId === "string" ? p.serverId : null;
        const sessions = g.activeSessions().filter((s) => !serverId || s.serverId === serverId);
        return { message: "SFTP status", data: { port: g.port(), fingerprint: g.fingerprint(), sessions } };
      }
      default:
        throw new Error(`Unsupported operation "${kind}"`);
    }
  }

  private async runDatabase(kind: string, p: Record<string, unknown>, log: Log): Promise<{ message: string; data?: unknown }> {
    const db = this.databases;
    if (!db) throw new Error("Database support is not enabled on this agent.");
    const id = String(p.databaseId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid database ID.");
    switch (kind) {
      case "db.provision":
        return { message: "Database set up", data: await db.provision({
          databaseId: id, slug: String(p.slug ?? ""), engine: p.engine as DbEngine, image: String(p.image ?? ""),
          dbName: String(p.dbName ?? "app"), username: String(p.username ?? "app"), password: String(p.password ?? ""),
          hostPort: Number(p.hostPort ?? 0), cpuMillis: Number(p.cpuMillis ?? 500), memoryBytes: Number(p.memoryBytes ?? 0), start: p.start !== false,
          ...(Number.isSafeInteger(p.volumeQuotaBytes) ? { volumeQuotaBytes: Number(p.volumeQuotaBytes) } : {}),
        }, log) };
      case "db.apply-storage-quota": return { message: "Dedicated database volume quota applied", data: await db.applyDedicatedVolumeQuota(
        id, Number(p.volumeQuotaBytes ?? 0), log,
      ) };
      case "db.binding.inspect":
        return { message: "Database private endpoint verified", data: await db.inspectBindAddress({
          databaseId: id, ...(typeof p.serverId === "string" ? { serverId: p.serverId } : {}), engine: p.engine as DbEngine, hostPort: Number(p.hostPort ?? 0),
        }) };
      case "db.shared.provision": {
        const serverId = String(p.serverId ?? "");
        const engine = p.engine as DbEngine;
        const server = await db.provisionSharedServer({
          serverId, slug: String(p.serverSlug ?? ""), engine, version: String(p.version ?? ""), image: String(p.image ?? ""),
          volumeQuotaBytes: Number(p.volumeQuotaBytes ?? 0),
          adminUsername: String(p.adminUsername ?? "arcten_admin"), adminPassword: String(p.adminPassword ?? ""),
          hostPort: Number(p.hostPort ?? 0), ...(typeof p.bindIp === "string" ? { bindIp: p.bindIp } : {}), cpuMillis: Number(p.cpuMillis ?? 1000), memoryBytes: Number(p.memoryBytes ?? 0),
        }, log);
        const instance = await db.createSharedInstance({
          serverId, databaseId: id, engine, dbName: String(p.dbName ?? ""), username: String(p.username ?? ""), password: String(p.password ?? ""),
        }, log);
        return { message: "Shared database server ready", data: { ...instance, bindIp: server.bindIp } };
      }
      case "db.shared.create":
        return { message: "Logical database created", data: await db.createSharedInstance({
          serverId: String(p.serverId ?? ""), databaseId: id, engine: p.engine as DbEngine,
          dbName: String(p.dbName ?? ""), username: String(p.username ?? ""), password: String(p.password ?? ""),
        }, log) };
      case "db.shared.apply-storage-quota": return { message: "Shared database volume quota applied", data: await db.applySharedVolumeQuota(
        String(p.serverId ?? ""), Number(p.volumeQuotaBytes ?? 0), log,
      ) };
      case "db.shared.drop":
        return { message: "Logical database removed", data: await db.dropSharedInstance({
          serverId: String(p.serverId ?? ""), databaseId: id, engine: p.engine as DbEngine,
          dbName: String(p.dbName ?? ""), username: String(p.username ?? ""), password: "unused",
        }, log) };
      case "db.shared.status": return { message: "Shared server status", data: await db.sharedStatus(String(p.serverId ?? "")) };
      case "db.shared.stop-server": return { message: "Shared database server stopped", data: await db.stopSharedServer(String(p.serverId ?? "")) };
      case "db.shared.start-server": return { message: "Shared database server started", data: await db.startSharedServer(String(p.serverId ?? ""), p.waitReady === true, log) };
      case "db.shared.resize": return { message: "Shared database server limits changed", data: await db.resizeSharedServer(String(p.serverId ?? ""), Number(p.cpuMillis), Number(p.memoryBytes), log) };
      case "db.shared.size": return { message: "Shared PostgreSQL data size", data: await db.sharedPostgresSize(String(p.serverId ?? ""), String(p.adminUsername ?? ""), String(p.adminPassword ?? "")) };
      case "db.shared.replication.primary-status": return { message: "PostgreSQL replication status", data: await db.postgresPrimaryReplicationStatus(String(p.serverId ?? ""), String(p.adminUsername ?? ""), String(p.adminPassword ?? ""), String(p.slotName ?? "")) };
      case "db.shared.replication.stop-primary": return { message: "PostgreSQL primary stopped at its final WAL checkpoint", data: await db.stopPostgresPrimaryAtWalLsn(String(p.serverId ?? ""), String(p.adminUsername ?? ""), String(p.adminPassword ?? "")) };
      case "db.shared.replication.prepare-primary": return { message: "PostgreSQL primary prepared for replication", data: await db.configurePostgresPrimaryReplication({
        serverId: String(p.serverId ?? ""), adminUsername: String(p.adminUsername ?? ""), adminPassword: String(p.adminPassword ?? ""),
        targetAddress: String(p.targetAddress ?? ""), replicationUsername: String(p.replicationUsername ?? ""),
        replicationPassword: String(p.replicationPassword ?? ""), slotName: String(p.slotName ?? ""),
      }, log) };
      case "db.shared.replication.remove-primary-config": return { message: "PostgreSQL primary replication configuration removed", data: await db.removePostgresPrimaryReplication({
        serverId: String(p.serverId ?? ""), adminUsername: String(p.adminUsername ?? ""), adminPassword: String(p.adminPassword ?? ""),
        targetAddress: String(p.targetAddress ?? ""), replicationUsername: String(p.replicationUsername ?? ""), slotName: String(p.slotName ?? ""), replicationPassword: "unused",
      }, log) };
      case "db.shared.replication.discard-standby": return { message: "Failed PostgreSQL standby discarded", data: await db.discardPostgresReplica(String(p.serverId ?? ""), log) };
      case "db.shared.replication.provision-standby": return { message: "PostgreSQL standby provisioned", data: await db.provisionPostgresReplica({
        serverId: String(p.serverId ?? ""), sourceAddress: String(p.sourceAddress ?? ""), sourcePort: Number(p.sourcePort ?? 0),
        sourceUsername: String(p.sourceUsername ?? ""), replicationUsername: String(p.replicationUsername ?? ""),
        replicationPassword: String(p.replicationPassword ?? ""), slotName: String(p.slotName ?? ""), image: String(p.image ?? ""),
        hostPort: Number(p.hostPort ?? 0), bindIp: String(p.bindIp ?? ""), cpuMillis: Number(p.cpuMillis ?? 1000), memoryBytes: Number(p.memoryBytes ?? 0),
        volumeQuotaBytes: Number(p.volumeQuotaBytes ?? 0),
      }, log) };
      case "db.shared.replication.promote": return { message: "PostgreSQL standby promoted", data: await db.promotePostgresReplica(String(p.serverId ?? ""), String(p.adminUsername ?? ""), String(p.adminPassword ?? "")) };
      case "db.shared.replication.check-ready": return { message: "PostgreSQL standby promotion readiness checked", data: await db.checkPostgresReplicaReady(String(p.serverId ?? ""), String(p.adminUsername ?? ""), String(p.adminPassword ?? ""), typeof p.expectedWalLsn === "string" ? p.expectedWalLsn : undefined) };
      case "db.backup": return { message: "Database backup complete", data: await db.backup({
        databaseId: id, serverId: typeof p.serverId === "string" ? p.serverId : undefined, engine: p.engine as DbEngine,
        dbName: String(p.dbName ?? ""), username: String(p.username ?? ""), password: String(p.password ?? ""), keyPrefix: typeof p.keyPrefix === "string" ? p.keyPrefix : undefined,
        backupId: String(p.backupId ?? ""), remote: p.backupStorage as DatabaseBackupParams["remote"],
      }, log) };
      case "db.restore": return { message: "Database restore complete", data: await db.restore({
        databaseId: id, serverId: typeof p.serverId === "string" ? p.serverId : undefined, engine: p.engine as DbEngine,
        dbName: String(p.dbName ?? ""), username: String(p.username ?? ""), password: String(p.password ?? ""), keyPrefix: typeof p.keyPrefix === "string" ? p.keyPrefix : undefined,
        sourceKeyPrefix: typeof p.sourceKeyPrefix === "string" ? p.sourceKeyPrefix : undefined,
        backupId: String(p.backupId ?? ""), sha256: String(p.sha256 ?? ""), remote: p.backupStorage as DatabaseRestoreParams["remote"],
      }, log) };
      case "db.import": return { message: "Database import complete", data: await db.importExternal({
        databaseId: id, serverId: typeof p.serverId === "string" ? p.serverId : undefined, engine: p.engine as DbEngine,
        dbName: String(p.targetDbName ?? ""), username: String(p.targetUsername ?? ""), password: String(p.password ?? ""), keyPrefix: typeof p.keyPrefix === "string" ? p.keyPrefix : undefined,
        source: {
          host: String(p.sourceHost ?? ""), port: Number(p.sourcePort ?? 0), dbName: String(p.sourceDbName ?? ""),
          username: String(p.sourceUsername ?? ""), password: String(p.sourcePassword ?? ""), ssl: p.sourceSsl !== false,
        },
      }, log) };
      case "db.backup.delete": return { message: "Database backup deleted", data: await db.deleteBackup({ remote: p.backupStorage as DatabaseBackupDeleteParams["remote"] }) };
      case "db.start": return { message: "Started", data: await db.start(id, p.waitReady === true, log) };
      case "db.stop": return { message: "Stopped", data: await db.stop(id) };
      case "db.restart": return { message: "Restarted", data: await db.restart(id) };
      case "db.remove": return { message: "Removed from node", data: await db.remove(id, p.deleteData === true, log) };
      case "db.status": return { message: "Status", data: await db.status(id) };
      default: throw new Error(`Unsupported operation "${kind}"`);
    }
  }

  private async runMinecraft(kind: string, p: Record<string, unknown>, log: Log): Promise<{ message: string; data?: unknown }> {
    const mc = this.minecraft;
    if (!mc) throw new Error("Minecraft support is not enabled on this agent.");
    const id = String(p.serverId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid server ID.");
    const str = (k: string) => String(p[k] ?? "");
    const size = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
    switch (kind) {
      case "mc.provision": return { message: "Server set up", data: await mc.provision(p as never, log) };
      case "mc.start": return { message: "Started", data: await mc.start(id, log) };
      case "mc.stop": return { message: "Stopped", data: await mc.stop(id, log) };
      case "mc.restart": return { message: "Restarted", data: await mc.restart(id, log) };
      case "mc.kill": return { message: "Killed", data: await mc.kill(id, log) };
      case "mc.command": return { message: "Command sent", data: await mc.command(id, str("command")) };
      case "mc.remove": return { message: "Removed from node", data: await mc.remove(id, p.deleteData === true, log) };
      case "mc.files.list": return { message: "Listed", data: mc.listFiles(id, str("path")) };
      case "mc.files.read": return { message: "Read", data: mc.readFile(id, str("path"), p.base64 === true, { maxBytes: size(p.maxBytes), head: size(p.head) }) };
      case "mc.files.write": return { message: "Saved", data: mc.writeFile(id, str("path"), { text: p.text as string | undefined, base64: p.base64 as string | undefined }, p.expectedModifiedUnixMs as number | undefined) };
      case "mc.files.mkdir": return { message: "Created", data: mc.mkdir(id, str("path")) };
      case "mc.files.delete": return { message: "Deleted", data: mc.deletePath(id, str("path")) };
      case "mc.files.rename": return { message: "Renamed", data: mc.renamePath(id, str("from"), str("to")) };
      case "mc.backup": return { message: "Backup complete", data: await mc.backup(id, str("backupId"), p.backupStorage as { key: string; uploadUrl?: string } | undefined, log) };
      case "mc.restore": return { message: "Restore complete", data: await mc.restore(id, str("backupId"), str("sha256"), p.backupStorage as { key: string; downloadUrl?: string } | undefined, log) };
      case "mc.proxy.reload": return { message: "Proxy configuration updated", data: await mc.reloadProxy(id, p.proxy as never, str("forwardingSecret"), log) };
      case "mc.network.diagnose": return { message: "Checks complete", data: await mc.diagnose({ ...(p as Record<string, unknown>), proxyId: id } as never) };
      case "mc.network.backend-diagnose": return { message: "Backend checks complete", data: await mc.diagnoseNetworkBackend({ ...(p as Record<string, unknown>), serverId: id } as never) };
      case "mc.network.remove": return { message: "Network removed", data: await mc.removeNetwork(str("dockerNetwork")) };
      case "mc.backup.delete": return { message: "Backup deleted", data: await mc.deleteBackup(id, str("backupId"), p.backupStorage as { key: string; deleteUrl?: string } | undefined) };
      case "mc.plugins.list": return { message: "Listed", data: mc.listPlugins(id, str("dir"), p.hashes === true) };
      case "mc.plugins.install": return { message: "Installed", data: await mc.installPlugin(id, str("dir"), str("url"), str("checksum"), str("filename"), log) };
      case "mc.plugins.delete": return { message: "Removed", data: mc.deletePlugin(id, str("dir"), str("filename")) };
      default: throw new Error(`Unsupported operation "${kind}"`);
    }
  }
}

function fail(id: string, message: string): OpResult {
  return { operationId: id, success: false, message, resultJson: "" };
}
