"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Globe, HelpCircle, Plus, RefreshCw, ShieldCheck, Trash2, Wrench, XCircle } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent, type ReactNode } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, timeAgo } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function DomainsTab() {
  const { service: s, refresh } = useService();
  const { org, user } = useOrg();
  const access = useResourceAccess("service", s.id);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["domains", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/domains", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const protection = useQuery({
    queryKey: ["dns-protection", org.id, s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/dns-protection", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const tunnel = useQuery({
    queryKey: ["dns-tunnel", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/dns/tunnel", { params: { path: { orgId: org.id } } })),
  });
  const [host, setHost] = useState("");
  const [exposure, setExposure] = useState<"direct" | "tunnel" | null>(null);
  const tunnelReady = !!tunnel.data?.available;
  const [tunnelChoice, setTunnelChoice] = useState<string | null>(null);
  const viaTunnel = tunnelReady && (exposure ?? "tunnel") === "tunnel";
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const editable = access.has("domains.manage");
  const canManageDns = access.has("service.deploy");

  const reload = () => { qc.invalidateQueries({ queryKey: ["domains", s.id] }); refresh(); };

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy("add"); setErr(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/domains", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { hostname: host.trim().toLowerCase(), exposure: viaTunnel ? "tunnel" : "direct", ...(viaTunnel && tunnelChoice ? { tunnelId: tunnelChoice } : {}) } }));
      setHost("");
      reload();
    } catch (er) {
      setErr(er instanceof ArctenApiError && er.body.code === "validation_failed" ? "Enter a full hostname such as app.example.com" : errorMessage(er));
    } finally { setBusy(null); }
  }
  async function verify(id: string) {
    setBusy(id);
    try { await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/domains/{domainId}/verify", { params: { path: { orgId: org.id, serviceId: s.id, domainId: id } } })); reload(); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function remove(id: string) {
    setBusy(id);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/domains/{domainId}", { params: { path: { orgId: org.id, serviceId: s.id, domainId: id } } })); reload(); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }

  async function setCloudflareProxy(proxied: boolean) {
    setBusy("cloudflare"); setErr(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/dns", {
        params: { path: { orgId: org.id, serviceId: s.id } }, body: { proxied },
      }));
      await protection.refetch();
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }

  const ip = q.data?.items[0]?.expectedIp;
  const directDomains = q.data?.items.filter((d) => d.exposure !== "tunnel") ?? [];
  const tunnelDomains = q.data?.items.filter((d) => d.exposure === "tunnel") ?? [];
  // Tunnel domains need no A record and are proxied by Cloudflare already; the A-record and
  // origin-protection guidance only applies to direct domains (or to adding one).
  const showDirect = directDomains.length > 0 || (!!q.data && !tunnelDomains.length) || (!viaTunnel && editable);
  const anyProxyRequested = !!protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested);
  const allProtected = !!protection.data?.endpoints.length && protection.data.endpoints.every((endpoint) => endpoint.status === "protected");
  const applyingAllowlist = !!protection.data?.cloudflareRangesAvailable && !!protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested && endpoint.originMatches && ((protection.data?.sharedIngressRequired && !endpoint.originFirewallActive) || !endpoint.nodeFirewallActive));
  const protectionLabel = protection.isLoading ? "Checking" : protection.isError ? "Unknown" : !protection.data?.configured ? "Not configured" : allProtected ? "Verified" : protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested) && !protection.data?.cloudflareRangesAvailable ? "Ranges unavailable · traffic blocked" : applyingAllowlist ? "Applying origin allowlists" : "Not verified";

  return (
    <div className="max-w-3xl">
      <p className="mb-4 text-sm text-muted">
        Requests for these hostnames reach this service through the edge proxy on <span className="font-mono">{s.node?.name ?? "its node"}</span>.
        {showDirect
          ? <> For direct domains, point an A record at {ip ? <span className="font-mono text-fg">{ip}</span> : "the node's public IP (set it on the node page)"}.</>
          : <> Tunnel domains need no DNS changes: Arcten manages the route and the proxied record.</>}
        {" "}Routing changes apply immediately, with no redeploy.
      </p>
      {showDirect && (
        <div className="mb-4 rounded border border-line bg-raised/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-subtle" />
            <span className="text-xs font-medium">Cloudflare HTTP protection</span>
            <Badge tone={allProtected ? "ok" : "neutral"}>{protectionLabel}</Badge>
            {canManageDns && <Button size="sm" variant="secondary" loading={busy === "cloudflare"} disabled={!directDomains.length}
              onClick={() => void setCloudflareProxy(!anyProxyRequested)}>
              {anyProxyRequested ? "Disable proxy" : "Enable Cloudflare proxy"}
            </Button>}
          </div>
          <p className="mt-1 text-2xs text-muted">Verified when each Cloudflare A record points at the configured origin and Cloudflare source ranges are enforced at the node edge, plus shared ingress when configured. If the range list expires, Arcten blocks traffic for proxied hostnames until a fresh list is available. This covers proxied HTTP and HTTPS hostnames. It does not protect Minecraft TCP/UDP, other DNS records, or unproxied hostnames.{tunnelDomains.length ? " Tunnel domains aren't listed here: they have no open origin to protect." : ""}</p>
          {protection.data?.endpoints.map((endpoint) => <p key={endpoint.hostname} className="mt-1 text-2xs text-subtle">{endpoint.hostname}: {endpoint.status.replaceAll("_", " ")}{endpoint.originMatches === false ? " · origin does not match" : ""}{protection.data?.sharedIngressRequired && endpoint.proxyRequested && !endpoint.originFirewallActive ? " · ingress policy pending" : ""}{endpoint.proxyRequested && !endpoint.nodeFirewallActive ? " · node policy pending" : ""}</p>)}
        </div>
      )}
      {err && <div className="mb-3"><ErrorBanner message={err} /></div>}
      {editable && (
        <form onSubmit={add} className="mb-4 space-y-2">
          {tunnel.data && (
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="How the domain is published">
              {([["tunnel", "Cloudflare Tunnel", tunnelReady
                  ? `No open ports. Arcten adds the route on ${tunnel.data.tunnelName ?? "the tunnel"} and a proxied DNS record, and removes them again with the domain.`
                  : "No open ports: Arcten adds the tunnel route and DNS record for you. Needs a tunnel added in Settings first."],
                 ["direct", "Direct", "Point an A record at the ingress IP yourself. HTTPS from Let's Encrypt."]] as const).map(([v, t, d]) => {
                const disabled = v === "tunnel" && !tunnelReady;
                return (
                  <button type="button" key={v} role="radio" aria-checked={viaTunnel === (v === "tunnel")} aria-disabled={disabled} disabled={disabled} onClick={() => setExposure(v)}
                    className={`rounded border px-3 py-2 text-left ${disabled ? "cursor-not-allowed border-line opacity-70" : viaTunnel === (v === "tunnel") ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle"}`}>
                    <div className="flex items-center gap-2 text-[13px] font-medium">{t}{disabled && <Badge tone="neutral">No tunnel added</Badge>}</div>
                    <div className="mt-0.5 text-xs text-muted">{d}</div>
                  </button>
                );
              })}
            </div>
          )}
          {tunnel.data && !tunnelReady && (
            <p className="text-xs text-muted">
              {user.platformRole !== "none"
                ? <>No tunnel has been added to Arcten yet. In <Link href="/settings/integrations" className="text-accent-text hover:underline">Settings → Integrations → Cloudflare</Link>, pick the tunnel, set its origin, and choose <span className="font-medium text-fg">Add tunnel</span>. Connecting the token alone isn&apos;t enough.</>
                : "To publish through Cloudflare Tunnel, ask a platform administrator to add a tunnel in Settings → Integrations → Cloudflare."}
            </p>
          )}
{viaTunnel && (tunnel.data?.tunnels.length ?? 0) > 1 && (
            <Field label="Tunnel" htmlFor="d-tunnel">
              <select id="d-tunnel" className="input" value={tunnelChoice ?? tunnel.data!.tunnels.find((t) => t.isDefault)?.id ?? ""} onChange={(e) => setTunnelChoice(e.target.value)}>
                {tunnel.data!.tunnels.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field>
          )}
          <div className="flex items-end gap-2">
            <div className="flex-1"><Field label="Add a domain" htmlFor="d-host"><input id="d-host" className="input" placeholder="app.example.com" value={host} onChange={(e) => setHost(e.target.value)} /></Field></div>
            <Button type="submit" icon={<Plus className="h-3.5 w-3.5" />} loading={busy === "add"} disabled={!host.trim()}>{viaTunnel ? "Publish" : "Add"}</Button>
          </div>
        </form>
      )}
      <div className="card divide-y divide-line">
        {q.data && q.data.items.length === 0 ? (
          <EmptyState icon={<Globe className="h-5 w-5" />} title="No domains" body="Without a domain the service is reachable only on the node's internal network." />
        ) : q.data?.items.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <a href={`http://${d.hostname}`} target="_blank" rel="noreferrer" className="font-mono text-[13px] hover:text-accent-text">{d.hostname}</a>
              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-subtle">
                {d.dnsStatus === "verified" ? <CheckCircle2 className="h-3.5 w-3.5 text-ok" /> : d.dnsStatus === "mismatch" ? <XCircle className="h-3.5 w-3.5 text-danger" /> : <HelpCircle className="h-3.5 w-3.5" />}
                <span>{d.dnsDetail ?? "DNS not checked yet"}</span>
                {d.dnsCheckedAt && <span>· {timeAgo(d.dnsCheckedAt)}</span>}
              </div>
            </div>
            {d.exposure === "tunnel" ? <Badge tone="accent">{(tunnel.data?.tunnels.length ?? 0) > 1 ? `Tunnel: ${tunnel.data!.tunnels.find((t) => t.id === d.tunnelId)?.name ?? "removed"}` : "Cloudflare Tunnel"}</Badge> : <Badge tone={d.https ? "accent" : "neutral"}>{d.https ? "HTTPS when enabled" : "HTTP"}</Badge>}
            {d.exposure !== "tunnel" && <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={busy === d.id} onClick={() => verify(d.id)}>Check DNS</Button>}
            {editable && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Remove ${d.hostname}`} onClick={() => remove(d.id)} />}
          </div>
        ))}
      </div>
      {canManageDns && !!q.data?.items.length && <RoutingDetails domains={q.data.items} onRepaired={reload} />}
      {directDomains.length > 0 && <p className="mt-3 text-2xs text-subtle">Direct domains: public traffic enters through the shared Arcten ingress. Point each one at its IP, then verify DNS here. HTTPS certificates are issued there using the control-plane ACME email.</p>}
      {tunnelDomains.length > 0 && <p className="mt-3 text-2xs text-subtle">Tunnel domains: Cloudflare serves HTTPS and sends requests through the tunnel to {s.node?.name ?? "the node"}&apos;s edge proxy. If one shows an error page, check the tunnel&apos;s origin in Settings → Integrations → Cloudflare points at that edge proxy&apos;s HTTP port.</p>}
    </div>
  );
}

/** Every hop to this service with the addresses and ports Arcten uses, plus commands to check each by hand. */
function RoutingDetails({ domains, onRepaired }: { domains: { id: string; hostname: string; exposure: string }[]; onRepaired: () => void }) {
  const { service: s } = useService();
  const { org } = useOrg();
  const [open, setOpen] = useState(false);
  const [repairing, setRepairing] = useState<string | null>(null);
  const r = useQuery({
    queryKey: ["service-routing", s.id],
    enabled: open,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/routing", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const d = r.data;
  const edgeUrl = d?.edge.httpPort ? `http://127.0.0.1:${d.edge.httpPort}` : null;
  const routed = (host: string) => !!d?.live.routes.some((x) => x.hostname === host);
  const Cmd = ({ where, children }: { where: string; children: string }) => (
    <div className="mt-1">
      <div className="text-2xs text-subtle">{where}</div>
      <code className="block select-all break-all rounded bg-raised px-2 py-1 font-mono text-2xs">{children}</code>
    </div>
  );
  const Hop = ({ n, title, ok, children }: { n: number; title: string; ok?: boolean | null; children: ReactNode }) => (
    <li className="space-y-0.5">
      <div className="flex items-center gap-2 text-xs font-medium">
        <span className="font-mono text-subtle">{n}.</span>{title}
        {ok === true && <CheckCircle2 className="h-3.5 w-3.5 text-ok" />}{ok === false && <XCircle className="h-3.5 w-3.5 text-danger" />}
      </div>
      <div className="pl-5 text-xs text-muted">{children}</div>
    </li>
  );

  return (
    <details className="mt-4 rounded border border-line" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium">Routing details: addresses, ports and test commands</summary>
      <div className="space-y-4 border-t border-line px-3 py-3">
        {r.isLoading && <p className="text-xs text-muted">Reading the live route from the node and Cloudflare…</p>}
        {r.isError && <ErrorBanner message={errorMessage(r.error)} />}
        {d && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <span>Node <span className="font-mono text-fg">{d.node.name ?? "—"}</span> · public IP <span className="font-mono text-fg">{d.node.publicIp ?? "not set"}</span> · edge proxy HTTP <span className="font-mono text-fg">{d.edge.httpPort ?? "?"}</span>, HTTPS <span className="font-mono text-fg">{d.edge.httpsPort ?? "?"}</span>{d.sharedIngress && <> · shared ingress <span className="font-mono text-fg">{d.sharedIngress.ip}</span></>}</span>
              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={r.isFetching} onClick={() => void r.refetch()}>Refresh</Button>
            </div>
            {d.live.error && <p className="text-xs text-danger">{d.live.error}</p>}
            {d.tunnels.map((t) => {
              const originDiffers = !!t.cloudflareService && !!t.origin && t.cloudflareService.replace(/\/+$/, "") !== t.origin.replace(/\/+$/, "");
              const edgePortMismatch = !!t.cloudflareService && !!d.edge.httpPort && !d.sharedIngress && !t.cloudflareService.endsWith(`:${d.edge.httpPort}`);
              return (
                <div key={t.hostname} className="space-y-2">
                  <div className="font-mono text-[13px]">{t.hostname} <span className="font-sans text-2xs text-subtle">via tunnel {t.tunnelName ?? t.tunnelId ?? "?"}</span></div>
                  <ol className="space-y-3">
                    <Hop n={1} title="Cloudflare → tunnel origin" ok={t.error ? false : t.cloudflareService ? true : null}>
                      {t.error ?? <>Cloudflare sends this hostname to <span className="font-mono text-fg">{t.cloudflareService}</span>{t.cloudflareHostHeader && <> with Host <span className="font-mono text-fg">{t.cloudflareHostHeader}</span></>}.</>}
                      {t.error && (() => { const dom = domains.find((dd) => dd.hostname === t.hostname && dd.exposure === "tunnel"); return dom ? <Button size="sm" variant="secondary" icon={<Wrench className="h-3.5 w-3.5" />} className="mt-1" loading={repairing === dom.id} onClick={async () => { setRepairing(dom.id); try { await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/domains/{domainId}/repair-tunnel" as never, { params: { path: { orgId: org.id, serviceId: s.id, domainId: dom.id } } } as never)); onRepaired(); void r.refetch(); } catch {} finally { setRepairing(null); } }}>Repair tunnel rule</Button> : null; })()}
                      {originDiffers && <p className="text-warn">Arcten&apos;s saved origin for this tunnel is <span className="font-mono">{t.origin}</span>, which differs from the live rule.</p>}
                      {edgePortMismatch && <p className="text-warn">That isn&apos;t the edge proxy&apos;s HTTP port ({d.edge.httpPort}). If cloudflared runs on {d.node.name ?? "the node"}, requests are reaching something else.</p>}
                      {t.cloudflareService && <Cmd where="Run where cloudflared runs: should return this app's response, not 404">{`curl -sSI -H 'Host: ${t.hostname}' ${t.cloudflareService.replace(/\/+$/, "")}/`}</Cmd>}
                    </Hop>
                    <Hop n={2} title={`Edge proxy on ${d.node.name ?? "the node"}`} ok={d.live.checked ? routed(t.hostname) : null}>
                      {d.live.checked ? (routed(t.hostname) ? <>Routes this hostname on <span className="font-mono text-fg">{edgeUrl ?? "its HTTP port"}</span>.</> : <>Has no route for this hostname, so it answers 404. Redeploy the service to rewrite its routes.</>) : "Live route not read."}
                      {edgeUrl && <Cmd where={`Run on ${d.node.name ?? "the node"}`}>{`curl -sSI -H 'Host: ${t.hostname}' ${edgeUrl}/`}</Cmd>}
                    </Hop>
                    <Hop n={3} title="Container" ok={d.live.checked ? !!d.live.upstream : null}>
                      {d.live.upstream ? <>The edge forwards to <span className="font-mono text-fg">{d.live.upstream}</span>{d.live.container && <> (container <span className="font-mono text-fg">{d.live.container}</span>)</>}.</> : d.live.checked ? "No running revision is routed." : "Live route not read."}
                      {d.live.upstream && <Cmd where={`Run on ${d.node.name ?? "the node"} (from inside the edge proxy's network)`}>{`docker exec arcten-edge wget -S -O /dev/null ${d.live.upstream}${s.healthPath || "/"}`}</Cmd>}
                    </Hop>
                  </ol>
                </div>
              );
            })}
            {d.live.checked && d.live.routes.filter((x) => !d.tunnels.some((t) => t.hostname === x.hostname)).map((x) => (
              <div key={x.hostname} className="space-y-1 text-xs text-muted">
                <div className="font-mono text-[13px] text-fg">{x.hostname} <span className="font-sans text-2xs text-subtle">direct · {x.entryPoints.join(", ")}</span></div>
                {d.node.publicIp && d.edge.httpPort && <Cmd where="Run from anywhere: checks the node's edge proxy directly">{`curl -sSI -H 'Host: ${x.hostname}' http://${d.node.publicIp}:${d.edge.httpPort}/`}</Cmd>}
                {d.sharedIngress && <Cmd where="Run from anywhere: checks the shared ingress">{`curl -sSI -H 'Host: ${x.hostname}' http://${d.sharedIngress.ip}/`}</Cmd>}
                {d.live.upstream && <p>Edge forwards to <span className="font-mono text-fg">{d.live.upstream}</span>.</p>}
              </div>
            ))}
          </>
        )}
      </div>
    </details>
  );
}
