/**
 * Minecraft networks: one Velocity proxy + backend servers on private Docker
 * bridges, with optional cross-node backends published only on WireGuard IPs.
 * The proxy owns the public port; Velocity modern forwarding uses an Arcten secret.
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { networkSecret } from "../inject.js";
import { BACKEND_SOFTWARE, resolve } from "../minecraft-software.js";
import { place } from "../scheduler.js";
import { Id, isoReq } from "../schemas.js";
import { sealValue } from "../secrets.js";
import { newId, slugify } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict, reachableFreePort } from "../port-finder.js";
import { containerName, dockerNetworkName, mcHelpers, ServerOut, toOut, type Row } from "./minecraft-common.js";
import { toCapacity } from "./nodes.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const BackendName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Lowercase letters, numbers, - and _ (max 32), e.g. lobby");
const Memory = z.number().int().min(512 * MiB).max(256 * 1024 * MiB);
const Cpu = z.number().int().min(250).max(64_000);
const NewBackend = z.object({
  backendName: BackendName,
  nodeId: Id.optional(),
  name: z.string().trim().min(1).max(60).optional(),
  software: z.enum(BACKEND_SOFTWARE),
  version: z.string().trim().min(1).max(32).optional(),
  jarId: Id.optional(),
  customJar: z.object({
    url: z.string().url().refine((u) => u.startsWith("https://") || process.env.ARCTEN_ALLOW_HTTP_DOWNLOADS === "1", "Use an https:// URL"),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }).optional(),
  memoryBytes: Memory,
  cpuMillis: Cpu,
  diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).default(10 * GiB),
  properties: z.record(z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/), z.string().max(1000)).default({}),
});
const Proxy = z.object({
  version: z.string().trim().min(1).max(40).optional(),
  jarId: Id.optional(),
  customJar: NewBackend.shape.customJar,
  memoryBytes: Memory.default(1024 * MiB),
  cpuMillis: Cpu.default(1000),
  diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).default(GiB),
  port: z.number().int().min(1024).max(65535).optional(),
  motd: z.string().max(200).default("An Arcten network"),
  maxPlayers: z.number().int().min(1).max(100_000).default(500),
});

const NetworkOut = z.object({
  id: Id, organizationId: Id, projectId: Id, projectName: z.string(), name: z.string(), slug: z.string(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean(), publicIp: z.string().nullable() }),
  address: z.string().nullable(), tryOrder: z.array(z.string()), secretRotatedAt: z.string(),
  proxy: ServerOut.nullable(), backends: z.array(ServerOut),
  playersOnline: z.number().nullable(), resourceVersion: z.number(), createdAt: z.string(),
});

const Check = z.object({ id: z.string(), target: z.string(), label: z.string(), status: z.enum(["ok", "warn", "fail"]), detail: z.string(), fix: z.string().optional() });

type NetRow = { id: string; organization_id: string; project_id: string; project_name: string; name: string; slug: string; node_id: string; node_name: string; node_connected: boolean; node_ip: string | null; try_order: string[]; secret_rotated_at: Date; resource_version: string; created_at: Date };

const genSecret = () => randomBytes(32).toString("base64url");

export const networkRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const h = mcHelpers(app);

  async function canNetworkAccess(auth: AuthContext, orgId: string, networkId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_network", id: networkId }, permission });
  }

  async function requireNetworkAccess(auth: AuthContext, orgId: string, networkId: string, permission: string) {
    if (await canNetworkAccess(auth, orgId, networkId, permission)) return;
    throw forbidden(permission);
  }

  async function requireProjectNetworkAccess(auth: AuthContext, orgId: string, projectId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "project", id: projectId }, permission })) return;
    throw forbidden(permission);
  }

  async function requireMemberServerAccess(auth: AuthContext, orgId: string, serverId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_server", id: serverId }, permission })) return;
    throw forbidden(permission);
  }

  const selectNets = (where: ReturnType<typeof sql>) => sql<NetRow[]>`
    SELECT nw.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected, host(n.public_ip) AS node_ip
    FROM minecraft_networks nw JOIN projects p ON p.id = nw.project_id JOIN nodes n ON n.id = nw.node_id
    WHERE nw.deleted_at IS NULL AND ${where} ORDER BY p.name, nw.name`;

  async function out(n: NetRow) {
    const members = (await h.select(sql`m.network_id = ${n.id}`)).map(toOut);
    const proxy = members.find((m) => m.kind === "proxy") ?? null;
    const order = new Map(n.try_order.map((t, i) => [t, i]));
    const backends = members.filter((m) => m.kind === "server").sort((a, b) => (order.get(a.network!.backendName!) ?? 99) - (order.get(b.network!.backendName!) ?? 99) || a.name.localeCompare(b.name));
    return {
      id: n.id, organizationId: n.organization_id, projectId: n.project_id, projectName: n.project_name, name: n.name, slug: n.slug,
      node: { id: n.node_id, name: n.node_name, connected: n.node_connected, publicIp: n.node_ip },
      address: proxy?.address ?? null, tryOrder: n.try_order, secretRotatedAt: isoReq(n.secret_rotated_at),
      proxy, backends, playersOnline: proxy?.status === "running" ? proxy.playersOnline : null,
      resourceVersion: Number(n.resource_version), createdAt: isoReq(n.created_at),
    };
  }

  async function loadNet(orgId: string, id: string) {
    const [n] = await selectNets(sql`nw.id = ${id} AND nw.organization_id = ${orgId}`);
    if (!n) throw notFound("Network");
    return n;
  }

  async function nodeCapacity(nodeId?: string) {
    return (await sql`
      SELECT n.*, host(n.public_ip) AS public_ip,
        coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
        coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
        coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
        (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
      FROM nodes n WHERE n.removed_at IS NULL ${nodeId ? sql`AND n.id = ${nodeId}` : sql``}`).map((r) => toCapacity(r as never));
  }

  async function requireOverlayPair(proxyNodeId: string, backendNodeId: string) {
    const rows = await sql<{ id: string; name: string; address: string | null; connected: boolean; facts: Record<string, unknown> | null }[]>`
      SELECT n.id, n.name, host(n.wireguard_address) AS address, n.connection_state = 'connected' AS connected, n.facts
      FROM nodes n WHERE n.id = ANY(${[proxyNodeId, backendNodeId]}::uuid[]) AND n.removed_at IS NULL`;
    const ready = (node: (typeof rows)[number] | undefined) => !!node?.connected && node.address?.startsWith("10.254.")
      && node.facts?.wireguardConfigured === true && node.facts?.wireguardRoutingConfigured === true;
    const proxy = rows.find((node) => node.id === proxyNodeId);
    const backend = rows.find((node) => node.id === backendNodeId);
    if (!ready(proxy) || !ready(backend)) {
      throw new ApiError(409, "network_overlay_required", `Cross-node backends require connected WireGuard workload routing on both nodes. Configure and reconcile the mesh first (${proxy?.name ?? "proxy node"} and ${backend?.name ?? "backend node"}).`);
    }
  }

  async function insertServer(tx: TransactionSql, f: {
    id: string; orgId: string; projectId: string; name: string; slug: string; nodeId: string; kind: "server" | "proxy"; networkId: string; backendName: string | null;
    software: string; version: string; build: string | null; url: string; checksum: string; java: number; memoryBytes: number; cpuMillis: number; diskBytes: number; port: number | null;
    properties: Record<string, string>; userId: string; jarId?: string | null; bindIp?: string | null;
  }) {
    await tx`INSERT INTO minecraft_servers (id, project_id, organization_id, name, slug, node_id, kind, network_id, backend_name, software, mc_version, build, jar_url, jar_checksum, jar_id,
               java_version, memory_bytes, cpu_millis, disk_bytes, port, properties, eula_accepted_at, eula_accepted_by, created_by)
             VALUES (${f.id}, ${f.projectId}, ${f.orgId}, ${f.name}, ${f.slug}, ${f.nodeId}, ${f.kind}, ${f.networkId}, ${f.backendName}, ${f.software}, ${f.version}, ${f.build},
               ${f.url}, ${f.checksum}, ${f.jarId ?? null}, ${f.java}, ${f.memoryBytes}, ${f.cpuMillis}, ${f.diskBytes}, ${f.port}, ${tx.json(f.properties)}, now(), ${f.userId}, ${f.userId})`;
    await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes) VALUES (${newId()}, ${f.nodeId}, 'minecraft_server', ${f.id}, ${f.cpuMillis}, ${f.memoryBytes}, ${f.diskBytes})`;
    if (f.port) await tx`INSERT INTO port_allocations (id, node_id, ip, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${f.nodeId}, ${f.bindIp ?? "0.0.0.0"}::inet, ${f.port}, 'tcp', 'minecraft_server', ${f.id})`;
  }

  async function freePort(tx: TransactionSql, nodeId: string) {
    const s = await h.settings();
    const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp' FOR UPDATE`).map((p) => p.port));
    // Ask the node too, so a port some other program holds isn't handed out (falls back to Arcten's records).
    const live = await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, null);
    // Prefer a port the internet can reach; falls back to the first free one.
    const port = (await reachableFreePort(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, null, s.portRangeStart, s.portRangeEnd, used, live)).port
      ?? firstFreePort(s.portRangeStart, s.portRangeEnd, "tcp", used, live);
    if (port) return port;
    throw new ApiError(409, "no_port", `No free port between ${s.portRangeStart} and ${s.portRangeEnd} on that node.`);
  }

  /** Where a member's jar comes from: an uploaded jar, a custom URL, or the upstream project. */
  async function source(orgId: string, kind: "server" | "proxy", x: { jarId?: string; version?: string; customJar?: { url: string; sha256: string }; software?: (typeof BACKEND_SOFTWARE)[number] }) {
    if (x.jarId) {
      const u = await h.uploadedJar(orgId, x.jarId, kind);
      return { software: "custom", version: u.version, build: null, url: u.url, checksum: u.checksum, javaVersion: u.javaVersion, jarId: u.jarId };
    }
    if (!x.version) throw new ApiError(400, "validation_failed", "Choose a version or an uploaded jar.");
    const software = kind === "proxy" ? (x.customJar ? "custom" : "velocity") : x.software ?? "paper";
    const r = await resolve(software as never, x.version, x.customJar);
    return { software, version: x.version, build: r.build, url: r.url, checksum: r.checksum, javaVersion: kind === "proxy" ? 21 : r.javaVersion, jarId: null };
  }

  async function checkJava(java: number) {
    if (!(await h.settings()).javaImages[String(java)]) throw new ApiError(400, "no_java_image", `No Java ${java} image is configured (Settings → Integrations).`);
  }

  // ── List / get ──────────────────────────────────────────────────────────────

  app.get("/organizations/:orgId/minecraft/networks", {
    schema: { tags: ["Minecraft networks"], summary: "List networks", params: z.object({ orgId: Id }), response: { 200: z.object({ items: z.array(NetworkOut) }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    const rows = await selectNets(sql`nw.organization_id = ${req.params.orgId}`);
    const visible = (subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes("service.view"))
      ? rows
      : (await Promise.all(rows.map(async (row) => await canNetworkAccess(auth, req.params.orgId, row.id, "service.view") ? row : null))).filter((row): row is (typeof rows)[number] => row !== null);
    return { items: await Promise.all(visible.map(out)) };
  });

  app.get("/organizations/:orgId/minecraft/network-nodes", {
    schema: { tags: ["Minecraft networks"], summary: "List nodes eligible for Minecraft network placement", params: z.object({ orgId: Id }),
      response: { 200: z.object({ items: z.array(z.object({ id: Id, name: z.string(), connected: z.boolean(), wireguardRouting: z.boolean() })) }), 404: ErrorBody } },
  }, async (req) => {
    const subject = await orgSubject(sql, requireAuth(req), req.params.orgId);
    demand(subject, "project.read");
    const items = await sql<{ id: string; name: string; connected: boolean; wireguard_routing: boolean }[]>`
      SELECT id, name, connection_state = 'connected' AS connected,
        coalesce((facts->>'wireguardConfigured')::boolean, false) AND coalesce((facts->>'wireguardRoutingConfigured')::boolean, false) AND wireguard_address IS NOT NULL AS wireguard_routing
      FROM nodes WHERE removed_at IS NULL ORDER BY name`;
    return { items: items.map((node) => ({ id: node.id, name: node.name, connected: node.connected, wireguardRouting: node.wireguard_routing })) };
  });

  app.get("/organizations/:orgId/minecraft/networks/:networkId", {
    schema: { tags: ["Minecraft networks"], summary: "A network with its proxy and backends (topology)", params: z.object({ orgId: Id, networkId: Id }), response: { 200: NetworkOut, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireNetworkAccess(auth, req.params.orgId, req.params.networkId, "service.view");
    return out(await loadNet(req.params.orgId, req.params.networkId));
  });

  // ── Create (wizard) ─────────────────────────────────────────────────────────

  app.post("/organizations/:orgId/projects/:projectId/minecraft/networks", {
    schema: {
      tags: ["Minecraft networks"], summary: "Create a network: a Velocity proxy and its backends, with a generated forwarding secret",
      params: z.object({ orgId: Id, projectId: Id }),
      body: z.object({
        name: z.string().trim().min(1).max(60),
        nodeId: Id.optional(),
        proxy: Proxy,
        backends: z.array(NewBackend).min(1).max(12),
        tryOrder: z.array(BackendName).max(12).optional(),
        acceptEula: z.literal(true, { errorMap: () => ({ message: "You must accept the Minecraft EULA for the backend servers." }) }),
      }),
      response: { 201: NetworkOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const b = req.body;
    const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
    if (!project) throw notFound("Project");
    await requireProjectNetworkAccess(auth, req.params.orgId, project.id, "network.manage");
    const slug = slugify(b.name).slice(0, 34).replace(/-$/, "");
    if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");
    const names = b.backends.map((x) => x.backendName);
    if (new Set(names).size !== names.length) throw new ApiError(400, "duplicate_backend", "Each backend needs a different name.");
    const tryOrder = (b.tryOrder ?? names).filter((t) => names.includes(t));
    if (!tryOrder.length) throw new ApiError(400, "validation_failed", "Choose at least one server players join first.");

    // Resolve every jar before writing anything (a bad version fails the whole request cleanly).
    const proxyJar = await source(req.params.orgId, "proxy", b.proxy);
    const proxyJava = proxyJar.javaVersion;
    await checkJava(proxyJava);
    const backendJars: Awaited<ReturnType<typeof source>>[] = [];
    for (const x of b.backends) {
      const j = await source(req.params.orgId, "server", x);
      await checkJava(j.javaVersion);
      backendJars.push(j);
    }

    // Place the proxy first, then each backend independently while reserving
    // earlier members in the in-memory capacity snapshot.
    const capacities = await nodeCapacity();
    const proxyPlacement = place({ cpuMillis: b.proxy.cpuMillis, memoryBytes: b.proxy.memoryBytes, diskBytes: b.proxy.diskBytes,
      ports: b.proxy.port ? [{ port: b.proxy.port, protocol: "tcp" }] : [], preferredRoles: ["minecraft", "proxy", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined }, capacities);
    if (!proxyPlacement.chosen) throw new ApiError(409, "no_capacity", `No node can host this network's proxy. ${proxyPlacement.summary}`, { candidates: proxyPlacement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
    const nodeId = proxyPlacement.chosen.nodeId;
    const proxyCapacity = capacities.find((candidate) => candidate.id === nodeId)!;
    proxyCapacity.reservedCpuMillis += b.proxy.cpuMillis;
    proxyCapacity.reservedMemoryBytes += b.proxy.memoryBytes;
    proxyCapacity.reservedDiskBytes += b.proxy.diskBytes;
    const backendNodeIds: string[] = [];
    for (const backend of b.backends) {
      const backendNodeId = backend.nodeId ?? nodeId;
      const planned = place({ cpuMillis: backend.cpuMillis, memoryBytes: backend.memoryBytes, diskBytes: backend.diskBytes, ports: [],
        preferredRoles: ["minecraft", "general"], nodeIds: [backendNodeId] }, capacities);
      if (!planned.chosen) throw new ApiError(409, "no_capacity", `Cannot place backend ${backend.backendName}. ${planned.summary}`, { candidates: planned.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
      if (backendNodeId !== nodeId) await requireOverlayPair(nodeId, backendNodeId);
      const capacity = capacities.find((candidate) => candidate.id === backendNodeId)!;
      capacity.reservedCpuMillis += backend.cpuMillis;
      capacity.reservedMemoryBytes += backend.memoryBytes;
      capacity.reservedDiskBytes += backend.diskBytes;
      backendNodeIds.push(backendNodeId);
    }

    const networkId = newId();
    const proxyId = newId();
    if (b.proxy.port) {
      const conflict = portConflict(b.proxy.port, "tcp", new Set(), await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId), "that node");
      if (conflict) throw new ApiError(409, "port_in_use", conflict);
    }
    const backendIds = b.backends.map(() => newId());
    const secret = sealValue(mk, genSecret(), `mc-network-secret:${networkId}`);
    try {
      await sql.begin(async (tx) => {
        await tx`INSERT INTO minecraft_networks (id, project_id, organization_id, name, slug, node_id, secret_cipher, secret_key_version, try_order, created_by)
                 VALUES (${networkId}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, ${secret.cipher}, ${secret.version}, ${tryOrder}, ${auth.userId})`;
        const port = b.proxy.port ?? (await freePort(tx, nodeId));
        await insertServer(tx, {
          id: proxyId, orgId: req.params.orgId, projectId: req.params.projectId, name: `${b.name} proxy`, slug: `${slug}-proxy`, nodeId, kind: "proxy", networkId, backendName: null,
          software: proxyJar.software, version: proxyJar.version, build: proxyJar.build, url: proxyJar.url, checksum: proxyJar.checksum, java: proxyJava, jarId: proxyJar.jarId,
          memoryBytes: b.proxy.memoryBytes, cpuMillis: b.proxy.cpuMillis, diskBytes: b.proxy.diskBytes, port, properties: { motd: b.proxy.motd, "max-players": String(b.proxy.maxPlayers) }, userId: auth.userId,
        });
        for (const [i, x] of b.backends.entries()) {
          const j = backendJars[i]!;
          const backendNodeId = backendNodeIds[i]!;
          const crossNode = backendNodeId !== nodeId;
          const backendPort = crossNode ? await freePort(tx, backendNodeId) : null;
          const [wg] = crossNode ? await tx<{ address: string }[]>`SELECT host(wireguard_address) AS address FROM nodes WHERE id = ${backendNodeId}` : [];
          await insertServer(tx, {
            id: backendIds[i]!, orgId: req.params.orgId, projectId: req.params.projectId, name: x.name ?? `${b.name} ${x.backendName}`, slug: `${slug}-${x.backendName.replace(/_/g, "-")}`.slice(0, 40).replace(/-$/, ""),
            nodeId: backendNodeId, kind: "server", networkId, backendName: x.backendName, software: j.software, version: j.version, build: j.build, url: j.url, checksum: j.checksum,
            java: j.javaVersion, jarId: j.jarId, memoryBytes: x.memoryBytes, cpuMillis: x.cpuMillis, diskBytes: x.diskBytes, port: backendPort, bindIp: wg?.address ?? null, properties: x.properties, userId: auth.userId,
          });
        }
        await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.network.create", targetType: "minecraft_network", targetId: networkId, outcome: "success",
          metadata: { name: b.name, proxyNode: proxyPlacement.chosen!.nodeName, port, backends: names.map((backend, i) => ({ name: backend, nodeId: backendNodeIds[i] })), tryOrder, eulaAccepted: true } });
      });
    } catch (err) {
      const e = err as { code?: string; constraint_name?: string };
      if (e.code === "23505") {
        throw e.constraint_name?.startsWith("port_allocations") ? new ApiError(409, "port_taken", `Port ${b.proxy.port} is already used on that node.`)
          : new ApiError(409, "slug_taken", `Something called "${slug}" already exists in this project.`);
      }
      throw err;
    }
    // Backends first, then the proxy, so the proxy finds them when it starts.
    for (const id of backendIds) await h.provision((await h.select(sql`m.id = ${id}`))[0]!, auth.userId, true);
    await h.provision((await h.select(sql`m.id = ${proxyId}`))[0]!, auth.userId, true);
    return reply.code(201).send(await out(await loadNet(req.params.orgId, networkId)));
  });

  // ── Change ──────────────────────────────────────────────────────────────────

  app.patch("/organizations/:orgId/minecraft/networks/:networkId", {
    schema: {
      tags: ["Minecraft networks"], summary: "Rename, reorder the try list, or change the MOTD (applied to the running proxy by reload)",
      params: z.object({ orgId: Id, networkId: Id }),
      body: z.object({ resourceVersion: z.number().int(), name: z.string().trim().min(1).max(60).optional(), tryOrder: z.array(BackendName).min(1).max(12).optional(), motd: z.string().max(200).optional(), maxPlayers: z.number().int().min(1).max(100_000).optional() }),
      response: { 200: NetworkOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const b = req.body;
    if (b.tryOrder) {
      const names = (await sql<{ backend_name: string }[]>`SELECT backend_name FROM minecraft_servers WHERE network_id = ${n.id} AND kind = 'server' AND deleted_at IS NULL`).map((r) => r.backend_name);
      const unknown = b.tryOrder.filter((t) => !names.includes(t));
      if (unknown.length) throw new ApiError(400, "unknown_backend", `Not in this network: ${unknown.join(", ")}.`);
    }
    const upd = await sql`UPDATE minecraft_networks SET name = coalesce(${b.name ?? null}, name), try_order = coalesce(${b.tryOrder ?? null}, try_order),
                            resource_version = resource_version + 1, updated_at = now()
                          WHERE id = ${n.id} AND resource_version = ${b.resourceVersion} RETURNING id`;
    if (!upd.length) throw new ApiError(409, "conflict", "This network was changed by someone else. Reload and try again.");
    if (b.motd !== undefined || b.maxPlayers !== undefined) {
      await sql`UPDATE minecraft_servers SET properties = properties || ${sql.json({ ...(b.motd !== undefined ? { motd: b.motd } : {}), ...(b.maxPlayers ? { "max-players": String(b.maxPlayers) } : {}) })}, updated_at = now()
                WHERE network_id = ${n.id} AND kind = 'proxy'`;
    }
    await h.reloadProxy(n.id, auth.userId);
    const { resourceVersion: _rv, ...changes } = b;
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.network.update", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name, ...changes } });
    return out(await loadNet(req.params.orgId, n.id));
  });

  app.post("/organizations/:orgId/minecraft/networks/:networkId/backends", {
    schema: {
      tags: ["Minecraft networks"], summary: "Add a backend on this node or a WireGuard-connected node; attaching an existing server removes its public port",
      params: z.object({ orgId: Id, networkId: Id }),
      body: z.union([NewBackend.extend({ acceptEula: z.literal(true) }), z.object({ serverId: Id, backendName: BackendName })]),
      response: { 201: NetworkOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const b = req.body;
    const [taken] = await sql`SELECT 1 FROM minecraft_servers WHERE network_id = ${n.id} AND backend_name = ${b.backendName} AND deleted_at IS NULL`;
    if (taken) throw new ApiError(409, "duplicate_backend", `This network already has a backend called ${b.backendName}.`);
    let id: string;
    if ("serverId" in b) {
      const [r] = await h.select(sql`m.id = ${b.serverId} AND m.organization_id = ${req.params.orgId}`);
      if (!r) throw notFound("Server");
      await requireMemberServerAccess(auth, req.params.orgId, r.id, "service.settings.edit");
      if (r.network_id) throw new ApiError(409, "already_in_network", `${r.name} is already in ${r.network_name}.`);
      if (r.kind !== "server" || !(BACKEND_SOFTWARE as readonly string[]).includes(r.software)) throw new ApiError(400, "not_backend_capable", `${r.software} servers can't sit behind Velocity (they don't support modern forwarding). Use Paper or Purpur.`);
      if (!r.node_id) throw new ApiError(409, "not_placed", `${r.name} isn't placed on a node.`);
      const [spectrumPolicy] = await sql`SELECT 1 FROM minecraft_spectrum_firewalls WHERE server_id = ${r.id} AND enabled`;
      if (spectrumPolicy) throw new ApiError(409, "spectrum_firewall_enabled", "Disable this server's Cloudflare Spectrum firewall policy before attaching it as a network backend.");
      const crossNode = r.node_id !== n.node_id;
      if (crossNode) await requireOverlayPair(n.node_id, r.node_id);
      // Close the standalone public listener before recording it as a private
      // backend. If later provisioning fails, the old public container stays stopped.
      if (r.desired_state === "running") await h.runOp(r, "mc.stop", {}, auth.userId, { timeoutS: 100 });
      let privatePort: number | null = null;
      let bindIp: string | null = null;
      await sql.begin(async (tx) => {
        if (crossNode) {
          const [node] = await tx<{ address: string }[]>`SELECT host(wireguard_address) AS address FROM nodes WHERE id = ${r.node_id}`;
          if (!node?.address?.startsWith("10.254.")) throw new ApiError(409, "network_overlay_required", "The backend node has no assigned WireGuard overlay address.");
          bindIp = node.address;
          privatePort = await freePort(tx, r.node_id!);
        }
        await tx`UPDATE minecraft_servers SET network_id = ${n.id}, backend_name = ${b.backendName}, port = ${privatePort}, config_changed_at = now(), updated_at = now(), resource_version = resource_version + 1 WHERE id = ${r.id}`;
        await tx`DELETE FROM port_allocations WHERE owner_type = 'minecraft_server' AND owner_id = ${r.id}`;
        if (privatePort && bindIp) await tx`INSERT INTO port_allocations (id, node_id, ip, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${r.node_id}, ${bindIp}::inet, ${privatePort}, 'tcp', 'minecraft_server', ${r.id})`;
        // A backend must never retain an extra public listener that bypasses
        // Velocity's authentication. Existing extra ports become loopback-only.
        await tx`UPDATE port_allocations SET exposure = 'private' WHERE owner_type = 'mc_extra' AND owner_id = ${r.id} AND exposure = 'public'`;
      });
      id = r.id;
      // Recreate it now on the private network (no public port, forwarding on). It restarts if it was running.
      await h.provision((await h.select(sql`m.id = ${id}`))[0]!, auth.userId, r.desired_state === "running");
    } else {
      const j = await source(req.params.orgId, "server", b);
      await checkJava(j.javaVersion);
      const backendNodeId = b.nodeId ?? n.node_id;
      const fit = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes, ports: [], nodeIds: [backendNodeId] }, await nodeCapacity());
      if (!fit.chosen) throw new ApiError(409, "no_capacity", `${fit.candidates.find((candidate) => candidate.nodeId === backendNodeId)?.nodeName ?? "That node"} can't fit that: ${fit.candidates.find((candidate) => candidate.nodeId === backendNodeId)?.reasons.join("; ") ?? fit.summary}`);
      const crossNode = backendNodeId !== n.node_id;
      if (crossNode) await requireOverlayPair(n.node_id, backendNodeId);
      id = newId();
      await sql.begin(async (tx) => {
        const port = crossNode ? await freePort(tx, backendNodeId) : null;
        const [node] = crossNode ? await tx<{ address: string }[]>`SELECT host(wireguard_address) AS address FROM nodes WHERE id = ${backendNodeId}` : [];
        if (crossNode && !node?.address?.startsWith("10.254.")) throw new ApiError(409, "network_overlay_required", "The backend node has no assigned WireGuard overlay address.");
        await insertServer(tx, {
          id, orgId: req.params.orgId, projectId: n.project_id, name: b.name ?? `${n.name} ${b.backendName}`, slug: `${n.slug}-${b.backendName.replace(/_/g, "-")}`.slice(0, 40).replace(/-$/, ""),
          nodeId: backendNodeId, kind: "server", networkId: n.id, backendName: b.backendName, software: j.software, version: j.version, build: j.build, url: j.url, checksum: j.checksum,
          java: j.javaVersion, jarId: j.jarId, memoryBytes: b.memoryBytes, cpuMillis: b.cpuMillis, diskBytes: b.diskBytes, port, bindIp: node?.address ?? null, properties: b.properties, userId: auth.userId,
        });
      });
      await h.provision((await h.select(sql`m.id = ${id}`))[0]!, auth.userId, true);
    }
    await sql`UPDATE minecraft_networks SET try_order = CASE WHEN cardinality(try_order) = 0 THEN ARRAY[${b.backendName}]::text[] ELSE try_order END, updated_at = now() WHERE id = ${n.id}`;
    await h.reloadProxy(n.id, auth.userId);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.network.backend.add", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name, backend: b.backendName, server: id, existing: "serverId" in b } });
    return reply.code(201).send(await out(await loadNet(req.params.orgId, n.id)));
  });

  app.delete("/organizations/:orgId/minecraft/networks/:networkId/backends/:serverId", {
    schema: {
      tags: ["Minecraft networks"], summary: "Detach a backend: it becomes a standalone server with its own public port (online-mode back on)",
      params: z.object({ orgId: Id, networkId: Id, serverId: Id }), response: { 200: NetworkOut, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const [r] = await h.select(sql`m.id = ${req.params.serverId} AND m.network_id = ${n.id} AND m.kind = 'server'`);
    if (!r) throw notFound("Backend");
    let port = 0;
    await sql.begin(async (tx) => {
      if (!r.node_id) throw new ApiError(409, "not_placed", "This backend isn't placed on a node.");
      await tx`DELETE FROM port_allocations WHERE owner_type = 'minecraft_server' AND owner_id = ${r.id}`;
      port = await freePort(tx, r.node_id);
      await tx`UPDATE minecraft_servers SET network_id = NULL, backend_name = NULL, port = ${port}, config_changed_at = now(), updated_at = now(), resource_version = resource_version + 1,
                 properties = properties || '{"online-mode":"true"}'::jsonb WHERE id = ${r.id}`;
      await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${r.node_id}, ${port}, 'tcp', 'minecraft_server', ${r.id})`;
      await tx`UPDATE minecraft_networks SET try_order = array_remove(try_order, ${r.backend_name}), updated_at = now() WHERE id = ${n.id}`;
    });
    await h.reloadProxy(n.id, auth.userId);
    await h.provision((await h.select(sql`m.id = ${r.id}`))[0]!, auth.userId, r.desired_state === "running");
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.network.backend.remove", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name, backend: r.backend_name, server: r.id, newPort: port } });
    return out(await loadNet(req.params.orgId, n.id));
  });

  // ── Apply / rotate / diagnose ──────────────────────────────────────────────

  async function applyAll(n: NetRow, userId: string) {
    const members = await h.select(sql`m.network_id = ${n.id}`);
    for (const m of members.filter((x) => x.kind === "server")) await h.provision(m, userId, m.desired_state === "running");
    for (const m of members.filter((x) => x.kind === "proxy")) await h.provision(m, userId, m.desired_state === "running");
    return members.length;
  }

  app.post("/organizations/:orgId/minecraft/networks/:networkId/apply", {
    schema: { tags: ["Minecraft networks"], summary: "Re-apply configuration to every member (restarts running servers: backends first, then the proxy)", params: z.object({ orgId: Id, networkId: Id }), response: { 202: z.object({ servers: z.number() }), 404: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const count = await applyAll(n, auth.userId);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.network.apply", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name } });
    return reply.code(202).send({ servers: count });
  });

  app.post("/organizations/:orgId/minecraft/networks/:networkId/rotate-secret", {
    schema: { tags: ["Minecraft networks"], summary: "Generate a new forwarding secret and apply it everywhere (restarts the network)", params: z.object({ orgId: Id, networkId: Id }), body: z.object({ confirm: z.literal(true) }), response: { 202: z.object({ servers: z.number() }), 404: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const sealed = sealValue(mk, genSecret(), `mc-network-secret:${n.id}`);
    await sql`UPDATE minecraft_networks SET secret_cipher = ${sealed.cipher}, secret_key_version = ${sealed.version}, secret_rotated_at = now(), updated_at = now() WHERE id = ${n.id}`;
    const count = await applyAll(n, auth.userId);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.network.secret.rotate", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name } });
    return reply.code(202).send({ servers: count });
  });

  app.post("/organizations/:orgId/minecraft/networks/:networkId/diagnose", {
    schema: { tags: ["Minecraft networks"], summary: "Connection diagnostics, run on the node", params: z.object({ orgId: Id, networkId: Id }),
      response: { 200: z.object({ checks: z.array(Check), checkedAt: z.string() }), 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    const members = await h.select(sql`m.network_id = ${n.id}`);
    const proxy = members.find((m) => m.kind === "proxy");
    if (!proxy) throw new ApiError(409, "no_proxy", "This network has no proxy.");
    const secretSha256 = createHash("sha256").update(await networkSecret(sql, mk, n.id)).digest("hex");
    const r = await h.runOp<{ checks: z.infer<typeof Check>[]; checkedAt: string }>(proxy, "mc.network.diagnose", {
      dockerNetwork: dockerNetworkName(n.id), publicPort: proxy.port, secretSha256,
      backends: members.filter((m): m is Row & { backend_name: string } => m.kind === "server" && !!m.backend_name).map((m) => ({
        serverId: m.id, name: m.backend_name,
        host: m.node_id !== n.node_id && m.node_wg_address && m.port ? `${m.node_wg_address}:${m.port}` : `${containerName(m.slug, m.id)}:25565`,
        remote: m.node_id !== n.node_id,
      })),
    }, auth.userId, { timeoutS: 45 });
    const remoteBackends = members.filter((m) => m.kind === "server" && m.node_id !== proxy.node_id);
    const remoteResults = await Promise.all(remoteBackends.map(async (backend) => {
      try {
        if (!backend.backend_name || !backend.node_wg_address || !backend.port) throw new Error("The backend is missing its WireGuard address or allocated port.");
        const result = await h.runOp<{ checks: z.infer<typeof Check>[]; checkedAt: string }>(backend, "mc.network.backend-diagnose", {
          name: backend.backend_name, dockerNetwork: dockerNetworkName(n.id), expectedBindIp: backend.node_wg_address,
          expectedPort: backend.port, secretSha256,
        }, auth.userId, { timeoutS: 20 });
        return { serverId: backend.id, checks: result.checks };
      } catch (error) {
        const detail = error instanceof Error ? error.message : "The backend node couldn't complete its local checks.";
        return { serverId: backend.id, checks: [{ id: "backend.node-check", target: `backend:${backend.backend_name ?? backend.name}`,
          label: `${backend.name}: local security checks`, status: backend.node_connected ? "fail" as const : "warn" as const,
          detail, fix: "Reconnect the backend node and run network diagnostics again." }] };
      }
    }));
    for (const result of remoteResults) {
      const targets = new Set(result.checks.map((check) => check.id));
      const target = result.checks[0]?.target;
      r.checks = r.checks.filter((check) => !(target && check.target === target && targets.has(check.id)));
      r.checks.push(...result.checks);
    }
    // Arcten-side checks the node can't see.
    const pending = members.filter((m) => !m.applied_at || (m.config_changed_at && m.config_changed_at > m.applied_at));
    if (pending.length) r.checks.unshift({ id: "arcten.pending", target: "network", label: "Configuration applied", status: "warn", detail: `${pending.map((m) => m.name).join(", ")} ha${pending.length === 1 ? "s" : "ve"} changes that aren't applied yet.`, fix: "Apply the network." });
    if (!n.try_order.length) r.checks.unshift({ id: "arcten.try", target: "network", label: "Players have somewhere to go", status: "fail", detail: "The try list is empty, so the proxy has no server to send players to.", fix: "Add a backend to the try order." });
    return r;
  });

  // ── Delete ──────────────────────────────────────────────────────────────────

  app.delete("/organizations/:orgId/minecraft/networks/:networkId", {
    schema: { tags: ["Minecraft networks"], summary: "Delete the network, its proxy and all its backends (files and backups included)", params: z.object({ orgId: Id, networkId: Id }), body: z.object({ confirmSlug: z.string() }), response: { 204: z.null(), 400: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const n = await loadNet(req.params.orgId, req.params.networkId);
    await requireNetworkAccess(auth, req.params.orgId, n.id, "network.manage");
    if (req.body.confirmSlug !== n.slug) throw new ApiError(400, "confirmation_mismatch", `Type ${n.slug} to confirm.`);
    const members = await h.select(sql`m.network_id = ${n.id}`);
    await sql.begin(async (tx) => {
      await tx`UPDATE minecraft_servers SET deleted_at = now(), desired_state = 'stopped', updated_at = now() WHERE network_id = ${n.id} AND deleted_at IS NULL`;
      await tx`DELETE FROM resource_reservations WHERE owner_type = 'minecraft_server' AND owner_id = ANY(${members.map((m) => m.id)}::uuid[])`;
      await tx`DELETE FROM port_allocations WHERE owner_type = 'minecraft_server' AND owner_id = ANY(${members.map((m) => m.id)}::uuid[])`;
      await tx`UPDATE minecraft_networks SET deleted_at = now() WHERE id = ${n.id}`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.network.delete", targetType: "minecraft_network", targetId: n.id, outcome: "success", metadata: { name: n.name, servers: members.map((m) => m.name) } });
    });
    const proxy = members.find((m) => m.kind === "proxy");
    for (const m of members) await h.queueOp(m.node_id ?? n.node_id, "mc.remove", { serverId: m.id, deleteData: true }, auth.userId, 86_400);
    if (proxy) for (const nodeId of new Set(members.map((member) => member.node_id).filter((id): id is string => !!id))) {
      await h.queueOp(nodeId, "mc.network.remove", { serverId: proxy.id, dockerNetwork: dockerNetworkName(n.id) }, auth.userId, 86_400);
    }
    return noContent(reply);
  });

};
