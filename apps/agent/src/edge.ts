/**
 * Arcten edge proxy: one Traefik container per node ("arcten-edge") using
 * the file provider. Each service gets one dynamic config file; switching a
 * route to a new revision is an atomic rewrite of that file.
 *
 * Files are JSON, which is valid YAML, so Traefik's YAML file provider reads them.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { run } from "./workloads.js";
import type { Runtime } from "./docker.js";

export const EDGE_NETWORK = "arcten-edge";
export const EDGE_CONTAINER = "arcten-edge";

export interface EdgeConfig {
  image: string;
  httpPort: number;
  httpsPort: number;
  acmeEmail: string | null; // null = HTTPS via Let's Encrypt disabled
  acmeStaging: boolean;
  trustedIngressIp?: string | null;
  rateLimitAverage?: number;
  rateLimitBurst?: number;
}

export interface RouteDomain {
  id?: string;
  hostname: string;
  https: boolean;
  redirectTo?: string | null;
  cloudflareProxied?: boolean;
  /** Published through a Cloudflare Tunnel: Cloudflare handles HTTPS and the request arrives here as plain HTTP. */
  tunnel?: boolean;
  cloudflareSourceRanges?: string[];
}

export interface RouteSpec {
  serviceId: string;
  target: { host: string; port: number } | null; // null = no running revision: route removed
  domains: RouteDomain[];
  healthPath: string;
}

/** Internal-only hostname used to verify a specific route config is live. */
export const probeHost = (revisionName: string) => `${revisionName}.probe.arcten.internal`;

const HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Builds Traefik dynamic configuration for one service. Pure. */
export function routeConfig(spec: RouteSpec, edge: Pick<EdgeConfig, "acmeEmail" | "trustedIngressIp" | "rateLimitAverage" | "rateLimitBurst">): Record<string, unknown> | null {
  if (!spec.target || spec.domains.length === 0) return null;
  const id = `svc-${spec.serviceId}`;
  const routers: Record<string, unknown> = {};
  const middlewares: Record<string, unknown> = {};
  const tlsEnabled = !!edge.acmeEmail;

  for (const d of spec.domains) {
    if (!HOST_RE.test(d.hostname)) throw new Error(`Invalid hostname: ${d.hostname}`);
    const key = `${id}-${d.hostname.replace(/[^a-z0-9]/g, "-")}`;
    const rule = `Host(\`${d.hostname}\`)`;
    const redirect = d.redirectTo && HOST_RE.test(d.redirectTo) ? d.redirectTo : null;
    const mw: string[] = [];
    if (d.cloudflareProxied) {
      const sourceRanges = [...(d.cloudflareSourceRanges ?? [])];
      const trustedIngress = edge.trustedIngressIp;
      const rangesAvailable = sourceRanges.length > 0;
      // Preserve a fail-closed route while the official range list is stale or unavailable.
      if (!rangesAvailable) sourceRanges.push("0.0.0.0/32");
      if (sourceRanges.length > 256 || sourceRanges.some((range) => {
        const [address, prefix, ...extra] = range.split("/");
        const version = isIP(address ?? "");
        return !address || extra.length !== 0 || version === 0 || !/^\d+$/.test(prefix ?? "") || Number(prefix) > (version === 4 ? 32 : 128);
      })) throw new Error(`Cloudflare source ranges are invalid for ${d.hostname}; refusing to publish the origin route.`);
      if (rangesAvailable && trustedIngress && isIP(trustedIngress) !== 4) throw new Error("The trusted shared-ingress source must be an IPv4 address.");
      if (rangesAvailable && trustedIngress && !sourceRanges.includes(`${trustedIngress}/32`) && !sourceRanges.includes(trustedIngress)) sourceRanges.push(`${trustedIngress}/32`);
      const allowlist = `${key}-cloudflare`;
      middlewares[allowlist] = { ipAllowList: { sourceRange: [...new Set(sourceRanges)] } };
      mw.push(allowlist);
    }
    const average = edge.rateLimitAverage;
    if (Number.isSafeInteger(average) && average! > 0 && average! <= 100_000) {
      const burst = Number.isSafeInteger(edge.rateLimitBurst) && edge.rateLimitBurst! > 0 && edge.rateLimitBurst! <= 100_000
        ? edge.rateLimitBurst! : Math.max(2000, average! * 2);
      const rateLimit = `${key}-rate-limit`;
      middlewares[rateLimit] = { rateLimit: { average, period: "1s", burst, sourceCriterion: { requestHost: true } } };
      mw.push(rateLimit);
    }
    if (redirect) {
      middlewares[`${key}-redirect`] = {
        redirectRegex: { regex: `^https?://${d.hostname.replace(/\./g, "\\.")}/(.*)`, replacement: `${tlsEnabled && d.https ? "https" : "http"}://${redirect}/\${1}`, permanent: true },
      };
      mw.push(`${key}-redirect`);
    }
    if (d.tunnel) {
      // Traefik would tell the app that the visitor used HTTP on port 80, so it would build wrong links and
      // redirects, and leave its cookies unprotected.
      middlewares[`${key}-forwarded-https`] = { headers: { customRequestHeaders: { "X-Forwarded-Proto": "https", "X-Forwarded-Port": "443" } } };
      mw.push(`${key}-forwarded-https`);
    }
    if (tlsEnabled && d.https) {
      // HTTP → HTTPS, then serve over TLS with a Let's Encrypt certificate.
      middlewares[`${key}-https`] = { redirectScheme: { scheme: "https", permanent: true } };
      routers[`${key}-http`] = { rule, entryPoints: ["web"], middlewares: [...mw, `${key}-https`], service: id };
      routers[key] = { rule, entryPoints: ["websecure"], service: id, middlewares: mw, tls: { certResolver: "le" } };
    } else {
      routers[key] = { rule, entryPoints: ["web"], service: id, middlewares: mw };
    }
  }

  // Probe router on a hostname unique to this revision. Old configs have no router for it (Traefik
  // answers 404), so a 2xx through it proves the edge has loaded *this* config.
  // It uses its own service without a Traefik health check (so a freshly loaded server is never held
  // back as "no available server" while the first check is pending), and presents the service's real
  // hostname to the app, so apps that only answer their configured host still respond.
  middlewares[`${id}-probe-host`] = { headers: { customRequestHeaders: { Host: spec.domains[0]!.hostname } } };
  routers[`${id}-probe`] = {
    rule: `Host(\`${probeHost(spec.target.host)}\`)`,
    entryPoints: ["web"],
    middlewares: [`${id}-probe-host`],
    service: `${id}-probe`,
  };

  const server = { url: `http://${spec.target.host}:${spec.target.port}` };
  return {
    http: {
      routers,
      middlewares,
      services: {
        [id]: {
          loadBalancer: {
            servers: [server],
            passHostHeader: true,
            healthCheck: { path: spec.healthPath || "/", interval: "10s", timeout: "3s" },
          },
        },
        [`${id}-probe`]: { loadBalancer: { servers: [server], passHostHeader: true } },
      },
    },
  };
}

