/**
 * Shared Minecraft server helpers for the server and network routes: row shape, API output,
 * loading, agent operations and provisioning (including network membership).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ApiError, notFound } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId } from "../security.js";
import { javaFor, SOFTWARE, SOFTWARE_INFO, type Software } from "../minecraft-software.js";
import { DEFAULT_BEDROCK, type BedrockSettings } from "../bedrock.js";
import { JAR_PLACEHOLDER } from "../jars.js";

export const Status = z.enum(["provisioning", "starting", "running", "stopping", "stopped", "crashed", "failed", "node_offline", "unknown"]);

export const ServerOut = z.object({
  id: Id, organizationId: Id, projectId: Id, projectName: z.string(), name: z.string(), slug: z.string(),
  kind: z.enum(["server", "proxy"]), edition: z.enum(["java", "bedrock"]),
  network: z.object({ id: Id, name: z.string(), backendName: z.string().nullable() }).nullable(),
  jar: z.object({ id: Id, name: z.string() }).nullable(),
  software: z.string(), softwareName: z.string(), version: z.string(), build: z.string().nullable(), javaVersion: z.number().nullable(),
  status: Status, desiredState: z.enum(["running", "stopped"]), pendingAction: z.string().nullable(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean(), publicIp: z.string().nullable() }).nullable(),
  port: z.number().nullable(), address: z.string().nullable(),
  memoryBytes: z.number(), cpuMillis: z.number(), diskBytes: z.number(), jvmPreset: z.enum(["aikar", "none"]), jvmExtraArgs: z.string(),
  properties: z.record(z.string(), z.string()), playersOnline: z.number().nullable(), playersMax: z.number().nullable(),
  reportedVersion: z.string().nullable(), lastError: z.string().nullable(), startedAt: z.string().nullable(),
  restartRequired: z.boolean(), eulaAcceptedAt: z.string(),
  hostingProvider: z.string().nullable(), externalBindingId: z.string().nullable(),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

export type Row = {
  id: string; organization_id: string; project_id: string; project_name: string; name: string; slug: string;
  kind: "server" | "proxy"; edition: "java" | "bedrock"; network_id: string | null; network_name: string | null; backend_name: string | null;
  jar_id: string | null; jar_name: string | null;
  software: Software | "bedrock"; mc_version: string; build: string | null; jar_url: string; jar_checksum: string; java_version: number | null;
  memory_bytes: string; cpu_millis: number; disk_bytes: string; port: number | null; jvm_preset: "aikar" | "none"; jvm_extra_args: string; properties: Record<string, string>;
  eula_accepted_at: Date; desired_state: "running" | "stopped"; observed_state: string; last_error: string | null;
  players_online: number | null; players_max: number | null; reported_version: string | null; started_at: Date | null;
  config_changed_at: Date | null; applied_at: Date | null; pending_operation_id: string | null; pending_action: string | null;
  node_id: string | null; node_name: string | null; node_connected: boolean | null; node_ip: string | null;
  node_wg_address: string | null; node_facts: Record<string, unknown> | null;
  network_node_id: string | null; network_node_wg_address: string | null; network_node_facts: Record<string, unknown> | null;
  hosting_provider: string | null; external_binding_id: string | null;
  resource_version: string; created_at: Date; updated_at: Date;
  plugin_auto_update?: boolean; plugins_checked_at?: Date | null;
};

export function status(r: Row): z.infer<typeof Status> {
  if (r.node_id && r.node_connected === false) return "node_offline";
  const s = r.observed_state;
  return (Status.options as readonly string[]).includes(s) ? (s as z.infer<typeof Status>) : "unknown";
}

export function toOut(r: Row): z.infer<typeof ServerOut> {
  return {
    id: r.id, organizationId: r.organization_id, projectId: r.project_id, projectName: r.project_name, name: r.name, slug: r.slug,
    kind: r.kind, edition: r.edition, network: r.network_id ? { id: r.network_id, name: r.network_name ?? "", backendName: r.backend_name } : null,
    jar: r.jar_id ? { id: r.jar_id, name: r.jar_name ?? "Uploaded jar" } : null,
    software: r.software, softwareName: r.edition === "bedrock" ? "Bedrock Dedicated Server" : r.jar_id ? "Uploaded JAR" : SOFTWARE_INFO[r.software as Software]?.name ?? r.software, version: r.mc_version, build: r.build, javaVersion: r.java_version,
    status: status(r), desiredState: r.desired_state, pendingAction: r.pending_action,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected, publicIp: r.node_ip } : null,
    // Network backends are reached through their proxy, so only the proxy has an address. Cross-node
    // backend bind addresses are private overlay endpoints, never public addresses.
    port: r.port, address: (!r.network_id || r.kind === "proxy") && r.node_ip && r.port ? `${r.node_ip}${r.port === 25565 ? "" : `:${r.port}`}` : null,
    memoryBytes: Number(r.memory_bytes), cpuMillis: r.cpu_millis, diskBytes: Number(r.disk_bytes), jvmPreset: r.jvm_preset, jvmExtraArgs: r.jvm_extra_args,
    properties: r.properties ?? {}, playersOnline: r.players_online, playersMax: r.players_max, reportedVersion: r.reported_version,
    lastError: r.last_error, startedAt: iso(r.started_at),
    restartRequired: !!(r.config_changed_at && (!r.applied_at || r.config_changed_at > r.applied_at)),
    eulaAcceptedAt: isoReq(r.eula_accepted_at),
    hostingProvider: r.hosting_provider ?? null, externalBindingId: r.external_binding_id ?? null,
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

/** Docker network shared by a Minecraft network's members on their node. */
export const dockerNetworkName = (networkId: string) => `ls-net-${networkId.slice(0, 8)}`;
/** Container name (and DNS name on the network) the agent gives a server. Must match apps/agent/src/minecraft.ts. */
export const containerName = (slug: string, serverId: string) => `ls-mc-${slug}-${serverId.slice(0, 8)}`;

