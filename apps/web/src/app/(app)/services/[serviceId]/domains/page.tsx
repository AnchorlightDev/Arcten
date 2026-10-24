"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Globe, HelpCircle, Plus, RefreshCw, ShieldCheck, Trash2, XCircle } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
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
  const anyProxyRequested = !!protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested);
  const allProtected = !!protection.data?.endpoints.length && protection.data.endpoints.every((endpoint) => endpoint.status === "protected");
  const applyingAllowlist = !!protection.data?.cloudflareRangesAvailable && !!protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested && endpoint.originMatches && ((protection.data?.sharedIngressRequired && !endpoint.originFirewallActive) || !endpoint.nodeFirewallActive));
  const protectionLabel = protection.isLoading ? "Checking" : protection.isError ? "Unknown" : !protection.data?.configured ? "Not configured" : allProtected ? "Verified" : protection.data?.endpoints.some((endpoint) => endpoint.proxyRequested) && !protection.data?.cloudflareRangesAvailable ? "Ranges unavailable · traffic blocked" : applyingAllowlist ? "Applying origin allowlists" : "Not verified";

  return (
    <div className="max-w-3xl">
      <p className="mb-4 text-sm text-muted">
        Requests for these hostnames reach this service through the edge proxy on <span className="font-mono">{s.node?.name ?? "its node"}</span>.
        Point an A record at {ip ? <span className="font-mono text-fg">{ip}</span> : "the node's public IP (set it on the node page)"}. Routing changes apply immediately, with no redeploy.
      </p>
      <div className="mb-4 rounded border border-line bg-raised/40 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-subtle" />
          <span className="text-xs font-medium">Cloudflare HTTP protection</span>
          <Badge tone={allProtected ? "ok" : "neutral"}>{protectionLabel}</Badge>
          {canManageDns && <Button size="sm" variant="secondary" loading={busy === "cloudflare"} disabled={!q.data?.items.length}
            onClick={() => void setCloudflareProxy(!anyProxyRequested)}>
            {anyProxyRequested ? "Disable proxy" : "Enable Cloudflare proxy"}
          </Button>}
        </div>
        <p className="mt-1 text-2xs text-muted">Verified when each Cloudflare A record points at the configured origin and Cloudflare source ranges are enforced at the node edge, plus shared ingress when configured. If the range list expires, Arcten blocks traffic for proxied hostnames until a fresh list is available. This covers proxied HTTP and HTTPS hostnames. It does not protect Minecraft TCP/UDP, other DNS records, or unproxied hostnames.</p>
        {protection.data?.endpoints.map((endpoint) => <p key={endpoint.hostname} className="mt-1 text-2xs text-subtle">{endpoint.hostname}: {endpoint.status.replaceAll("_", " ")}{endpoint.originMatches === false ? " · origin does not match" : ""}{protection.data?.sharedIngressRequired && endpoint.proxyRequested && !endpoint.originFirewallActive ? " · ingress policy pending" : ""}{endpoint.proxyRequested && !endpoint.nodeFirewallActive ? " · node policy pending" : ""}</p>)}
      </div>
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
      <p className="mt-3 text-2xs text-subtle">Public traffic enters through the shared Arcten ingress. Point each domain at its IP, then verify DNS here. HTTPS certificates are issued there using the control-plane ACME email.</p>
    </div>
  );
}