/** Traefik static configuration as CLI flags. */
export function edgeArgs(edge: EdgeConfig): string[] {
  const args = [
    "--providers.file.directory=/etc/arcten/dynamic",
    "--providers.file.watch=true",
    "--entryPoints.web.address=:80",
    "--entryPoints.websecure.address=:443",
    "--ping=true",
    "--log.level=INFO",
    "--accesslog=false",
    "--global.sendAnonymousUsage=false",
    "--global.checkNewVersion=false",
  ];
  if (edge.trustedIngressIp) args.push(`--entryPoints.web.forwardedHeaders.trustedIPs=${edge.trustedIngressIp}`);
  if (edge.acmeEmail) {
    args.push(
      "--certificatesResolvers.le.acme.email=" + edge.acmeEmail,
      "--certificatesResolvers.le.acme.storage=/var/lib/arcten-edge/acme.json",
      "--certificatesResolvers.le.acme.httpChallenge.entryPoint=web",
    );
    if (edge.acmeStaging) args.push("--certificatesResolvers.le.acme.caServer=https://acme-staging-v02.api.letsencrypt.org/directory");
  }
  return args;
}

export class Edge {
  constructor(
    private runtime: Runtime,
    private stateDir: string,
    private pull: (image: string, log: (s: string) => void) => Promise<unknown> =
      (image, log) => run("docker", ["pull", image], (text) => log(text), { timeoutMs: 600_000 }),
  ) {}

  get dynamicDir() {
    return path.join(this.stateDir, "edge", "dynamic");
  }

