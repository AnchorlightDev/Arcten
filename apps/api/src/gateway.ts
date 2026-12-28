/**
 * Agent gateway: gRPC over mutual TLS, with an optional WebSocket tunnel for
 * nodes behind restrictive firewalls. Agents dial in; each node holds one
 * bidirectional stream. Identity comes from the client certificate (mTLS) or
 * a signed auth handshake (WebSocket tunnel).
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import type { Bus } from "./bus.js";
import type { Config } from "./config.js";
import type { Sql } from "./db.js";
import { parsePeerIp } from "./http.js";
import { issueServerCert, signNodeCsr, type CA } from "./pki.js";
import { newId } from "./security.js";
import { expand } from "./inject.js";
import type { MasterKey } from "./secrets.js";
import { emitDeploymentUpdate, type EventBus } from "./event-bus.js";
import { loadPackage, trustedReleaseKeys } from "./updates.js";
import { recordDiskUsage } from "./disk-usage.js";

export const PROTO_PATH =
  process.env.ARCTEN_PROTO_PATH ?? fileURLToPath(new URL("../../../packages/contracts/agent.proto", import.meta.url));

function isDatabaseBindAddress(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return octets[0] === 127 || octets[0] === 10 || octets[0] === 192 && octets[1] === 168 ||
    octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31;
}

// Shapes produced by proto-loader (keepCase: false → camelCase).
export type AgentMessage = {
  hello?: { agentVersion: string; facts: Record<string, unknown>; completedOperationIds: string[] };
  heartbeat?: { metrics: Metrics; containers: Container[]; runtimeAvailable: boolean; minecraft?: McState[]; serviceMetrics?: ServiceMetric[]; databaseMetrics?: DatabaseMetric[]; diskUsage?: { workloads?: { ownerType: string; ownerId: string; usedBytes: number }[] } | null; wireguard?: { available: boolean; peerCount: number; peersHandshakenRecently: number; latestHandshakeUnixtime: number } };
  consoleOutput?: { serverId: string; lines: { atUnixMs: number; stream: string; text: string }[] };
  operationResult?: { operationId: string; success: boolean; message: string; resultJson: string };
  renewRequest?: { csrPem: string };
  operationLog?: { operationId: string; lines: { atUnixMs: number; stream: string; text: string }[] };
};
type Metrics = {
  cpuPercent: number; memoryUsedBytes: number; memoryAvailableBytes: number; diskFreeBytes: number; systemDiskFreeBytes?: number;
  load1: number; uptimeSeconds: number; netRxBytes: number; netTxBytes: number;
  tcpEstablishedConnections: number; tcpSynReceivedConnections: number; connectionTelemetryAvailable: boolean;
};
type McState = {
  serverId: string; containerState: string; ready: boolean; stopping?: boolean; playersOnline: number; playersMax: number; version: string;
  cpuPercent: number; memoryUsedBytes: number; exitCode: number; restartCount: number; tpsOneMinute: number; tpsFiveMinutes: number; tpsFifteenMinutes: number; msptMean: number; msptMin: number; msptMinAvailable: boolean; msptMedian: number; msptMedianAvailable: boolean; msptP95: number; msptP95Available: boolean; msptMax: number; msptMaxAvailable: boolean; tickMetricsAvailable: boolean;
  dataUsedBytes: number; dataInodeCount: number; dataUsageSampledAtUnixMs: number; dataUsageAvailable: boolean; tickMetricsSampledAtUnixMs: number;
  networkTelemetryAvailable?: boolean; networkRxBytesPerSecond?: number; networkTxBytesPerSecond?: number;
};
type ServiceMetric = { serviceId: string; revision: number; cpuPercent: number; memoryUsedBytes: number; healthCheckAvailable: boolean; healthCheckOk: boolean; networkTelemetryAvailable: boolean; networkRxBytesPerSecond: number; networkTxBytesPerSecond: number };
type DatabaseMetric = { databaseId: string; networkTelemetryAvailable: boolean; networkRxBytesPerSecond: number; networkTxBytesPerSecond: number };
type Container = { id: string; name: string; image: string; state: string; status: string; managed: boolean; createdUnix: number; serviceId: string; revision: string; kind: string; databaseId: string };
type ControlMessage =
  | { welcome: { nodeId: string; heartbeatIntervalSeconds: number; releasePublicKeys: string[] } }
  | { operation: { id: string; kind: string; paramsJson: string; deadlineUnixMs: number } }
  | { renewResponse: { certificatePem: string; error: string } }
  | { disconnect: { reason: string; reenrollRequired: boolean } };

type Stream = grpc.ServerDuplexStream<AgentMessage, ControlMessage>;

/** Transport-agnostic write/close interface shared by gRPC streams and WebSocket tunnels. */
interface Transport {
  write(msg: ControlMessage): void;
  end(): void;
}

class GrpcTransport implements Transport {
  constructor(private stream: Stream) {}
  write(msg: ControlMessage) { this.stream.write(msg); }
  end() { this.stream.end(); }
}

class WsTransport implements Transport {
  constructor(private ws: WebSocket) {}
  write(msg: ControlMessage) {
    if (this.ws.readyState === 1 /* OPEN */) this.ws.send(JSON.stringify(msg));
  }
  end() { this.ws.close(); }
}

interface Session {
  nodeId: string;
  serial: string;
  transport: Transport;
  unsubscribe: () => void;
  closed: boolean;
  /** Set once desired-running workloads have been restored after this connection's first heartbeat. */
  reconciled?: boolean;
  /**
   * Per-operation write chains. Log batches and the final result for one operation are applied in
   * the order the agent sent them: concurrent batches would race on max(seq) and collide on the
   * primary key (dropping the batch), and a result could land before its last log lines.
   */
  opChains?: Map<string, Promise<void>>;
}

export function loadAgentProto() {
  const def = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  return grpc.loadPackageDefinition(def) as unknown as {
    arcten: { agent: { v1: { AgentGateway: grpc.ServiceClientConstructor & { service: grpc.ServiceDefinition } } } };
  };
}

export class AgentGateway {
  private server = new grpc.Server({
    "grpc.keepalive_time_ms": 20_000, "grpc.keepalive_timeout_ms": 10_000, "grpc.keepalive_permit_without_calls": 1,
    // File transfers for the Minecraft file manager travel as operation params/results (max 48 MiB + base64).
    "grpc.max_receive_message_length": 80 * 1024 * 1024, "grpc.max_send_message_length": 80 * 1024 * 1024,
  });
  private sessions = new Map<string, Session>();
  private sweep?: NodeJS.Timeout;
  public port = 0;

  constructor(
    private deps: { sql: Sql; config: Config; bus: Bus; ca: CA; log: FastifyBaseLogger; mk: MasterKey; eventBus: EventBus },
  ) {}

  connectedNodeIds(): string[] {
    return [...this.sessions.keys()];
  }

  async start(port = this.deps.config.gatewayPort, host = "0.0.0.0"): Promise<number> {
    const proto = loadAgentProto();
    this.server.addService(proto.arcten.agent.v1.AgentGateway.service, {
      connect: (call: Stream) => void this.onConnect(call),
    });
    const { certPem, keyPem } = issueServerCert(this.deps.ca, this.deps.config.gatewayNames);
    const creds = grpc.ServerCredentials.createSsl(
      Buffer.from(this.deps.ca.certPem),
      [{ cert_chain: Buffer.from(certPem), private_key: Buffer.from(keyPem) }],
      true, // require and verify client certificates against our CA
    );
    this.port = await new Promise<number>((resolve, reject) =>
      this.server.bindAsync(`${host}:${port}`, creds, (err, p) => (err ? reject(err) : resolve(p))),
    );
    // Safety net: bus messages are only signals, so periodically flush queued work for connected nodes.
    this.sweep = setInterval(() => {
      for (const s of this.sessions.values()) void this.flush(s).catch(() => {});
    }, 5000);
    return this.port;
  }

