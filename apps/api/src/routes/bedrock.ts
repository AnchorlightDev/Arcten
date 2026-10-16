import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { resolveBedrock } from "../bedrock.js";
import { ApiError, demand, ErrorBody, notFound, orgSubject, requireAuth } from "../http.js";
import { place } from "../scheduler.js";
import { Id } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { toCapacity } from "./nodes.js";
import { mcHelpers, ServerOut, toOut } from "./minecraft-common.js";

const MiB = 1024 * 1024;
// server.properties keys Arcten owns for Bedrock (the listener is fixed inside the container).
const LOCKED = new Set(["server-port", "server-portv6"]);
const PropKey = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, "Bedrock property keys are lowercase, e.g. max-players");
const Properties = z
  .record(PropKey, z.string().max(1000))
  .refine((p) => Object.keys(p).every((k) => !LOCKED.has(k)), "server-port and server-portv6 are managed by Arcten.");

export const bedrockRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;
  const h = mcHelpers(app);

  app.get(
    "/organizations/:orgId/minecraft/bedrock/catalogue",
    {
      schema: {
        tags: ["Minecraft"],
        summary: "Bedrock versions available to install (catalogued by an administrator)",
        params: z.object({ orgId: Id }),
        response: { 200: z.object({ versions: z.array(z.string()), image: z.string() }) },
      },
    },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      const bs = await h.settingsBedrock();
      return { versions: Object.keys(bs.versions).sort().reverse(), image: bs.image };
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
      demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
      const b = req.body;
      const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
      if (!project) throw notFound("Project");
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
      try {
        await sql.begin(async (tx) => {
          if (!port) {
            const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${nodeId} AND protocol = 'udp' FOR UPDATE`).map((p) => p.port));
            for (let p = bs.portRangeStart; p <= bs.portRangeEnd; p++) if (!used.has(p)) { port = p; break; }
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