  /** Creates/updates the edge network and Traefik container. Idempotent. */
  async ensure(edge: EdgeConfig, log: (s: string) => void): Promise<void> {
    await this.runtime.ensureNetwork(EDGE_NETWORK);
    mkdirSync(this.dynamicDir, { recursive: true });
    const acmeDir = path.join(this.stateDir, "edge", "acme");
    mkdirSync(acmeDir, { recursive: true, mode: 0o700 });
    const fingerprint = JSON.stringify({ dir: this.stateDir, image: edge.image, args: edgeArgs(edge), http: edge.httpPort, https: edge.httpsPort });
    const existing = await this.runtime.inspect(EDGE_CONTAINER);
    // The edge must sit on the arcten-edge bridge: that's where Docker's DNS resolves revision names.
    // One started any other way (e.g. host networking) can't reach revisions, and on the
    // control-plane host its :80 would be answered by the shared ingress instead.
    const onEdgeNetwork = !existing || Object.keys(existing.networks ?? {}).includes(EDGE_NETWORK);
    if (existing && !onEdgeNetwork) log(`Edge proxy isn't on the ${EDGE_NETWORK} network (${Object.keys(existing.networks ?? {}).join(", ") || "host networking"}); recreating it`);
    if (existing && onEdgeNetwork && existing.labels["arcten.edge.config"] === fingerprint) {
      if (!existing.state.running) {
        log("Starting edge proxy");
        await this.startOrExplain(existing.id, edge);
      }
      return;
    }
    // Fetch the image before removing a running proxy, so a failed download can't take this node's sites down.
    if (!(await this.runtime.imageExists(edge.image))) {
      log(`Pulling ${edge.image}`);
      try { await this.pull(edge.image, log); }
      catch (e) { throw new Error(`Couldn't download the edge proxy image ${edge.image}: ${(e as Error).message}. Check this node's internet access, or the edge image in Settings.`); }
    }
    if (existing) {
      if (onEdgeNetwork) log("Edge proxy configuration changed; recreating");
      await this.runtime.remove(existing.id);
    }
    log(`Starting edge proxy (${edge.image}) on :${edge.httpPort} and :${edge.httpsPort}`);
    const id = await this.runtime.create({
      name: EDGE_CONTAINER,
      image: edge.image,
      cmd: edgeArgs(edge),
      env: {},
      labels: { "arcten.role": "edge", "arcten.edge.config": fingerprint },
      network: EDGE_NETWORK,
      cpuMillis: 1000,
      memoryBytes: 256 * 1024 * 1024,
      ports: [
        { container: 80, host: edge.httpPort, protocol: "tcp" },
        { container: 443, host: edge.httpsPort, protocol: "tcp" },
      ],
      mounts: [
        { source: this.dynamicDir, target: "/etc/arcten/dynamic", readOnly: true },
        { source: acmeDir, target: "/var/lib/arcten-edge", readOnly: false },
      ],
      capAdd: ["NET_BIND_SERVICE"],
      readOnlyRootfs: true,
    });
    await this.startOrExplain(id, edge);
  }

  private async startOrExplain(id: string, edge: EdgeConfig) {
    try {
      await this.runtime.start(id);
    } catch (e) {
      const msg = (e as Error).message;
      if (/port is already allocated|address already in use|bind/i.test(msg)) {
        throw new Error(`The edge proxy can't use port ${edge.httpPort} or ${edge.httpsPort} on this node: ${msg}. When the control plane runs on the same machine, its shared ingress already uses 80 and 443; set different edge ports (for example 8081 and 8444) in Settings → Integrations → Edge proxy.`);
      }
      throw e;
    }
  }

  /** Atomically writes (or removes) a service's routes. */
  writeRoutes(spec: RouteSpec, edge: Pick<EdgeConfig, "acmeEmail" | "trustedIngressIp" | "rateLimitAverage" | "rateLimitBurst">) {
    mkdirSync(this.dynamicDir, { recursive: true });
    const file = path.join(this.dynamicDir, `svc-${spec.serviceId}.yml`);
    const cfg = routeConfig(spec, edge);
    if (!cfg) {
      rmSync(file, { force: true });
      return;
    }
    const tmp = path.join(this.dynamicDir, `.svc-${spec.serviceId}.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o644 });
    renameSync(tmp, file); // Traefik never sees a half-written file
  }

  removeRoutes(serviceId: string) {
    rmSync(path.join(this.dynamicDir, `svc-${serviceId}.yml`), { force: true });
  }

  /** Hostnames the edge currently routes for a service, read from its live route file (probe routers excluded). */
  routedHosts(serviceId: string): { hostname: string; entryPoints: string[] }[] {
    const file = path.join(this.dynamicDir, `svc-${serviceId}.yml`);
    if (!existsSync(file)) return [];
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as { http?: { routers?: Record<string, { rule?: string; entryPoints?: string[] }> } };
      const out = new Map<string, Set<string>>();
      for (const [name, r] of Object.entries(cfg.http?.routers ?? {})) {
        if (name.endsWith("-probe")) continue;
        const host = /^Host\(`([^`]+)`\)$/.exec(r.rule ?? "")?.[1];
        if (!host) continue;
        const eps = out.get(host) ?? new Set<string>();
        for (const e of r.entryPoints ?? []) eps.add(e);
        out.set(host, eps);
      }
      return [...out].map(([hostname, eps]) => ({ hostname, entryPoints: [...eps] }));
    } catch {
      return [];
    }
  }

  currentTarget(serviceId: string): string | null {
    const file = path.join(this.dynamicDir, `svc-${serviceId}.yml`);
    if (!existsSync(file)) return null;
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8"));
      return cfg.http.services[`svc-${serviceId}`].loadBalancer.servers[0].url;
    } catch {
      return null;
    }
  }
}