  async stop(): Promise<void> {
    clearInterval(this.sweep);
    for (const s of this.sessions.values()) this.close(s, "control plane shutting down", false);
    await new Promise<void>((r) => this.server.tryShutdown(() => r()));
    this.server.forceShutdown();
  }

  /** Accept a pre-authenticated WebSocket as a tunnel session (identity already verified by the HTTP route). */
  async addTunnelSession(nodeId: string, serial: string, peerIp: string | null, ws: WebSocket): Promise<void> {
    const { sql, log } = this.deps;

    const prior = this.sessions.get(nodeId);
    if (prior) this.close(prior, "superseded by a newer connection", false);

    const session: Session = {
      nodeId,
      serial,
      transport: new WsTransport(ws),
      closed: false,
      unsubscribe: () => {},
    };
    this.sessions.set(nodeId, session);
    session.unsubscribe = this.deps.bus.subscribe(nodeId, (msg) => {
      if (msg.type === "dispatch") void this.flush(session);
      else this.close(session, msg.reason, msg.reenroll);
    });

    await sql`UPDATE nodes SET connection_state = 'connected', connected_at = now(), updated_at = now(),
              public_ip = coalesce(public_ip, ${peerIp}) WHERE id = ${nodeId}`;
    log.info({ nodeId, tunnel: true }, "agent connected");
    session.transport.write({ welcome: { nodeId, heartbeatIntervalSeconds: this.deps.config.heartbeatIntervalS, releasePublicKeys: await trustedReleaseKeys(sql).catch(() => []) } });

    ws.on("message", (raw) => {
      let m: AgentMessage;
      try { m = JSON.parse(typeof raw === "string" ? raw : (raw as Buffer).toString()); } catch { return; }
      const opId = m.operationLog?.operationId ?? m.operationResult?.operationId;
      const handle = () => this.onMessage(session, m).catch((err) => log.error({ err, nodeId }, "agent message failed"));
      if (!opId) { void handle(); return; }
      const chains = (session.opChains ??= new Map());
      const next = (chains.get(opId) ?? Promise.resolve()).then(handle);
      chains.set(opId, next);
      void next.then(() => { if (chains.get(opId) === next) chains.delete(opId); });
    });
    const end = () => void this.onEnd(session);
    ws.on("close", end);
    ws.on("error", end);
  }

  private async onConnect(call: Stream) {
    const { sql, log } = this.deps;
    const peer = call.getAuthContext()?.sslPeerCertificate;
    const serial = peer?.serialNumber?.toLowerCase().replace(/^0+/, "");
    if (!serial) {
      call.emit("error", { code: grpc.status.UNAUTHENTICATED, details: "client certificate required" });
      return;
    }

    // Serial numbers are stored as forge emits them (lower-case hex).
    const [cert] = await sql<{ node_id: string; revoked: boolean; expired: boolean; removed: boolean }[]>`
      SELECT c.node_id, c.revoked_at IS NOT NULL AS revoked, c.not_after < now() AS expired, n.removed_at IS NOT NULL AS removed
      FROM node_certificates c JOIN nodes n ON n.id = c.node_id
      WHERE ltrim(c.serial, '0') = ${serial}`;
    if (!cert || cert.revoked || cert.expired || cert.removed) {
      log.warn({ serial, reason: !cert ? "unknown" : cert.revoked ? "revoked" : cert.expired ? "expired" : "node removed" }, "agent rejected");
      call.write({ disconnect: { reason: "This node's credentials are no longer valid. Re-enroll the node.", reenrollRequired: true } });
      call.emit("error", { code: grpc.status.PERMISSION_DENIED, details: "credentials revoked or unknown" });
      return;
    }
    const nodeId = cert.node_id;

    // A second connection with the same identity supersedes the first.
    const prior = this.sessions.get(nodeId);
    if (prior) this.close(prior, "superseded by a newer connection", false);

    const session: Session = {
      nodeId,
      serial,
      transport: new GrpcTransport(call),
      closed: false,
      unsubscribe: () => {},
    };
    this.sessions.set(nodeId, session);
    session.unsubscribe = this.deps.bus.subscribe(nodeId, (msg) => {
      if (msg.type === "dispatch") void this.flush(session);
      else this.close(session, msg.reason, msg.reenroll);
    });

    // Keep the public IP in step with where the agent connects from, without
    // overwriting an address the operator set by hand.
    const peerIp = parsePeerIp(call.getPeer());
    await sql`UPDATE nodes SET connection_state = 'connected', connected_at = now(), updated_at = now(),
              public_ip = coalesce(public_ip, ${peerIp}) WHERE id = ${nodeId}`;
    log.info({ nodeId }, "agent connected");
    call.write({ welcome: { nodeId, heartbeatIntervalSeconds: this.deps.config.heartbeatIntervalS, releasePublicKeys: await trustedReleaseKeys(sql).catch(() => []) } });

    call.on("data", (m: AgentMessage) => {
      const opId = m.operationLog?.operationId ?? m.operationResult?.operationId;
      const handle = () => this.onMessage(session, m).catch((err) => log.error({ err, nodeId }, "agent message failed"));
      if (!opId) { void handle(); return; }
      const chains = (session.opChains ??= new Map());
      const next = (chains.get(opId) ?? Promise.resolve()).then(handle);
      chains.set(opId, next);
      void next.then(() => { if (chains.get(opId) === next) chains.delete(opId); });
    });
    const end = () => void this.onEnd(session);
    call.on("end", end);
    call.on("error", end);
    call.on("cancelled", end);
  }

