import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Runtime } from "../src/docker.js";
import { Edge, edgeArgs, probeHost, routeConfig, type EdgeConfig } from "../src/edge.js";

const target = { host: "ls-web-r2", port: 3000 };
const svc = "11111111-2222-4333-8444-555555555555";

describe("edge route config", () => {
  it("routes HTTP only when ACME isn't configured", () => {
    const c = routeConfig({ serviceId: svc, target, domains: [{ hostname: "app.example.com", https: true }], healthPath: "/healthz" }, { acmeEmail: null }) as any;
    const routers = c.http.routers;
    expect(routers[`svc-${svc}-app-example-com`]).toMatchObject({ rule: "Host(`app.example.com`)", entryPoints: ["web"], service: `svc-${svc}` });
    expect(Object.values(routers).some((r: any) => r.tls)).toBe(false);
    expect(c.http.services[`svc-${svc}`].loadBalancer).toMatchObject({ servers: [{ url: "http://ls-web-r2:3000" }], healthCheck: { path: "/healthz" } });
  });

  it("redirects HTTP to HTTPS and requests a certificate when ACME is on", () => {
    const c = routeConfig({ serviceId: svc, target, domains: [{ hostname: "app.example.com", https: true }], healthPath: "/" }, { acmeEmail: "ops@example.com" }) as any;
    const r = c.http.routers;
    expect(r[`svc-${svc}-app-example-com`]).toMatchObject({ entryPoints: ["websecure"], tls: { certResolver: "le" } });
    expect(r[`svc-${svc}-app-example-com-http`].middlewares).toEqual([`svc-${svc}-app-example-com-https`]);
    expect(c.http.middlewares[`svc-${svc}-app-example-com-https`]).toEqual({ redirectScheme: { scheme: "https", permanent: true } });
  });

  it("tells apps behind a Cloudflare Tunnel that visitors use HTTPS", () => {
    const c = routeConfig({ serviceId: svc, target, domains: [{ hostname: "a.example.com", https: false, tunnel: true }, { hostname: "b.example.com", https: false }], healthPath: "/" }, { acmeEmail: null }) as any;
    const name = `svc-${svc}-a-example-com-forwarded-https`;
    expect(c.http.middlewares[name]).toEqual({ headers: { customRequestHeaders: { "X-Forwarded-Proto": "https", "X-Forwarded-Port": "443" } } });
    expect(c.http.routers[`svc-${svc}-a-example-com`].middlewares).toEqual([name]);
    expect(c.http.routers[`svc-${svc}-b-example-com`].middlewares).toEqual([]);
  });

  it("adds a revision-unique probe router so a reload can be verified", () => {
    const c = routeConfig({ serviceId: svc, target, domains: [{ hostname: "a.example.com", https: false }], healthPath: "/" }, { acmeEmail: null }) as any;
    expect(c.http.routers[`svc-${svc}-probe`].rule).toBe(`Host(\`${probeHost("ls-web-r2")}\`)`);
    expect(c.http.routers[`svc-${svc}-probe`].service).toBe(`svc-${svc}-probe`);
    expect(c.http.services[`svc-${svc}-probe`].loadBalancer.healthCheck).toBeUndefined();
    expect(c.http.middlewares[`svc-${svc}-probe-host`].headers.customRequestHeaders.Host).toBe("a.example.com");
  });

  it("returns no config without a target or domains (route removed)", () => {
    expect(routeConfig({ serviceId: svc, target: null, domains: [{ hostname: "a.example.com", https: false }], healthPath: "/" }, { acmeEmail: null })).toBeNull();
    expect(routeConfig({ serviceId: svc, target, domains: [], healthPath: "/" }, { acmeEmail: null })).toBeNull();
  });

  it("refuses hostnames that could inject into Traefik rules", () => {
    expect(() => routeConfig({ serviceId: svc, target, domains: [{ hostname: "a.com`) || Host(`evil.com", https: false }], healthPath: "/" }, { acmeEmail: null })).toThrow(/Invalid hostname/);
  });

  it("builds static args with optional Let's Encrypt staging", () => {
    expect(edgeArgs({ image: "t", httpPort: 80, httpsPort: 443, acmeEmail: null, acmeStaging: false }).some((a) => a.includes("acme"))).toBe(false);
    const a = edgeArgs({ image: "t", httpPort: 80, httpsPort: 443, acmeEmail: "ops@example.com", acmeStaging: true });
    expect(a).toContain("--certificatesResolvers.le.acme.email=ops@example.com");
    expect(a.some((x) => x.includes("acme-staging-v02"))).toBe(true);
  });
});

describe("edge proxy image", () => {
  const edge = { image: "traefik:v3.3", httpPort: 80, httpsPort: 443, acmeEmail: null } as unknown as EdgeConfig;
  function setup(o: { hasImage: boolean; running?: boolean; pullFails?: boolean }) {
    const calls: string[] = [];
    const runtime = {
      ensureNetwork: async () => {},
      inspect: async () => (o.running ? { id: "old", labels: { "arcten.edge.config": "older settings" }, networks: { "arcten-edge": {} }, state: { running: true } } : null),
      imageExists: async () => o.hasImage,
      remove: async () => { calls.push("remove old"); },
      create: async () => { calls.push("create"); return "new"; },
      start: async () => { calls.push("start"); },
    } as unknown as Runtime;
    const proxy = new Edge(runtime, mkdtempSync(path.join(tmpdir(), "arcten-edge-")), async (image) => {
      calls.push(`pull ${image}`);
      if (o.pullFails) throw new Error("no route to host");
    });
    return { calls, ensure: () => proxy.ensure(edge, () => {}) };
  }

  it("downloads the image on a node that doesn't have it", async () => {
    const t = setup({ hasImage: false });
    await t.ensure();
    expect(t.calls).toEqual(["pull traefik:v3.3", "create", "start"]);
  });

  it("doesn't download an image the node already has", async () => {
    const t = setup({ hasImage: true, running: true });
    await t.ensure();
    expect(t.calls).toEqual(["remove old", "create", "start"]);
  });

  it("keeps the running proxy when the download fails", async () => {
    const t = setup({ hasImage: false, running: true, pullFails: true });
    await expect(t.ensure()).rejects.toThrow(/Couldn't download the edge proxy image traefik:v3.3: no route to host/);
    expect(t.calls).toEqual(["pull traefik:v3.3"]);
  });
});
