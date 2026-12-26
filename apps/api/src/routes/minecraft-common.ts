/**
 * Shared Minecraft server helpers for the server and network routes: row shape, API output,
 * loading, agent operations and provisioning (including network membership).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { containerName, dockerNetworkName, MinecraftError, minecraftNodes, settingsPending, type MinecraftServerRow } from "@arcten/core/minecraft-nodes";
import { ApiError } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";
import { javaFor, SOFTWARE_INFO, type Software } from "../minecraft-software.js";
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

export type Row = MinecraftServerRow;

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
    restartRequired: r.config_changed_at !== null && settingsPending(r),
    eulaAcceptedAt: isoReq(r.eula_accepted_at),
    hostingProvider: r.hosting_provider ?? null, externalBindingId: r.external_binding_id ?? null,
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

export { containerName, dockerNetworkName };

/** Arcten's own servers for the routes: what is in core, with its errors turned into HTTP answers. */
export function mcHelpers(app: FastifyInstance) {
  const { sql } = app.deps;
  const nodes = minecraftNodes(sql, (nodeId) => app.agent.bus.publish(nodeId, { type: "dispatch" }));

  /** The same function, throwing ApiError. */
  const answering = <A extends unknown[], T>(fn: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    try {
      return await fn(...args);
    } catch (err) {
      if (err instanceof MinecraftError) throw new ApiError(err.status, err.code, err.message);
      throw err;
    }
  };
  /** Runs a short operation and waits for its result. File contents are scrubbed from the table afterwards. */
  const runOp = <T>(...args: Parameters<typeof nodes.runOp>) => answering(nodes.runOp<T>)(...args);

  /** An uploaded jar as a server's source: placeholder URL (signed at dispatch) + its sha256. */
  async function uploadedJar(orgId: string, jarId: string, kind: "server" | "proxy") {
    const [j] = await sql<{ id: string; kind: string; mc_version: string; sha256: string; name: string }[]>`
      SELECT id, kind, mc_version, sha256, name FROM minecraft_jars WHERE id = ${jarId} AND organization_id = ${orgId} AND deleted_at IS NULL`;
    if (!j) throw new ApiError(404, "not_found", "Uploaded jar not found.");
    if (j.kind !== kind) throw new ApiError(400, "wrong_jar_kind", `${j.name} was uploaded as a ${j.kind} jar, not a ${kind} jar.`);
    return { jarId: j.id, version: j.mc_version, build: null, url: `${JAR_PLACEHOLDER}${j.id}`, checksum: `sha256:${j.sha256}`, javaVersion: kind === "proxy" ? 21 : javaFor(j.mc_version) };
  }

  return {
    ...nodes, load: answering(nodes.load), runOp, provision: answering(nodes.provision), provisionBedrock: answering(nodes.provisionBedrock),
    proxyConfig: answering(nodes.proxyConfig), reloadProxy: answering(nodes.reloadProxy), uploadedJar,
  };
}
