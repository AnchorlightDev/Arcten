import { compareVersions, isVersion } from "../release-format.js";
import { trustedReleaseKeys } from "../updates.js";
import { isIP } from "node:net";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, clientIp, ErrorBody, forbidden, noContent, notFound, reachableIp, requireAuth, type AuthContext } from "../http.js";
import { signNodeCsr } from "../pki.js";
import { allocatable, NODE_ROLES, place, type NodeCapacity, type NodeRole } from "../scheduler.js";
import { Id, iso, isoReq, Slug } from "../schemas.js";
import { hashToken, newId, newToken } from "../security.js";
import { rateLimit } from "../sessions.js";

/** Node administration is platform-level only. */
function requirePlatform(auth: AuthContext) {
  if (auth.platformRole === "none") throw forbidden("node.manage");
}

const Role = z.enum(NODE_ROLES);
const Label = z.string().regex(/^[a-z0-9]([a-z0-9._/-]{0,62}[a-z0-9])?$/, "Labels use lowercase letters, numbers, . _ / -");
const PublicIp = z.string().ip().nullable();
const PrivateIpv4Cidr = z.string().regex(/^(?:\d{1,3}\.){3}\d{1,3}\/32$/).refine((value) => {
  const ip = value.slice(0, -3);
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}, "WireGuard addresses must use RFC1918 private IPv4 space");

export const OPERATION_KINDS = ["runtime.info", "container.start", "container.stop", "container.restart", "agent.rotate-certificate", "network.wireguard.apply", "network.spectrum.firewall"] as const;
const ContainerRef = z.object({ containerId: z.string().regex(/^[a-f0-9]{12,64}$/, "Container ID must be 12–64 hex characters") });
const WireGuardPeer = z.object({
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  allowedIp: PrivateIpv4Cidr,
  endpoint: z.string().max(260).regex(/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):\d{1,5}$/i).optional(),
  keepaliveSeconds: z.number().int().min(1).max(120).optional(),
});
const WireGuardConfig = z.object({
  address: PrivateIpv4Cidr,
  listenPort: z.number().int().min(1).max(65535),
  peers: z.array(WireGuardPeer).max(256),
});
const SpectrumFirewall = z.object({
  port: z.number().int().min(1024).max(65535), enabled: z.boolean(),
  ranges: z.array(z.string().regex(/^(?:\d{1,3}\.){3}\d{1,3}\/(?:\d|[12]\d|3[0-2])$/)).max(64).optional(),
  fetchedAtUnixMs: z.number().int().positive().optional(),
}).refine((params) => !params.enabled || (!!params.ranges?.length && params.fetchedAtUnixMs != null), "Enabled Cloudflare policies require ranges and a fetch timestamp.");
const OperationBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("runtime.info"), params: z.object({}).default({}) }),
  z.object({ kind: z.literal("container.start"), params: ContainerRef }),
  z.object({ kind: z.literal("container.stop"), params: ContainerRef.extend({ timeoutSeconds: z.number().int().min(0).max(300).default(30) }) }),
  z.object({ kind: z.literal("container.restart"), params: ContainerRef.extend({ timeoutSeconds: z.number().int().min(0).max(300).default(30) }) }),
  z.object({ kind: z.literal("agent.rotate-certificate"), params: z.object({}).default({}) }),
  z.object({ kind: z.literal("network.wireguard.apply"), params: z.object({ config: WireGuardConfig }) }),
  z.object({ kind: z.literal("network.spectrum.firewall"), params: SpectrumFirewall }),
]);

const Facts = z.object({
  hostname: z.string(), os: z.string(), kernel: z.string(), arch: z.string(), cpuModel: z.string(), cpuCores: z.number(),
  memoryTotalBytes: z.number(), diskTotalBytes: z.number(), diskPath: z.string(), dockerVersion: z.string(),
  buildxAvailable: z.boolean(), buildxVersion: z.string(),
  internalIps: z.array(z.string()), runtimeError: z.string(), autoUpdate: z.boolean(), releaseKeys: z.number(), lastRollbackJson: z.string(),
  storageQuotaSupported: z.boolean(), storageQuotaReason: z.string(),
  persistentVolumeQuotaSupported: z.boolean(), persistentVolumeQuotaReason: z.string(),
  databaseVolumeQuotaSupported: z.boolean(), databaseVolumeQuotaReason: z.string(),
  wireguardEnabled: z.boolean(), wireguardAvailable: z.boolean(), wireguardConfigured: z.boolean(), wireguardPublicKey: z.string(),
  wireguardRoutingEnabled: z.boolean(), wireguardRoutingConfigured: z.boolean(),
  wireguardPeerCount: z.number().int().nonnegative(), wireguardPeersHandshakenRecently: z.number().int().nonnegative(), wireguardLatestHandshakeUnixSeconds: z.number().int().nonnegative(),
  wireguardHandshakeTelemetryAvailable: z.boolean(),
}).partial();

const Metrics = z.object({
  cpuPercent: z.number(), memoryUsedBytes: z.number(), memoryAvailableBytes: z.number(), diskFreeBytes: z.number(),
  load1: z.number(), uptimeSeconds: z.number(), netRxBytes: z.number(), netTxBytes: z.number(), runtimeAvailable: z.boolean(),
  tcpEstablishedConnections: z.number().int().nonnegative().optional(), tcpSynReceivedConnections: z.number().int().nonnegative().optional(),
  connectionTelemetryAvailable: z.boolean().optional(),
}).partial();

