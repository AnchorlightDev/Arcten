import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type postgres from "postgres";

type Sql = postgres.Sql;
type Domain = { hostname: string; https: boolean; redirectTo: string | null };
type ServiceRoute = { id: string; node_ip: string | null; domains: Domain[] | null; health_path: string };

function hostRule(host: string) { return `Host(\`${host}\`)`; }
function routeName(serviceId: string, host: string) { return `svc-${serviceId.replaceAll("-", "")}-${host.replace(/[^a-z0-9]/g, "-")}`; }
function serverUrl(ip: string, port: number) {
  const host = ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip;
  return `http://${host}:${port}`;
}

/** Keeps the control-plane Traefik config in sync with the authoritative service placements. */
export function sharedIngressReconciler(sql: Sql, log: (msg: string, extra?: Record<string, unknown>) => void) {
  const directory = process.env.LODESTAR_INGRESS_CONFIG_DIR;
  const panelHost = process.env.LODESTAR_PUBLIC_URL ? new URL(process.env.LODESTAR_PUBLIC_URL).hostname : null;
  return async function tick() {
    if (!directory) return { skipped: 1 };
    const [edge] = await sql<{ value: { httpPort: number } }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const rows = await sql<ServiceRoute[]>`
      SELECT s.id, host(n.public_ip) AS node_ip, s.health_path,
             (SELECT json_agg(json_build_object('hostname', d.hostname, 'https', d.https, 'redirectTo', d.redirect_to) ORDER BY d.created_at)
              FROM domains d WHERE d.service_id = s.id) AS domains
      FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.deleted_at IS NULL AND s.internal_only = false AND s.desired_state = 'running' AND n.removed_at IS NULL ORDER BY s.id`;
    const httpRouters: Record<string, unknown> = {};
    const httpsRouters: Record<string, unknown> = {};
    const middlewares: Record<string, unknown> = {};
    const services: Record<string, unknown> = {};
    const certEmail = process.env.LODESTAR_INGRESS_ACME_EMAIL;
    let routed = 0;

    if (panelHost) {
      httpRouters["lodestar-panel-http"] = { rule: hostRule(panelHost), entryPoints: ["web"], middlewares: certEmail ? ["lodestar-panel-https"] : [], service: "lodestar-panel" };
      if (certEmail) {
        middlewares["lodestar-panel-https"] = { redirectScheme: { scheme: "https", permanent: true } };
        httpsRouters["lodestar-panel"] = { rule: hostRule(panelHost), entryPoints: ["websecure"], service: "lodestar-panel", tls: { certResolver: "le" } };
      }
      services["lodestar-panel"] = { loadBalancer: { servers: [{ url: "http://web:3000" }] } };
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
    const file = path.join(directory, "lodestar-routes.json");
    try { if (readFileSync(file, "utf8") === config) return { routes: routed, changed: 0 }; } catch { /* initial write */ }
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, config, { mode: 0o640 });
    renameSync(temp, file);
    log("shared ingress routes updated", { routes: routed });
    return { routes: routed, changed: 1 };
  };
}
