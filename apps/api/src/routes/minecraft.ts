import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { checkFilesSoon, isScanned, refuseMalware } from "../plugin-scan.js";
import { place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict, probeReachable, probeUrl, reachableFreePort, spreadFreePorts, type ReachResult } from "../port-finder.js";
import { javaFor, listVersions, resolve, SOFTWARE, SOFTWARE_INFO, type Software } from "../minecraft-software.js";
import { diagnoseMinecraftFailure } from "../minecraft-diagnostics.js";
import { cloudflareSourceRanges } from "../cloudflare.js";
import { requireStepUp } from "../step-up.js";
import { toCapacity } from "./nodes.js";
import { mcHelpers, ServerOut, toOut } from "./minecraft-common.js";

const MiB = 1024 * 1024;
const PropKey = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, "server.properties keys are lowercase, e.g. max-players");
const LOCKED_PROPS = new Set(["server-port", "query.port", "enable-rcon", "rcon.password", "rcon.port"]);
const Properties = z.record(PropKey, z.string().max(1000)).refine((p) => Object.keys(p).every((k) => !LOCKED_PROPS.has(k)), "server-port, query.port and RCON settings are managed by Arcten.");
const JvmArgs = z.string().max(1000).refine((s) => s.trim() === "" || s.trim().split(/\s+/).every((a) => /^-(X|D)[\w.:+=\-/%,]+$/.test(a) && !/^-(Xmx|Xms)/.test(a)), "Only -X… and -D… flags; memory is set from the memory limit.");
const RelPath = z.string().max(500);


const OrgParams = z.object({ orgId: Id });
const SrvParams = z.object({ orgId: Id, serverId: Id });