export function mcHelpers(app: FastifyInstance) {
  const { sql } = app.deps;
  const bus = () => app.agent.bus;

  const select = (where: ReturnType<typeof sql>) => sql<Row[]>`
    SELECT m.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip,
      host(n.wireguard_address) AS node_wg_address, n.facts AS node_facts,
      nw.node_id AS network_node_id, host(pn.wireguard_address) AS network_node_wg_address, pn.facts AS network_node_facts,
      nw.name AS network_name, jr.name AS jar_name
    FROM minecraft_servers m JOIN projects p ON p.id = m.project_id LEFT JOIN nodes n ON n.id = m.node_id
      LEFT JOIN minecraft_networks nw ON nw.id = m.network_id LEFT JOIN nodes pn ON pn.id = nw.node_id LEFT JOIN minecraft_jars jr ON jr.id = m.jar_id
    WHERE m.deleted_at IS NULL AND ${where} ORDER BY p.name, m.kind DESC, m.name`;

  async function load(orgId: string, serverId: string) {
    const [r] = await select(sql`m.id = ${serverId} AND m.organization_id = ${orgId}`);
    if (!r) throw notFound("Server");
    return r;
  }

  async function settings() {
    const [row] = await sql<{ value: { javaImages: Record<string, string>; portRangeStart: number; portRangeEnd: number } }[]>`SELECT value FROM platform_settings WHERE key = 'minecraft'`;
    return row?.value ?? {
      javaImages: {
        "8": "eclipse-temurin:8-jre",
        "11": "eclipse-temurin:11-jre",
        "17": "eclipse-temurin:17-jre",
        "21": "eclipse-temurin:21-jre",
        "25": "eclipse-temurin:25-jre",
      },
      portRangeStart: 25565,
      portRangeEnd: 25665,
    };
  }

  async function settingsBedrock(): Promise<BedrockSettings> {
    const [row] = await sql<{ value: Partial<BedrockSettings> }[]>`SELECT value FROM platform_settings WHERE key = 'bedrock'`;
    return { ...DEFAULT_BEDROCK, ...(row?.value ?? {}) };
  }

  /** Provisions a native Bedrock server (UDP, no Java). Shares lifecycle with Java once running. */
  async function provisionBedrock(r: Row, userId: string | null, start: boolean) {
    const bs = await settingsBedrock();
    const extra = await sql<{ port: number; container_port: number | null; protocol: "tcp" | "udp"; exposure: "public" | "private" }[]>`
      SELECT port, container_port, protocol, exposure FROM port_allocations WHERE owner_type = 'mc_extra' AND owner_id = ${r.id} AND node_id = ${r.node_id}`;
    if (r.network_id && extra.some((entry) => entry.exposure === "public")) throw new ApiError(409, "network_backend_public_port", "A Minecraft network backend has a public extra port. Change it to private before applying the network.");
    const opId = await queueOp(r.node_id!, "mc.provision", {
      serverId: r.id, slug: r.slug, kind: "server", edition: "bedrock", bedrockImage: bs.image,
      jarUrl: r.jar_url, jarChecksum: r.jar_checksum, memoryBytes: Number(r.memory_bytes), cpuMillis: r.cpu_millis, diskBytes: Number(r.disk_bytes),
      hostPort: r.port ?? 0, properties: r.properties ?? {}, eulaAcceptedAt: isoReq(r.eula_accepted_at), start,
      extraPorts: extra.map((e) => ({ container: e.container_port ?? e.port, host: e.port, protocol: e.protocol, ...(e.exposure === "private" ? { hostIp: "127.0.0.1" } : {}) })),
    }, userId, 900);
    await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'provision', observed_state = 'provisioning',
              last_error = NULL, desired_state = ${start ? "running" : "stopped"}, updated_at = now() WHERE id = ${r.id}`;
    return opId;
  }

  async function queueOp(nodeId: string, kind: string, params: Record<string, unknown>, userId: string | null, deadlineS = 120) {
    const id = newId();
    await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${id}, ${nodeId}, ${kind}, ${sql.json(params as never)}, ${userId}, now() + ${deadlineS + " seconds"}::interval)`;
    await bus().publish(nodeId, { type: "dispatch" });
    return id;
  }

  /** Runs a short operation and waits for its result. File contents are scrubbed from the table afterwards. */
  async function runOp<T>(r: Row, kind: string, params: Record<string, unknown>, userId: string | null, opts: { timeoutS?: number; scrub?: boolean } = {}): Promise<T> {
    if (!r.node_id) throw new ApiError(409, "not_placed", "This server isn't placed on a node.");
    if (!r.node_connected) throw new ApiError(409, "node_offline", `${r.node_name ?? "The node"} is offline. Try again when it reconnects.`);
    const timeoutS = opts.timeoutS ?? 20;
    const opId = await queueOp(r.node_id, kind, { serverId: r.id, ...params }, userId, timeoutS + 10);
    try {
      for (let i = 0; i < timeoutS * 10; i++) {
        const [o] = await sql<{ status: string; result: T; error: string | null }[]>`SELECT status, result, error FROM operations WHERE id = ${opId}`;
        if (o?.status === "succeeded") return o.result;
        if (o?.status === "failed" || o?.status === "timed_out") throw new ApiError(409, "operation_failed", o.error ?? "The node couldn't complete that.");
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new ApiError(504, "operation_timeout", "The node didn't answer in time. Try again.");
    } finally {
      if (opts.scrub) await sql`UPDATE operations SET params = params - 'text' - 'base64', result = NULL WHERE id = ${opId}`.catch(() => {});
    }
  }

  async function provision(r: Row, userId: string | null, start: boolean) {
    const s = await settings();
    const image = s.javaImages[String(r.java_version)];
    if (!image) throw new ApiError(409, "no_java_image", `No Java ${r.java_version} image is configured. Set one under Settings → Integrations.`);
    // Uploaded jars: the gateway swaps in a short-lived signed download link for this node at dispatch.
    const jarInject = r.jar_id ? { jarDownload: { jarId: r.jar_id, nodeId: r.node_id } } : {};
    const remoteBackend = r.kind === "server" && !!r.network_id && !!r.network_node_id && r.node_id !== r.network_node_id;
    if (remoteBackend) {
      const localReady = r.node_connected && r.node_wg_address?.startsWith("10.254.") && r.node_facts?.wireguardConfigured === true && r.node_facts?.wireguardRoutingConfigured === true;
      const proxyReady = r.network_node_wg_address?.startsWith("10.254.") && r.network_node_facts?.wireguardConfigured === true && r.network_node_facts?.wireguardRoutingConfigured === true;
      if (!localReady || !proxyReady) throw new ApiError(409, "network_overlay_unavailable", "Cross-node Minecraft backends require active WireGuard workload routing on both the proxy node and backend node. Reconcile the mesh and enable workload routing first.");
      if (!r.port) throw new ApiError(409, "network_backend_port_missing", "A cross-node backend needs its private WireGuard port allocation. Reattach it to the network to allocate one.");
    }
    const net = r.network_id
      ? {
          // The forwarding secret is attached by the gateway at dispatch; it never sits in the operations table.
          $inject: { forwardingSecret: { networkId: r.network_id, at: "network" }, ...jarInject },
          network: { dockerNetwork: dockerNetworkName(r.network_id), ...(remoteBackend ? { bindIp: r.node_wg_address! } : {}), ...(r.kind === "proxy" ? { proxy: await proxyConfig(r.network_id) } : {}) },
        }
      : {};
    // Additional user-managed ports (spec §17), published alongside the game port.
    const extra = await sql<{ port: number; container_port: number | null; protocol: "tcp" | "udp"; exposure: "public" | "private" }[]>`
      SELECT port, container_port, protocol, exposure FROM port_allocations WHERE owner_type = 'mc_extra' AND owner_id = ${r.id} AND node_id = ${r.node_id}`;
    const extraPorts = extra.map((e) => ({ container: e.container_port ?? e.port, host: e.port, protocol: e.protocol, ...(e.exposure === "private" ? { hostIp: "127.0.0.1" } : {}) }));
    const opId = await queueOp(r.node_id!, "mc.provision", {
      serverId: r.id, slug: r.slug, kind: r.kind, software: r.software, version: r.mc_version, build: r.build, jarUrl: r.jar_url, jarChecksum: r.jar_checksum, javaImage: image,
      memoryBytes: Number(r.memory_bytes), cpuMillis: r.cpu_millis, diskBytes: Number(r.disk_bytes), hostPort: r.port ?? 0, jvmPreset: r.jvm_preset, jvmExtraArgs: r.jvm_extra_args,
      properties: r.kind === "proxy" ? {} : r.properties ?? {}, eulaAcceptedAt: isoReq(r.eula_accepted_at), start, extraPorts,
      ...(r.jar_id && !r.network_id ? { $inject: jarInject } : {}), ...net,
    }, userId, 900);
    await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'provision', observed_state = 'provisioning',
              last_error = NULL, desired_state = ${start ? "running" : "stopped"}, updated_at = now() WHERE id = ${r.id}`;
    return opId;
  }

  /** What the proxy's velocity.toml should say right now. */
  async function proxyConfig(networkId: string) {
    const [n] = await sql<{ try_order: string[] }[]>`SELECT try_order FROM minecraft_networks WHERE id = ${networkId}`;
    const members = await sql<{ id: string; slug: string; kind: string; backend_name: string | null; properties: Record<string, string>; node_id: string; port: number | null; wg_address: string | null; connected: boolean; node_facts: Record<string, unknown> | null }[]>`
      SELECT m.id, m.slug, m.kind, m.backend_name, m.properties, m.node_id, m.port, host(n.wireguard_address) AS wg_address,
        n.connection_state = 'connected' AS connected, n.facts AS node_facts
      FROM minecraft_servers m JOIN nodes n ON n.id = m.node_id WHERE m.network_id = ${networkId} AND m.deleted_at IS NULL ORDER BY m.created_at`;
    const proxy = members.find((m) => m.kind === "proxy");
    const backends = members.filter((m) => m.kind === "server" && m.backend_name).map((m) => {
      if (proxy && m.node_id !== proxy.node_id) {
        if (!m.wg_address?.startsWith("10.254.") || !m.port) throw new ApiError(409, "network_overlay_unavailable", `Backend ${m.backend_name} has no private WireGuard address and port.`);
        const ready = (node: typeof m | undefined) => !!node?.connected && !!node.wg_address?.startsWith("10.254.")
          && node.node_facts?.wireguardConfigured === true && node.node_facts?.wireguardRoutingConfigured === true;
        if (!ready(proxy) || !ready(m)) throw new ApiError(409, "network_overlay_unavailable", `Cross-node backend ${m.backend_name} requires active WireGuard workload routing on the proxy and backend nodes.`);
        return { name: m.backend_name!, address: `${m.wg_address}:${m.port}` };
      }
      return { name: m.backend_name!, address: `${containerName(m.slug, m.id)}:25565` };
    });
    return {
      motd: proxy?.properties.motd ?? "An Arcten network",
      maxPlayers: Number(proxy?.properties["max-players"] ?? 500) || 500,
      backends,
      try: (n?.try_order ?? []).filter((t) => backends.some((b) => b.name === t)),
    };
  }

  /** Rewrites the proxy's backend list and reloads it in place (no restart, players stay connected). */
  async function reloadProxy(networkId: string, userId: string | null) {
    const [p] = await select(sql`m.network_id = ${networkId} AND m.kind = 'proxy'`);
    if (!p?.node_id) return null;
    return queueOp(p.node_id, "mc.proxy.reload", { serverId: p.id, proxy: await proxyConfig(networkId), $inject: { forwardingSecret: { networkId, at: "root" } } }, userId, 120);
  }

  /** An uploaded jar as a server's source: placeholder URL (signed at dispatch) + its sha256. */
  async function uploadedJar(orgId: string, jarId: string, kind: "server" | "proxy") {
    const [j] = await sql<{ id: string; kind: string; mc_version: string; sha256: string; name: string }[]>`
      SELECT id, kind, mc_version, sha256, name FROM minecraft_jars WHERE id = ${jarId} AND organization_id = ${orgId} AND deleted_at IS NULL`;
    if (!j) throw new ApiError(404, "not_found", "Uploaded jar not found.");
    if (j.kind !== kind) throw new ApiError(400, "wrong_jar_kind", `${j.name} was uploaded as a ${j.kind} jar, not a ${kind} jar.`);
    return { jarId: j.id, version: j.mc_version, build: null, url: `${JAR_PLACEHOLDER}${j.id}`, checksum: `sha256:${j.sha256}`, javaVersion: kind === "proxy" ? 21 : javaFor(j.mc_version) };
  }

  return { select, load, settings, settingsBedrock, queueOp, runOp, provision, provisionBedrock, proxyConfig, reloadProxy, uploadedJar };
}
