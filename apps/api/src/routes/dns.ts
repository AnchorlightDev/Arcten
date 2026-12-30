import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasAccess, type Scope } from "../access.js";
import { buildSrv, Cloudflare, getCloudflareConfig, saveCloudflareConfig, zoneForDomain } from "../cloudflare.js";
import { getTunnels, saveTunnels } from "../cloudflare-tunnel.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { Id } from "../schemas.js";
import { newId } from "../security.js";

const OrgParams = z.object({ orgId: Id });

export const dnsRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;

  async function client(): Promise<Cloudflare> {
    const cfg = await getCloudflareConfig(sql, mk);
    if (!cfg) throw new ApiError(400, "cloudflare_off", "Cloudflare isn't configured. Add an API token in Settings → Integrations.");
    return new Cloudflare(cfg.apiToken);
  }

  async function requireResourcePermission(auth: AuthContext, orgId: string, target: Scope, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin")
      && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
      tokenOrganizationId: auth.tokenOrganizationId, orgId, target, permission })) return;
    throw new ApiError(403, "forbidden", `You don't have ${permission} access to this resource.`);
  }

  async function pointHost(cf: Cloudflare, hostname: string, type: "A" | "AAAA", content: string, proxied = false) {
    const zones = await cf.zones();
    const zoneName = zoneForDomain(hostname, zones.map((z) => z.name));
    if (!zoneName) throw new ApiError(400, "no_zone", `No Cloudflare zone owns ${hostname}. Add the domain to Cloudflare first.`);
    const zone = zones.find((z) => z.name === zoneName)!;
    return cf.upsert(zone.id, { type, name: hostname, content, proxied });
  }

  async function applyServiceNodeRoutes(serviceId: string, userId: string | null) {
    const [service] = await sql<{ node_id: string | null; health_path: string; node_connected: boolean | null }[]>`
      SELECT s.node_id, s.health_path, (n.connection_state = 'connected') AS node_connected FROM services s LEFT JOIN nodes n ON n.id = s.node_id WHERE s.id = ${serviceId} AND s.deleted_at IS NULL`;
    if (!service?.node_id || !service.node_connected) throw new ApiError(409, "service_node_offline", "Place this service on a connected node before changing its Cloudflare proxy state.");
    const domains = await sql<{ id: string; hostname: string; https: boolean; redirect_to: string | null; cloudflare_proxy_requested: boolean; exposure: string }[]>`
      SELECT id, hostname, https, redirect_to, cloudflare_proxy_requested, exposure FROM domains WHERE service_id = ${serviceId} ORDER BY created_at`;
    const [stored] = await sql<{ value: { ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
    const freshRanges = stored?.value.ranges && stored.value.fetchedAt != null && stored.value.fetchedAt <= Date.now() && Date.now() - stored.value.fetchedAt < 24 * 60 * 60_000 ? stored.value.ranges : [];
    const [edge] = await sql<{ value: Record<string, unknown> }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const params = {
      serviceId, healthPath: service.health_path,
      domains: domains.map((domain) => ({ id: domain.id, hostname: domain.hostname, https: domain.https, redirectTo: domain.redirect_to, tunnel: domain.exposure === "tunnel",
        cloudflareProxied: domain.cloudflare_proxy_requested, cloudflareSourceRanges: domain.cloudflare_proxy_requested ? freshRanges : [] })),
      edge: { ...(edge?.value ?? {}), trustedIngressIp: process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() || null },
    };
    const operationId = newId();
    await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${operationId}, ${service.node_id}, 'service.routes', ${sql.json(params as never)}, ${userId}, now() + interval '60 seconds')`;
    await app.agent.bus.publish(service.node_id, { type: "dispatch" });
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const [operation] = await sql<{ status: string; error: string | null }[]>`SELECT status, error FROM operations WHERE id = ${operationId}`;
      if (operation?.status === "succeeded") {
        const [nodePending] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM domains WHERE service_id = ${serviceId} AND cloudflare_proxy_requested <> node_origin_firewall_active`;
        let ingressPending = 0;
        if (process.env.ARCTEN_SHARED_INGRESS_IP?.trim()) {
          const [pending] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM domains WHERE service_id = ${serviceId} AND cloudflare_proxy_requested AND NOT origin_firewall_active`;
          ingressPending = pending?.count ?? 0;
        }
        if (nodePending?.count === 0 && ingressPending === 0) return;
      }
      if (operation && ["failed", "timed_out", "cancelled"].includes(operation.status)) throw new ApiError(502, "node_route_failed", operation.error ?? "The node did not apply the Cloudflare origin route.");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new ApiError(504, "node_route_timeout", "The node did not confirm the Cloudflare origin route in time. DNS was not changed; check node connectivity and retry.");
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
      const ok = await new Cloudflare(req.body.apiToken.trim()).verify();
      if (!ok) throw new ApiError(400, "bad_token", "Cloudflare didn't accept that token as active. Copy the token value itself (shown once after Create Token), not its ID or the Global API Key, and check it hasn't expired or been IP-restricted.");
      await saveCloudflareConfig(sql, mk, { apiToken: req.body.apiToken.trim() });
      await audit(sql, req, { action: "cloudflare.configure", targetType: "platform", outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Cloudflare Tunnel (publish domains without opening ports) ────────────────
  const TunnelOut = z.object({ accountId: z.string(), tunnelId: z.string(), tunnelName: z.string(), origin: z.string() });
  app.get(
    "/settings/cloudflare/tunnel",
    { schema: { tags: ["DNS"], summary: "Cloudflare Tunnels used to publish domains (tunnel = the default)", response: { 200: z.object({ cloudflareConfigured: z.boolean(), tunnel: TunnelOut.nullable(), tunnels: z.array(TunnelOut.extend({ isDefault: z.boolean(), domains: z.number() })) }), 403: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const list = await getTunnels(sql);
      const counts = await sql<{ tunnel_id: string; n: number }[]>`SELECT tunnel_id, count(*)::int AS n FROM domains WHERE exposure = 'tunnel' GROUP BY tunnel_id`;
      return {
        cloudflareConfigured: !!(await getCloudflareConfig(sql, mk)),
        tunnel: list.items.find((t) => t.tunnelId === list.defaultId) ?? null,
        tunnels: list.items.map((t) => ({ ...t, isDefault: t.tunnelId === list.defaultId, domains: counts.find((c) => c.tunnel_id === t.tunnelId)?.n ?? 0 })),
      };
    },
  );
  app.get(
    "/settings/cloudflare/tunnels",
    { schema: { tags: ["DNS"], summary: "Accounts and tunnels the Cloudflare token can see", response: { 200: z.object({ accounts: z.array(z.object({ id: z.string(), name: z.string(), tunnels: z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), remoteConfig: z.boolean() })) })) }), 400: ErrorBody, 403: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const cf = await client();
      const accounts = await cf.accounts();
      return { accounts: await Promise.all(accounts.map(async (a) => ({ id: a.id, name: a.name,
        tunnels: (await cf.tunnels(a.id).catch(() => [])).map((t) => ({ id: t.id, name: t.name, status: t.status, remoteConfig: !!t.remote_config })) }))) };
    },
  );
  app.post(
    "/settings/cloudflare/tunnels",
    {
      schema: {
        tags: ["DNS"], summary: "Create a new remotely managed Cloudflare Tunnel and return its connector install command (shown once)",
        body: z.object({ accountId: z.string().min(1).max(64), name: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, "Letters, digits, spaces, dots, dashes and underscores") }),
        response: { 201: z.object({ id: z.string(), name: z.string(), installCommand: z.string() }), 400: ErrorBody, 403: ErrorBody, 502: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const cf = await client();
      const created = await cf.createTunnel(req.body.accountId, req.body.name);
      const token = await cf.tunnelToken(req.body.accountId, created.id);
      await audit(sql, req, { action: "cloudflare.tunnel.create", targetType: "platform", outcome: "success", metadata: { tunnel: created.name, id: created.id } });
      // The token is never stored: it's only needed once, to install the connector.
      return reply.code(201).send({ id: created.id, name: created.name, installCommand: `sudo cloudflared service install ${token}` });
    },
  );

  app.put(
    "/settings/cloudflare/tunnel",
    {
      schema: {
        tags: ["DNS"], summary: "Add (or update) a tunnel and the origin its cloudflared uses to reach Arcten's ingress",
        body: z.object({
          accountId: z.string().min(1).max(64), tunnelId: z.string().uuid(), origin: z.string().regex(/^https?:\/\/[A-Za-z0-9.\-\[\]:]+$/, "Use http://host:port, e.g. http://localhost:80"),
          makeDefault: z.boolean().optional(),
        }),
        response: { 200: TunnelOut, 400: ErrorBody, 403: ErrorBody, 409: ErrorBody, 502: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const list = await getTunnels(sql);
      const existing = list.items.find((t) => t.tunnelId === req.body.tunnelId);
      const [inUse] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM domains WHERE exposure = 'tunnel' AND tunnel_id = ${req.body.tunnelId}`;
      if (existing && inUse && inUse.n > 0 && existing.origin !== req.body.origin.replace(/\/+$/, "")) {
        throw new ApiError(409, "tunnel_in_use", "Domains are published through this tunnel with its current origin. Remove them first, then change the origin.");
      }
      const cf = await client();
      const tunnel = (await cf.tunnels(req.body.accountId)).find((t) => t.id === req.body.tunnelId);
      if (!tunnel) throw new ApiError(400, "tunnel_not_found", "That tunnel wasn't found in the chosen account.");
      if (!tunnel.remote_config) throw new ApiError(400, "tunnel_local_config", "That tunnel is configured by a local config.yml. Arcten needs a remotely managed tunnel (created in the Cloudflare dashboard and installed with a token).");
      const settings = { accountId: req.body.accountId, tunnelId: tunnel.id, tunnelName: tunnel.name, origin: req.body.origin.replace(/\/+$/, "") };
      await saveTunnels(sql, {
        items: [...list.items.filter((t) => t.tunnelId !== tunnel.id), settings],
        defaultId: req.body.makeDefault || !list.defaultId ? tunnel.id : list.defaultId,
      });
      await audit(sql, req, { action: "cloudflare.tunnel.configure", targetType: "platform", outcome: "success", metadata: { tunnel: tunnel.name, origin: settings.origin } });
      return settings;
    },
  );
  app.delete(
    "/settings/cloudflare/tunnel",
    { schema: { tags: ["DNS"], summary: "Stop using a Cloudflare Tunnel (the default one, or ?tunnelId=)", querystring: z.object({ tunnelId: z.string().uuid().optional() }), response: { 204: z.null(), 403: ErrorBody, 409: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const list = await getTunnels(sql);
      const id = req.query.tunnelId ?? list.defaultId;
      const [inUse] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM domains WHERE exposure = 'tunnel' AND tunnel_id = ${id}`;
      if (inUse && inUse.n > 0) throw new ApiError(409, "tunnel_in_use", "Remove the domains published through that tunnel first.");
      await saveTunnels(sql, { items: list.items.filter((t) => t.tunnelId !== id), defaultId: list.defaultId === id ? null : list.defaultId });
      await audit(sql, req, { action: "cloudflare.tunnel.remove", targetType: "platform", outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Org use ────────────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/dns/tunnel",
    { schema: { tags: ["DNS"], summary: "Whether domains can be published through a Cloudflare Tunnel", params: OrgParams, response: { 200: z.object({ available: z.boolean(), tunnelName: z.string().nullable(), tunnels: z.array(z.object({ id: z.string(), name: z.string(), isDefault: z.boolean() })) }), 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
      const list = (await getCloudflareConfig(sql, mk)) ? await getTunnels(sql) : { items: [], defaultId: null };
      const def = list.items.find((t) => t.tunnelId === list.defaultId) ?? null;
      return { available: list.items.length > 0, tunnelName: def?.tunnelName ?? null,
        tunnels: list.items.map((t) => ({ id: t.tunnelId, name: t.tunnelName, isDefault: t.tunnelId === list.defaultId })) };
    },
  );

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
    { schema: { tags: ["DNS"], summary: "Point a service's domains at its node via Cloudflare (A records)", params: z.object({ orgId: Id, serviceId: Id }), body: z.object({ proxied: z.boolean().default(false) }).default({ proxied: false }), response: { 200: z.object({ proxied: z.boolean(), results: z.array(z.object({ hostname: z.string(), outcome: z.enum(["created", "updated", "unchanged"]) })) }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody, 503: ErrorBody, 504: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const [svc] = await sql<{ id: string; node_ip: string | null; node_connected: boolean | null; domains: { id: string; hostname: string }[] | null; has_tunnel: boolean }[]>`
        SELECT s.id, host(n.public_ip) AS node_ip, (n.connection_state = 'connected') AS node_connected,
          (SELECT json_agg(json_build_object('id', id, 'hostname', hostname) ORDER BY created_at) FROM domains WHERE service_id = s.id AND exposure = 'direct') AS domains,
          EXISTS (SELECT 1 FROM domains WHERE service_id = s.id AND exposure = 'tunnel') AS has_tunnel
        FROM services s LEFT JOIN nodes n ON n.id = s.node_id
        WHERE s.id = ${req.params.serviceId} AND s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL`;
      if (!svc) throw notFound("Service");
      await requireResourcePermission(auth, req.params.orgId, { type: "service", id: svc.id }, "domains.manage");
      const ingressIp = process.env.ARCTEN_SHARED_INGRESS_IP?.trim();
      const ingressSourceIp = process.env.ARCTEN_INGRESS_SOURCE_IP?.trim();
      if (req.body.proxied && ingressIp && !ingressSourceIp) throw new ApiError(409, "ingress_source_ip_required", "Set ARCTEN_INGRESS_SOURCE_IP to the shared ingress address seen by node proxies before enabling Cloudflare proxying.");
      const targetIp = ingressIp || svc.node_ip;
      if (!targetIp) throw new ApiError(409, "no_node_ip", "Configure the shared ingress IP or set a public IP on this service's node.");
      const domains = svc.domains ?? [];
      if (!domains.length) throw new ApiError(400, "no_domains", svc.has_tunnel ? "This service's domains are published through Cloudflare Tunnel, which Cloudflare already proxies. The proxy switch only applies to direct domains." : "Add a domain to the service first.");
      const cf = await client();
      if (req.body.proxied) {
        const [rangeSetting] = await sql<{ value: { ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
        if (!rangeSetting?.value.ranges?.length || rangeSetting.value.fetchedAt == null || rangeSetting.value.fetchedAt > Date.now() || Date.now() - rangeSetting.value.fetchedAt >= 24 * 60 * 60_000) {
          throw new ApiError(503, "cloudflare_ranges_unavailable", "Cloudflare's source ranges have not been refreshed within 24 hours. DNS was not changed; retry after the worker refreshes them.");
        }
      }
      const results: { hostname: string; outcome: "created" | "updated" | "unchanged" }[] = [];
      if (req.body.proxied) {
        // Close the node-origin bypass first; only then expose the hostname through Cloudflare.
        await sql`UPDATE domains SET cloudflare_proxy_requested = true, origin_firewall_active = false, node_origin_firewall_active = false WHERE service_id = ${svc.id} AND exposure = 'direct'`;
        await applyServiceNodeRoutes(svc.id, auth.userId);
        for (const domain of domains) {
          const outcome = await pointHost(cf, domain.hostname, "A", targetIp, true);
          results.push({ hostname: domain.hostname, outcome });
        }
      } else {
        // Keep the Cloudflare-only origin policy in place until every DNS record is direct.
        for (const domain of domains) {
          const outcome = await pointHost(cf, domain.hostname, "A", targetIp, false);
          results.push({ hostname: domain.hostname, outcome });
        }
        await sql`UPDATE domains SET cloudflare_proxy_requested = false, origin_firewall_active = false WHERE service_id = ${svc.id} AND exposure = 'direct'`;
        if (svc.node_connected) await applyServiceNodeRoutes(svc.id, auth.userId);
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: req.body.proxied ? "dns.service.proxy" : "dns.service.point", targetType: "service", targetId: svc.id, outcome: "success", metadata: { domains: domains.map((domain) => domain.hostname), ip: targetIp, sharedIngress: !!ingressIp, cloudflareProxy: req.body.proxied, protocols: req.body.proxied ? ["http", "https"] : [] } });
      return { proxied: req.body.proxied, results };
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/dns-protection",
    { schema: { tags: ["DNS"], summary: "Verify Cloudflare proxy and origin allowlists for a service's domains", params: z.object({ orgId: Id, serviceId: Id }), response: { 200: z.object({ configured: z.boolean(), sharedIngressRequired: z.boolean(), cloudflareRangesAvailable: z.boolean(), endpoints: z.array(z.object({ hostname: z.string(), status: z.enum(["protected", "not_protected", "unknown"]), originMatches: z.boolean().nullable(), proxyRequested: z.boolean(), originFirewallActive: z.boolean(), nodeFirewallActive: z.boolean(), protocol: z.literal("http_1_1_and_https") })) }), 403: ErrorBody, 404: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const allowed = await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes,
        tokenOrganizationId: auth.tokenOrganizationId, orgId: req.params.orgId, target: { type: "service", id: req.params.serviceId }, permission: "service.view" });
      if (!allowed) throw new ApiError(403, "forbidden", "You don't have access to this service.");
      const [rangeSetting] = await sql<{ value: { hash?: string; ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
      const cloudflareRangesAvailable = !!rangeSetting?.value.ranges?.length && rangeSetting.value.fetchedAt != null
        && rangeSetting.value.fetchedAt <= Date.now() && Date.now() - rangeSetting.value.fetchedAt < 24 * 60 * 60_000;
      const currentRangeHash = cloudflareRangesAvailable ? rangeSetting!.value.hash : null;
      const [svc] = await sql<{ domains: { hostname: string; cloudflare_proxy_requested: boolean; origin_firewall_active: boolean; node_origin_firewall_active: boolean; node_origin_firewall_hash: string | null }[] | null; node_ip: string | null }[]>`
        SELECT (SELECT json_agg(json_build_object('hostname', hostname, 'cloudflare_proxy_requested', cloudflare_proxy_requested, 'origin_firewall_active', origin_firewall_active, 'node_origin_firewall_active', node_origin_firewall_active, 'node_origin_firewall_hash', node_origin_firewall_hash) ORDER BY hostname) FROM domains WHERE service_id = s.id AND exposure = 'direct') AS domains,
          coalesce(${process.env.ARCTEN_SHARED_INGRESS_IP?.trim() || null}::inet, n.public_ip) AS node_ip
        FROM services s LEFT JOIN nodes n ON n.id = s.node_id WHERE s.id = ${req.params.serviceId} AND s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL`;
      if (!svc) throw notFound("Service");
      const domains = svc.domains ?? [];
      const sharedIngressRequired = !!process.env.ARCTEN_SHARED_INGRESS_IP?.trim();
      const cfg = await getCloudflareConfig(sql, mk);
      const endpoints = domains.map((domain) => ({ ...domain, nodeFirewallActive: domain.node_origin_firewall_active && domain.node_origin_firewall_hash === currentRangeHash }));
      if (!cfg) return { configured: false, sharedIngressRequired, cloudflareRangesAvailable, endpoints: endpoints.map((domain) => ({ hostname: domain.hostname, status: "unknown" as const, originMatches: null, proxyRequested: domain.cloudflare_proxy_requested, originFirewallActive: domain.origin_firewall_active, nodeFirewallActive: domain.nodeFirewallActive, protocol: "http_1_1_and_https" as const })) };
      const cf = new Cloudflare(cfg.apiToken);
      const zones = await cf.zones();
      const verifiedEndpoints = await Promise.all(endpoints.map(async (domain) => {
        const hostname = domain.hostname;
        const zoneName = zoneForDomain(hostname, zones.map((zone) => zone.name));
        if (!zoneName) return { hostname, status: "not_protected" as const, originMatches: null, proxyRequested: domain.cloudflare_proxy_requested, originFirewallActive: domain.origin_firewall_active, nodeFirewallActive: domain.node_origin_firewall_active, protocol: "http_1_1_and_https" as const };
        const zone = zones.find((item) => item.name === zoneName)!;
        const records = await cf.records(zone.id, "A", hostname);
        const record = records.find((item) => item.name.toLowerCase() === hostname.toLowerCase());
        if (!record) return { hostname, status: "not_protected" as const, originMatches: null, proxyRequested: domain.cloudflare_proxy_requested, originFirewallActive: domain.origin_firewall_active, nodeFirewallActive: domain.node_origin_firewall_active, protocol: "http_1_1_and_https" as const };
        const originMatches = !!svc.node_ip && record.content === svc.node_ip;
        const protectedNow = cloudflareRangesAvailable && domain.cloudflare_proxy_requested && record.proxied === true && originMatches && (!sharedIngressRequired || domain.origin_firewall_active) && domain.nodeFirewallActive;
        return { hostname, status: protectedNow ? "protected" as const : "not_protected" as const, originMatches, proxyRequested: domain.cloudflare_proxy_requested, originFirewallActive: domain.origin_firewall_active, nodeFirewallActive: domain.nodeFirewallActive, protocol: "http_1_1_and_https" as const };
      }));
      return { configured: true, sharedIngressRequired, cloudflareRangesAvailable, endpoints: verifiedEndpoints };
    },
  );

  app.post(
    "/organizations/:orgId/minecraft/servers/:serverId/dns",
    { schema: { tags: ["DNS"], summary: "Create an A record and, for Java servers, an SRV record via Cloudflare", params: z.object({ orgId: Id, serverId: Id }), body: z.object({ domain: z.string().trim().toLowerCase().regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "A hostname like mc.example.com") }), response: { 200: z.object({ host: z.enum(["created", "updated", "unchanged"]), srv: z.enum(["created", "updated", "unchanged"]).nullable() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const [srv] = await sql<{ id: string; edition: string; port: number | null; node_ip: string | null }[]>`
        SELECT m.id, m.edition, m.port, host(n.public_ip) AS node_ip FROM minecraft_servers m LEFT JOIN nodes n ON n.id = m.node_id
        WHERE m.id = ${req.params.serverId} AND m.organization_id = ${req.params.orgId} AND m.deleted_at IS NULL`;
      if (!srv) throw notFound("Server");
      await requireResourcePermission(auth, req.params.orgId, { type: "minecraft_server", id: srv.id }, "domains.manage");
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
