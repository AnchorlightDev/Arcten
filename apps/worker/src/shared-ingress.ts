import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import type postgres from "postgres";

type Sql = postgres.Sql;
type Domain = { id: string; hostname: string; https: boolean; redirectTo: string | null; cloudflareProxied: boolean };
type ServiceRoute = { id: string; node_ip: string | null; domains: Domain[] | null; health_path: string };
type RangeSnapshot = { values: string[]; fetchedAt: number };

let cloudflareRanges: RangeSnapshot | null = null;
let nextCloudflareFetchAt = 0;
let cloudflareFetch: Promise<RangeSnapshot | null> | null = null;

function validCidr(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const [address, rawPrefix, ...extra] = value.split("/");
  if (!address || extra.length || isIP(address) === 0) return false;
  const prefix = Number(rawPrefix);
  const max = isIP(address) === 4 ? 32 : 128;
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= max;
}

async function getCloudflareRanges(now: number): Promise<RangeSnapshot | null> {
  if (cloudflareRanges && now - cloudflareRanges.fetchedAt < 6 * 60 * 60_000) return cloudflareRanges;
  if (cloudflareFetch) return cloudflareFetch;
  if (now < nextCloudflareFetchAt) return cloudflareRanges && now - cloudflareRanges.fetchedAt < 24 * 60 * 60_000 ? cloudflareRanges : null;
  nextCloudflareFetchAt = now + 60_000;
  cloudflareFetch = (async () => {
    try {
      const response = await fetch("https://api.cloudflare.com/client/v4/ips", { redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`Cloudflare IP list returned HTTP ${response.status}.`);
      const body = await response.json() as { success?: boolean; result?: { ipv4_cidrs?: unknown; ipv6_cidrs?: unknown } };
      const v4 = body.result?.ipv4_cidrs;
      const v6 = body.result?.ipv6_cidrs;
      if (body.success !== true || !Array.isArray(v4) || !Array.isArray(v6) || !v4.length || !v6.length
        || v4.length > 128 || v6.length > 128 || !v4.every((cidr) => validCidr(cidr) && isIP(cidr.split("/")[0]!) === 4)
        || !v6.every((cidr) => validCidr(cidr) && isIP(cidr.split("/")[0]!) === 6)) {
        throw new Error("Cloudflare returned an invalid IPv4/IPv6 CIDR list.");
      }
      const values = [...new Set([...v4, ...v6] as string[])].sort();
      cloudflareRanges = { values, fetchedAt: now };
      nextCloudflareFetchAt = now + 6 * 60 * 60_000;
      return cloudflareRanges;
    } catch {
      return cloudflareRanges && now - cloudflareRanges.fetchedAt < 24 * 60 * 60_000 ? cloudflareRanges : null;
    } finally {
      cloudflareFetch = null;
    }
  })();
  return cloudflareFetch;
}

function hostRule(host: string) { return `Host(\`${host}\`)`; }
function routeName(serviceId: string, host: string) { return `svc-${serviceId.replaceAll("-", "")}-${host.replace(/[^a-z0-9]/g, "-")}`; }
function serverUrl(ip: string, port: number) {
  const host = ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip;
  return `http://${host}:${port}`;
}

/** Keeps the control-plane Traefik config in sync with the authoritative service placements. */
export function sharedIngressReconciler(sql: Sql, publish: (nodeId: string) => Promise<void>, log: (msg: string, extra?: Record<string, unknown>) => void) {
  const directory = process.env.ARCTEN_INGRESS_CONFIG_DIR;
  const panelHost = process.env.ARCTEN_PUBLIC_URL ? new URL(process.env.ARCTEN_PUBLIC_URL).hostname : null;
  return async function tick() {
    const [edge] = await sql<{ value: { httpPort: number; rateLimitAverage?: number; rateLimitBurst?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const rows = await sql<ServiceRoute[]>`
      SELECT s.id, host(n.public_ip) AS node_ip, s.health_path,
             (SELECT json_agg(json_build_object('id', d.id, 'hostname', d.hostname, 'https', d.https, 'redirectTo', d.redirect_to, 'cloudflareProxied', d.cloudflare_proxy_requested) ORDER BY d.created_at)
              FROM domains d WHERE d.service_id = s.id) AS domains
      FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.deleted_at IS NULL AND s.internal_only = false AND s.desired_state = 'running' AND n.removed_at IS NULL ORDER BY s.id`;
    const httpRouters: Record<string, unknown> = {};
    const httpsRouters: Record<string, unknown> = {};
    const middlewares: Record<string, unknown> = {};
    const services: Record<string, unknown> = {};
    const activeProxyDomainIds: string[] = [];
    const configuredRateAverage = edge?.value.rateLimitAverage;
    const configuredRateBurst = edge?.value.rateLimitBurst;
    const rateLimitAverage = Number.isSafeInteger(configuredRateAverage) && configuredRateAverage! >= 0 && configuredRateAverage! <= 100_000 ? configuredRateAverage! : 1000;
    const rateLimitBurst = Number.isSafeInteger(configuredRateBurst) && configuredRateBurst! >= 1 && configuredRateBurst! <= 100_000 ? configuredRateBurst! : 2000;
    const proxiedDomains = rows.flatMap((row) => (row.domains ?? []).filter((domain) => domain.cloudflareProxied));
    let rangeSnapshot = await getCloudflareRanges(Date.now());
    if (!rangeSnapshot) {
      const [persisted] = await sql<{ value: { ranges?: unknown; fetchedAt?: unknown } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
      const cachedRanges = persisted?.value.ranges;
      const fetchedAt = persisted?.value.fetchedAt;
      const now = Date.now();
      if (Array.isArray(cachedRanges) && cachedRanges.length > 0 && cachedRanges.length <= 256
        && cachedRanges.every((range) => validCidr(range)) && typeof fetchedAt === "number"
        && fetchedAt <= now && now - fetchedAt < 24 * 60 * 60_000) {
        rangeSnapshot = { values: cachedRanges as string[], fetchedAt };
        cloudflareRanges = rangeSnapshot;
      }
    }
    const sourceRanges = rangeSnapshot?.values ?? [];
    const rangeHash = rangeSnapshot ? createHash("sha256").update(sourceRanges.join("\n")).digest("hex") : "unavailable";
    if (proxiedDomains.length && !rangeSnapshot) {
      await sql`UPDATE domains SET origin_firewall_active = false WHERE cloudflare_proxy_requested = true AND origin_firewall_active = true`;
    }
    if (rangeSnapshot?.values.length) {
      const [stored] = await sql<{ value: { hash?: string; ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
      if (stored?.value.hash !== rangeHash || stored?.value.fetchedAt !== rangeSnapshot.fetchedAt) {
        const value = { hash: rangeHash, ranges: sourceRanges, fetchedAt: rangeSnapshot.fetchedAt };
        await sql`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_source_ranges', ${sql.json(value as never)})
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
        if (stored?.value.hash !== rangeHash) {
          await sql`UPDATE domains SET node_origin_firewall_active = false WHERE cloudflare_proxy_requested = true AND node_origin_firewall_active = true`;
        }
      }
    }
    const [edgeSetting] = await sql<{ value: { image: string; httpPort: number; httpsPort: number; acmeEmail: string | null; acmeStaging: boolean } }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const pending = await sql<{ service_id: string; node_id: string; health_path: string; domains: { id: string; hostname: string; https: boolean; redirectTo: string | null; cloudflareProxied: boolean }[] }[]>`
      SELECT s.id AS service_id, s.node_id, s.health_path,
             (SELECT json_agg(json_build_object('id', d.id, 'hostname', d.hostname, 'https', d.https, 'redirectTo', d.redirect_to, 'cloudflareProxied', d.cloudflare_proxy_requested, 'tunnel', d.exposure = 'tunnel') ORDER BY d.created_at)
              FROM domains d WHERE d.service_id = s.id) AS domains
      FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.deleted_at IS NULL AND s.internal_only = false AND s.desired_state = 'running' AND s.current_revision_id IS NOT NULL
        AND n.removed_at IS NULL AND n.connection_state = 'connected'
        AND EXISTS (SELECT 1 FROM domains d WHERE d.service_id = s.id AND
          ((d.cloudflare_proxy_requested AND coalesce(d.node_origin_firewall_hash, '') <> ${rangeHash}) OR
           (NOT d.cloudflare_proxy_requested AND d.node_origin_firewall_hash IS NOT NULL)))
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.node_id = s.node_id AND o.kind IN ('service.routes','service.deploy')
          AND o.status IN ('queued','dispatched') AND o.params->>'serviceId' = s.id::text)
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.node_id = s.node_id AND o.kind = 'service.routes'
          AND o.status IN ('failed','timed_out') AND o.params->>'serviceId' = s.id::text AND o.created_at > now() - interval '1 minute')
      ORDER BY s.id LIMIT 100`;
    for (const service of edgeSetting ? pending : []) {
      const opId = randomUUID();
      const domains = service.domains.map((domain) => ({ ...domain, cloudflareSourceRanges: domain.cloudflareProxied ? sourceRanges : [] }));
      const edge = { ...edgeSetting!.value, trustedIngressIp: process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() || null };
      await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
                VALUES (${opId}, ${service.node_id}, 'service.routes', ${sql.json({ serviceId: service.service_id, healthPath: service.health_path, domains, edge } as never)}, now() + interval '60 seconds')`;
      await publish(service.node_id);
    }
    if (!directory) return { routes: 0, changed: 0, skipped: 1 };
    const certEmail = process.env.ARCTEN_INGRESS_ACME_EMAIL;
    let routed = 0;

    if (panelHost) {
      const panelMiddlewares: string[] = [];
      if (rateLimitAverage > 0) {
        middlewares["arcten-panel-rate-limit"] = { rateLimit: { average: rateLimitAverage, period: "1s", burst: rateLimitBurst, sourceCriterion: { requestHost: true } } };
        panelMiddlewares.push("arcten-panel-rate-limit");
      }
      httpRouters["arcten-panel-http"] = { rule: hostRule(panelHost), entryPoints: ["web"], middlewares: certEmail ? [...panelMiddlewares, "arcten-panel-https"] : panelMiddlewares, service: "arcten-panel" };
      if (certEmail) {
        middlewares["arcten-panel-https"] = { redirectScheme: { scheme: "https", permanent: true } };
        httpsRouters["arcten-panel"] = { rule: hostRule(panelHost), entryPoints: ["websecure"], middlewares: panelMiddlewares, service: "arcten-panel", tls: { certResolver: "le" } };
      }
      services["arcten-panel"] = { loadBalancer: { servers: [{ url: "http://web:3000" }] } };
    }

    for (const s of rows) {
      if (!s.node_ip || !s.domains?.length) continue;
      const id = `svc-${s.id.replaceAll("-", "")}`;
      services[id] = { loadBalancer: {
        servers: [{ url: serverUrl(s.node_ip, edge?.value.httpPort ?? 80) }],
        passHostHeader: true,
        healthCheck: { path: s.health_path || "/", hostname: s.domains[0]!.hostname, interval: "10s", timeout: "3s" },
      } };
      for (const d of s.domains) {
        const key = routeName(s.id, d.hostname);
        const middlewaresForHost: string[] = [];
        if (d.cloudflareProxied) {
          const allowCloudflare = `${key}-cloudflare`;
          middlewares[allowCloudflare] = { ipAllowList: { sourceRange: sourceRanges.length ? sourceRanges : ["0.0.0.0/32"] } };
          middlewaresForHost.push(allowCloudflare);
          if (rangeSnapshot) activeProxyDomainIds.push(d.id);
        }
        if (rateLimitAverage > 0) {
          const rateLimit = `${key}-rate-limit`;
          middlewares[rateLimit] = { rateLimit: { average: rateLimitAverage, period: "1s", burst: rateLimitBurst, sourceCriterion: { requestHost: true } } };
          middlewaresForHost.push(rateLimit);
        }
        if (d.redirectTo) {
          const redirect = `${key}-redirect`;
          middlewares[redirect] = { redirectRegex: { regex: `^https?://${d.hostname.replace(/\./g, "\\.")}/(.*)`, replacement: `${certEmail && d.https ? "https" : "http"}://${d.redirectTo}/${1}`, permanent: true } };
          middlewaresForHost.push(redirect);
        }
        if (certEmail && d.https) {
          const forceHttps = `${key}-https`;
          middlewares[forceHttps] = { redirectScheme: { scheme: "https", permanent: true } };
          httpRouters[`${key}-http`] = { rule: hostRule(d.hostname), entryPoints: ["web"], middlewares: [...middlewaresForHost, forceHttps], service: id };
          httpsRouters[key] = { rule: hostRule(d.hostname), entryPoints: ["websecure"], middlewares: middlewaresForHost, service: id, tls: { certResolver: "le" } };
        } else {
          httpRouters[key] = { rule: hostRule(d.hostname), entryPoints: ["web"], middlewares: middlewaresForHost, service: id };
        }
        routed++;
      }
    }

    const config = JSON.stringify({ http: { routers: { ...httpRouters, ...httpsRouters }, ...(Object.keys(middlewares).length ? { middlewares } : {}), services } }, null, 2) + "\n";
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "arcten-routes.json");
    let changed = true;
    try { changed = readFileSync(file, "utf8") !== config; } catch { /* initial write */ }
    if (changed) {
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, config, { mode: 0o640 });
      renameSync(temp, file);
      log("shared ingress routes updated", { routes: routed, cloudflareProtectedDomains: proxiedDomains.length });
    }
    await sql`UPDATE domains SET origin_firewall_active = false WHERE origin_firewall_active = true`;
    for (const domainId of activeProxyDomainIds) {
      await sql`UPDATE domains SET origin_firewall_active = true WHERE id = ${domainId} AND cloudflare_proxy_requested = true AND origin_firewall_active = false`;
    }
    return { routes: routed, changed: changed ? 1 : 0 };
  };
}
