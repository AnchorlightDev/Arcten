/**
 * Arcten's own Minecraft servers, as the API and the worker both handle them: loading a server, sending
 * work to its node, creating it there from its settings, restarting it and moving it to another build.
 *
 * Work for a node is a row in `operations`. `publish` tells the API process that holds the node's
 * connection to send it. Node only, so it must not be exported from index.ts, which the web app bundles.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { resolveBuild, softwareProject, SOFTWARE_PROJECT_NAMES, latestSoftware } from "./provider-software.js";

/** Why something couldn't be done. `status` is the HTTP status the API answers with. */
export class MinecraftError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface BedrockSettings {
  /** Linux image that can run the Bedrock binary (it needs a recent glibc). */
  image: string;
  /** Catalogue of known downloads, keyed by version. */
  versions: Record<string, { url: string; sha256: string }>;
  portRangeStart: number;
  portRangeEnd: number;
}

export const DEFAULT_BEDROCK: BedrockSettings = {
  image: "ubuntu:24.04",
  versions: {},
  portRangeStart: 19132,
  portRangeEnd: 19232,
};

export type MinecraftServerRow = {
  id: string; organization_id: string; project_id: string; project_name: string; name: string; slug: string;
  kind: "server" | "proxy"; edition: "java" | "bedrock"; network_id: string | null; network_name: string | null; backend_name: string | null;
  jar_id: string | null; jar_name: string | null;
  software: string; mc_version: string; build: string | null; jar_url: string; jar_checksum: string; java_version: number | null;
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

/** Docker network shared by a Minecraft network's members on their node. */
export const dockerNetworkName = (networkId: string) => `ls-net-${networkId.slice(0, 8)}`;
/** Container name (and DNS name on the network) the agent gives a server. Must match apps/agent/src/minecraft.ts. */
export const containerName = (slug: string, serverId: string) => `ls-mc-${slug}-${serverId.slice(0, 8)}`;

/** Settings were changed since the server was last created on its node (or it never was). */
export const settingsPending = (r: Pick<MinecraftServerRow, "applied_at" | "config_changed_at">) =>
  !r.applied_at || (r.config_changed_at !== null && r.config_changed_at > r.applied_at);

export function minecraftNodes(sql: postgres.Sql, publish: (nodeId: string) => Promise<unknown>) {
  const select = (where: postgres.PendingQuery<postgres.Row[]>) => sql<MinecraftServerRow[]>`
    SELECT m.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip,
      host(n.wireguard_address) AS node_wg_address, n.facts AS node_facts,
      nw.node_id AS network_node_id, host(pn.wireguard_address) AS network_node_wg_address, pn.facts AS network_node_facts,
      nw.name AS network_name, jr.name AS jar_name
    FROM minecraft_servers m JOIN projects p ON p.id = m.project_id LEFT JOIN nodes n ON n.id = m.node_id
      LEFT JOIN minecraft_networks nw ON nw.id = m.network_id LEFT JOIN nodes pn ON pn.id = nw.node_id LEFT JOIN minecraft_jars jr ON jr.id = m.jar_id
    WHERE m.deleted_at IS NULL AND ${where} ORDER BY p.name, m.kind DESC, m.name`;

  async function load(orgId: string, serverId: string) {
    const [r] = await select(sql`m.id = ${serverId} AND m.organization_id = ${orgId}`);
    if (!r) throw new MinecraftError(404, "not_found", "Server not found");
    return r;
  }

  /** A server by its id alone, for the worker. The API must use `load`, which checks the organisation. */
  async function byId(serverId: string) {
    const [r] = await select(sql`m.id = ${serverId}`);
    if (!r) throw new MinecraftError(404, "not_found", "Server not found");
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
  async function provisionBedrock(r: MinecraftServerRow, userId: string | null, start: boolean) {
    const bs = await settingsBedrock();
    const extra = await sql<{ port: number; container_port: number | null; protocol: "tcp" | "udp"; exposure: "public" | "private" }[]>`
      SELECT port, container_port, protocol, exposure FROM port_allocations WHERE owner_type = 'mc_extra' AND owner_id = ${r.id} AND node_id = ${r.node_id}`;
    if (r.network_id && extra.some((entry) => entry.exposure === "public")) throw new MinecraftError(409, "network_backend_public_port", "A Minecraft network backend has a public extra port. Change it to private before applying the network.");
    const opId = await queueOp(r.node_id!, "mc.provision", {
      serverId: r.id, slug: r.slug, kind: "server", edition: "bedrock", bedrockImage: bs.image,
      jarUrl: r.jar_url, jarChecksum: r.jar_checksum, memoryBytes: Number(r.memory_bytes), cpuMillis: r.cpu_millis, diskBytes: Number(r.disk_bytes),
      hostPort: r.port ?? 0, properties: r.properties ?? {}, eulaAcceptedAt: new Date(r.eula_accepted_at).toISOString(), start,
      extraPorts: extra.map((e) => ({ container: e.container_port ?? e.port, host: e.port, protocol: e.protocol, ...(e.exposure === "private" ? { hostIp: "127.0.0.1" } : {}) })),
    }, userId, 900);
    await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'provision', observed_state = 'provisioning',
              last_error = NULL, desired_state = ${start ? "running" : "stopped"}, updated_at = now() WHERE id = ${r.id}`;
    return opId;
  }

  async function queueOp(nodeId: string, kind: string, params: Record<string, unknown>, userId: string | null, deadlineS = 120) {
    const id = randomUUID();
    await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${id}, ${nodeId}, ${kind}, ${sql.json(params as never)}, ${userId}, now() + ${deadlineS + " seconds"}::interval)`;
    await publish(nodeId);
    return id;
  }

  /** Runs a short operation and waits for its result. File contents are scrubbed from the table afterwards. */
  async function runOp<T>(r: MinecraftServerRow, kind: string, params: Record<string, unknown>, userId: string | null, opts: { timeoutS?: number; scrub?: boolean } = {}): Promise<T> {
    if (!r.node_id) throw new MinecraftError(409, "not_placed", "This server isn't placed on a node.");
    if (!r.node_connected) throw new MinecraftError(409, "node_offline", `${r.node_name ?? "The node"} is offline. Try again when it reconnects.`);
    const timeoutS = opts.timeoutS ?? 20;
    const opId = await queueOp(r.node_id, kind, { serverId: r.id, ...params }, userId, timeoutS + 10);
    try {
      for (let i = 0; i < timeoutS * 10; i++) {
        const [o] = await sql<{ status: string; result: T; error: string | null }[]>`SELECT status, result, error FROM operations WHERE id = ${opId}`;
        if (o?.status === "succeeded") return o.result;
        if (o?.status === "failed" || o?.status === "timed_out") throw new MinecraftError(409, "operation_failed", o.error ?? "The node couldn't complete that.");
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new MinecraftError(504, "operation_timeout", "The node didn't answer in time. Try again.");
    } finally {
      if (opts.scrub) await sql`UPDATE operations SET params = params - 'text' - 'base64', result = NULL WHERE id = ${opId}`.catch(() => {});
    }
  }

  /** Create (or recreate) a server on its node from its current settings. */
  async function provision(r: MinecraftServerRow, userId: string | null, start: boolean): Promise<string> {
    if (r.edition === "bedrock") return provisionBedrock(r, userId, start);
    const s = await settings();
    const image = s.javaImages[String(r.java_version)];
    if (!image) throw new MinecraftError(409, "no_java_image", `No Java ${r.java_version} image is configured. Set one under Settings → Integrations.`);
    // Uploaded jars: the gateway swaps in a short-lived signed download link for this node at dispatch.
    const jarInject = r.jar_id ? { jarDownload: { jarId: r.jar_id, nodeId: r.node_id } } : {};
    const remoteBackend = r.kind === "server" && !!r.network_id && !!r.network_node_id && r.node_id !== r.network_node_id;
    if (remoteBackend) {
      const localReady = r.node_connected && r.node_wg_address?.startsWith("10.254.") && r.node_facts?.wireguardConfigured === true && r.node_facts?.wireguardRoutingConfigured === true;
      const proxyReady = r.network_node_wg_address?.startsWith("10.254.") && r.network_node_facts?.wireguardConfigured === true && r.network_node_facts?.wireguardRoutingConfigured === true;
      if (!localReady || !proxyReady) throw new MinecraftError(409, "network_overlay_unavailable", "Cross-node Minecraft backends require active WireGuard workload routing on both the proxy node and backend node. Reconcile the mesh and enable workload routing first.");
      if (!r.port) throw new MinecraftError(409, "network_backend_port_missing", "A cross-node backend needs its private WireGuard port allocation. Reattach it to the network to allocate one.");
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
      properties: r.kind === "proxy" ? {} : r.properties ?? {}, eulaAcceptedAt: new Date(r.eula_accepted_at).toISOString(), start, extraPorts,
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
        if (!m.wg_address?.startsWith("10.254.") || !m.port) throw new MinecraftError(409, "network_overlay_unavailable", `Backend ${m.backend_name} has no private WireGuard address and port.`);
        const ready = (node: typeof m | undefined) => !!node?.connected && !!node.wg_address?.startsWith("10.254.")
          && node.node_facts?.wireguardConfigured === true && node.node_facts?.wireguardRoutingConfigured === true;
        if (!ready(proxy) || !ready(m)) throw new MinecraftError(409, "network_overlay_unavailable", `Cross-node backend ${m.backend_name} requires active WireGuard workload routing on the proxy and backend nodes.`);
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

  /** Refuse to touch a server that a person, or Arcten, is already doing something with. */
  async function requireIdle(r: MinecraftServerRow) {
    if (!r.node_id) throw new MinecraftError(409, "not_placed", "This server isn't placed on a node.");
    if (!r.node_connected) throw new MinecraftError(409, "node_offline", `${r.node_name ?? "The node"} is offline.`);
    if (r.pending_operation_id) throw new MinecraftError(409, "server_busy", "Something else was still being done to this server.");
    const [restore] = await sql`SELECT 1 FROM minecraft_restores WHERE server_id = ${r.id} AND status = 'pending' LIMIT 1`;
    if (restore) throw new MinecraftError(409, "restore_in_progress", "A backup is being restored to this server.");
  }

  /** Restart a server, applying settings that were changed since it was last created. Returns the operation the node reports on. */
  async function restart(r: MinecraftServerRow, userId: string | null): Promise<string> {
    await requireIdle(r);
    if (settingsPending(r)) return provision(r, userId, true);
    const opId = await queueOp(r.node_id!, "mc.restart", { serverId: r.id }, userId, 300);
    // Restarting stops the server first. "starting" would be overwritten by the heartbeat until the old process exits.
    await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'restart', observed_state = 'stopping',
              desired_state = 'running', last_error = NULL, updated_at = now() WHERE id = ${r.id}`;
    return opId;
  }

  /**
   * Move a Paper, Purpur or Velocity server to the newest build of its version, or a proxy to the newest
   * version. A running server is recreated with the new jar, which restarts it, and the operation is
   * returned. A stopped one only has its settings changed, so the new jar is used when it next starts.
   */
  async function updateSoftware(r: MinecraftServerRow, to: "build" | "version", userId: string | null): Promise<string | null> {
    await requireIdle(r);
    const project = softwareProject(r.software);
    if (!project || r.jar_id) throw new MinecraftError(409, "not_updatable", "Arcten can only update servers that run Paper, Purpur or Velocity from the project's own site.");
    let version = r.mc_version;
    if (to === "version") {
      if (project !== "velocity") throw new MinecraftError(409, "version_update_unavailable", "Arcten doesn't change a game server's Minecraft version by itself.");
      version = (await latestSoftware(project, r.mc_version)).latestVersion ?? r.mc_version;
    }
    const jar = await resolveBuild(project, version);
    if (!jar) throw new MinecraftError(409, "no_build", `There is no ${SOFTWARE_PROJECT_NAMES[project]} build to download for ${version}.`);
    const [changed] = await sql`
      UPDATE minecraft_servers SET mc_version = ${version}, build = ${String(jar.build)}, jar_url = ${jar.url}, jar_checksum = ${jar.checksum},
        config_changed_at = now(), resource_version = resource_version + 1, updated_at = now()
      WHERE id = ${r.id} AND resource_version = ${r.resource_version} AND pending_operation_id IS NULL RETURNING id`;
    if (!changed) throw new MinecraftError(409, "conflict", "This server was changed by someone else at the same moment.");
    if (r.desired_state !== "running") return null;
    const [now] = await select(sql`m.id = ${r.id}`);
    return provision(now!, userId, true);
  }

  return { select, load, byId, settings, settingsBedrock, queueOp, runOp, provision, provisionBedrock, proxyConfig, reloadProxy, restart, updateSoftware };
}
