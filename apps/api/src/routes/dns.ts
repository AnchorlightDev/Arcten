import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { buildSrv, Cloudflare, getCloudflareConfig, saveCloudflareConfig, zoneForDomain } from "../cloudflare.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id } from "../schemas.js";

const OrgParams = z.object({ orgId: Id });

export const dnsRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;

  async function client(): Promise<Cloudflare> {
    const cfg = await getCloudflareConfig(sql, mk);
    if (!cfg) throw new ApiError(400, "cloudflare_off", "Cloudflare isn't configured. Add an API token in Settings → Integrations.");
    return new Cloudflare(cfg.apiToken);
  }

  async function pointHost(cf: Cloudflare, hostname: string, type: "A" | "AAAA", content: string) {
    const zones = await cf.zones();
    const zoneName = zoneForDomain(hostname, zones.map((z) => z.name));
    if (!zoneName) throw new ApiError(400, "no_zone", `No Cloudflare zone owns ${hostname}. Add the domain to Cloudflare first.`);
    const zone = zones.find((z) => z.name === zoneName)!;
    return cf.upsert(zone.id, { type, name: hostname, content });
  }

  // ── Platform configuration ────────────────────────────────────────────────────
  app.get(
    "/settings/cloudflare",
    { schema: { tags: ["DNS"], summary: "Cloudflare configuration status", response: { 200: z.object({ configured: z.boolean() }), 403: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      return { configured: !!(await getCloudflareConfig(sql, mk)) };
    },
  );

  app.put(
    "/settings/cloudflare",
    {
      schema: {
        tags: ["DNS"], summary: "Save a Cloudflare API token (verified before saving)",
        body: z.object({ apiToken: z.string().min(10).max(200) }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 502: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const ok = await new Cloudflare(req.body.apiToken).verify();
      if (!ok) throw new ApiError(400, "bad_token", "Cloudflare rejected that token. It needs Zone:Read and DNS:Edit on your zones.");
      await saveCloudflareConfig(sql, mk, { apiToken: req.body.apiToken });
      await audit(sql, req, { action: "cloudflare.configure", targetType: "platform", outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Org use ────────────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/dns/zones",
    { schema: { tags: ["DNS"], summary: "Cloudflare zones available for DNS", params: OrgParams, response: { 200: z.object({ configured: z.boolean(), zones: z.array(z.string()) }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      const cfg = await getCloudflareConfig(sql, mk);
      if (!cfg) return { configured: false, zones: [] };
      const zones = await new Cloudflare(cfg.apiToken).zones();
      return { configured: true, zones: zones.map((z) => z.name) };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/dns",
    { schema: { tags: ["DNS"], summary: "Point a service's domains at its node via Cloudflare (A records)", params: z.object({ orgId: Id, serviceId: Id }), response: { 200: z.object({ results: z.array(z.object({ hostname: z.string(), outcome: z.enum(["created", "updated", "unchanged"]) })) }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
      const [svc] = await sql<{ id: string; node_ip: string | null; domains: string[] | null }[]>`
        SELECT s.id, host(n.public_ip) AS node_ip, (SELECT array_agg(hostname) FROM domains WHERE service_id = s.id) AS domains
        FROM services s LEFT JOIN nodes n ON n.id = s.node_id
        WHERE s.id = ${req.params.serviceId} AND s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL`;
      if (!svc) throw notFound("Service");
      const ingressIp = process.env.ARCTEN_SHARED_INGRESS_IP?.trim();
      const targetIp = ingressIp || svc.node_ip;
      if (!targetIp) throw new ApiError(409, "no_node_ip", "Configure the shared ingress IP or set a public IP on this service's node.");
      const domains = svc.domains ?? [];
      if (!domains.length) throw new ApiError(400, "no_domains", "Add a domain to the service first.");
      const cf = await client();
      const results: { hostname: string; outcome: "created" | "updated" | "unchanged" }[] = [];
      for (const h of domains) results.push({ hostname: h, outcome: await pointHost(cf, h, "A", targetIp) });
      await audit(sql, req, { organizationId: req.params.orgId, action: "dns.service.point", targetType: "service", targetId: svc.id, outcome: "success", metadata: { domains, ip: targetIp, sharedIngress: !!ingressIp } });
      return { results };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/dns",
    { schema: { tags: ["DNS"], summary: "Create an A record and, for Java servers, an SRV record via Cloudflare", params: z.object({ orgId: Id, serverId: Id }), body: z.object({ domain: z.string().trim().toLowerCase().regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "A hostname like mc.example.com") }), response: { 200: z.object({ host: z.enum(["created", "updated", "unchanged"]), srv: z.enum(["created", "updated", "unchanged"]).nullable() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "service.deploy");
      const [srv] = await sql<{ id: string; edition: string; port: number | null; node_ip: string | null }[]>`
        SELECT m.id, m.edition, m.port, host(n.public_ip) AS node_ip FROM minecraft_servers m LEFT JOIN nodes n ON n.id = m.node_id
        WHERE m.id = ${req.params.serverId} AND m.organization_id = ${req.params.orgId} AND m.deleted_at IS NULL`;
      if (!srv) throw notFound("Server");
      if (!srv.node_ip || !srv.port) throw new ApiError(409, "not_reachable", "This server has no public IP and port to point at (network backends are private).");
      const domain = req.body.domain;
      const cf = await client();
      const zones = await cf.zones();
      const zoneName = zoneForDomain(domain, zones.map((z) => z.name));
      if (!zoneName) throw new ApiError(400, "no_zone", `No Cloudflare zone owns ${domain}.`);
      const zoneId = zones.find((z) => z.name === zoneName)!.id;
      const hostOutcome = await cf.upsert(zoneId, { type: "A", name: domain, content: srv.node_ip });
      const srvOutcome = srv.edition === "java" ? await cf.upsert(zoneId, buildSrv(domain, domain, srv.port)) : null;
      await audit(sql, req, { organizationId: req.params.orgId, action: "dns.minecraft.point", targetType: "minecraft_server", targetId: srv.id, outcome: "success", metadata: { domain, ip: srv.node_ip, port: srv.port } });
      return { host: hostOutcome, srv: srvOutcome };
    },
  );
};