const ContainerSchema = z.object({
  id: z.string(), name: z.string(), image: z.string(), state: z.string(), status: z.string(), managed: z.boolean(), createdUnix: z.number(),
});

const Status = z.enum(["pending", "online", "offline", "maintenance", "draining"]);
const Capacity = z.object({ cpuMillis: z.number(), memoryBytes: z.number(), diskBytes: z.number() });

const NodeSummary = z.object({
  id: Id,
  name: z.string(),
  status: Status,
  connectionState: z.enum(["never_connected", "connected", "disconnected"]),
  maintenance: z.boolean(),
  draining: z.boolean(),
  ingressFenced: z.boolean(),
  ingressFencedSourceIp: z.string().nullable(),
  labels: z.array(z.string()),
  roles: z.array(Role),
  publicIp: z.string().nullable(),
  agentVersion: z.string().nullable(),
  facts: Facts.nullable(),
  wireguardAddress: z.string().nullable(),
  metrics: Metrics.nullable(),
  containers: z.object({ total: z.number(), running: z.number(), managed: z.number() }),
  reserved: Capacity,
  allocatable: Capacity.nullable(),
  lastHeartbeatAt: z.string().nullable(),
  connectedAt: z.string().nullable(),
  disconnectedAt: z.string().nullable(),
  createdAt: z.string(),
  resourceVersion: z.number(),
  updates: z.object({
    channel: z.enum(["stable", "beta"]),
    hold: z.boolean(),
    supported: z.boolean(),          // agent runs under the launcher and can restart itself
    available: z.string().nullable(), // newest published version this node should run, if newer than its own
    lastRollback: z.object({ from: z.string(), to: z.string(), reason: z.string(), at: z.string() }).nullable(),
  }),
});

const NodeDetail = NodeSummary.extend({
  systemReserved: z.object({ cpuMillis: z.number(), memoryBytes: z.number() }),
  overcommit: z.object({ cpu: z.number(), memory: z.number() }),
  containerList: z.array(ContainerSchema),
  certificates: z.array(z.object({
    serial: z.string(), fingerprint: z.string(), notBefore: z.string(), notAfter: z.string(),
    issuedReason: z.string(), revokedAt: z.string().nullable(), revokeReason: z.string().nullable(),
  })),
});

const Operation = z.object({
  id: Id, nodeId: Id, kind: z.string(), params: z.record(z.unknown()),
  status: z.enum(["queued", "dispatched", "succeeded", "failed", "timed_out", "cancelled"]),
  attempts: z.number(), requestedBy: z.string().nullable(), createdAt: z.string(), dispatchedAt: z.string().nullable(),
  finishedAt: z.string().nullable(), deadlineAt: z.string(), result: z.unknown(), error: z.string().nullable(),
});

type NodeRow = {
  id: string; name: string; labels: string[]; roles: NodeRole[]; public_ip: string | null; connection_state: "never_connected" | "connected" | "disconnected";
  maintenance: boolean; draining: boolean; ingress_fenced: boolean; ingress_fenced_source_ip: string | null; wireguard_host: string | null; agent_version: string | null; facts: z.infer<typeof Facts> | null; last_metrics: z.infer<typeof Metrics> | null;
  observed_containers: z.infer<typeof ContainerSchema>[] | null; last_heartbeat_at: Date | null; connected_at: Date | null;
  disconnected_at: Date | null; created_at: Date; resource_version: string; system_reserved_cpu_millis: number;
  system_reserved_memory_bytes: string; cpu_overcommit_ratio: string; memory_overcommit_ratio: string;
  reserved_cpu: string; reserved_mem: string; reserved_disk: string; ports: { port: number; protocol: "tcp" | "udp" }[] | null;
  update_channel: "stable" | "beta"; update_hold: boolean; release_versions: string[] | null;
};

function newestFor(r: NodeRow): string | null {
  // Never offer a version this node already rolled back from.
  const failed = parseRollback(r.facts?.lastRollbackJson)?.from;
  const vs = (r.release_versions ?? []).filter((v) => isVersion(v) && v !== failed);
  if (!vs.length) return null;
  const top = vs.sort((a, b) => compareVersions(b, a))[0]!;
  if (r.agent_version && isVersion(r.agent_version) && compareVersions(top, r.agent_version) <= 0) return null;
  return top;
}

function parseRollback(json: string | undefined) {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return typeof v?.from === "string" && typeof v?.reason === "string" ? { from: v.from, to: String(v.to ?? ""), reason: v.reason, at: String(v.at ?? "") } : null;
  } catch {
    return null;
  }
}

function status(r: NodeRow): z.infer<typeof Status> {
  if (r.connection_state === "never_connected") return "pending";
  if (r.draining) return "draining";
  if (r.maintenance) return "maintenance";
  return r.connection_state === "connected" ? "online" : "offline";
}

