import { describe, expect, it } from "vitest";
import { edgeArgs, probeHost, routeConfig } from "../src/edge.js";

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
