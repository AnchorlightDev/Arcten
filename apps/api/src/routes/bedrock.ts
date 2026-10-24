import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { createHash } from "node:crypto";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { audit } from "../audit.js";
import { DEFAULT_BEDROCK, resolveBedrock, type BedrockSettings } from "../bedrock.js";
import type { Sql } from "../db.js";
import { ApiError, demand, ErrorBody, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { place } from "../scheduler.js";
import { Id } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict } from "../port-finder.js";
import { toCapacity } from "./nodes.js";
import { mcHelpers, ServerOut, toOut } from "./minecraft-common.js";

const MiB = 1024 * 1024;
// server.properties keys Arcten owns for Bedrock (the listener is fixed inside the container).
const LOCKED = new Set(["server-port", "server-portv6"]);
const PropKey = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, "Bedrock property keys are lowercase, e.g. max-players");
const BEDROCK_LINKS_API = "https://net-secondary.web.minecraft-services.net/api/v1.0/download/links";
const MAX_BEDROCK_ARCHIVE_BYTES = 512 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set(["www.minecraft.net", "minecraft.net", "minecraft.azureedge.net"]);

async function requireProjectPermission(sql: Sql, auth: AuthContext, orgId: string, projectId: string, permission: string) {
  const subject = await orgSubject(sql, auth, orgId);
  if ((subject.platformRole !== "none" || subject.orgRole === "org_admin")
    && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
  if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
    tokenOrganizationId: auth.tokenOrganizationId, orgId, target: { type: "project", id: projectId }, permission })) return;
  throw new ApiError(403, "forbidden", `You don't have ${permission} access to this project.`);
}

interface BedrockRefresh { version: string; url: string; sha256: string; alreadyCatalogued: boolean }
let latestRefresh: Promise<BedrockRefresh> | undefined;

async function refreshLatestBedrockRelease(versions: BedrockSettings["versions"]) {
  const linksResponse = await fetch(BEDROCK_LINKS_API, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!linksResponse.ok) throw new ApiError(502, "bedrock_catalogue_unavailable", "Minecraft's official Bedrock release catalogue is unavailable. Try again later.");
  const body = await linksResponse.json() as { result?: { links?: { downloadType?: string; downloadUrl?: string }[] } };
  const downloadUrl = body.result?.links?.find((link) => link.downloadType === "serverBedrockLinux")?.downloadUrl;
  if (typeof downloadUrl !== "string") throw new ApiError(502, "bedrock_catalogue_invalid", "Minecraft's official catalogue did not include a Linux Bedrock server download.");

  const source = new URL(downloadUrl);
  const filename = source.pathname.split("/").at(-1) ?? "";
  const match = /^bedrock-server-(\d+(?:\.\d+){2,3})\.zip$/.exec(filename);
  if (source.protocol !== "https:" || source.hostname !== "www.minecraft.net" || source.pathname !== `/bedrockdedicatedserver/bin-linux/${filename}` || !match) {
    throw new ApiError(502, "bedrock_catalogue_invalid", "Minecraft's official catalogue returned an unexpected Linux download URL.");
  }
  const version = match[1]!;
  const known = versions[version];
  if (known?.url === source.href && /^[0-9a-f]{64}$/i.test(known.sha256)) {
    return { version, url: source.href, sha256: known.sha256.toLowerCase(), alreadyCatalogued: true };
  }

  let response = await fetch(source, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
  for (let redirects = 0; response.status >= 300 && response.status < 400 && redirects < 5; redirects++) {
    const location = response.headers.get("location");
    if (!location) break;
    const next = new URL(location, source);
    if (next.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(next.hostname) || !next.pathname.endsWith(`/${filename}`)) {
      throw new ApiError(502, "bedrock_download_redirect_invalid", "Minecraft's Bedrock download redirected to an unexpected host or file.");
    }
    response = await fetch(next, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
  }
  if (!response.ok || !response.body) throw new ApiError(502, "bedrock_download_unavailable", "The official Bedrock server archive could not be downloaded.");
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_BEDROCK_ARCHIVE_BYTES) throw new ApiError(502, "bedrock_archive_too_large", "The official Bedrock archive exceeded Arcten's 512 MiB catalogue limit.");

  const hash = createHash("sha256");
  let totalBytes = 0;
  try {
    for await (const chunk of response.body) {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_BEDROCK_ARCHIVE_BYTES) {
        await response.body.cancel().catch(() => {});
        throw new ApiError(502, "bedrock_archive_too_large", "The official Bedrock archive exceeded Arcten's 512 MiB catalogue limit.");
      }
      hash.update(chunk);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "bedrock_download_incomplete", "The official Bedrock archive download did not complete. Try again later.");
  }
  if (totalBytes === 0) throw new ApiError(502, "bedrock_archive_empty", "Minecraft returned an empty Bedrock server archive.");
  return { version, url: source.href, sha256: hash.digest("hex"), alreadyCatalogued: false };
}
const Properties = z
  .record(PropKey, z.string().max(1000))
  .refine((p) => Object.keys(p).every((k) => !LOCKED.has(k)), "server-port and server-portv6 are managed by Arcten.");