export function toCapacity(r: NodeRow): NodeCapacity {
  return {
    id: r.id, name: r.name, labels: r.labels, roles: r.roles, connected: r.connection_state === "connected",
    maintenance: r.maintenance, draining: r.draining,
    cpuCores: r.facts?.cpuCores ?? null, memoryTotalBytes: r.facts?.memoryTotalBytes ?? null,
    diskFreeBytes: r.last_metrics?.diskFreeBytes ?? null,
    diskTotalBytes: r.facts?.diskTotalBytes ?? null,
    storageQuotaSupported: r.facts?.storageQuotaSupported ?? false,
    persistentVolumeQuotaSupported: r.facts?.persistentVolumeQuotaSupported ?? false,
    databaseVolumeQuotaSupported: r.facts?.databaseVolumeQuotaSupported ?? false,
    buildxAvailable: r.facts?.buildxAvailable ?? false,
    systemReservedCpuMillis: r.system_reserved_cpu_millis, systemReservedMemoryBytes: Number(r.system_reserved_memory_bytes),
    cpuOvercommit: Number(r.cpu_overcommit_ratio), memoryOvercommit: Number(r.memory_overcommit_ratio),
    reservedCpuMillis: Number(r.reserved_cpu), reservedMemoryBytes: Number(r.reserved_mem), reservedDiskBytes: Number(r.reserved_disk),
    usedPorts: r.ports ?? [],
  };
}

function toSummary(r: NodeRow): z.infer<typeof NodeSummary> {
  const c = r.observed_containers ?? [];
  // Containers/metrics are only meaningful while connected; when offline we show the last known values with timestamps.
  return {
    id: r.id, name: r.name, status: status(r), connectionState: r.connection_state, maintenance: r.maintenance, draining: r.draining, ingressFenced: r.ingress_fenced, ingressFencedSourceIp: r.ingress_fenced_source_ip,
    labels: r.labels, roles: r.roles, publicIp: r.public_ip, agentVersion: r.agent_version, facts: r.facts, wireguardAddress: r.wireguard_host, metrics: r.last_metrics,
    containers: { total: c.length, running: c.filter((x) => x.state === "running").length, managed: c.filter((x) => x.managed).length },
    reserved: { cpuMillis: Number(r.reserved_cpu), memoryBytes: Number(r.reserved_mem), diskBytes: Number(r.reserved_disk) },
    allocatable: allocatable(toCapacity(r)),
    lastHeartbeatAt: iso(r.last_heartbeat_at), connectedAt: iso(r.connected_at), disconnectedAt: iso(r.disconnected_at),
    createdAt: isoReq(r.created_at), resourceVersion: Number(r.resource_version),
    updates: { channel: r.update_channel, hold: r.update_hold, supported: !!r.facts?.autoUpdate, available: newestFor(r), lastRollback: parseRollback(r.facts?.lastRollbackJson) },
  };
}