  /**
   * After a node (re)connects, bring back everything that should be running but isn't:
   * services are redeployed from their current revision (no rebuild) and Minecraft servers are started.
   */
  /**
   * Brings a node's workloads back to their desired state when it (re)connects, in dependency order:
   *
   *   1. Databases, and wait until they accept connections (up to 3 minutes).
   *   2. If the node has just booted, Docker will already have started apps and Minecraft servers at
   *      the same time as their databases, so ones that may have come up without them are restarted.
   *   3. Minecraft servers that should be running but aren't.
   *   4. Web services and workers that should be running but aren't (redeployed).
   *
   * Runs in the background so the agent's messages keep flowing while it waits.
   */
  private async restoreDesiredState(nodeId: string, runningServiceIds: string[], uptimeSeconds: number) {
    const { sql, bus } = this.deps;
    const dispatch = () => bus.publish(nodeId, { type: "dispatch" });

    // ── 1. Databases first ────────────────────────────────────────────────────
    const dbOps: string[] = [];
    const dedicated = await sql<{ id: string }[]>`
      SELECT md.id FROM managed_databases md JOIN database_servers ds ON ds.id = md.server_id
      WHERE md.node_id = ${nodeId} AND md.deleted_at IS NULL AND md.desired_state = 'running' AND md.pending_operation_id IS NULL
        AND ds.mode = 'dedicated' AND ds.deleted_at IS NULL`;
    for (const db of dedicated) {
      const id = randomUUID();
      await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${id}, ${nodeId}, 'db.start', ${sql.json({ databaseId: db.id, waitReady: true } as never)}, now() + interval '200 seconds')`;
      dbOps.push(id);
    }
    // Shared servers that still hold a running database. Retired primaries stay stopped (fencing).
    const shared = await sql<{ id: string }[]>`
      SELECT ds.id FROM database_servers ds
      WHERE ds.node_id = ${nodeId} AND ds.mode = 'shared' AND ds.deleted_at IS NULL AND ds.replication_role IN ('primary', 'standby')
        AND EXISTS (SELECT 1 FROM managed_databases md WHERE md.server_id = ds.id AND md.deleted_at IS NULL AND md.desired_state = 'running')`;
    for (const srv of shared) {
      const id = randomUUID();
      await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${id}, ${nodeId}, 'db.shared.start-server', ${sql.json({ databaseId: srv.id, serverId: srv.id, waitReady: true } as never)}, now() + interval '200 seconds')`;
      dbOps.push(id);
    }
    if (dbOps.length) {
      await dispatch();
      this.deps.log.info({ nodeId, databases: dbOps.length }, "starting databases before other workloads");
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const [open] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM operations WHERE id = ANY(${dbOps}::uuid[]) AND status IN ('queued', 'dispatched')`;
        if (!open?.n) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    // ── 2. Just booted: restart what may have started before its database ────
    const justBooted = Number.isFinite(uptimeSeconds) && uptimeSeconds < 15 * 60;
    if (justBooted && dbOps.length) {
      // Services anywhere that are bound to a database on this node and are already running.
      const dependents = await sql<{ id: string; node_id: string }[]>`
        SELECT DISTINCT s.id, s.node_id FROM services s
        JOIN service_database_bindings b ON b.service_id = s.id AND b.enabled
        JOIN managed_databases md ON md.id = b.database_id AND md.node_id = ${nodeId} AND md.deleted_at IS NULL
        WHERE s.deleted_at IS NULL AND s.desired_state = 'running' AND s.node_id IS NOT NULL AND s.kind <> 'scheduled_job'
          AND s.current_revision_id IS NOT NULL AND (s.node_id <> ${nodeId} OR s.id = ANY(${runningServiceIds}::uuid[]))
          AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying'))`;
      const nodes = new Set<string>();
      for (const svc of dependents) {
        await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                  VALUES (${randomUUID()}, ${svc.node_id}, 'service.restart', ${sql.json({ serviceId: svc.id } as never)}, now() + interval '120 seconds')`;
        nodes.add(svc.node_id);
      }
      // Minecraft servers on this node whose organisation has a database here (plugins connect at startup).
      const mcRunning = await sql<{ id: string }[]>`
        SELECT m.id FROM minecraft_servers m
        WHERE m.node_id = ${nodeId} AND m.deleted_at IS NULL AND m.desired_state = 'running' AND m.pending_operation_id IS NULL
          AND m.observed_state IN ('running', 'starting')
          AND EXISTS (SELECT 1 FROM managed_databases md WHERE md.node_id = ${nodeId} AND md.organization_id = m.organization_id AND md.deleted_at IS NULL AND md.desired_state = 'running')`;
      for (const srv of mcRunning) {
        const opId = randomUUID();
        await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                  VALUES (${opId}, ${nodeId}, 'mc.restart', ${sql.json({ serverId: srv.id } as never)}, now() + interval '300 seconds')`;
        await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'restart', observed_state = 'starting', updated_at = now() WHERE id = ${srv.id}`;
        nodes.add(nodeId);
      }
      for (const n of nodes) await bus.publish(n, { type: "dispatch" });
      if (dependents.length || mcRunning.length) this.deps.log.info({ nodeId, services: dependents.length, minecraft: mcRunning.length }, "restarting workloads that started before their databases after node boot");
    }

    // ── 3. Minecraft servers ──────────────────────────────────────────────────
    const servers = await sql<{ id: string }[]>`
      SELECT id FROM minecraft_servers
      WHERE node_id = ${nodeId} AND deleted_at IS NULL AND desired_state = 'running' AND pending_operation_id IS NULL
        AND observed_state NOT IN ('running', 'starting')`;
    for (const srv of servers) {
      const opId = randomUUID();
      await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${opId}, ${nodeId}, 'mc.start', ${sql.json({ serverId: srv.id } as never)}, now() + interval '300 seconds')`;
      await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'start', observed_state = 'starting', updated_at = now() WHERE id = ${srv.id}`;
    }
    if (servers.length) await dispatch();

    // ── 4. Web services and workers ───────────────────────────────────────────
    const services = await sql<{ id: string; current_revision_id: string }[]>`
      SELECT s.id, s.current_revision_id FROM services s
      WHERE s.node_id = ${nodeId} AND s.deleted_at IS NULL AND s.desired_state = 'running'
        AND s.current_revision_id IS NOT NULL AND s.kind <> 'scheduled_job'
        AND NOT (s.id = ANY(${runningServiceIds}::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying'))`;
    for (const svc of services) {
      await sql`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, stage)
                VALUES (${randomUUID()}, ${svc.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${svc.id}),
                        'redeploy', ${svc.current_revision_id}, 'Queued: node reconnected')`;
    }
    if (services.length || servers.length || dbOps.length) {
      this.deps.log.info({ nodeId, databases: dbOps.length, minecraft: servers.length, services: services.length, justBooted }, "restored workloads after node reconnect");
    }
  }

  private async onMessage(s: Session, m: AgentMessage) {
    const { sql, config, ca } = this.deps;
    if (m.hello) {
      await sql`UPDATE nodes SET agent_version = ${m.hello.agentVersion.slice(0, 40)}, facts = ${sql.json(m.hello.facts as never)},
                updated_at = now() WHERE id = ${s.nodeId}`;
      // A console command in flight when the connection dropped is never re-sent: if the agent restarted it
      // would run a second time (a migration twice), and if it didn't, the original may still be running.
      await sql`UPDATE operations SET status = 'failed', finished_at = now(),
                  error = 'Lost contact with the node while the command was running. It may have finished or still be running; it was not run again.'
                WHERE node_id = ${s.nodeId} AND status = 'dispatched' AND kind = 'service.exec'`;
      // Re-send anything queued or in flight; the agent replays stored results for operations it already ran.
      await sql`UPDATE operations SET status = 'queued' WHERE node_id = ${s.nodeId} AND status = 'dispatched' AND deadline_at > now()`;
      // Reconcile credentials on every SFTP-capable node connection. This
      // closes the gap where a revocation was queued while the node was away
      // and its older, already-dispatched sync had been replayed on reconnect.
      const sftpPort = Number(m.hello.facts.sftpPort ?? 0);
      if (Number.isInteger(sftpPort) && sftpPort > 0 && sftpPort <= 65535) {
        const credentials = await sql<{
          username: string; password_sha256: string | null; public_keys: string[]; server_id: string; read_only: boolean; expires_at: Date | null;
        }[]>`SELECT c.username, c.password_sha256, c.public_keys, c.server_id::text AS server_id, c.read_only, c.expires_at
          FROM sftp_credentials c JOIN minecraft_servers m ON m.id = c.server_id
          WHERE m.node_id = ${s.nodeId} AND c.revoked_at IS NULL AND m.deleted_at IS NULL
          UNION ALL
          SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text || ':' || c.schedule_id::text AS server_id, c.read_only, c.expires_at
          FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
          JOIN service_schedules j ON j.id = c.schedule_id AND j.service_id = c.service_id
          WHERE s.node_id = ${s.nodeId} AND s.deleted_at IS NULL AND j.persistent_mount_path IS NOT NULL AND c.revoked_at IS NULL
          UNION ALL
          SELECT c.username, c.password_sha256, c.public_keys, 'service:' || c.service_id::text AS server_id, c.read_only, c.expires_at
          FROM service_sftp_credentials c JOIN services s ON s.id = c.service_id
          WHERE s.node_id = ${s.nodeId} AND s.deleted_at IS NULL AND s.persistent_mount_path IS NOT NULL AND c.schedule_id IS NULL AND c.revoked_at IS NULL`;
        const params = { credentials: credentials.map((c) => ({
          username: c.username, passwordSha256: c.password_sha256, publicKeys: c.public_keys,
          serverId: c.server_id, readOnly: c.read_only, expiresUnixMs: c.expires_at?.getTime() ?? null,
        })) };
        await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                  VALUES (${newId()}, ${s.nodeId}, 'sftp.sync', ${sql.json(params as never)}, NULL, now() + interval '5 minutes')`;
      }
      await this.flush(s);
    } else if (m.heartbeat) {
      const h = m.heartbeat;
      const countsValid = Number.isInteger(h.metrics.tcpEstablishedConnections) && h.metrics.tcpEstablishedConnections >= 0 && h.metrics.tcpEstablishedConnections <= 2_147_483_647 &&
        Number.isInteger(h.metrics.tcpSynReceivedConnections) && h.metrics.tcpSynReceivedConnections >= 0 && h.metrics.tcpSynReceivedConnections <= 2_147_483_647;
      const connectionTelemetryAvailable = h.metrics.connectionTelemetryAvailable === true && countsValid;
      const metrics = { ...h.metrics,
        tcpEstablishedConnections: connectionTelemetryAvailable ? h.metrics.tcpEstablishedConnections : 0,
        tcpSynReceivedConnections: connectionTelemetryAvailable ? h.metrics.tcpSynReceivedConnections : 0,
        connectionTelemetryAvailable, runtimeAvailable: h.runtimeAvailable };
      const containers = (h.containers ?? []).slice(0, 500);
      await sql`UPDATE nodes SET last_metrics = ${sql.json(metrics as never)}, observed_containers = ${sql.json(containers as never)},
                last_heartbeat_at = now(), connection_state = 'connected' WHERE id = ${s.nodeId}`;
      if (h.wireguard) {
        const telemetry = h.wireguard;
        const valid = Number.isInteger(telemetry.peerCount) && telemetry.peerCount >= 0 && telemetry.peerCount <= 256 &&
          Number.isInteger(telemetry.peersHandshakenRecently) && telemetry.peersHandshakenRecently >= 0 && telemetry.peersHandshakenRecently <= telemetry.peerCount &&
          Number.isSafeInteger(telemetry.latestHandshakeUnixtime) && telemetry.latestHandshakeUnixtime >= 0;
        if (valid) {
          await sql`UPDATE nodes SET facts = coalesce(facts, '{}'::jsonb) || ${sql.json({
            wireguardHandshakeTelemetryAvailable: telemetry.available,
            wireguardPeerCount: telemetry.available ? telemetry.peerCount : 0,
            wireguardPeersHandshakenRecently: telemetry.available ? telemetry.peersHandshakenRecently : 0,
            wireguardLatestHandshakeUnixSeconds: telemetry.available ? telemetry.latestHandshakeUnixtime : 0,
          } as never)} WHERE id = ${s.nodeId}`;
        }
      }
      await sql`INSERT INTO node_metrics (node_id, sampled_at, cpu_percent, memory_used_bytes, disk_free_bytes, net_rx_bytes, net_tx_bytes, load1,
                                          tcp_established_connections, tcp_syn_received_connections, connection_telemetry_available)
                VALUES (${s.nodeId}, now(), ${h.metrics.cpuPercent}, ${Math.round(h.metrics.memoryUsedBytes)}, ${Math.round(h.metrics.diskFreeBytes)},
                        ${Math.round(h.metrics.netRxBytes)}, ${Math.round(h.metrics.netTxBytes)}, ${h.metrics.load1},
                        ${metrics.tcpEstablishedConnections}, ${metrics.tcpSynReceivedConnections}, ${metrics.connectionTelemetryAvailable})
                ON CONFLICT DO NOTHING`;
      if (h.diskUsage) await recordDiskUsage(sql, s.nodeId, h.diskUsage.workloads ?? []).catch((err) => this.deps.log.error({ err, nodeId: s.nodeId }, "storing disk usage failed"));
      for (const metric of (h.serviceMetrics ?? []).slice(0, 24)) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(metric.serviceId) ||
            !Number.isSafeInteger(metric.revision) || metric.revision < 1 || !Number.isFinite(metric.cpuPercent) || metric.cpuPercent < 0 || metric.cpuPercent > 1_000_000 ||
            !Number.isSafeInteger(metric.memoryUsedBytes) || metric.memoryUsedBytes < 0 || typeof metric.healthCheckAvailable !== "boolean" || typeof metric.healthCheckOk !== "boolean" ||
            typeof metric.networkTelemetryAvailable !== "boolean" || metric.networkTelemetryAvailable &&
              (!Number.isFinite(metric.networkRxBytesPerSecond) || metric.networkRxBytesPerSecond < 0 || metric.networkRxBytesPerSecond > 1e12 ||
               !Number.isFinite(metric.networkTxBytesPerSecond) || metric.networkTxBytesPerSecond < 0 || metric.networkTxBytesPerSecond > 1e12)) continue;
        await sql`INSERT INTO service_metrics (service_id, revision, sampled_at, cpu_percent, memory_used_bytes, health_check_ok, network_rx_bytes_per_second, network_tx_bytes_per_second)
                  SELECT s.id, r.number, now(), ${metric.cpuPercent}, ${metric.memoryUsedBytes}, ${metric.healthCheckAvailable ? metric.healthCheckOk : null},
                         ${metric.networkTelemetryAvailable ? metric.networkRxBytesPerSecond : null}, ${metric.networkTelemetryAvailable ? metric.networkTxBytesPerSecond : null}
                  FROM services s JOIN service_revisions r ON r.id = s.current_revision_id
                  WHERE s.id = ${metric.serviceId} AND s.node_id = ${s.nodeId} AND s.deleted_at IS NULL AND r.number = ${metric.revision}
                  ON CONFLICT DO NOTHING`;
      }
      for (const metric of (h.databaseMetrics ?? []).slice(0, 24)) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(metric.databaseId) ||
            typeof metric.networkTelemetryAvailable !== "boolean" || metric.networkTelemetryAvailable &&
              (!Number.isFinite(metric.networkRxBytesPerSecond) || metric.networkRxBytesPerSecond < 0 || metric.networkRxBytesPerSecond > 1e12 ||
               !Number.isFinite(metric.networkTxBytesPerSecond) || metric.networkTxBytesPerSecond < 0 || metric.networkTxBytesPerSecond > 1e12)) continue;
        await sql`INSERT INTO database_metrics (database_id, sampled_at, network_rx_bytes_per_second, network_tx_bytes_per_second)
                  SELECT d.id, now(), ${metric.networkTelemetryAvailable ? metric.networkRxBytesPerSecond : null}, ${metric.networkTelemetryAvailable ? metric.networkTxBytesPerSecond : null}
                  FROM managed_databases d JOIN database_servers s ON s.id = d.server_id
                  WHERE d.id = ${metric.databaseId} AND d.node_id = ${s.nodeId} AND d.deleted_at IS NULL AND s.mode = 'dedicated'
                  ON CONFLICT DO NOTHING`;
      }
      // Observed service state, derived from what's actually running on this node.
      const byService = new Map<string, { running: boolean; revision: number }>();
      for (const c of containers) {
        if (!c.managed || !c.serviceId || c.kind === "scheduled_job") continue;
        const rev = Number(c.revision || 0);
        const prev = byService.get(c.serviceId);
        if (!prev || rev > prev.revision || (rev === prev.revision && c.state === "running")) byService.set(c.serviceId, { running: c.state === "running", revision: rev });
      }
      const running = [...byService].filter(([, v]) => v.running).map(([k]) => k);
      const stopped = [...byService].filter(([, v]) => !v.running).map(([k]) => k);
      await sql`UPDATE services SET observed_state = CASE
                  WHEN id = ANY(${running}::uuid[]) THEN 'running'
                  WHEN id = ANY(${stopped}::uuid[]) THEN 'stopped'
                  ELSE 'stopped' END, observed_at = now()
                WHERE node_id = ${s.nodeId} AND deleted_at IS NULL AND current_revision_id IS NOT NULL
                  AND NOT (observed_state = 'unhealthy' AND id = ANY(${running}::uuid[]))
                  AND observed_state IS DISTINCT FROM (CASE WHEN id = ANY(${running}::uuid[]) THEN 'running' ELSE 'stopped' END)`;
      await sql`UPDATE services svc SET observed_state = 'unhealthy', observed_at = now()
        WHERE svc.node_id = ${s.nodeId} AND svc.deleted_at IS NULL AND svc.kind IN ('web_application', 'static_site')
          AND svc.id = ANY(${running}::uuid[])
          AND EXISTS (
            SELECT 1 FROM (
              SELECT m.health_check_ok FROM service_metrics m
              JOIN service_revisions r ON r.service_id = m.service_id AND r.number = m.revision
              WHERE m.service_id = svc.id AND r.id = svc.current_revision_id AND m.health_check_ok IS NOT NULL
                AND m.sampled_at > now() - interval '5 minutes'
              ORDER BY m.sampled_at DESC LIMIT 3
            ) recent
            HAVING count(*) = 3 AND bool_and(health_check_ok = false)
          )`;
      await sql`UPDATE services svc SET observed_state = 'running', observed_at = now()
        WHERE svc.node_id = ${s.nodeId} AND svc.deleted_at IS NULL AND svc.kind IN ('web_application', 'static_site')
          AND svc.observed_state = 'unhealthy' AND svc.id = ANY(${running}::uuid[])
          AND EXISTS (
            SELECT 1 FROM (
              SELECT m.health_check_ok FROM service_metrics m
              JOIN service_revisions r ON r.service_id = m.service_id AND r.number = m.revision
              WHERE m.service_id = svc.id AND r.id = svc.current_revision_id AND m.health_check_ok IS NOT NULL
                AND m.sampled_at > now() - interval '5 minutes'
              ORDER BY m.sampled_at DESC LIMIT 3
            ) recent
            HAVING count(*) = 3 AND bool_and(health_check_ok = true)
          )`;
      await this.minecraftHeartbeat(s.nodeId, h.minecraft ?? []);
      if (!s.reconciled && h.runtimeAvailable) {
        s.reconciled = true;
        // In the background: it waits for databases to be ready, and this handler must keep processing messages.
        void this.restoreDesiredState(s.nodeId, running, h.metrics?.uptimeSeconds ?? Number.POSITIVE_INFINITY)
          .catch((err) => this.deps.log.error({ err, nodeId: s.nodeId }, "restoring workloads after reconnect failed"));
      }
    } else if (m.consoleOutput) {
      const lines = (m.consoleOutput.lines ?? []).slice(0, 500);
      if (lines.length) {
        // Only for servers placed on this node.
        await sql`
          WITH srv AS (SELECT id FROM minecraft_servers WHERE id = ${m.consoleOutput.serverId} AND node_id = ${s.nodeId}),
               base AS (SELECT coalesce(max(seq), 0) AS n FROM minecraft_console_lines WHERE server_id = ${m.consoleOutput.serverId})
          INSERT INTO minecraft_console_lines (server_id, seq, at, stream, line)
          SELECT srv.id, base.n + l.ord, to_timestamp(l.at / 1000.0), left(l.stream, 10), left(l.text, 4000)
          FROM srv, base, unnest(${lines.map((l) => l.atUnixMs)}::float8[], ${lines.map((l) => l.stream)}::text[], ${lines.map((l) => l.text)}::text[])
               WITH ORDINALITY AS l(at, stream, text, ord)
          ON CONFLICT DO NOTHING`;
      }
    } else if (m.operationLog) {
      const lines = (m.operationLog.lines ?? []).slice(0, 500);
      if (lines.length) {
        // Bounded: at most 5000 lines per operation. Only this node's operations.
        await sql`
          WITH op AS (SELECT id FROM operations WHERE id = ${m.operationLog.operationId} AND node_id = ${s.nodeId}),
               base AS (SELECT coalesce(max(seq), 0) AS n FROM operation_logs WHERE operation_id = ${m.operationLog.operationId})
          INSERT INTO operation_logs (operation_id, seq, at, stream, line)
          SELECT op.id, base.n + l.ord, to_timestamp(l.at / 1000.0), l.stream, left(l.text, 4000)
          FROM op, base, unnest(${lines.map((l) => l.atUnixMs)}::float8[], ${lines.map((l) => l.stream)}::text[], ${lines.map((l) => l.text)}::text[])
               WITH ORDINALITY AS l(at, stream, text, ord)
          WHERE base.n + l.ord <= 5000`;
      }
    } else if (m.operationResult) {
      const r = m.operationResult;
      let result: unknown = null;
      try {
        result = r.resultJson ? JSON.parse(r.resultJson) : null;
      } catch {
        result = { raw: r.resultJson.slice(0, 2000) };
      }
      // Scoped to this node so an agent can't complete another node's operations.
      const [completed] = await sql<{ kind: string; params: Record<string, unknown>; requested_by: string | null }[]>`UPDATE operations SET status = ${r.success ? "succeeded" : "failed"}, finished_at = now(),
                result = ${sql.json(result as never)}, error = ${r.success ? null : r.message.slice(0, 2000)}
                WHERE id = ${r.operationId} AND node_id = ${s.nodeId} AND status IN ('queued', 'dispatched')
                RETURNING kind, params, requested_by`;
      if (completed?.kind === "db.shared.replication.prepare-primary") {
        await this.advancePostgresReplication(s.nodeId, completed.params, completed.requested_by, r.success, r.message);
      } else if (completed?.kind === "network.spectrum.firewall" && r.success) {
        const data = result && typeof result === "object" ? (result as { data?: { stale?: unknown } }).data : undefined;
        const serverId = String(completed.params.serverId ?? "");
        const port = Number(completed.params.port);
        const fetchedAtUnixMs = Number(completed.params.fetchedAtUnixMs);
        const rangeHash = String(completed.params.rangeHash ?? "");
        if (completed.params.enabled === true && /^[0-9a-f]{64}$/.test(rangeHash) && /^[0-9a-f-]{36}$/i.test(serverId) && Number.isInteger(port)) {
          const [desired] = await sql<{ enabled: boolean; node_id: string; port: number }[]>`
            SELECT enabled, node_id, port FROM minecraft_spectrum_firewalls WHERE server_id = ${serverId}`;
          if (!desired?.enabled || desired.node_id !== s.nodeId || desired.port !== port) {
            // A user may have disabled or moved this policy while its background
            // refresh was in flight. Reconcile the stale agent rule back off.
            const [pendingRemoval] = await sql`SELECT 1 FROM operations WHERE node_id = ${s.nodeId}
              AND kind = 'network.spectrum.firewall' AND params->>'serverId' = ${serverId} AND params->>'enabled' = 'false'
              AND status IN ('queued','dispatched') LIMIT 1`;
            if (!pendingRemoval) {
              const operationId = newId();
              await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${operationId}, ${s.nodeId}, 'network.spectrum.firewall', ${sql.json({ serverId, port, enabled: false } as never)}, now() + interval '90 seconds')`;
              await this.deps.bus.publish(s.nodeId, { type: "dispatch" });
            }
          } else if (data?.stale === false && Number.isSafeInteger(fetchedAtUnixMs) && /^[0-9a-f]{64}$/.test(rangeHash)) {
          await sql`UPDATE minecraft_spectrum_firewalls SET range_hash = ${rangeHash}, ranges_fetched_at = to_timestamp(${fetchedAtUnixMs} / 1000.0), updated_at = now()
                    WHERE server_id = ${serverId} AND node_id = ${s.nodeId} AND port = ${port} AND enabled = true`;
          }
        }
      } else if (completed?.kind === "db.shared.replication.provision-standby") {
        await this.finishPostgresReplicaProvision(completed.params, r.success, r.message);
      } else if (completed?.kind === "db.shared.replication.promote") {
        await this.finishPostgresReplicaPromotion(completed.params, r.success, r.message);
      } else if (completed?.kind === "db.shared.provision" && r.success) {
        const data = result && typeof result === "object" ? (result as { data?: { bindIp?: unknown } }).data : undefined;
        const bindIp = typeof data?.bindIp === "string" ? data.bindIp : "";
        const serverId = String(completed.params.serverId ?? "");
        if (isDatabaseBindAddress(bindIp) && /^[0-9a-f-]{36}$/.test(serverId)) {
          await sql`UPDATE database_servers SET bind_ip = ${bindIp}::inet, updated_at = now()
                    WHERE id = ${serverId} AND node_id = ${s.nodeId} AND mode = 'shared'`;
        }
      } else if (completed?.kind === "db.shared.resize" && r.success) {
        // The request that asked for this may have stopped waiting and put the old limits back in the
        // records. The node has applied the new ones, so the records follow the node.
        const serverId = String(completed.params.serverId ?? "");
        const cpuMillis = Number(completed.params.cpuMillis);
        const memoryBytes = Number(completed.params.memoryBytes);
        if (/^[0-9a-f-]{36}$/.test(serverId) && Number.isSafeInteger(cpuMillis) && Number.isSafeInteger(memoryBytes)) {
          await sql.begin(async (tx) => {
            const changed = await tx`UPDATE database_servers SET cpu_millis = ${cpuMillis}, memory_bytes = ${memoryBytes}, updated_at = now()
              WHERE id = ${serverId} AND node_id = ${s.nodeId} AND mode = 'shared' AND deleted_at IS NULL
                AND (cpu_millis <> ${cpuMillis} OR memory_bytes <> ${memoryBytes}) RETURNING id`;
            if (!changed.length) return;
            await tx`UPDATE resource_reservations SET cpu_millis = ${cpuMillis}, memory_bytes = ${memoryBytes} WHERE owner_type = 'database_server' AND owner_id = ${serverId}`;
            await tx`UPDATE managed_databases SET cpu_millis = ${cpuMillis}, memory_bytes = ${memoryBytes}, updated_at = now() WHERE server_id = ${serverId} AND deleted_at IS NULL`;
          });
        }
      } else if (completed?.kind === "db.provision" && r.success) {
        const data = result && typeof result === "object" ? (result as { data?: { bindIp?: unknown } }).data : undefined;
        const bindIp = typeof data?.bindIp === "string" ? data.bindIp : "";
        const databaseId = String(completed.params.databaseId ?? "");
        if (isDatabaseBindAddress(bindIp) && /^[0-9a-f-]{36}$/.test(databaseId)) {
          await sql`UPDATE database_servers SET bind_ip = ${bindIp}::inet, updated_at = now()
                    WHERE id = ${databaseId} AND node_id = ${s.nodeId} AND mode = 'dedicated'`;
        }
      } else if (r.success && (completed?.kind === "service.routes" || completed?.kind === "service.deploy")) {
        const domains = Array.isArray(completed.params.domains) ? completed.params.domains as { id?: unknown; cloudflareProxied?: unknown; cloudflareSourceRanges?: unknown }[] : [];
        const routeData = result && typeof result === "object" ? (result as { data?: { target?: unknown } }).data : undefined;
        const routeReady = completed.kind === "service.deploy" || typeof routeData?.target === "string";
        const [rangeSetting] = await sql<{ value: { hash?: string } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
        for (const domain of domains) {
          const id = typeof domain.id === "string" ? domain.id : "";
          if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
          const ranges = Array.isArray(domain.cloudflareSourceRanges) ? domain.cloudflareSourceRanges as string[] : [];
          const currentRangeSet = ranges.length > 0 && rangeSetting?.value.hash === createHash("sha256").update(ranges.join("\n")).digest("hex");
          const proxied = domain.cloudflareProxied === true;
          const active = routeReady && proxied && currentRangeSet;
          const appliedHash = proxied ? (ranges.length > 0 ? createHash("sha256").update(ranges.join("\n")).digest("hex") : "unavailable") : null;
          await sql`UPDATE domains SET node_origin_firewall_active = ${active}, node_origin_firewall_hash = ${appliedHash}
                    WHERE id = ${id} AND cloudflare_proxy_requested = ${proxied}`;
        }
      } else if (completed?.kind === "service.remove" && r.success) {
        const serviceId = String(completed.params.serviceId ?? "");
        if (/^[0-9a-f-]{36}$/.test(serviceId)) {
          await sql`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${serviceId}`;
        }
      }
    } else if (m.renewRequest) {
      try {
        const issued = signNodeCsr(ca, m.renewRequest.csrPem, s.nodeId, config.nodeCertTtlMs);
        await sql`INSERT INTO node_certificates (id, node_id, serial, fingerprint_sha256, not_before, not_after, issued_reason)
                  VALUES (${newId()}, ${s.nodeId}, ${issued.serial}, ${issued.fingerprint}, ${issued.notBefore}, ${issued.notAfter}, 'rotation')`;
        s.transport.write({ renewResponse: { certificatePem: issued.certPem, error: "" } });
        this.deps.log.info({ nodeId: s.nodeId, serial: issued.serial }, "node certificate rotated");
      } catch (err) {
        s.transport.write({ renewResponse: { certificatePem: "", error: (err as Error).message } });
      }
    }
  }

  private async advancePostgresReplication(sourceNodeId: string, params: Record<string, unknown>, requestedBy: string | null, success: boolean, message: string) {
    const { sql, bus } = this.deps;
    const replicationId = String(params.replicationId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(replicationId)) return;
    if (!success) {
      await sql`UPDATE database_server_replications SET status = 'failed', last_error = ${message.slice(0, 2000)}, updated_at = now() WHERE id = ${replicationId} AND status = 'preparing'`;
      return;
    }
    const [replica] = await sql<{
      id: string; primary_server_id: string; replica_server_id: string; replication_username: string; slot_name: string;
      source_address: string; source_port: number; source_username: string; image: string; host_port: number; bind_ip: string;
      cpu_millis: number; memory_bytes: string; target_node_id: string; reserved_disk_bytes: string;
    }[]>`
      SELECT r.id, r.primary_server_id, r.replica_server_id, r.replication_username, r.slot_name,
             host(p.bind_ip) AS source_address, p.port AS source_port, p.admin_username AS source_username,
             q.image, q.port AS host_port, host(q.bind_ip) AS bind_ip, q.cpu_millis, q.memory_bytes, q.node_id AS target_node_id, r.reserved_disk_bytes
      FROM database_server_replications r
      JOIN database_servers p ON p.id = r.primary_server_id
      JOIN database_servers q ON q.id = r.replica_server_id
      WHERE r.id = ${replicationId} AND r.status = 'preparing' AND p.node_id = ${sourceNodeId}`;
    if (!replica || !replica.source_address || !replica.bind_ip) {
      await sql`UPDATE database_server_replications SET status = 'failed', last_error = 'Replication endpoint metadata became unavailable after primary preparation.', updated_at = now() WHERE id = ${replicationId} AND status = 'preparing'`;
      return;
    }
    const operationId = newId();
    await sql.begin(async (tx) => {
      const changed = await tx`UPDATE database_server_replications SET status = 'seeding', replica_operation_id = ${operationId}, updated_at = now() WHERE id = ${replicationId} AND status = 'preparing' RETURNING id`;
      if (!changed.length) return;
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${replica.target_node_id}, 'db.shared.replication.provision-standby', ${tx.json({
          databaseId: replica.replica_server_id, serverId: replica.replica_server_id, sourceAddress: replica.source_address,
          sourcePort: replica.source_port, sourceUsername: replica.source_username, replicationUsername: replica.replication_username,
          slotName: replica.slot_name, image: replica.image, hostPort: replica.host_port, bindIp: replica.bind_ip,
          cpuMillis: replica.cpu_millis, memoryBytes: Number(replica.memory_bytes), volumeQuotaBytes: Number(replica.reserved_disk_bytes), replicationId,
          $inject: { dbReplicationSecret: { replicationId } },
        } as never)}, ${requestedBy}, now() + interval '2 hours')`;
      await tx`UPDATE database_servers SET volume_quota_operation_id = ${operationId}, volume_quota_last_error = NULL, volume_quota_retry_at = NULL, updated_at = now() WHERE id = ${replica.replica_server_id}`;
    });
    await bus.publish(replica.target_node_id, { type: "dispatch" });
  }

  private async finishPostgresReplicaProvision(params: Record<string, unknown>, success: boolean, message: string) {
    const { sql } = this.deps;
    const replicationId = String(params.replicationId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(replicationId)) return;
    if (success) {
      await sql.begin(async (tx) => {
        const changed = await tx<{ replica_server_id: string }[]>`UPDATE database_server_replications SET status = 'streaming', last_error = NULL, updated_at = now()
          WHERE id = ${replicationId} AND status = 'seeding' RETURNING replica_server_id`;
        if (changed[0]) await tx`UPDATE database_servers SET observed_state = 'running', updated_at = now() WHERE id = ${changed[0].replica_server_id}`;
      });
    } else {
      await sql`UPDATE database_server_replications SET status = 'failed', last_error = ${message.slice(0, 2000)}, updated_at = now() WHERE id = ${replicationId} AND status = 'seeding'`;
    }
  }

  private async finishPostgresReplicaPromotion(params: Record<string, unknown>, success: boolean, message: string) {
    const { sql } = this.deps;
    const replicationId = String(params.replicationId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(replicationId)) return;
    if (!success) {
      await sql`UPDATE database_server_replications SET status = 'failed', last_error = ${message.slice(0, 2000)},
        auto_failover_enabled = CASE WHEN auto_failover_state = 'promoting' THEN false ELSE auto_failover_enabled END,
        auto_failover_state = CASE WHEN auto_failover_state = 'promoting' THEN 'blocked' ELSE auto_failover_state END,
        auto_failover_error = CASE WHEN auto_failover_state = 'promoting' THEN ${message.slice(0, 2000)} ELSE auto_failover_error END,
        updated_at = now() WHERE id = ${replicationId} AND status = 'promoting'`;
      return;
    }
    await sql.begin(async (tx) => {
      const [replica] = await tx<{ primary_server_id: string; replica_server_id: string; replica_node_id: string; replica_port: number; reserved_disk_bytes: string; source_was_connected: boolean }[]>`
        SELECT r.primary_server_id, r.replica_server_id, s.node_id AS replica_node_id, s.port AS replica_port, r.reserved_disk_bytes::text,
          coalesce((o.params->>'sourceWasConnected')::boolean, false) AS source_was_connected
        FROM database_server_replications r JOIN database_servers s ON s.id = r.replica_server_id
        JOIN operations o ON o.id = r.promote_operation_id
        WHERE r.id = ${replicationId} AND r.status = 'promoting' FOR UPDATE OF r, s`;
      if (!replica) return;
      const [dbReservations] = await tx<{ bytes: string }[]>`
        SELECT coalesce(sum(rr.disk_bytes), 0)::text AS bytes FROM resource_reservations rr
        JOIN managed_databases d ON d.id = rr.owner_id
        WHERE rr.owner_type = 'database' AND d.server_id = ${replica.primary_server_id} AND d.deleted_at IS NULL`;
      const poolDiskBytes = Math.max(1024 * 1024 * 1024, Number(replica.reserved_disk_bytes) - Number(dbReservations?.bytes ?? 0));
      await tx`UPDATE database_servers SET replication_role = 'retired',
        observed_state = ${replica.source_was_connected ? "stopped" : "fencing_required"}, retirement_retry_at = NULL,
        updated_at = now() WHERE id = ${replica.primary_server_id}`;
      await tx`UPDATE database_servers SET replication_role = 'primary', observed_state = 'running', updated_at = now() WHERE id = ${replica.replica_server_id}`;
      await tx`UPDATE resource_reservations SET node_id = ${replica.replica_node_id}
        WHERE owner_type = 'database' AND owner_id IN (SELECT id FROM managed_databases WHERE server_id = ${replica.primary_server_id} AND deleted_at IS NULL)`;
      await tx`UPDATE resource_reservations SET disk_bytes = ${poolDiskBytes} WHERE owner_type = 'database_server' AND owner_id = ${replica.replica_server_id}`;
      await tx`UPDATE managed_databases SET server_id = ${replica.replica_server_id}, node_id = ${replica.replica_node_id}, port = ${replica.replica_port}, updated_at = now()
        WHERE server_id = ${replica.primary_server_id} AND deleted_at IS NULL`;
      await tx`UPDATE service_database_bindings SET needs_redeploy = true, redeploy_failed = false, updated_at = now()
        WHERE database_id IN (SELECT id FROM managed_databases WHERE server_id = ${replica.replica_server_id} AND deleted_at IS NULL)`;
      await tx`UPDATE database_server_replications SET status = 'promoted', lag_bytes = NULL, last_error = NULL,
        auto_failover_enabled = false,
        auto_failover_state = CASE WHEN auto_failover_state = 'promoting' THEN 'completed' ELSE 'disabled' END,
        auto_failover_operation_id = NULL, auto_failover_error = NULL, updated_at = now() WHERE id = ${replicationId}`;
    });
  }

  /** Observed Minecraft state, from what's actually running on the node. */
  private async minecraftHeartbeat(nodeId: string, states: McState[]) {
    const { sql } = this.deps;
    const seen = new Set<string>();
    for (const m of states.slice(0, 200)) {
      seen.add(m.serverId);
      const running = m.containerState === "running";
      const observed = running ? (m.stopping ? "stopping" : m.ready ? "running" : "starting")
        : m.containerState === "restarting" ? "crashed"
        : m.containerState === "exited" && m.exitCode !== 0 && m.exitCode !== 143 ? "crashed"
        : "stopped";
      const r = await sql`
        UPDATE minecraft_servers SET observed_state = CASE
            -- Don't let a heartbeat overwrite transitional states set by an operation in flight.
            WHEN observed_state IN ('provisioning', 'stopping') AND EXISTS (
              SELECT 1 FROM operations o WHERE o.node_id = ${nodeId} AND o.status IN ('queued', 'dispatched')
                AND o.kind IN ('mc.provision', 'mc.stop', 'mc.restart', 'mc.restore') AND o.params->>'serverId' = minecraft_servers.id::text)
              THEN observed_state
            -- Exited after someone asked it to stop (including a kill) is "stopped", not a crash.
            WHEN ${observed} = 'crashed' AND desired_state = 'stopped' AND ${m.containerState} <> 'restarting' THEN 'stopped'
            ELSE ${observed} END,
          observed_at = now(),
          players_online = ${m.playersOnline >= 0 ? m.playersOnline : null},
          players_max = ${m.playersMax >= 0 ? m.playersMax : null},
          reported_version = coalesce(${m.version || null}, reported_version),
          last_error = CASE WHEN ${observed} = 'crashed' AND desired_state = 'running' THEN ${`The server process exited with code ${m.exitCode}${m.restartCount ? ` (restarted ${m.restartCount}×)` : ""}. Check the console for the cause.`} ELSE last_error END,
          started_at = CASE WHEN ${observed} = 'running' AND observed_state <> 'running' THEN now() ELSE started_at END
        WHERE id = ${m.serverId} AND node_id = ${nodeId} AND deleted_at IS NULL
        RETURNING id`;
      if (r.length && running) {
        const networkRx = m.networkRxBytesPerSecond;
        const networkTx = m.networkTxBytesPerSecond;
        const networkAvailable = m.networkTelemetryAvailable === true && typeof networkRx === "number" && Number.isFinite(networkRx) && networkRx >= 0 && networkRx <= 1e12
          && typeof networkTx === "number" && Number.isFinite(networkTx) && networkTx >= 0 && networkTx <= 1e12;
        const tickAt = Number(m.tickMetricsSampledAtUnixMs);
        const validTickAt = m.tickMetricsAvailable
          ? Number.isSafeInteger(tickAt) && tickAt > Date.now() - 90_000 && tickAt <= Date.now() ? new Date(tickAt) : new Date()
          : null;
        const priorTick = validTickAt ? await sql`SELECT 1 FROM minecraft_metrics WHERE server_id = ${m.serverId} AND tick_sampled_at = ${validTickAt} LIMIT 1` : [];
        const newTickAt = priorTick.length ? null : validTickAt;
        await sql`INSERT INTO minecraft_metrics (server_id, sampled_at, tick_sampled_at, players_online, cpu_percent, memory_used_bytes, tps_1m, tps_5m, tps_15m, mspt_mean, mspt_min, mspt_median, mspt_p95, mspt_max, network_rx_bytes_per_second, network_tx_bytes_per_second)
                  VALUES (${m.serverId}, now(), ${newTickAt}, ${m.playersOnline >= 0 ? m.playersOnline : null}, ${m.cpuPercent}, ${Math.round(m.memoryUsedBytes)}, ${newTickAt && m.tickMetricsAvailable && m.tpsOneMinute >= 0 ? m.tpsOneMinute : null}, ${newTickAt && m.tickMetricsAvailable && m.tpsFiveMinutes >= 0 ? m.tpsFiveMinutes : null}, ${newTickAt && m.tickMetricsAvailable && m.tpsFifteenMinutes >= 0 ? m.tpsFifteenMinutes : null}, ${newTickAt && m.tickMetricsAvailable && m.msptMean >= 0 ? m.msptMean : null}, ${newTickAt && m.msptMinAvailable && m.msptMin >= 0 ? m.msptMin : null}, ${newTickAt && m.msptMedianAvailable && m.msptMedian >= 0 ? m.msptMedian : null}, ${newTickAt && m.msptP95Available && m.msptP95 >= 0 ? m.msptP95 : null}, ${newTickAt && m.msptMaxAvailable && m.msptMax >= 0 ? m.msptMax : null}, ${networkAvailable ? networkRx : null}, ${networkAvailable ? networkTx : null})
                  ON CONFLICT DO NOTHING`;
      }
      const usageAt = Number(m.dataUsageSampledAtUnixMs);
      if (r.length && m.dataUsageAvailable === true && Number.isSafeInteger(m.dataUsedBytes) && m.dataUsedBytes >= 0
        && Number.isSafeInteger(m.dataInodeCount) && m.dataInodeCount >= 0 && Number.isSafeInteger(usageAt)
        && usageAt > Date.now() - 15 * 60_000 && usageAt <= Date.now()) {
        await sql`INSERT INTO minecraft_data_usage_samples (server_id, sampled_at, used_bytes, inode_count)
                  VALUES (${m.serverId}, ${new Date(usageAt)}, ${m.dataUsedBytes}, ${m.dataInodeCount})
                  ON CONFLICT DO NOTHING`;
      }
    }
    // Servers on this node without a container (yet or any more) aren't running.
    await sql`UPDATE minecraft_servers SET observed_state = 'stopped', observed_at = now(), players_online = NULL
              WHERE node_id = ${nodeId} AND deleted_at IS NULL AND NOT (id = ANY(${[...seen]}::uuid[]))
                AND observed_state IN ('running', 'starting', 'stopping', 'crashed')`;
  }

  /** Sends queued, unexpired operations for this node. */
  private async flush(s: Session) {
    if (s.closed) return;
    const { sql } = this.deps;
    const ops = await sql<{ id: string; kind: string; params: unknown; deadline_at: Date; created_at: Date }[]>`
      UPDATE operations SET status = 'dispatched', dispatched_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM operations WHERE node_id = ${s.nodeId} AND status = 'queued' AND deadline_at > now()
                   ORDER BY created_at FOR UPDATE SKIP LOCKED)
      RETURNING id, kind, params, deadline_at, created_at`;
    ops.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
    for (const op of ops) {
      let params: Record<string, unknown>;
      try {
        // Secrets are expanded in memory here and never written back to the database.
        params = await expand(sql, this.deps.mk, (op.params ?? {}) as Record<string, unknown>, s.nodeId);
        if (op.kind === "agent.update") {
          // The signed package is attached at dispatch, never stored in the operation row.
          const pkg = await loadPackage(sql, String(params.releaseId ?? ""));
          if (!pkg) throw new Error("That release no longer exists.");
          params = { ...params, package: pkg };
        }
      } catch (err) {
        await sql`UPDATE operations SET status = 'failed', finished_at = now(), error = ${(err as Error).message} WHERE id = ${op.id}`;
        continue;
      }
      s.transport.write({
        operation: { id: op.id, kind: op.kind, paramsJson: JSON.stringify(params), deadlineUnixMs: op.deadline_at.getTime() },
      });
    }
  }

  private close(s: Session, reason: string, reenroll: boolean) {
    if (s.closed) return;
    try {
      s.transport.write({ disconnect: { reason, reenrollRequired: reenroll } });
      s.transport.end();
    } catch {
      /* stream already gone */
    }
    void this.onEnd(s);
  }

  private async onEnd(s: Session) {
    if (s.closed) return;
    s.closed = true;
    s.unsubscribe();
    if (this.sessions.get(s.nodeId) === s) {
      this.sessions.delete(s.nodeId);
      await this.deps.sql`UPDATE nodes SET connection_state = 'disconnected', disconnected_at = now(), updated_at = now()
                          WHERE id = ${s.nodeId}`.catch(() => {});
      this.deps.log.info({ nodeId: s.nodeId }, "agent disconnected");
    }
  }
}