export const bedrockRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const h = mcHelpers(app);

  app.post(
    "/settings/bedrock/refresh",
    { schema: { tags: ["Settings"], summary: "Fetch the latest official Bedrock Linux release and catalogue its checksum", response: { 200: z.object({ version: z.string(), url: z.string().url(), sha256: z.string().regex(/^[0-9a-f]{64}$/), alreadyCatalogued: z.boolean() }), 403: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can refresh the Bedrock catalogue.");
      const [row] = await app.deps.sql<{ value: Record<string, unknown> }[]>`SELECT value FROM platform_settings WHERE key = 'bedrock'`;
      const settings = { ...DEFAULT_BEDROCK, ...(row?.value ?? {}) } as BedrockSettings;

      // Reuse a verified catalogue entry for the current release. Concurrent
      // admin refreshes share one bounded download instead of duplicating it.
      let current: BedrockRefresh;
      try {
        latestRefresh ??= refreshLatestBedrockRelease(settings.versions).finally(() => { latestRefresh = undefined; });
        current = await latestRefresh;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, "bedrock_refresh_failed", "Arcten couldn't refresh the official Bedrock release. Check control-plane internet access and try again.");
      }
      const refreshedAt = Date.now();
      await sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock_catalogue_state', ${sql.json({
        lastAttemptAt: refreshedAt, lastSuccessAt: refreshedAt, latestVersion: current.version, lastError: null,
      } as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      if (current.alreadyCatalogued) return current;
      const versionEntry = { versions: { [current.version]: { url: current.url, sha256: current.sha256 } } };
      await app.deps.sql`INSERT INTO platform_settings (key, value) VALUES ('bedrock', ${app.deps.sql.json(versionEntry as never)})
        ON CONFLICT (key) DO UPDATE SET value = platform_settings.value || jsonb_build_object(
          'versions', coalesce(platform_settings.value->'versions', '{}'::jsonb) || EXCLUDED.value->'versions'
        ), updated_at = now()`;
      await audit(app.deps.sql, req, { action: "settings.bedrock.refresh", targetType: "platform", outcome: "success", metadata: { version: current.version } });
      return current;
    },
  );

  app.get(
    "/organizations/:orgId/minecraft/bedrock/catalogue",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Bedrock versions available to install and automatic catalogue refresh status",
        params: z.object({ orgId: Id }),
        response: { 200: z.object({ versions: z.array(z.string()), image: z.string(), refresh: z.object({ state: z.enum(["current", "refreshing", "unavailable"]), checkedAt: z.string().nullable(), latestVersion: z.string().nullable(), error: z.string().nullable() }) }) },
      },
    },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      const bs = await h.settingsBedrock();
      const [state] = await sql<{ value: { lastAttemptAt?: number; lastSuccessAt?: number; latestVersion?: string; lastError?: string | null } }[]>`
        SELECT value FROM platform_settings WHERE key = 'bedrock_catalogue_state'`;
      const value = state?.value;
      const checkedAtMs = value?.lastAttemptAt ?? value?.lastSuccessAt;
      const current = typeof value?.lastSuccessAt === "number" && Date.now() - value.lastSuccessAt < 6 * 60 * 60_000;
      return { versions: Object.keys(bs.versions).sort().reverse(), image: bs.image,
        refresh: { state: value?.lastError ? "unavailable" as const : current ? "current" as const : "refreshing" as const,
          checkedAt: typeof checkedAtMs === "number" && checkedAtMs > 0 ? new Date(checkedAtMs).toISOString() : null,
          latestVersion: typeof value?.latestVersion === "string" ? value.latestVersion : null,
          error: typeof value?.lastError === "string" ? value.lastError.slice(0, 240) : null } };
    },
  );

  app.post(
    "/organizations/:orgId/projects/:projectId/minecraft/bedrock",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Create a native Bedrock server (UDP; downloads and verifies the Bedrock server, then starts it)",
        params: z.object({ orgId: Id, projectId: Id }),
        body: z.object({
          name: z.string().trim().min(1).max(60),
          version: z.string().trim().min(1).max(32).optional(),
          customDownload: z
            .object({
              url: z.string().url().refine((u) => u.startsWith("https://") || process.env.ARCTEN_ALLOW_HTTP_DOWNLOADS === "1", "Use an https:// URL"),
              sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "64 hex characters"),
            })
            .optional(),
          memoryBytes: z.number().int().min(512 * MiB).max(64 * 1024 * MiB),
          diskBytes: z.number().int().min(256 * MiB).max(2048 * 1024 * MiB).default(10 * 1024 * MiB),
          cpuMillis: z.number().int().min(250).max(32_000),
          port: z.number().int().min(1024).max(65535).optional(),
          nodeId: Id.optional(),
          properties: Properties.default({}),
          acceptEula: z.literal(true, { errorMap: () => ({ message: "You must accept the Minecraft EULA to run a server." }) }),
        }),
        response: { 201: ServerOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const b = req.body;
      const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
      if (!project) throw notFound("Project");
      await requireProjectPermission(sql, auth, req.params.orgId, project.id, "service.deploy");
      const slug = slugify(b.name).slice(0, 40).replace(/-$/, "");
      if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");

      const bs = await h.settingsBedrock();
      const resolved = resolveBedrock({ version: b.version, custom: b.customDownload }, bs);

      const nodes = (await sql`
        SELECT n.*, host(n.public_ip) AS public_ip,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
          (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
        FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
      const placement = place(
        { cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes, ports: b.port ? [{ port: b.port, protocol: "udp" }] : [], preferredRoles: ["minecraft", "general"], nodeIds: b.nodeId ? [b.nodeId] : undefined },
        nodes,
      );
      if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
      const nodeId = placement.chosen.nodeId;

      const id = newId();
      let port = b.port ?? 0;
      const live = await livePortsInUse(sql, (n) => app.agent.bus.publish(n, { type: "dispatch" }), nodeId, auth.userId);
      if (port && live?.udp.has(port)) throw new ApiError(409, "port_in_use", portConflict(port, "udp", new Set(), live, placement.chosen.nodeName)!);
      try {
        await sql.begin(async (tx) => {
          if (!port) {
            const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'udp' FOR UPDATE`).map((p) => p.port));
            port = firstFreePort(bs.portRangeStart, bs.portRangeEnd, "udp", used, live) ?? 0;
            if (!port) throw new ApiError(409, "no_port", `No free UDP port between ${bs.portRangeStart} and ${bs.portRangeEnd} on that node.`);
          }
          await tx`INSERT INTO minecraft_servers (id, project_id, organization_id, name, slug, node_id, edition, software, mc_version, build,
                     jar_url, jar_checksum, java_version, memory_bytes, cpu_millis, disk_bytes, port, jvm_preset, jvm_extra_args, properties, eula_accepted_at, eula_accepted_by, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.name}, ${slug}, ${nodeId}, 'bedrock', 'bedrock', ${resolved.version}, NULL,
                     ${resolved.url}, ${resolved.checksum}, NULL, ${b.memoryBytes}, ${b.cpuMillis}, ${b.diskBytes}, ${port}, 'none', '', ${sql.json(b.properties)}, now(), ${auth.userId}, ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${newId()}, ${nodeId}, 'minecraft_server', ${id}, ${b.cpuMillis}, ${b.memoryBytes}, ${b.diskBytes})`;
          await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id) VALUES (${newId()}, ${nodeId}, ${port}, 'udp', 'minecraft_server', ${id})`;
          await audit(tx, req, { organizationId: req.params.orgId, action: "minecraft.create", targetType: "minecraft_server", targetId: id, outcome: "success", metadata: { name: b.name, edition: "bedrock", version: resolved.version, node: placement.chosen!.nodeName, port, eulaAccepted: true } });
        });
      } catch (err) {
        const e = err as { code?: string; constraint_name?: string };
        if (e.code === "23505") {
          throw e.constraint_name?.startsWith("port_allocations")
            ? new ApiError(409, "port_taken", `UDP port ${port} is already used on that node.`)
            : new ApiError(409, "slug_taken", `A server called "${slug}" already exists in this project.`);
        }
        throw err;
      }
      const r = await h.load(req.params.orgId, id);
      await h.provisionBedrock(r, auth.userId, true);
      return reply.code(201).send(toOut(await h.load(req.params.orgId, id)));
    },
  );
};