export const minecraftRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  const { select, load, settings, queueOp, runOp, provision, reloadProxy, uploadedJar } = mcHelpers(app);

  async function canServerAccess(auth: AuthContext, orgId: string, serverId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "minecraft_server", id: serverId }, permission });
  }

  async function requireServerAccess(auth: AuthContext, orgId: string, serverId: string, permission: string) {
    if (await canServerAccess(auth, orgId, serverId, permission)) return;
    throw forbidden(permission);
  }

  async function requireProjectAccess(auth: AuthContext, orgId: string, projectId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "project", id: projectId }, permission })) return;
    throw forbidden(permission);
  }

  app.get("/organizations/:orgId/minecraft/servers/:serverId/cloudflare-firewall", {
    schema: { tags: ["Network protection"], summary: "Read the desired Cloudflare Spectrum origin firewall policy", params: SrvParams,
      response: { 200: z.object({ state: z.enum(["disabled", "current", "stale", "node_offline"]), enabled: z.boolean(), port: z.number().nullable(), protocol: z.enum(["tcp", "udp"]), rangesFetchedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.view");
    const server = await load(req.params.orgId, req.params.serverId);
    const [policy] = await sql<{ enabled: boolean; node_id: string; port: number; protocol: "tcp" | "udp"; ranges_fetched_at: Date }[]>`
      SELECT enabled, node_id, port, protocol, ranges_fetched_at FROM minecraft_spectrum_firewalls WHERE server_id = ${server.id}`;
    const protocol = server.edition === "bedrock" ? "udp" as const : "tcp" as const;
    if (!policy?.enabled) return { state: "disabled" as const, enabled: false, port: server.port, protocol, rangesFetchedAt: policy?.ranges_fetched_at ? isoReq(policy.ranges_fetched_at) : null };
    const stale = policy.node_id !== server.node_id || policy.port !== server.port || policy.protocol !== protocol || Date.now() - policy.ranges_fetched_at.getTime() >= 24 * 60 * 60_000;
    return { state: !server.node_connected ? "node_offline" as const : stale ? "stale" as const : "current" as const,
      enabled: true, port: policy.port, protocol: policy.protocol, rangesFetchedAt: isoReq(policy.ranges_fetched_at) };
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/cloudflare-firewall", {
    schema: { tags: ["Network protection"], summary: "Restrict a Minecraft TCP or UDP origin port to Cloudflare Spectrum IPv4 ranges", params: SrvParams,
      body: z.discriminatedUnion("enabled", [
        z.object({ enabled: z.literal(true), confirmSpectrumConfigured: z.literal(true) }),
        z.object({ enabled: z.literal(false), confirmDirectExposure: z.literal(true) }),
      ]),
      response: { 200: z.object({ enabled: z.boolean(), port: z.number(), rangesFetchedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody, 503: ErrorBody, 504: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "protection.manage");
    const server = await load(req.params.orgId, req.params.serverId);
    const [existingPolicy] = await sql<{ enabled: boolean; node_id: string; port: number; protocol: "tcp" | "udp"; ranges_fetched_at: Date }[]>`
      SELECT enabled, node_id, port, protocol, ranges_fetched_at FROM minecraft_spectrum_firewalls WHERE server_id = ${server.id}`;
    const protocol = server.edition === "bedrock" ? "udp" as const : "tcp" as const;
    if (req.body.enabled && (server.kind !== "server" || !["java", "bedrock"].includes(server.edition) || server.network_id || !server.node_id || !server.port)) {
      throw new ApiError(409, "spectrum_origin_unsupported", "Spectrum origin filtering supports standalone Java TCP and Bedrock UDP servers with a public game port. Network backends, proxies and unplaced servers are not supported.");
    }
    if (!req.body.enabled && !existingPolicy?.enabled) return { enabled: false, port: existingPolicy?.port ?? server.port ?? 0,
      rangesFetchedAt: existingPolicy ? isoReq(existingPolicy.ranges_fetched_at) : null };
    if (existingPolicy?.enabled && (existingPolicy.node_id !== server.node_id || existingPolicy.port !== server.port || existingPolicy.protocol !== protocol)) {
      if (req.body.enabled) throw new ApiError(409, "spectrum_policy_reconcile_required", "This server's node or public port changed while a firewall policy was active. Disable the existing policy before enabling it for the current endpoint.");
    }
    const snapshot = req.body.enabled ? await cloudflareSourceRanges(sql) : null;
    let operationServer = server;
    if (!req.body.enabled && existingPolicy!.node_id !== server.node_id) {
      const [oldNode] = await sql<{ name: string; connection_state: string }[]>`SELECT name, connection_state FROM nodes WHERE id = ${existingPolicy!.node_id}`;
      if (!oldNode || oldNode.connection_state !== "connected") throw new ApiError(409, "firewall_node_offline", "Reconnect the node holding the old firewall policy before disabling it. The existing restriction is retained.");
      operationServer = { ...server, node_id: existingPolicy!.node_id, node_connected: true, node_name: oldNode.name };
    }
    const policyPort = req.body.enabled ? server.port! : existingPolicy!.port;
    const operationKind = (req.body.enabled ? protocol : existingPolicy?.protocol ?? protocol) === "udp"
      ? "network.spectrum.firewall.udp" : "network.spectrum.firewall";
    const result = await runOp<{ serverId: string; port: number; enabled: boolean; stale: boolean }>(operationServer, operationKind, {
      port: policyPort, protocol: req.body.enabled ? protocol : existingPolicy?.protocol ?? protocol, enabled: req.body.enabled,
      ...(snapshot ? { ranges: snapshot.ipv4, fetchedAtUnixMs: snapshot.fetchedAt } : {}),
    }, auth.userId, { timeoutS: 30 });
    await audit(sql, req, { organizationId: req.params.orgId, action: req.body.enabled ? "minecraft.spectrum.firewall.enable" : "minecraft.spectrum.firewall.disable",
      targetType: "minecraft_server", targetId: server.id, outcome: "success",
      metadata: { port: policyPort, rangeHash: snapshot?.hash ?? null, rangesFetchedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null } });
    if (snapshot) {
      await sql`INSERT INTO minecraft_spectrum_firewalls (server_id, node_id, port, protocol, enabled, range_hash, ranges_fetched_at, updated_by, updated_at)
        VALUES (${server.id}, ${server.node_id}, ${policyPort}, ${protocol}, true, ${snapshot.hash}, ${new Date(snapshot.fetchedAt)}, ${auth.userId}, now())
        ON CONFLICT (server_id) DO UPDATE SET node_id = EXCLUDED.node_id, port = EXCLUDED.port, protocol = EXCLUDED.protocol, enabled = true,
          range_hash = EXCLUDED.range_hash, ranges_fetched_at = EXCLUDED.ranges_fetched_at, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    } else {
      await sql`UPDATE minecraft_spectrum_firewalls SET enabled = false, updated_by = ${auth.userId}, updated_at = now() WHERE server_id = ${server.id}`;
    }
    return { enabled: result.enabled, port: result.port, rangesFetchedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null };
  });

  app.get("/organizations/:orgId/minecraft-backups", {
    schema: { tags: ["Minecraft backups"], summary: "List off-node Minecraft backups available for recovery", params: OrgParams,
      response: { 200: z.object({ items: z.array(z.object({ backupId: Id, serverId: Id, serverName: z.string(), sourceDeleted: z.boolean(), edition: z.enum(["java", "bedrock"]), kind: z.enum(["server", "proxy"]), software: z.string(), version: z.string(), nodeId: Id.nullable(), nodeName: z.string().nullable(), networkId: Id.nullable(), sizeBytes: z.number().nullable(), protectedAt: z.string().nullable(), createdAt: z.string() })) }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    const rows = await sql<{ backup_id: string; server_id: string; server_name: string; source_deleted: boolean; edition: "java" | "bedrock"; kind: "server" | "proxy"; software: string; version: string; node_id: string | null; node_name: string | null; network_id: string | null; size_bytes: string | null; protected_at: Date | null; created_at: Date }[]>`
      SELECT b.id AS backup_id, m.id AS server_id, m.name AS server_name, m.deleted_at IS NOT NULL AS source_deleted, m.edition, m.kind, m.software, m.mc_version AS version,
             m.node_id, n.name AS node_name, m.network_id, b.size_bytes, b.protected_at, b.created_at
      FROM minecraft_backups b JOIN minecraft_servers m ON m.id = b.server_id LEFT JOIN nodes n ON n.id = m.node_id
      WHERE m.organization_id = ${req.params.orgId} AND b.status = 'succeeded' AND b.storage_key IS NOT NULL
      ORDER BY b.created_at DESC LIMIT 200`;
    const visible = (subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes("service.view"))
      ? rows
      : (await Promise.all(rows.map(async (row) => await canServerAccess(auth, req.params.orgId, row.server_id, "service.view") ? row : null))).filter((row): row is (typeof rows)[number] => row !== null);
    return { items: visible.map((x) => ({ backupId: x.backup_id, serverId: x.server_id, serverName: x.server_name, sourceDeleted: x.source_deleted, edition: x.edition, kind: x.kind, software: x.software, version: x.version, nodeId: x.node_id, nodeName: x.node_name, networkId: x.network_id, sizeBytes: x.size_bytes == null ? null : Number(x.size_bytes), protectedAt: iso(x.protected_at), createdAt: isoReq(x.created_at) })) };
  });

  // ── Catalogue ───────────────────────────────────────────────────────────────

  app.get("/organizations/:orgId/minecraft/software", {
    schema: { tags: ["Minecraft"], summary: "Server software Arcten can install", params: OrgParams,
      response: { 200: z.object({ items: z.array(z.object({ id: z.enum(SOFTWARE), name: z.string(), description: z.string() })), javaVersions: z.array(z.number()) }) } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    const s = await settings();
    return { items: SOFTWARE.map((id) => ({ id, ...SOFTWARE_INFO[id] })), javaVersions: Object.keys(s.javaImages).map(Number).sort((a, b) => a - b) };
  });

  app.get("/organizations/:orgId/minecraft/versions", {
    schema: { tags: ["Minecraft"], summary: "Release versions available upstream for a server software", params: OrgParams,
      querystring: z.object({ software: z.enum(SOFTWARE) }),
      response: { 200: z.object({ versions: z.array(z.object({ id: z.string(), java: z.number() })), latest: z.string().nullable() }), 502: ErrorBody } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    return listVersions(req.query.software);
  });

  // ── Servers ─────────────────────────────────────────────────────────────────

  app.get("/organizations/:orgId/minecraft/servers", {
    schema: { tags: ["Minecraft"], summary: "List Minecraft servers", params: OrgParams, querystring: z.object({ projectId: Id.optional() }),
      response: { 200: z.object({ items: z.array(ServerOut) }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    const rows = await select(req.query.projectId ? sql`m.organization_id = ${req.params.orgId} AND m.project_id = ${req.query.projectId}` : sql`m.organization_id = ${req.params.orgId}`);
    const items = (subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes("service.view"))
      ? rows
      : (await Promise.all(rows.map(async (row) => await canServerAccess(auth, req.params.orgId, row.id, "service.view") ? row : null))).filter((row): row is (typeof rows)[number] => row !== null);
    return { items: items.map(toOut) };
  });

  app.post("/organizations/:orgId/projects/:projectId/minecraft/servers", {
    schema: {
      tags: ["Minecraft"], summary: "Create a Minecraft server (places it, downloads and verifies the jar, starts it)",
      params: z.object({ orgId: Id, projectId: Id }),
      body: z.object({
        name: z.string().trim().min(1).max(60),
        software: z.enum(SOFTWARE),
        version: z.string().trim().min(1).max(32).optional(),
        /** Use a jar from the organisation's uploaded jars (software must be "custom"; version comes from the jar). */
        jarId: Id.optional(),
        customJar: z.object({
          url: z.string().url().refine((u) => u.startsWith("https://") || process.env.ARCTEN_ALLOW_HTTP_DOWNLOADS === "1", "Use an https:// URL"),
          sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "64 hex characters"),
        }).optional(),
        javaVersion: z.number().int().optional(),
        memoryBytes: z.number().int().min(512 * MiB).max(256 * 1024 * MiB),
        diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).default(10 * 1024 * MiB),
        cpuMillis: z.number().int().min(250).max(64_000),
        port: z.number().int().min(1024).max(65535).optional(),
        nodeId: Id.optional(),
        jvmPreset: z.enum(["aikar", "none"]).default("aikar"),
        jvmExtraArgs: JvmArgs.default(""),
        properties: Properties.default({}),
        acceptEula: z.literal(true, { error: "You must accept the Minecraft EULA to run a server." }),
      }),
      response: { 201: ServerOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const b = req.body;
    const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
    if (!project) throw notFound("Project");
    await requireProjectAccess(auth, req.params.orgId, project.id, "service.deploy");
    const slug = slugify(b.name).slice(0, 40).replace(/-$/, "");
    if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");
    if (b.jarId && b.software !== "custom") throw new ApiError(400, "validation_failed", "Uploaded jars use software \"custom\".");
    if (b.software === "custom" && !b.customJar && !b.jarId) throw new ApiError(400, "validation_failed", "Choose an uploaded jar, or provide a jar URL and its SHA-256.");
    if (!b.jarId && !b.version) throw new ApiError(400, "validation_failed", "Choose a version.");
    if (b.software === "velocity") throw new ApiError(400, "use_networks", "Velocity proxies are created as part of a network: Minecraft Networks → New network.");

    const resolved = b.jarId ? await uploadedJar(req.params.orgId, b.jarId, "server") : { ...(await resolve(b.software, b.version!, b.customJar)), jarId: null, version: b.version! };
    const version = resolved.version;
    const s = await settings();
    const java = b.javaVersion ?? resolved.javaVersion;
    if (!s.javaImages[String(java)]) throw new ApiError(400, "no_java_image", `No Java ${java} image is configured.`);
    if (java < javaFor(version) && b.software !== "custom") throw new ApiError(400, "java_too_old", `Minecraft ${version} needs Java ${javaFor(version)} or newer.`);

    const nodes = (await sql`
      SELECT n.*, host(n.public_ip) AS public_ip,
        coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
        coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
        node_unused_disk_reservations(n.id) AS unused_disk,
        (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
      FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
    const placement = place({
      cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes, ports: b.port ? [{ port: b.port, protocol: "tcp" }] : [],
      requiresPersistentVolumeQuota: true,
      preferredRoles: ["minecraft", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined,
    }, nodes);
    if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
    const nodeId = placement.chosen.nodeId;

    const id = newId();
    let port = b.port ?? 0;
    const live = await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId);
    if (port && live?.tcp.has(port)) throw new ApiError(409, "port_in_use", portConflict(port, "tcp", new Set(), live, placement.chosen.nodeName)!);
    // Prefer a port the internet can reach (checked before the transaction so the lock isn't held while probing).
    let preferred = 0;
    if (!port) {
      const allocated = new Set((await sql<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp'`).map((p) => p.port));
      preferred = (await reachableFreePort(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId, s.portRangeStart, s.portRangeEnd, allocated, live)).port ?? 0;
    }
    try {
      await sql.begin(async (tx) => {
        if (!port) {
          const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'tcp' FOR UPDATE`).map((p) => p.port));
          port = preferred && !used.has(preferred) ? preferred : firstFreePort(s.portRangeStart, s.portRangeEnd, "tcp", used, live) ?? 0;
          if (!port) throw new ApiError(409, "no_port", `No free port between ${s.portRangeStart} and ${s.portRangeEnd} on that node.`);
        }
        await tx`INSERT INTO minecraft_servers (id, project_id, organization_id, name, slug, node_id, software, mc_version, build, jar_url, jar_checksum, jar_id,
                   java_version, memory_bytes, cpu_millis, disk_bytes, port, jvm_preset, jvm_extra_args, properties, eula_accepted_at, eula_accepted_by, created_by)
                 VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, ${b.software}, ${version}, ${resolved.build},
                   ${resolved.url}, ${resolved.checksum}, ${resolved.jarId}, ${java}, ${b.memoryBytes}, ${b.cpuMillis}, ${b.diskBytes}, ${port}, ${b.jvmPreset}, ${b.jvmExtraArgs.trim()},
                   ${sql.json(b.properties)}, now(), ${auth.userId}, ${auth.userId})`;
        await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                 VALUES (${newId()}, ${nodeId}, 'minecraft_server', ${id}, ${b.cpuMillis}, ${b.memoryBytes}, ${b.diskBytes})`;
        await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${nodeId}, ${port}, 'tcp', 'minecraft_server', ${id})`;
        await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.create", targetType: "minecraft_server", targetId: id, outcome: "success",
          metadata: { name: b.name, software: b.software, version, build: resolved.build, jar: resolved.jarId, node: placement.chosen!.nodeName, port, eulaAccepted: true } });
      });
    } catch (err) {
      const e = err as { code?: string; constraint_name?: string };
      if (e.code === "23505") {
        throw e.constraint_name?.startsWith("port_allocations")
          ? new ApiError(409, "port_taken", `Port ${port} is already used on that node.`)
          : new ApiError(409, "slug_taken", `A server called "${slug}" already exists in this project.`);
      }
      throw err;
    }
    const r = await load(req.params.orgId, id);
    await provision(r, auth.userId, true);
    return reply.code(201).send(toOut(await load(req.params.orgId, id)));
  });

  app.get("/organizations/:orgId/minecraft/servers/:serverId", {
    schema: { tags: ["Minecraft"], summary: "Get a Minecraft server", params: SrvParams, response: { 200: ServerOut, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.view");
    return toOut(await load(req.params.orgId, req.params.serverId));
  });

  app.patch("/organizations/:orgId/minecraft/servers/:serverId", {
    schema: {
      tags: ["Minecraft"], summary: "Change settings (applied on the next restart, or via the apply action)", params: SrvParams,
      body: z.object({
        resourceVersion: z.number().int(),
        name: z.string().trim().min(1).max(60).optional(),
        memoryBytes: z.number().int().min(512 * MiB).max(256 * 1024 * MiB).optional(),
        diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).optional(),
        cpuMillis: z.number().int().min(250).max(64_000).optional(),
        jvmPreset: z.enum(["aikar", "none"]).optional(),
        jvmExtraArgs: JvmArgs.optional(),
        properties: Properties.optional(),
        version: z.string().trim().min(1).max(32).optional(),
        /** Switch to an uploaded jar (also how you change a Custom JAR server's jar). */
        jarId: Id.optional(),
        javaVersion: z.number().int().optional(),
      }),
      response: { 200: ServerOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    const b = req.body;
    await requireServerAccess(auth, req.params.orgId, r.id, "service.settings.edit");
    if (b.jarId || b.version || b.javaVersion !== undefined) await requireServerAccess(auth, req.params.orgId, r.id, "service.deploy");
    let jar: { url: string; checksum: string; build: string | null; java: number; jarId?: string; version?: string } | null = null;
    if (b.jarId) {
      const u = await uploadedJar(req.params.orgId, b.jarId, r.kind);
      jar = { url: u.url, checksum: u.checksum, build: null, java: u.javaVersion, jarId: u.jarId, version: u.version };
    } else if (b.version && b.version !== r.mc_version) {
      if (r.edition === "bedrock") throw new ApiError(400, "bedrock_version", "Change a Bedrock server's version by re-creating it from the new download.");
      if (r.software === "custom") throw new ApiError(400, "custom_version", "Custom and uploaded jars change by choosing another uploaded jar.");
      const res = await resolve(r.software as Software, b.version);
      jar = { url: res.url, checksum: res.checksum, build: res.build, java: res.javaVersion };
    }
    const java = b.javaVersion ?? jar?.java ?? r.java_version;
    if (!(await settings()).javaImages[String(java)]) throw new ApiError(400, "no_java_image", `No Java ${java} image is configured.`);
    if (b.cpuMillis || b.memoryBytes || b.diskBytes) {
      const [n] = await sql`
        SELECT n.*, host(n.public_ip) AS public_ip,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations x WHERE x.node_id = n.id AND x.owner_id <> ${r.id}), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations x WHERE x.node_id = n.id AND x.owner_id <> ${r.id}), 0) AS reserved_mem,
          node_unused_disk_reservations(n.id, ${r.id}) AS unused_disk, null AS ports
        FROM nodes n WHERE n.id = ${r.node_id}`;
      const fit = place({ cpuMillis: b.cpuMillis ?? r.cpu_millis, memoryBytes: b.memoryBytes ?? Number(r.memory_bytes), diskBytes: b.diskBytes ?? Number(r.disk_bytes), ports: [], requiresPersistentVolumeQuota: true },
        [toCapacity({ ...(n as Record<string, unknown>), connection_state: "connected", maintenance: false, draining: false } as never)]);
      if (!fit.chosen) throw new ApiError(409, "no_capacity", `The node can't fit that: ${fit.candidates[0]?.reasons.join("; ")}`);
    }
    const upd = await sql`
      UPDATE minecraft_servers SET
        name = coalesce(${b.name ?? null}, name),
        memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes), cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis),
        disk_bytes = coalesce(${b.diskBytes ?? null}, disk_bytes),
        jvm_preset = coalesce(${b.jvmPreset ?? null}, jvm_preset), jvm_extra_args = coalesce(${b.jvmExtraArgs?.trim() ?? null}, jvm_extra_args),
        properties = coalesce(${b.properties ? sql.json(b.properties) : null}, properties),
        mc_version = coalesce(${jar ? jar.version ?? b.version! : null}, mc_version), build = ${jar ? jar.build : sql`build`},
        jar_url = coalesce(${jar?.url ?? null}, jar_url), jar_checksum = coalesce(${jar?.checksum ?? null}, jar_checksum), java_version = ${java},
        jar_id = ${jar ? jar.jarId ?? null : sql`jar_id`}, software = ${jar?.jarId ? "custom" : sql`software`},
        config_changed_at = CASE WHEN ${!!(b.memoryBytes || b.cpuMillis || b.jvmPreset || b.jvmExtraArgs !== undefined || b.properties || jar || b.javaVersion)} THEN now() ELSE config_changed_at END,
        resource_version = resource_version + 1, updated_at = now()
      WHERE id = ${r.id} AND resource_version = ${b.resourceVersion} RETURNING id`;
    if (!upd.length) throw new ApiError(409, "conflict", "This server was changed by someone else. Reload and try again.");
    if (b.cpuMillis || b.memoryBytes || b.diskBytes) {
      await sql`UPDATE resource_reservations SET cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis), memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes), disk_bytes = coalesce(${b.diskBytes ?? null}, disk_bytes)
                WHERE owner_type = 'minecraft_server' AND owner_id = ${r.id}`;
    }
    const changes: Record<string, unknown> = { ...b };
    delete changes.resourceVersion;
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.update", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, ...changes } });
    return toOut(await load(req.params.orgId, r.id));
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/port-reachability", {
    schema: {
      tags: ["Minecraft"], summary: "Test whether the server's public port can be reached from the internet",
      params: SrvParams,
      response: { 200: z.object({ port: z.number(), reachable: z.boolean().nullable(), ip: z.string().nullable(), error: z.string().nullable(), running: z.boolean() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "service.deploy");
    if (!r.node_id || !r.port) throw new ApiError(409, "no_port", "This server has no public port on a node.");
    if (r.network_id && r.kind === "server") throw new ApiError(409, "network_backend", "Network backends are reached through the proxy, not directly. Test the proxy instead.");
    if (!probeUrl()) throw new ApiError(409, "probe_off", "Port probing is turned off (ARCTEN_PORT_PROBE_URL=off).");
    const results = await probeReachable(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), r.node_id, auth.userId, [r.port]);
    if (!results?.[0]) throw new ApiError(409, "probe_unavailable", "The node couldn't run the check. Update its agent, or try again when it's online.");
    return { ...results[0], running: r.observed_state === "running" };
  });

  const Reach = z.object({ port: z.number(), reachable: z.boolean().nullable(), ip: z.string().nullable(), error: z.string().nullable() });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/port/scan", {
    schema: {
      tags: ["Minecraft"], summary: "Test the current public port and free ports across the range from the internet, to pick a reachable port. Pass `ports` to test specific ports instead.",
      params: SrvParams,
      body: z.object({ ports: z.array(z.number().int().min(1024).max(65535)).min(1).max(5).optional() }).optional(),
      response: { 200: z.object({ current: Reach.nullable(), candidates: z.array(Reach), range: z.object({ start: z.number(), end: z.number() }), freeInRange: z.number() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "service.settings.edit");
    if (!r.node_id) throw new ApiError(409, "not_placed", "This server isn't placed on a node.");
    if (r.network_id && r.kind === "server") throw new ApiError(409, "network_backend", "Network backends are reached through the proxy, not directly. Scan the proxy's port instead.");
    if (r.edition === "bedrock") throw new ApiError(409, "udp_port", "Bedrock uses UDP, which the port check can't test.");
    if (!probeUrl()) throw new ApiError(409, "probe_off", "Port probing is turned off (ARCTEN_PORT_PROBE_URL=off).");
    const s = await settings();
    const publish = (n: string) => app.agent.bus.publish(n, { type: "dispatch" });
    const live = await livePortsInUse(sql, publish, r.node_id, auth.userId);
    const allocated = new Set((await sql<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${r.node_id} AND protocol = 'tcp' AND NOT (owner_type = 'minecraft_server' AND owner_id = ${r.id})`).map((p) => p.port));
    const own = new Set(r.port ? [r.port] : []);
    let freeInRange = 0;
    for (let p = s.portRangeStart; p <= s.portRangeEnd; p++) if (!own.has(p) && !portConflict(p, "tcp", allocated, live)) freeInRange++;
    const unknown = (port: number) => ({ port, reachable: null, ip: null, error: "Not checked (the probe service stopped answering)." });
    const range = { start: s.portRangeStart, end: s.portRangeEnd };

    // Specific ports (e.g. one the user forwarded on their router), which may sit outside the range.
    if (req.body?.ports) {
      const ports = [...new Set(req.body.ports)].filter((p) => !own.has(p));
      for (const p of ports) { const c = portConflict(p, "tcp", allocated, live, r.node_name ?? "the node"); if (c) throw new ApiError(409, "port_in_use", c); }
      const results = ports.length ? await probeReachable(sql, publish, r.node_id, auth.userId, ports) : [];
      if (!results) throw new ApiError(409, "probe_unavailable", "The node couldn't run the check. Update its agent, or try again when it's online.");
      const byPort = new Map(results.map((x) => [x.port, x]));
      return { current: null, candidates: ports.map((p) => byPort.get(p) ?? unknown(p)), range, freeInRange };
    }

    // Sample free ports across the whole range (a firewall that blocks the next few ports usually
    // blocks the whole neighbourhood), in up to two rounds, stopping once a few reachable ones turn up.
    const WANT = 3, ROUNDS = 2, PER_ROUND = 10;
    const tested = new Set<number>(own);
    const found: ReachResult[] = [];
    let current: ReachResult | null = null;
    for (let round = 0; round < ROUNDS && found.filter((x) => x.reachable).length < WANT; round++) {
      const first = round === 0 && r.port ? [r.port] : [];
      const sample = spreadFreePorts(s.portRangeStart, s.portRangeEnd, "tcp", allocated, live, PER_ROUND - first.length, tested);
      if (!sample.length && !first.length) break;
      sample.forEach((p) => tested.add(p));
      const ports = [...first, ...sample];
      const results = await probeReachable(sql, publish, r.node_id, auth.userId, ports, { stopAfter: WANT - found.filter((x) => x.reachable).length + first.length });
      if (!results) {
        if (round === 0) throw new ApiError(409, "probe_unavailable", "The node couldn't run the check. Update its agent, or try again when it's online.");
        break;
      }
      const byPort = new Map(results.map((x) => [x.port, x]));
      if (first.length) current = byPort.get(r.port!) ?? unknown(r.port!);
      found.push(...sample.flatMap((p) => byPort.get(p) ?? []));
      if (results.some((x) => x.reachable === null && x.error?.startsWith("Probe service"))) break; // service trouble: don't keep hammering it
    }
    return { current, candidates: found.sort((a, b) => a.port - b.port), range, freeInRange };
  });

  app.put("/organizations/:orgId/minecraft/servers/:serverId/port", {
    schema: {
      tags: ["Minecraft"], summary: "Move the server to another public port (applies on the next restart)",
      params: SrvParams,
      body: z.object({ port: z.number().int().min(1024).max(65535) }),
      response: { 200: ServerOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "service.settings.edit");
    if (!r.node_id) throw new ApiError(409, "not_placed", "This server isn't placed on a node.");
    if (r.network_id) throw new ApiError(409, "network_member", "Ports of servers in a network are managed by the network.");
    const port = req.body.port;
    if (port === r.port) return toOut(r);
    const live = await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), r.node_id, auth.userId);
    await sql.begin(async (tx) => {
      const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${r.node_id} AND protocol = 'tcp' AND NOT (owner_type = 'minecraft_server' AND owner_id = ${r.id}) FOR UPDATE`).map((p) => p.port));
      const conflict = portConflict(port, "tcp", used, live, r.node_name ?? "the node");
      if (conflict) throw new ApiError(409, "port_in_use", conflict);
      await tx`UPDATE port_allocations SET port = ${port} WHERE owner_type = 'minecraft_server' AND owner_id = ${r.id} AND protocol = 'tcp'`;
      await tx`UPDATE minecraft_servers SET port = ${port}, config_changed_at = now(), resource_version = resource_version + 1, updated_at = now() WHERE id = ${r.id}`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.port.change", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { from: r.port, to: port } });
    });
    return toOut(await load(req.params.orgId, r.id));
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/actions/:action", {
    schema: {
      tags: ["Minecraft"], summary: "start | stop (graceful: saves the world) | restart | kill (no save) | apply (recreate with current settings and start)",
      params: SrvParams.extend({ action: z.enum(["start", "stop", "restart", "kill", "apply"]) }),
      response: { 202: ServerOut, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    const permission = req.params.action === "apply" ? "service.deploy" : req.params.action === "restart" ? "service.restart" : req.params.action === "start" ? "service.start" : "service.stop";
    await requireServerAccess(auth, req.params.orgId, r.id, permission);
    if (!r.node_id) throw new ApiError(409, "not_placed", "This server isn't placed on a node.");
    const [restorePending] = await sql`SELECT 1 FROM minecraft_restores WHERE server_id = ${r.id} AND status = 'pending' LIMIT 1`;
    if (restorePending) throw new ApiError(409, "restore_in_progress", "Wait for the active restore to finish before changing server state.");
    const a = req.params.action;
    if (a === "apply" || (a !== "stop" && a !== "kill" && (!r.applied_at || (r.config_changed_at && r.config_changed_at > r.applied_at)))) {
      // Settings changed (or never applied): starting means recreating from the current settings.
      await provision(r, auth.userId, a !== "apply" || r.desired_state === "running");
    } else {
      const opId = await queueOp(r.node_id, `mc.${a}`, { serverId: r.id }, auth.userId, a === "kill" ? 60 : 300);
      // Restart stops first; "starting" here would be overwritten by the heartbeat's "running" until the old process exits.
      const transitional = a === "start" ? "starting" : "stopping";
      await sql`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = ${a}, observed_state = ${transitional},
                desired_state = ${a === "stop" || a === "kill" ? "stopped" : "running"}, last_error = NULL, updated_at = now() WHERE id = ${r.id}`;
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: `minecraft.${a}`, targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name } });
    return reply.code(202).send(toOut(await load(req.params.orgId, r.id)));
  });

  app.delete("/organizations/:orgId/minecraft/servers/:serverId", {
    schema: {
      tags: ["Minecraft"], summary: "Delete a server: stops it, removes the container, and deletes its files and backups from the node",
      params: SrvParams, body: z.object({ confirmSlug: z.string() }), response: { 204: z.null(), 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "service.delete");
    await requireStepUp(sql, app.deps.redis, req);
    if (req.body.confirmSlug !== r.slug) throw new ApiError(400, "confirmation_mismatch", `Type ${r.slug} to confirm.`);
    if (r.kind === "proxy" && r.network_id) throw new ApiError(409, "network_proxy", `This is the proxy for ${r.network_name}. Delete the network instead, or keep it.`);
    const [spectrumPolicy] = await sql<{ enabled: boolean; node_id: string; port: number; protocol: "tcp" | "udp" }[]>`SELECT enabled, node_id, port, protocol FROM minecraft_spectrum_firewalls WHERE server_id = ${r.id}`;
    if (spectrumPolicy?.enabled) {
      let firewallNode = r;
      if (spectrumPolicy.node_id !== r.node_id) {
        const [oldNode] = await sql<{ name: string; connection_state: string }[]>`SELECT name, connection_state FROM nodes WHERE id = ${spectrumPolicy.node_id}`;
        if (!oldNode || oldNode.connection_state !== "connected") throw new ApiError(409, "firewall_node_offline", "Reconnect the node holding the old firewall policy before deleting this server. The existing restriction is retained.");
        firewallNode = { ...r, node_id: spectrumPolicy.node_id, node_connected: true, node_name: oldNode.name };
      }
      await runOp(firewallNode, spectrumPolicy.protocol === "udp" ? "network.spectrum.firewall.udp" : "network.spectrum.firewall",
        { port: spectrumPolicy.port, protocol: spectrumPolicy.protocol, enabled: false }, auth.userId, { timeoutS: 30 });
      await sql`UPDATE minecraft_spectrum_firewalls SET enabled = false, updated_by = ${auth.userId}, updated_at = now() WHERE server_id = ${r.id}`;
    }
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${r.id}`}))`;
      const [active] = await tx`SELECT 1 FROM minecraft_servers WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!active) throw notFound("Server");
      const [restorePending] = await tx`SELECT 1 FROM minecraft_restores WHERE server_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (restorePending) throw new ApiError(409, "restore_in_progress", "Wait for the active restore to finish before deleting this server.");
      const [backupPending] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${r.id} AND status IN ('pending', 'running', 'deleting') LIMIT 1`;
      if (backupPending) throw new ApiError(409, "backup_in_progress", "Wait for active backup or cleanup work to finish before deleting this server.");
      const [offsiteBackup] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${r.id} AND storage_key IS NOT NULL AND status <> 'deleted' LIMIT 1`;
      if (offsiteBackup) throw new ApiError(409, "offsite_backups_exist", "Delete this server's off-node backups first. Removing the server would otherwise orphan recoverable data in backup storage.");
      await tx`UPDATE minecraft_servers SET deleted_at = now(), desired_state = 'stopped', updated_at = now() WHERE id = ${r.id}`;
      await tx`DELETE FROM resource_reservations WHERE owner_type = 'minecraft_server' AND owner_id = ${r.id}`;
      await tx`DELETE FROM port_allocations WHERE owner_id = ${r.id} AND owner_type IN ('minecraft_server', 'mc_extra')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.delete", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name } });
    });
    if (r.node_id) await queueOp(r.node_id, "mc.remove", { serverId: r.id, deleteData: true }, auth.userId, 86_400);
    // A deleted backend leaves its network: the proxy stops routing to it right away.
    if (r.network_id) {
      await sql`UPDATE minecraft_networks SET try_order = array_remove(try_order, ${r.backend_name}), updated_at = now() WHERE id = ${r.network_id}`;
      await reloadProxy(r.network_id, auth.userId);
    }
    return noContent(reply);
  });

  // ── Console ─────────────────────────────────────────────────────────────────

  const Line = z.object({ seq: z.number(), at: z.string(), stream: z.string(), text: z.string() });

  app.get("/organizations/:orgId/minecraft/servers/:serverId/console", {
    schema: {
      tags: ["Minecraft"], summary: "Console output after a sequence number (poll for live output)", params: SrvParams,
      querystring: z.object({ after: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(1000).default(500) }),
      response: { 200: z.object({ lines: z.array(Line), nextSeq: z.number() }) },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.logs.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const rows = req.query.after === undefined
      // First load: the most recent lines.
      ? (await sql<{ seq: string; at: Date; stream: string; line: string }[]>`
          SELECT * FROM (SELECT seq, at, stream, line FROM minecraft_console_lines WHERE server_id = ${r.id} ORDER BY seq DESC LIMIT ${req.query.limit}) x ORDER BY seq`)
      : await sql<{ seq: string; at: Date; stream: string; line: string }[]>`
          SELECT seq, at, stream, line FROM minecraft_console_lines WHERE server_id = ${r.id} AND seq > ${req.query.after} ORDER BY seq LIMIT ${req.query.limit}`;
    const lines = rows.map((x) => ({ seq: Number(x.seq), at: isoReq(x.at), stream: x.stream, text: x.line }));
    return { lines, nextSeq: lines.length ? lines[lines.length - 1]!.seq : (req.query.after ?? 0) };
  });

  app.get("/organizations/:orgId/minecraft/servers/:serverId/diagnostics", {
    schema: {
      tags: ["Minecraft"], summary: "Return advisory diagnostics for a stopped Minecraft server", params: SrvParams,
      response: { 200: z.object({ analyzedAt: z.string(), findings: z.array(z.object({ code: z.string(), title: z.string(), confidence: z.enum(["high", "medium"]), explanation: z.string(), actions: z.array(z.string()), evidence: z.array(z.string()) })) }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.logs.view");
    const server = await load(req.params.orgId, req.params.serverId);
    const rows = await sql<{ line: string }[]>`
      SELECT line FROM (SELECT seq, line FROM minecraft_console_lines WHERE server_id = ${server.id} ORDER BY seq DESC LIMIT 2500) recent ORDER BY seq`;
    return {
      analyzedAt: new Date().toISOString(),
      findings: diagnoseMinecraftFailure({
        lines: rows.map((row) => row.line), lastError: server.last_error,
        software: server.software, version: server.mc_version, configuredJavaVersion: server.java_version,
      }),
    };
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/console", {
    schema: {
      tags: ["Minecraft"], summary: "Send a console command (audited)", params: SrvParams,
      body: z.object({ command: z.string().trim().min(1).max(1000).refine((c) => !/[\x00-\x1f\x7f]/.test(c), "One line, no control characters") }),
      response: { 202: z.object({ sent: z.boolean() }), 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.console");
    const r = await load(req.params.orgId, req.params.serverId);
    const cmd = req.body.command.replace(/^\//, "");
    try {
      await runOp(r, "mc.command", { command: cmd }, auth.userId, { timeoutS: 10 });
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.console.command", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, command: cmd } });
    } catch (e) {
      await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.console.command", targetType: "minecraft_server", targetId: r.id, outcome: "failure", metadata: { name: r.name, command: cmd, error: (e as Error).message } });
      throw e;
    }
    return reply.code(202).send({ sent: true });
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/players/actions", {
    schema: {
      tags: ["Minecraft"], summary: "Run an allowlisted player-management action", params: SrvParams,
      body: z.object({ action: z.enum(["kick", "ban", "pardon", "op", "deop", "allowlist_add", "allowlist_remove"]), player: z.string().trim().regex(/^[A-Za-z0-9_]{3,16}$/, "Enter a valid Java username") }),
      response: { 202: z.object({ sent: z.boolean() }), 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const { action, player } = req.body;
    const permission = action === "kick" || action === "op" || action === "deop" ? "mc.players.manage" : "mc.allowlist.manage";
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, permission);
    const r = await load(req.params.orgId, req.params.serverId);
    if (r.edition !== "java" || r.kind !== "server") throw new ApiError(409, "unsupported_server", "Player management actions are available for standalone Java servers.");
    if (r.observed_state !== "running" || r.node_connected === false) throw new ApiError(409, "server_not_running", "Start the server and reconnect its node before managing players.");
    const command = action === "allowlist_add" ? `whitelist add ${player}`
      : action === "allowlist_remove" ? `whitelist remove ${player}`
        : `${action} ${player}`;
    try {
      await runOp(r, "mc.command", { command }, auth.userId, { timeoutS: 10 });
      await audit(sql, req, { organizationId: req.params.orgId, action: `minecraft.player.${action}`, targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, player } });
    } catch (e) {
      await audit(sql, req, { organizationId: req.params.orgId, action: `minecraft.player.${action}`, targetType: "minecraft_server", targetId: r.id, outcome: "failure", metadata: { name: r.name, player, error: (e as Error).message } });
      throw e;
    }
    return reply.code(202).send({ sent: true });
  });

  // ── Files ───────────────────────────────────────────────────────────────────

  const Entry = z.object({ name: z.string(), type: z.enum(["file", "dir"]), size: z.number(), modifiedAt: z.string() });

  app.get("/organizations/:orgId/minecraft/servers/:serverId/files", {
    schema: { tags: ["Minecraft files"], summary: "List a folder", params: SrvParams, querystring: z.object({ path: RelPath.default("") }),
      response: { 200: z.object({ path: z.string(), entries: z.array(Entry) }), 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const res = await runOp<{ path: string; entries: { name: string; type: "file" | "dir"; size: number; modifiedUnixMs: number }[] }>(r, "mc.files.list", { path: req.query.path }, auth.userId);
    return { path: res.path, entries: res.entries.map((e) => ({ name: e.name, type: e.type, size: e.size, modifiedAt: new Date(e.modifiedUnixMs).toISOString() })) };
  });

  app.get("/organizations/:orgId/minecraft/servers/:serverId/files/content", {
    schema: { tags: ["Minecraft files"], summary: "Read a text file (up to 2 MiB)", params: SrvParams, querystring: z.object({ path: RelPath }),
      response: { 200: z.object({ path: z.string(), size: z.number(), binary: z.boolean(), text: z.string().nullable(), modifiedUnixMs: z.number() }), 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const res = await runOp<{ size: number; binary: boolean; text: string | null; modifiedUnixMs: number }>(r, "mc.files.read", { path: req.query.path }, auth.userId, { scrub: true });
    return { path: req.query.path, ...res };
  });

  app.put("/organizations/:orgId/minecraft/servers/:serverId/files/content", {
    bodyLimit: 4 * MiB,
    schema: { tags: ["Minecraft files"], summary: "Save a text file (refuses if it changed since you opened it)", params: SrvParams,
      body: z.object({ path: RelPath.min(1), text: z.string().max(2 * MiB), expectedModifiedUnixMs: z.number().optional() }),
      response: { 200: z.object({ size: z.number(), modifiedUnixMs: z.number() }), 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.edit");
    const r = await load(req.params.orgId, req.params.serverId);
    const res = await runOp<{ size: number; modifiedUnixMs: number }>(r, "mc.files.write", { path: req.body.path, text: req.body.text, expectedModifiedUnixMs: req.body.expectedModifiedUnixMs }, auth.userId, { scrub: true });
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.file.write", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, path: req.body.path, size: res.size } });
    return res;
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/files/upload", {
    bodyLimit: 70 * MiB,
    schema: { tags: ["Minecraft files"], summary: "Upload a file (base64, up to 48 MiB), e.g. a plugin jar", params: SrvParams,
      body: z.object({ path: RelPath.min(1), base64: z.string().max(66 * MiB) }),
      response: { 200: z.object({ size: z.number(), modifiedUnixMs: z.number() }), 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.upload");
    const r = await load(req.params.orgId, req.params.serverId);
    const doubtful = isScanned(req.body.path) && await refuseMalware(sql, req.params.orgId, req.body.path, Buffer.from(req.body.base64, "base64"));
    const res = await runOp<{ size: number; modifiedUnixMs: number }>(r, "mc.files.write", { path: req.body.path, base64: req.body.base64 }, auth.userId, { scrub: true, timeoutS: 60 });
    if (doubtful) await checkFilesSoon(sql, r.id);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.file.upload", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, path: req.body.path, size: res.size } });
    return res;
  });

  app.get("/organizations/:orgId/minecraft/servers/:serverId/files/download", {
    schema: { tags: ["Minecraft files"], summary: "Download a file (up to 48 MiB)", params: SrvParams, querystring: z.object({ path: RelPath.min(1) }) },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const res = await runOp<{ base64: string }>(r, "mc.files.read", { path: req.query.path, base64: true }, auth.userId, { scrub: true, timeoutS: 60 });
    const name = req.query.path.split("/").pop()!.replace(/[^\w.\-]/g, "_");
    return reply.header("content-type", "application/octet-stream").header("content-disposition", `attachment; filename="${name}"`)
      .header("x-content-type-options", "nosniff").send(Buffer.from(res.base64, "base64"));
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/files/mkdir", {
    schema: { tags: ["Minecraft files"], summary: "Create a folder", params: SrvParams, body: z.object({ path: RelPath.min(1) }), response: { 204: z.null(), 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.edit");
    await runOp(await load(req.params.orgId, req.params.serverId), "mc.files.mkdir", { path: req.body.path }, auth.userId);
    return noContent(reply);
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/files/rename", {
    schema: { tags: ["Minecraft files"], summary: "Rename or move a file or folder", params: SrvParams, body: z.object({ from: RelPath.min(1), to: RelPath.min(1) }), response: { 204: z.null(), 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.edit");
    const r = await load(req.params.orgId, req.params.serverId);
    await runOp(r, "mc.files.rename", { from: req.body.from, to: req.body.to }, auth.userId);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.file.rename", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, from: req.body.from, to: req.body.to } });
    return noContent(reply);
  });

  app.delete("/organizations/:orgId/minecraft/servers/:serverId/files", {
    schema: { tags: ["Minecraft files"], summary: "Delete a file or folder (recursive)", params: SrvParams, querystring: z.object({ path: RelPath.min(1) }), response: { 204: z.null(), 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "files.delete");
    const r = await load(req.params.orgId, req.params.serverId);
    await runOp(r, "mc.files.delete", { path: req.query.path }, auth.userId);
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.file.delete", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, path: req.query.path } });
    return noContent(reply);
  });

  // ── Backups ─────────────────────────────────────────────────────────────────

  const Backup = z.object({
    id: Id, kind: z.string(), status: z.string(), note: z.string().nullable(), sizeBytes: z.number().nullable(), sha256: z.string().nullable(), offsite: z.boolean(),
    protectedAt: z.string().nullable(), error: z.string().nullable(), requestedBy: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable(),
    restoring: z.boolean(),
  });
  const BackupSchedule = z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int(), nextRunAt: z.string().nullable() });
  type BRow = { id: string; kind: string; status: string; note: string | null; size_bytes: string | null; sha256: string | null; storage_key: string | null; protected_at: Date | null; error: string | null; requester: string | null; created_at: Date; finished_at: Date | null; restoring: boolean };
  const toBackup = (b: BRow) => ({ id: b.id, kind: b.kind, status: b.status, note: b.note, sizeBytes: b.size_bytes == null ? null : Number(b.size_bytes), sha256: b.sha256, offsite: !!b.storage_key, protectedAt: iso(b.protected_at), error: b.error, requestedBy: b.requester, createdAt: isoReq(b.created_at), finishedAt: iso(b.finished_at), restoring: b.restoring });
  const selectBackups = (serverId: string) => sql<BRow[]>`
    SELECT b.*, u.display_name AS requester,
      EXISTS (SELECT 1 FROM minecraft_restores x WHERE x.backup_id = b.id AND x.status = 'pending') AS restoring
    FROM minecraft_backups b LEFT JOIN users u ON u.id = b.requested_by
    WHERE b.server_id = ${serverId} AND b.status <> 'deleted' ORDER BY b.created_at DESC LIMIT 100`;

  app.get("/organizations/:orgId/minecraft/servers/:serverId/backups", {
    schema: { tags: ["Minecraft backups"], summary: "List Minecraft backups and off-node storage status", params: SrvParams,
      response: { 200: z.object({ items: z.array(Backup), schedule: BackupSchedule.nullable(), lastRestore: z.object({ status: z.string(), error: z.string().nullable(), finishedAt: z.string().nullable(), createdAt: z.string() }).nullable() }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const [schedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null }[]>`
      SELECT enabled, interval_hours, retention_count, next_run_at FROM minecraft_backup_schedules WHERE server_id = ${r.id}`;
    const [last] = await sql<{ status: string; error: string | null; finished_at: Date | null; created_at: Date }[]>`
      SELECT status, error, finished_at, created_at FROM minecraft_restores WHERE server_id = ${r.id} ORDER BY created_at DESC LIMIT 1`;
    return {
      items: (await selectBackups(r.id)).map(toBackup),
      schedule: schedule ? { enabled: schedule.enabled, intervalHours: schedule.interval_hours as 24 | 168, retentionCount: schedule.retention_count, nextRunAt: iso(schedule.next_run_at) } : null,
      lastRestore: last ? { status: last.status, error: last.error, finishedAt: iso(last.finished_at), createdAt: isoReq(last.created_at) } : null,
    };
  });

  app.put("/organizations/:orgId/minecraft/servers/:serverId/backup-schedule", {
    schema: { tags: ["Minecraft backups"], summary: "Set an automatic Minecraft backup schedule", params: SrvParams,
      body: z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int().min(1).max(100) }),
      response: { 200: BackupSchedule, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "backups.manage");
    const [schedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null }[]>`
      INSERT INTO minecraft_backup_schedules (server_id, enabled, interval_hours, retention_count, next_run_at, updated_by)
      VALUES (${r.id}, ${req.body.enabled}, ${req.body.intervalHours}, ${req.body.retentionCount},
              CASE WHEN ${req.body.enabled} THEN now() + ${req.body.intervalHours + " hours"}::interval ELSE NULL END, ${auth.userId})
      ON CONFLICT (server_id) DO UPDATE SET enabled = EXCLUDED.enabled, interval_hours = EXCLUDED.interval_hours,
        retention_count = EXCLUDED.retention_count, next_run_at = EXCLUDED.next_run_at, updated_by = EXCLUDED.updated_by, updated_at = now()
      RETURNING enabled, interval_hours, retention_count, next_run_at`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "minecraft.backup.schedule.update", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: req.body });
    return { enabled: schedule!.enabled, intervalHours: schedule!.interval_hours as 24 | 168, retentionCount: schedule!.retention_count, nextRunAt: iso(schedule!.next_run_at) };
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/backups", {
    schema: { tags: ["Minecraft backups"], summary: "Take a backup now (a live server's autosave is paused and the world flushed first)", params: SrvParams,
      body: z.object({ note: z.string().trim().max(200).optional() }), response: { 202: Backup, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "backups.manage");
    if (!r.node_id || !r.node_connected) throw new ApiError(409, "node_offline", "The server node must be connected to create a backup.");
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${r.id}`}))`;
      const [active] = await tx`SELECT 1 FROM minecraft_servers WHERE id = ${r.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!active) throw notFound("Server");
      const [busy] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${r.id} AND status IN ('pending', 'running', 'deleting') LIMIT 1`;
      if (busy) throw new ApiError(409, "backup_in_progress", "A backup operation is already running for this server.");
      const [restore] = await tx`SELECT 1 FROM minecraft_restores WHERE server_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (restore) throw new ApiError(409, "restore_in_progress", "Wait for the active restore to finish before creating a backup.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${r.node_id!}, 'mc.backup', ${tx.json({ serverId: r.id, backupId: id,
          $inject: { backupStorage: { serverId: r.id, backupId: id, action: "upload", optional: true } },
        } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      await tx`INSERT INTO minecraft_backups (id, server_id, note, operation_id, requested_by, status) VALUES (${id}, ${r.id}, ${req.body.note ?? null}, ${opId}, ${auth.userId}, 'running')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.backup.create", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, backup: id } });
    });
    await app.agent.bus.publish(r.node_id, { type: "dispatch" });
    const [b] = (await selectBackups(r.id)).filter((x) => x.id === id);
    return reply.code(202).send(toBackup(b!));
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/backups/:backupId/restore", {
    schema: { tags: ["Minecraft backups"], summary: "Restore a backup: stops the server, replaces its files, starts it again if it was running", params: SrvParams.extend({ backupId: Id }),
      body: z.object({ confirm: z.literal(true), targetConsumersStopped: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "backups.restore");
    const [b] = await sql<{ id: string; sha256: string | null; status: string; storage_key: string | null }[]>`SELECT id, sha256, status, storage_key FROM minecraft_backups WHERE id = ${req.params.backupId} AND server_id = ${r.id}`;
    if (!b || b.status === "deleted") throw notFound("Backup");
    if (b.status !== "succeeded" || !b.sha256) throw new ApiError(409, "backup_not_ready", "Only completed backups can be restored.");
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${r.id}`}))`;
      const [liveTarget] = await tx<{ node_id: string | null; node_connected: boolean | null; desired_state: string; observed_state: string; pending_action: string | null; deleted_at: Date | null }[]>`
        SELECT m.node_id, n.connection_state = 'connected' AS node_connected, m.desired_state, m.observed_state, m.pending_action, m.deleted_at
        FROM minecraft_servers m LEFT JOIN nodes n ON n.id = m.node_id WHERE m.id = ${r.id} FOR UPDATE OF m`;
      if (!liveTarget || liveTarget.deleted_at || liveTarget.node_id !== r.node_id || !liveTarget.node_connected) throw new ApiError(409, "node_offline", "The server node must be connected to restore a backup.");
      if (liveTarget.pending_action) throw new ApiError(409, "operation_in_progress", "Wait for the active server operation to finish before restoring.");
      const [busyBackup] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${r.id} AND status IN ('pending', 'running', 'deleting') LIMIT 1`;
      if (busyBackup) throw new ApiError(409, "backup_in_progress", "Wait for the active backup operation to finish before restoring.");
      const [liveBackup] = await tx<{ status: string; sha256: string | null; storage_key: string | null }[]>`
        SELECT status, sha256, storage_key FROM minecraft_backups WHERE id = ${b.id} AND server_id = ${r.id} FOR UPDATE`;
      if (!liveBackup || liveBackup.status !== "succeeded" || !liveBackup.sha256) throw new ApiError(409, "backup_not_ready", "The selected backup is no longer available.");
      const [busy] = await tx`SELECT 1 FROM minecraft_restores WHERE server_id = ${r.id} AND status = 'pending' LIMIT 1`;
      if (busy) throw new ApiError(409, "restore_in_progress", "A restore is already running for this server.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${r.node_id!}, 'mc.restore', ${tx.json({ serverId: r.id, backupId: b.id, sha256: liveBackup.sha256,
          ...(liveBackup.storage_key ? { $inject: { backupStorage: { serverId: r.id, backupId: b.id, action: "download", storageKey: liveBackup.storage_key } } } : {}),
        } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      await tx`INSERT INTO minecraft_restores (id, server_id, backup_id, operation_id, requested_by) VALUES (${id}, ${r.id}, ${b.id}, ${opId}, ${auth.userId})`;
      await tx`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'restore',
        observed_state = CASE WHEN observed_state IN ('running', 'starting') THEN 'stopping' ELSE observed_state END, updated_at = now()
        WHERE id = ${r.id}`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.backup.restore", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, backup: b.id, targetConsumersStopped: req.body.targetConsumersStopped } });
    });
    await app.agent.bus.publish(r.node_id!, { type: "dispatch" });
    return reply.code(202).send({ restoreId: id });
  });

  app.post("/organizations/:orgId/minecraft/servers/:serverId/restore-from-backup", {
    schema: { tags: ["Minecraft backups"], summary: "Recover an off-node backup onto a stopped prepared server on another node", params: SrvParams,
      body: z.object({ sourceBackupId: Id, confirm: z.literal(true), sourceFenced: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const target = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, target.id, "backups.restore");
    if (!target.node_id || !target.node_connected || target.observed_state !== "stopped" || target.desired_state !== "stopped" || target.pending_action) {
      throw new ApiError(409, "target_unavailable", "Prepare the recovery server on a connected node and leave it stopped. The recovered copy must stay offline until the source is fenced.");
    }
    if (target.kind !== "server" || target.network_id) throw new ApiError(409, "unsupported_recovery_target", "Cross-node recovery currently supports standalone Minecraft servers, not proxies or network members.");
    const [source] = await sql<{ id: string; server_id: string; sha256: string | null; status: string; storage_key: string | null; node_id: string | null; node_connected: boolean | null; observed_state: string; desired_state: string; pending_action: string | null; deleted_at: Date | null; edition: "java" | "bedrock"; kind: "server" | "proxy"; software: string; version: string; network_id: string | null }[]>`
      SELECT b.id, b.server_id, b.sha256, b.status, b.storage_key, m.node_id, n.connection_state = 'connected' AS node_connected,
             m.observed_state, m.desired_state, m.pending_action, m.deleted_at, m.edition, m.kind, m.software, m.mc_version AS version, m.network_id
      FROM minecraft_backups b JOIN minecraft_servers m ON m.id = b.server_id LEFT JOIN nodes n ON n.id = m.node_id
      WHERE b.id = ${req.body.sourceBackupId} AND m.organization_id = ${req.params.orgId}`;
    if (!source || source.status === "deleted") throw notFound("Source backup");
    await requireServerAccess(auth, req.params.orgId, source.server_id, "backups.restore");
    if (source.status !== "succeeded" || !source.sha256 || !source.storage_key) throw new ApiError(409, "backup_not_ready", "Choose a completed off-node backup.");
    if (source.node_connected && source.deleted_at) {
      const [removed] = await sql`SELECT 1 FROM operations WHERE node_id = ${source.node_id} AND kind = 'mc.remove' AND status = 'succeeded' AND params->>'serverId' = ${source.server_id} AND params->>'deleteData' = 'true' LIMIT 1`;
      if (!removed) throw new ApiError(409, "source_removal_unconfirmed", "The deleted source still needs a confirmed node removal before its backup can be recovered.");
    } else if (source.node_connected && (source.desired_state !== "stopped" || source.observed_state !== "stopped" || source.pending_action)) {
      throw new ApiError(409, "source_not_fenced", "Stop the source server and wait until Arcten reports it stopped before recovery. If its node is unreachable, fence the source host outside Arcten first.");
    }
    if (source.node_id === target.node_id || source.server_id === target.id) throw new ApiError(409, "same_node_recovery", "Choose a backup from a server on a different node.");
    if (source.kind !== "server" || source.network_id || source.edition !== target.edition || source.software !== target.software || source.version !== target.mc_version) {
      throw new ApiError(409, "recovery_server_mismatch", "The recovery target must be a standalone server with matching edition, software, and version.");
    }
    const id = newId();
    const opId = newId();
    await sql.begin(async (tx) => {
      for (const serverId of [...new Set([target.id, source.server_id])].sort()) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${serverId}`}))`;
      }
      const [liveTarget] = await tx<{ node_id: string | null; node_connected: boolean | null; observed_state: string; desired_state: string; pending_action: string | null; deleted_at: Date | null }[]>`
        SELECT m.node_id, n.connection_state = 'connected' AS node_connected, m.observed_state, m.desired_state, m.pending_action, m.deleted_at
        FROM minecraft_servers m LEFT JOIN nodes n ON n.id = m.node_id WHERE m.id = ${target.id} FOR UPDATE OF m`;
      if (!liveTarget || liveTarget.deleted_at || liveTarget.node_id !== target.node_id || !liveTarget.node_connected || liveTarget.observed_state !== "stopped" || liveTarget.desired_state !== "stopped" || liveTarget.pending_action) {
        throw new ApiError(409, "target_unavailable", "The recovery server changed state. Keep it stopped on a connected node before retrying.");
      }
      const [busyTargetBackup] = await tx`SELECT 1 FROM minecraft_backups WHERE server_id = ${target.id} AND status IN ('pending', 'running', 'deleting') LIMIT 1`;
      if (busyTargetBackup) throw new ApiError(409, "backup_in_progress", "Wait for the target's backup operation to finish before recovering onto it.");
      const [liveSource] = await tx<{ node_id: string | null; node_connected: boolean | null; observed_state: string; desired_state: string; pending_action: string | null; deleted_at: Date | null }[]>`
        SELECT m.node_id, n.connection_state = 'connected' AS node_connected, m.observed_state, m.desired_state, m.pending_action, m.deleted_at
        FROM minecraft_servers m LEFT JOIN nodes n ON n.id = m.node_id WHERE m.id = ${source.server_id} FOR UPDATE OF m`;
      if (!liveSource) throw new ApiError(409, "source_unavailable", "The source server record is no longer available.");
      if (liveSource.node_connected && liveSource.deleted_at) {
        const [removed] = await tx`SELECT 1 FROM operations WHERE node_id = ${liveSource.node_id} AND kind = 'mc.remove' AND status = 'succeeded' AND params->>'serverId' = ${source.server_id} AND params->>'deleteData' = 'true' LIMIT 1`;
        if (!removed) throw new ApiError(409, "source_removal_unconfirmed", "The deleted source still needs a confirmed node removal before its backup can be recovered.");
      } else if (liveSource.node_connected && (liveSource.desired_state !== "stopped" || liveSource.observed_state !== "stopped" || liveSource.pending_action)) {
        throw new ApiError(409, "source_not_fenced", "Stop the source server and wait until Arcten reports it stopped before recovery. If its node is unreachable, fence the source host outside Arcten first.");
      }
      const [liveBackup] = await tx<{ status: string; sha256: string | null; storage_key: string | null }[]>`
        SELECT status, sha256, storage_key FROM minecraft_backups WHERE id = ${source.id} AND server_id = ${source.server_id} FOR UPDATE`;
      if (!liveBackup || liveBackup.status !== "succeeded" || !liveBackup.sha256 || !liveBackup.storage_key) {
        throw new ApiError(409, "backup_not_ready", "The source backup is being changed; choose a completed off-node backup.");
      }
      const [busy] = await tx`SELECT 1 FROM minecraft_restores WHERE server_id = ${target.id} AND status = 'pending' LIMIT 1`;
      if (busy) throw new ApiError(409, "restore_in_progress", "A restore is already running for this server.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${opId}, ${target.node_id}, 'mc.restore', ${tx.json({
          serverId: target.id, backupId: source.id, sha256: liveBackup.sha256,
          $inject: { backupStorage: { serverId: source.server_id, backupId: source.id, action: "download", storageKey: liveBackup.storage_key } },
        } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      await tx`INSERT INTO minecraft_restores (id, server_id, backup_id, operation_id, requested_by) VALUES (${id}, ${target.id}, ${source.id}, ${opId}, ${auth.userId})`;
      await tx`UPDATE minecraft_servers SET pending_operation_id = ${opId}, pending_action = 'restore', updated_at = now() WHERE id = ${target.id}`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.backup.restore.cross_node", targetType: "minecraft_server", targetId: target.id, outcome: "success", metadata: { sourceServerId: source.server_id, sourceBackupId: source.id, targetNodeId: target.node_id, sourceFenced: req.body.sourceFenced } });
    });
    await app.agent.bus.publish(target.node_id, { type: "dispatch" });
    return reply.code(202).send({ restoreId: id });
  });

  app.delete("/organizations/:orgId/minecraft/servers/:serverId/backups/:backupId", {
    schema: { tags: ["Minecraft backups"], summary: "Delete a backup from the node", params: SrvParams.extend({ backupId: Id }), response: { 204: z.null(), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "backups.manage");
    if (!r.node_id || !r.node_connected) throw new ApiError(409, "node_offline", "The server node must be connected to remove its backup.");
    const operationId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${r.id}`}))`;
      const [b] = await tx<{ id: string; status: string; storage_key: string | null; protected_at: Date | null }[]>`
        SELECT id, status, storage_key, protected_at FROM minecraft_backups WHERE id = ${req.params.backupId} AND server_id = ${r.id} FOR UPDATE`;
      if (!b || b.status === "deleted") throw notFound("Backup");
      if (b.protected_at) throw new ApiError(409, "backup_protected", "Release this recovery point before deleting it.");
      if (["running", "pending", "deleting"].includes(b.status)) throw new ApiError(409, "backup_in_progress", "Wait for this backup operation to finish.");
      const [restore] = await tx`SELECT 1 FROM minecraft_restores WHERE backup_id = ${b.id} AND status = 'pending' LIMIT 1`;
      if (restore) throw new ApiError(409, "restore_in_progress", "This backup is currently being restored.");
      await tx`UPDATE minecraft_backups SET status = 'deleting', cleanup_operation_id = ${operationId} WHERE id = ${b.id}`;
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${r.node_id}, 'mc.backup.delete', ${tx.json({ serverId: r.id, backupId: b.id,
          ...(b.storage_key ? { $inject: { backupStorage: { serverId: r.id, backupId: b.id, action: "delete", storageKey: b.storage_key } } } : {}),
        } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.backup.delete", targetType: "minecraft_server", targetId: r.id, outcome: "success", metadata: { name: r.name, backup: b.id } });
    });
    await app.agent.bus.publish(r.node_id, { type: "dispatch" });
    return noContent(reply);
  });

  app.put("/organizations/:orgId/minecraft/servers/:serverId/backups/:backupId/protection", {
    schema: { tags: ["Minecraft backups"], summary: "Protect or release an off-node Minecraft recovery point from retention", params: SrvParams.extend({ backupId: Id }), body: z.object({ protected: z.boolean() }), response: { 200: z.object({ protectedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const r = await load(req.params.orgId, req.params.serverId);
    await requireServerAccess(auth, req.params.orgId, r.id, "backups.manage");
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-minecraft-restore:${r.id}`}))`;
      const [backup] = await tx<{ id: string; status: string; storage_key: string | null; protected_at: Date | null }[]>`
        SELECT id, status, storage_key, protected_at FROM minecraft_backups WHERE id = ${req.params.backupId} AND server_id = ${r.id} FOR UPDATE`;
      if (!backup || backup.status === "deleted") throw notFound("Backup");
      if (backup.status !== "succeeded") throw new ApiError(409, "backup_not_ready", "Only a completed backup can be protected.");
      if (req.body.protected && !backup.storage_key) throw new ApiError(409, "backup_not_offsite", "Copy this backup to off-node storage before protecting it as a recovery point.");
      const [updated] = await tx<{ protected_at: Date | null }[]>`
        UPDATE minecraft_backups SET protected_at = CASE WHEN ${req.body.protected} THEN coalesce(protected_at, now()) ELSE NULL END,
          protected_by = CASE WHEN ${req.body.protected} THEN coalesce(protected_by, ${auth.userId}) ELSE NULL END
        WHERE id = ${backup.id} RETURNING protected_at`;
      await audit(tx, req, { organizationId: req.params.orgId, action: req.body.protected ? "minecraft.backup.protect" : "minecraft.backup.release", targetType: "minecraft_backup", targetId: backup.id, outcome: "success", metadata: { serverId: r.id } });
      return updated!.protected_at;
    });
    return { protectedAt: iso(result) };
  });

  // ── Metrics ─────────────────────────────────────────────────────────────────

  app.get("/organizations/:orgId/minecraft/servers/:serverId/metrics", {
    schema: { tags: ["Minecraft"], summary: "Players, CPU, memory, tick and persistent data usage metrics (kept 24 h)", params: SrvParams,
      querystring: z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) }),
      response: { 200: z.object({ points: z.array(z.object({ at: z.string(), tickAt: z.string().nullable(), players: z.number().nullable(), cpuPercent: z.number().nullable(), memoryUsedBytes: z.number().nullable(), networkRxBytesPerSecond: z.number().nullable(), networkTxBytesPerSecond: z.number().nullable(), tps1m: z.number().nullable(), tps5m: z.number().nullable(), tps15m: z.number().nullable(), msptMean: z.number().nullable(), msptMin: z.number().nullable(), msptMedian: z.number().nullable(), msptP95: z.number().nullable(), msptMax: z.number().nullable() })), dataUsage: z.object({ byteLimit: z.number(), inodeLimit: z.number(), points: z.array(z.object({ at: z.string(), usedBytes: z.number(), inodeCount: z.number() })) }) }) } },
  }, async (req) => {
    const auth = requireAuth(req);
    await requireServerAccess(auth, req.params.orgId, req.params.serverId, "service.metrics.view");
    const r = await load(req.params.orgId, req.params.serverId);
    const rows = await sql<{ sampled_at: Date; tick_sampled_at: Date | null; players_online: number | null; cpu_percent: number | null; memory_used_bytes: string | null; network_rx_bytes_per_second: number | null; network_tx_bytes_per_second: number | null; tps_1m: number | null; tps_5m: number | null; tps_15m: number | null; mspt_mean: number | null; mspt_min: number | null; mspt_median: number | null; mspt_p95: number | null; mspt_max: number | null }[]>`
      SELECT sampled_at, tick_sampled_at, players_online, cpu_percent, memory_used_bytes, network_rx_bytes_per_second, network_tx_bytes_per_second, tps_1m, tps_5m, tps_15m, mspt_mean, mspt_min, mspt_median, mspt_p95, mspt_max FROM minecraft_metrics
      WHERE server_id = ${r.id} AND sampled_at > now() - ${req.query.minutes + " minutes"}::interval ORDER BY sampled_at`;
    const dataUsageRows = await sql<{ sampled_at: Date; used_bytes: string; inode_count: string }[]>`
      SELECT sampled_at, used_bytes, inode_count FROM minecraft_data_usage_samples
      WHERE server_id = ${r.id} AND sampled_at > now() - ${req.query.minutes + " minutes"}::interval ORDER BY sampled_at`;
    return {
      points: rows.map((x) => ({ at: isoReq(x.sampled_at), tickAt: x.tick_sampled_at ? isoReq(x.tick_sampled_at) : null, players: x.players_online, cpuPercent: x.cpu_percent, memoryUsedBytes: x.memory_used_bytes == null ? null : Number(x.memory_used_bytes), networkRxBytesPerSecond: x.network_rx_bytes_per_second, networkTxBytesPerSecond: x.network_tx_bytes_per_second, tps1m: x.tps_1m, tps5m: x.tps_5m, tps15m: x.tps_15m, msptMean: x.mspt_mean, msptMin: x.mspt_min, msptMedian: x.mspt_median, msptP95: x.mspt_p95, msptMax: x.mspt_max })),
      dataUsage: { byteLimit: Number(r.disk_bytes), inodeLimit: 10_000_000, points: dataUsageRows.map((x) => ({ at: isoReq(x.sampled_at), usedBytes: Number(x.used_bytes), inodeCount: Number(x.inode_count) })) },
    };
  });

  // ── Platform settings ───────────────────────────────────────────────────────

  const McSettings = z.object({
    // Partial: a Java version without an image is simply not offered.
    javaImages: z.partialRecord(z.enum(["8", "11", "17", "21", "25"]), z.string().regex(/^[\w.\-/:@]+$/, "An image reference such as eclipse-temurin:21-jre")),
    portRangeStart: z.number().int().min(1024).max(65535), portRangeEnd: z.number().int().min(1024).max(65535),
  }).refine((s) => s.portRangeEnd >= s.portRangeStart, "The range end must be after the start.");

  app.get("/settings/minecraft", { schema: { tags: ["Settings"], summary: "Minecraft runtime settings (platform)", response: { 200: McSettings } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can view this.");
    return (await settings()) as never;
  });

  app.put("/settings/minecraft", { schema: { tags: ["Settings"], summary: "Set Java images and the game port range", body: McSettings, response: { 200: McSettings } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can change this.");
    await sql`INSERT INTO platform_settings (key, value) VALUES ('minecraft', ${sql.json(req.body as never)})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await audit(sql, req, { action: "settings.minecraft.update", targetType: "platform", outcome: "success", metadata: req.body });
    return req.body;
  });
};