export const nodeRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, redis } = app.deps;
  const bus = () => app.agent.bus;

  const selectNodes = (where: ReturnType<typeof sql>) => sql<NodeRow[]>`
    SELECT n.*, host(n.public_ip) AS public_ip, host(n.ingress_fenced_source_ip) AS ingress_fenced_source_ip,
      host(n.wireguard_address) AS wireguard_host,
      coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
      coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
      coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
      (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports,
      (SELECT array_agg(version) FROM agent_releases a WHERE a.withdrawn_at IS NULL AND (a.channel = 'stable' OR n.update_channel = 'beta')) AS release_versions
    FROM nodes n WHERE n.removed_at IS NULL AND ${where} ORDER BY n.name`;

  async function loadNode(id: string) {
    const [r] = await selectNodes(sql`n.id = ${id}`);
    if (!r) throw notFound("Node");
    return r;
  }

  // ── Enrollment ───────────────────────────────────────────────────────────────

  app.post(
    "/nodes/enrollment-tokens",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Create a one-time node enrollment token (platform administrators only)",
        body: z.object({ name: Slug, labels: z.array(Label).max(20).default([]), roles: z.array(Role).max(6).default(["general"]), publicIp: PublicIp.default(null) }),
        response: {
          201: z.object({ id: Id, token: z.string(), expiresAt: z.string(), installCommand: z.string(), manualCommand: z.string() }),
          403: ErrorBody, 409: ErrorBody,
        },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      requirePlatform(auth);
      const b = req.body;
      const clash = await sql`SELECT 1 FROM nodes WHERE name = ${b.name} AND removed_at IS NULL
        UNION ALL SELECT 1 FROM node_enrollment_tokens WHERE node_name = ${b.name} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`;
      if (clash.length) throw new ApiError(409, "name_taken", `A node or pending enrollment named "${b.name}" already exists.`);
      const { raw, hash } = newToken("lse_");
      const id = newId();
      const [row] = await sql<{ expires_at: Date }[]>`
        INSERT INTO node_enrollment_tokens (id, token_hash, node_name, labels, roles, public_ip, created_by, expires_at)
        VALUES (${id}, ${hash}, ${b.name}, ${b.labels}, ${b.roles}, ${b.publicIp}, ${auth.userId},
                now() + ${config.enrollTtlMs + " milliseconds"}::interval)
        RETURNING expires_at`;
      await audit(sql, req, { action: "node.enrollment.create", targetType: "node_enrollment", targetId: id, outcome: "success", metadata: { name: b.name, roles: b.roles } });
      const url = config.publicUrl;
      return reply.code(201).send({
        id, token: raw, expiresAt: isoReq(row!.expires_at),
        installCommand: `curl -fsSL ${url}/api/v1/agent/install.sh | sudo ARCTEN_URL=${url} ARCTEN_ENROLL_TOKEN=${raw} bash`,
        manualCommand: `arcten-agent enroll --url ${url} --token ${raw}`,
      });
    },
  );

  app.get(
    "/nodes/enrollment-tokens",
    {
      schema: {
        tags: ["Nodes"], summary: "Pending enrollments",
        response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string(), roles: z.array(z.string()), createdAt: z.string(), expiresAt: z.string() })) }) },
      },
    },
    async (req) => {
      requirePlatform(requireAuth(req));
      const rows = await sql<{ id: string; node_name: string; roles: string[]; created_at: Date; expires_at: Date }[]>`
        SELECT id, node_name, roles, created_at, expires_at FROM node_enrollment_tokens
        WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`;
      return { items: rows.map((r) => ({ id: r.id, name: r.node_name, roles: r.roles, createdAt: isoReq(r.created_at), expiresAt: isoReq(r.expires_at) })) };
    },
  );

  app.delete(
    "/nodes/enrollment-tokens/:id",
    { schema: { tags: ["Nodes"], summary: "Revoke a pending enrollment token", params: z.object({ id: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      requirePlatform(requireAuth(req));
      const r = await sql`UPDATE node_enrollment_tokens SET revoked_at = now() WHERE id = ${req.params.id} AND used_at IS NULL AND revoked_at IS NULL RETURNING node_name`;
      if (!r.length) throw notFound("Enrollment token");
      await audit(sql, req, { action: "node.enrollment.revoke", targetType: "node_enrollment", targetId: req.params.id, outcome: "success", metadata: { name: r[0]!.node_name } });
      return noContent(reply);
    },
  );

  app.post(
    "/agent/enroll",
    {
      schema: {
        tags: ["Agent"],
        summary: "Exchange a one-time enrollment token and CSR for a node certificate",
        security: [],
        body: z.object({ token: z.string().min(10).max(200), csrPem: z.string().min(100).max(10_000), facts: Facts.optional() }),
        response: {
          201: z.object({
            nodeId: Id, nodeName: z.string(), certificatePem: z.string(), caCertificatePem: z.string(),
            gatewayAddress: z.string(), heartbeatIntervalSeconds: z.number(), releasePublicKeys: z.array(z.string()),
          }),
          400: ErrorBody, 403: ErrorBody, 429: ErrorBody,
        },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "enroll", config.loginRateLimit);
      const { token, csrPem, facts } = req.body;
      const nodeId = newId();
      const result = await sql.begin(async (tx) => {
        const [t] = await tx<{ id: string; node_name: string; labels: string[]; roles: string[]; public_ip: string | null; created_by: string | null }[]>`
          UPDATE node_enrollment_tokens SET used_at = now()
          WHERE token_hash = ${hashToken(token)} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          RETURNING id, node_name, labels, roles, host(public_ip) AS public_ip, created_by`;
        if (!t) throw new ApiError(403, "invalid_enrollment_token", "This enrollment token is invalid, expired or already used. Generate a new one in Arcten.");
        const nameTaken = await tx`SELECT 1 FROM nodes WHERE name = ${t.node_name} AND removed_at IS NULL`;
        if (nameTaken.length) throw new ApiError(409, "name_taken", `A node named ${t.node_name} already exists.`);
        let issued;
        try {
          issued = signNodeCsr(app.agent.ca, csrPem, nodeId, config.nodeCertTtlMs);
        } catch (err) {
          throw new ApiError(400, "bad_csr", (err as Error).message);
        }
        // Auto-detect the public IP from where the agent enrolled, unless the operator set one.
        const publicIp = t.public_ip ?? reachableIp(clientIp(req));
        await tx`INSERT INTO nodes (id, name, labels, roles, public_ip, facts, created_by)
                 VALUES (${nodeId}, ${t.node_name}, ${t.labels}, ${t.roles}, ${publicIp}, ${facts ? tx.json(facts as never) : null}, ${t.created_by})`;
        await tx`INSERT INTO node_certificates (id, node_id, serial, fingerprint_sha256, not_before, not_after, issued_reason)
                 VALUES (${newId()}, ${nodeId}, ${issued.serial}, ${issued.fingerprint}, ${issued.notBefore}, ${issued.notAfter}, 'enrollment')`;
        await tx`UPDATE node_enrollment_tokens SET node_id = ${nodeId} WHERE id = ${t.id}`;
        return { name: t.node_name, issued, tokenId: t.id };
      });
      await audit(sql, req, {
        action: "node.enroll", targetType: "node", targetId: nodeId, outcome: "success", actorLabel: `agent:${result.name}`,
        metadata: { name: result.name, fingerprint: result.issued.fingerprint, hostname: facts?.hostname },
      });
      return reply.code(201).send({
        nodeId, nodeName: result.name, certificatePem: result.issued.certPem, caCertificatePem: app.agent.ca.certPem,
        gatewayAddress: config.gatewayAddress, heartbeatIntervalSeconds: config.heartbeatIntervalS,
        releasePublicKeys: await trustedReleaseKeys(sql),
      });
    },
  );

  // ── Nodes ────────────────────────────────────────────────────────────────────

  app.get(
    "/nodes",
    { schema: { tags: ["Nodes"], summary: "List nodes", response: { 200: z.object({ items: z.array(NodeSummary) }), 403: ErrorBody } } },
    async (req) => {
      requirePlatform(requireAuth(req));
      return { items: (await selectNodes(sql`true`)).map(toSummary) };
    },
  );

  app.get(
    "/nodes/:nodeId",
    { schema: { tags: ["Nodes"], summary: "Node detail", params: z.object({ nodeId: Id }), response: { 200: NodeDetail, 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      requirePlatform(requireAuth(req));
      const r = await loadNode(req.params.nodeId);
      const certs = await sql<{ serial: string; fingerprint_sha256: string; not_before: Date; not_after: Date; issued_reason: string; revoked_at: Date | null; revoke_reason: string | null }[]>`
        SELECT serial, fingerprint_sha256, not_before, not_after, issued_reason, revoked_at, revoke_reason
        FROM node_certificates WHERE node_id = ${r.id} ORDER BY not_before DESC LIMIT 20`;
      return {
        ...toSummary(r),
        systemReserved: { cpuMillis: r.system_reserved_cpu_millis, memoryBytes: Number(r.system_reserved_memory_bytes) },
        overcommit: { cpu: Number(r.cpu_overcommit_ratio), memory: Number(r.memory_overcommit_ratio) },
        containerList: (r.observed_containers ?? []).sort((a, b) => Number(b.managed) - Number(a.managed) || a.name.localeCompare(b.name)),
        certificates: certs.map((c) => ({
          serial: c.serial, fingerprint: c.fingerprint_sha256, notBefore: isoReq(c.not_before), notAfter: isoReq(c.not_after),
          issuedReason: c.issued_reason, revokedAt: iso(c.revoked_at), revokeReason: c.revoke_reason,
        })),
      };
    },
  );

  app.patch(
    "/nodes/:nodeId",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Update labels, roles, maintenance/drain state, reserves and overcommit policy",
        params: z.object({ nodeId: Id }),
        body: z.object({
          resourceVersion: z.number().int().positive(),
          labels: z.array(Label).max(20).optional(),
          roles: z.array(Role).max(6).optional(),
          publicIp: PublicIp.optional(),
          maintenance: z.boolean().optional(),
          draining: z.boolean().optional(),
          ingressFenced: z.boolean().optional(),
          systemReservedCpuMillis: z.number().int().min(0).max(64_000).optional(),
          systemReservedMemoryBytes: z.number().int().min(0).optional(),
          cpuOvercommit: z.number().min(1).max(8).optional(),
          memoryOvercommit: z.number().min(1).max(2).optional(),
          updateChannel: z.enum(["stable", "beta"]).optional(),
          updateHold: z.boolean().optional(),
        }),
        response: { 200: NodeSummary, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      requirePlatform(requireAuth(req));
      const before = await loadNode(req.params.nodeId);
      const b = req.body;
      if (b.ingressFenced === true && !config.ingressSourceIp) throw new ApiError(409, "ingress_source_ip_missing", "Set ARCTEN_INGRESS_SOURCE_IP before attesting this node's firewall.");
      // Draining implies maintenance (no new placements); leaving maintenance stops draining.
      const maintenance = b.draining === true ? true : b.maintenance;
      const draining = b.maintenance === false ? false : b.draining;
      const { resourceVersion: _rv, ...changes } = b;
      const action = b.draining ? "node.drain" : maintenance === true && !before.maintenance ? "node.maintenance.enter"
        : maintenance === false && before.maintenance ? "node.maintenance.exit" : "node.update";
      await sql.begin(async (tx) => {
        const [locked] = await tx`SELECT id FROM nodes WHERE id = ${req.params.nodeId} AND removed_at IS NULL AND resource_version = ${b.resourceVersion} FOR UPDATE`;
        if (!locked) throw new ApiError(409, "conflict", "This node was changed by someone else. Reload and try again.");
        if (b.ingressFenced === false) {
          const [activeFailover] = await tx`SELECT 1 FROM service_failovers
            WHERE status IN ('queued', 'deploying') AND (source_node_id = ${req.params.nodeId} OR target_node_id = ${req.params.nodeId}) LIMIT 1`;
          if (activeFailover) throw new ApiError(409, "node_fence_in_use", "This node is participating in an active service recovery. Keep ingress fenced until recovery finishes.");
        }
        await tx`
          UPDATE nodes SET
            labels = coalesce(${b.labels ?? null}, labels),
            roles = coalesce(${b.roles ?? null}, roles),
            public_ip = ${b.publicIp !== undefined ? tx`${b.publicIp}` : tx`public_ip`},
            maintenance = coalesce(${maintenance ?? null}, maintenance),
            draining = coalesce(${draining ?? null}, draining),
            ingress_fenced = coalesce(${b.ingressFenced ?? null}, ingress_fenced),
            ingress_fenced_source_ip = ${b.ingressFenced === undefined ? tx`ingress_fenced_source_ip` : b.ingressFenced ? tx`${config.ingressSourceIp}::inet` : tx`NULL`},
            system_reserved_cpu_millis = coalesce(${b.systemReservedCpuMillis ?? null}, system_reserved_cpu_millis),
            system_reserved_memory_bytes = coalesce(${b.systemReservedMemoryBytes ?? null}, system_reserved_memory_bytes),
            cpu_overcommit_ratio = coalesce(${b.cpuOvercommit ?? null}, cpu_overcommit_ratio),
            memory_overcommit_ratio = coalesce(${b.memoryOvercommit ?? null}, memory_overcommit_ratio),
            update_channel = coalesce(${b.updateChannel ?? null}, update_channel),
            update_hold = coalesce(${b.updateHold ?? null}, update_hold),
            resource_version = resource_version + 1, updated_at = now()
          WHERE id = ${req.params.nodeId} AND removed_at IS NULL AND resource_version = ${b.resourceVersion}`;
        await audit(tx, req, { action, targetType: "node", targetId: req.params.nodeId, outcome: "success", metadata: { name: before.name, ...changes } });
      });
      return toSummary(await loadNode(req.params.nodeId));
    },
  );

  app.get(
    "/nodes/:nodeId/metrics",
    {
      schema: {
        tags: ["Nodes"], summary: "Recent node samples (bounded window)",
        params: z.object({ nodeId: Id }),
        querystring: z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) }),
        response: {
          200: z.object({
            points: z.array(z.object({ t: z.string(), cpu: z.number(), memoryUsed: z.number(), diskFree: z.number(), rxBps: z.number().nullable(), txBps: z.number().nullable() })),
          }),
        },
      },
    },
    async (req) => {
      requirePlatform(requireAuth(req));
      await loadNode(req.params.nodeId);
      // Downsample to ≤ 120 points; network as per-second rates from counter deltas.
      const rows = await sql<{ t: Date; cpu: number; mem: string; disk: string; rx: string; tx: string; secs: number }[]>`
        WITH b AS (
          SELECT date_bin(make_interval(secs => greatest(10, ${req.query.minutes * 60} / 120)), sampled_at, 'epoch') AS t,
                 avg(cpu_percent) AS cpu, max(memory_used_bytes) AS mem, min(disk_free_bytes) AS disk,
                 max(net_rx_bytes) AS rx, max(net_tx_bytes) AS tx
          FROM node_metrics
          WHERE node_id = ${req.params.nodeId} AND sampled_at > now() - make_interval(mins => ${req.query.minutes})
          GROUP BY 1
        ) SELECT t, cpu, mem, disk, rx, tx, extract(epoch FROM t - lag(t) OVER (ORDER BY t))::float AS secs FROM b ORDER BY t`;
      let prev: { rx: number; tx: number } | null = null;
      const points = rows.map((r) => {
        const rx = Number(r.rx), tx = Number(r.tx);
        // Counters reset on host reboot → treat negative deltas as unknown, not as zero traffic.
        const rate = (cur: number, p: number | undefined) => (p == null || !r.secs || cur < p ? null : (cur - p) / r.secs);
        const point = { t: isoReq(r.t), cpu: Math.round(r.cpu * 10) / 10, memoryUsed: Number(r.mem), diskFree: Number(r.disk), rxBps: rate(rx, prev?.rx), txBps: rate(tx, prev?.tx) };
        prev = { rx, tx };
        return point;
      });
      return { points };
    },
  );

  // ── Operations ───────────────────────────────────────────────────────────────

  type OpRow = {
    id: string; node_id: string; kind: string; params: Record<string, unknown>; status: z.infer<typeof Operation>["status"]; attempts: number;
    requester: string | null; created_at: Date; dispatched_at: Date | null; finished_at: Date | null; deadline_at: Date; result: unknown; error: string | null;
  };
  const toOp = (o: OpRow): z.infer<typeof Operation> => ({
    id: o.id, nodeId: o.node_id, kind: o.kind, params: o.params, status: o.status, attempts: o.attempts, requestedBy: o.requester,
    createdAt: isoReq(o.created_at), dispatchedAt: iso(o.dispatched_at), finishedAt: iso(o.finished_at), deadlineAt: isoReq(o.deadline_at),
    result: o.result, error: o.error,
  });
  const selectOps = sql`SELECT o.*, u.display_name AS requester FROM operations o LEFT JOIN users u ON u.id = o.requested_by`;

  app.post(
    "/nodes/wireguard/reconcile",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Allocate stable overlay addresses and queue a WireGuard mesh update for opted-in nodes",
        response: {
          202: z.object({
            batchId: Id,
            overlayCidr: z.literal("10.254.0.0/16"),
            listenPort: z.literal(51820),
            items: z.array(z.object({ nodeId: Id, nodeName: z.string(), address: z.string(), operationId: Id, peers: z.number().int() })),
            warning: z.string(),
          }),
          403: ErrorBody, 409: ErrorBody,
        },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      requirePlatform(auth);
      const batchId = newId();
      const plans = await sql.begin(async (tx) => {
        // Serialize allocators and concurrent reconciliations. Address assignments persist across membership changes.
        await tx`SELECT pg_advisory_xact_lock(hashtext('arcten:wireguard:overlay'))`;
        const nodes = await tx<{ id: string; name: string; address: string | null; publicIp: string | null; publicKey: string; available: boolean }[]>`
          SELECT id, name, host(wireguard_address) AS address, host(public_ip) AS "publicIp",
                 facts->>'wireguardPublicKey' AS "publicKey", coalesce((facts->>'wireguardAvailable')::boolean, false) AS available
          FROM nodes
          WHERE removed_at IS NULL AND coalesce((facts->>'wireguardEnabled')::boolean, false)
          ORDER BY created_at, id
          FOR UPDATE`;
        if (!nodes.length) throw new ApiError(409, "wireguard_nodes_missing", "No nodes are opted into WireGuard. Install the agent with ARCTEN_AGENT_WIREGUARD=1 first.");
        if (nodes.length > 257) throw new ApiError(409, "wireguard_mesh_too_large", "The WireGuard peer limit is 256 nodes per mesh.");
        const incomplete = nodes.filter((node) => !node.available || !/^[A-Za-z0-9+/]{43}=$/.test(node.publicKey ?? "") || !node.publicIp || !isIP(node.publicIp));
        if (incomplete.length) throw new ApiError(409, "wireguard_nodes_not_ready", `WireGuard isn't ready on: ${incomplete.map((node) => node.name).join(", ")}. Confirm each agent is connected, has WireGuard enabled, and has a reachable node IP.`);

        const assigned = await tx<{ address: string }[]>`SELECT host(wireguard_address) AS address FROM nodes WHERE wireguard_address IS NOT NULL`;
        const occupied = new Set(assigned.map((row) => row.address));
        let cursor = 0;
        for (const node of nodes) {
          if (node.address) continue;
          let address: string | undefined;
          while (cursor < 64_009) {
            const candidate = `10.254.${Math.floor(cursor / 253) + 1}.${(cursor % 253) + 1}`;
            cursor += 1;
            if (!occupied.has(candidate)) { address = candidate; break; }
          }
          if (!address) throw new ApiError(409, "wireguard_address_pool_exhausted", "The Arcten WireGuard address pool is exhausted.");
          await tx`UPDATE nodes SET wireguard_address = ${`${address}/32`}::inet, updated_at = now() WHERE id = ${node.id}`;
          node.address = address;
          occupied.add(address);
        }

        const ids = nodes.map((node) => node.id);
        await tx`UPDATE operations SET status = 'cancelled', finished_at = now(), error = 'Superseded by a newer WireGuard mesh reconciliation.'
          WHERE node_id = ANY(${ids}::uuid[]) AND kind = 'network.wireguard.apply' AND status = 'queued'`;
        const queued = [] as { nodeId: string; nodeName: string; address: string; operationId: string; peers: number }[];
        for (const node of nodes) {
          if (!node.address) throw new ApiError(500, "wireguard_address_missing", "A mesh node has no allocated WireGuard address.");
          const operationId = newId();
          const config = {
            address: `${node.address}/32`,
            listenPort: 51820,
            peers: nodes.filter((peer) => peer.id !== node.id).map((peer) => ({
              publicKey: peer.publicKey,
              allowedIp: `${peer.address}/32`,
              endpoint: `${peer.publicIp!.includes(":") ? `[${peer.publicIp}]` : peer.publicIp}:51820`,
              keepaliveSeconds: 25,
            })),
          };
          await tx`INSERT INTO operations (id, node_id, kind, params, idempotency_key, requested_by, deadline_at)
            VALUES (${operationId}, ${node.id}, 'network.wireguard.apply', ${tx.json({ config } as never)}, ${`wg-reconcile:${batchId}:${node.id}`}, ${auth.userId}, now() + interval '10 minutes')`;
          queued.push({ nodeId: node.id, nodeName: node.name, address: node.address!, operationId, peers: config.peers.length });
        }
        await audit(tx, req, {
          action: "node.wireguard.reconcile", targetType: "node", targetId: nodes[0]!.id, outcome: "success",
          metadata: { batchId, overlayCidr: "10.254.0.0/16", listenPort: 51820, nodes: queued.map(({ nodeId, peers }) => ({ nodeId, peers })) },
        });
        return queued;
      });
      for (const plan of plans) await bus().publish(plan.nodeId, { type: "dispatch" });
      return reply.code(202).send({
        batchId, overlayCidr: "10.254.0.0/16", listenPort: 51820, items: plans,
        warning: "Open UDP 51820 between every participating node before applying. This creates node-to-node tunnels only; it does not route workloads or replicate databases.",
      });
    },
  );

  app.post(
    "/nodes/:nodeId/operations",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Queue a validated lifecycle operation for a node's agent. Returns immediately; poll the operation for its result.",
        params: z.object({ nodeId: Id }),
        body: z.intersection(OperationBody, z.object({ idempotencyKey: z.string().min(8).max(100).optional() })),
        response: { 202: Operation, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      requirePlatform(auth);
      const node = await loadNode(req.params.nodeId);
      const b = req.body;
      if (b.kind.startsWith("container.")) {
        const target = (node.observed_containers ?? []).find((c) => c.id.startsWith((b.params as { containerId: string }).containerId));
        if (!target) throw new ApiError(404, "container_not_found", "That container isn't in the node's last reported state.");
        if (!target.managed) {
          await audit(sql, req, { action: `node.operation.${b.kind}`, targetType: "node", targetId: node.id, outcome: "denied", metadata: { container: target.name, reason: "unmanaged" } });
          throw new ApiError(403, "unmanaged_container", "Arcten only operates containers it manages (label arcten.managed=true).");
        }
      }
      if (b.idempotencyKey) {
        const [existing] = await sql<OpRow[]>`${selectOps} WHERE o.idempotency_key = ${b.idempotencyKey}`;
        if (existing) {
          if (existing.node_id !== node.id || existing.kind !== b.kind) throw new ApiError(409, "idempotency_conflict", "That idempotency key was used for a different request.");
          return reply.code(202).send(toOp(existing));
        }
      }
      const id = newId();
      await sql`INSERT INTO operations (id, node_id, kind, params, idempotency_key, requested_by, deadline_at)
                VALUES (${id}, ${node.id}, ${b.kind}, ${sql.json(b.params as never)}, ${b.idempotencyKey ?? null}, ${auth.userId}, now() + interval '2 minutes')`;
      await audit(sql, req, { action: `node.operation.${b.kind}`, targetType: "node", targetId: node.id, outcome: "success", metadata: { name: node.name, operationId: id, ...b.params } });
      await bus().publish(node.id, { type: "dispatch" });
      const [op] = await sql<OpRow[]>`${selectOps} WHERE o.id = ${id}`;
      return reply.code(202).send(toOp(op!));
    },
  );

  app.get(
    "/nodes/:nodeId/operations",
    {
      schema: {
        tags: ["Nodes"], summary: "Recent operations for a node", params: z.object({ nodeId: Id }),
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
        response: { 200: z.object({ items: z.array(Operation) }) },
      },
    },
    async (req) => {
      requirePlatform(requireAuth(req));
      const rows = await sql<OpRow[]>`${selectOps} WHERE o.node_id = ${req.params.nodeId} ORDER BY o.created_at DESC LIMIT ${req.query.limit}`;
      return { items: rows.map(toOp) };
    },
  );

  app.get(
    "/operations/:operationId",
    { schema: { tags: ["Nodes"], summary: "Get an operation", params: z.object({ operationId: Id }), response: { 200: Operation, 404: ErrorBody } } },
    async (req) => {
      requirePlatform(requireAuth(req));
      const [o] = await sql<OpRow[]>`${selectOps} WHERE o.id = ${req.params.operationId}`;
      if (!o) throw notFound("Operation");
      return toOp(o);
    },
  );

  // ── Credentials and removal ──────────────────────────────────────────────────

  app.post(
    "/nodes/:nodeId/revoke",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Revoke every certificate for a node and disconnect it. The node must be re-enrolled to return.",
        params: z.object({ nodeId: Id }),
        body: z.object({ reason: z.string().trim().min(3).max(200) }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      requirePlatform(requireAuth(req));
      const node = await loadNode(req.params.nodeId);
      const r = await sql`UPDATE node_certificates SET revoked_at = now(), revoke_reason = ${req.body.reason}
                          WHERE node_id = ${node.id} AND revoked_at IS NULL RETURNING serial`;
      await bus().publish(node.id, { type: "disconnect", reason: `Credentials revoked: ${req.body.reason}`, reenroll: true });
      await audit(sql, req, { action: "node.credentials.revoke", targetType: "node", targetId: node.id, outcome: "success", metadata: { name: node.name, certificates: r.length, reason: req.body.reason } });
      return noContent(reply);
    },
  );

  app.delete(
    "/nodes/:nodeId",
    {
      schema: {
        tags: ["Nodes"],
        summary: "Remove a node. Revokes its credentials. Refused while workloads hold reservations on it.",
        params: z.object({ nodeId: Id }),
        body: z.object({ confirmName: z.string() }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      requirePlatform(requireAuth(req));
      const node = await loadNode(req.params.nodeId);
      if (req.body.confirmName !== node.name) throw new ApiError(400, "confirmation_mismatch", `Type "${node.name}" to confirm.`);
      const [held] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM resource_reservations WHERE node_id = ${node.id}`;
      if (held!.n > 0) throw new ApiError(409, "node_in_use", `${held!.n} workload(s) are placed on this node. Move or delete them first.`);
      await sql.begin(async (tx) => {
        await tx`UPDATE node_certificates SET revoked_at = now(), revoke_reason = 'node removed' WHERE node_id = ${node.id} AND revoked_at IS NULL`;
        await tx`UPDATE operations SET status = 'cancelled', finished_at = now() WHERE node_id = ${node.id} AND status IN ('queued','dispatched')`;
        await tx`UPDATE nodes SET removed_at = now(), updated_at = now() WHERE id = ${node.id}`;
      });
      await bus().publish(node.id, { type: "disconnect", reason: "This node was removed from Arcten.", reenroll: true });
      await audit(sql, req, { action: "node.remove", targetType: "node", targetId: node.id, outcome: "success", metadata: { name: node.name } });
      return noContent(reply);
    },
  );

  // ── Scheduling ───────────────────────────────────────────────────────────────

  app.post(
    "/scheduler/explain",
    {
      schema: {
        tags: ["Scheduling"],
        summary: "Dry-run placement against live node capacity and explain the decision",
        body: z.object({
          cpuMillis: z.number().int().min(0).max(256_000),
          memoryBytes: z.number().int().min(0),
          diskBytes: z.number().int().min(0).default(0),
          ports: z.array(z.object({ port: z.number().int().min(1).max(65535), protocol: z.enum(["tcp", "udp"]) })).max(20).default([]),
          requiredLabels: z.array(Label).max(10).default([]),
          preferredRoles: z.array(Role).max(6).default([]),
        }),
        response: {
          200: z.object({
            summary: z.string(),
            chosen: z.object({ nodeId: Id, nodeName: z.string() }).nullable(),
            candidates: z.array(z.object({ nodeId: Id, nodeName: z.string(), eligible: z.boolean(), reasons: z.array(z.string()), score: z.number(), freeAfter: Capacity.optional() })),
          }),
        },
      },
    },
    async (req) => {
      requirePlatform(requireAuth(req));
      const nodes = (await selectNodes(sql`true`)).map(toCapacity);
      const r = place(req.body, nodes);
      return { summary: r.summary, chosen: r.chosen ? { nodeId: r.chosen.nodeId, nodeName: r.chosen.nodeName } : null, candidates: r.candidates };
    },
  );
};
