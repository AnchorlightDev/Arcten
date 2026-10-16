"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Globe, HelpCircle, Plus, RefreshCw, Trash2, XCircle } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, timeAgo } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useService } from "@/lib/service-context";

export default function DomainsTab() {
  const { service: s, refresh } = useService();
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["domains", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/domains", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });
  const [host, setHost] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const editable = can("project.update");

  const reload = () => { qc.invalidateQueries({ queryKey: ["domains", s.id] }); refresh(); };

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy("add"); setErr(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/domains", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { hostname: host.trim().toLowerCase() } as never }));
      setHost("");
      reload();
    } catch (er) {
      setErr(er instanceof LodestarApiError && er.body.code === "validation_failed" ? "Enter a full hostname such as app.example.com" : errorMessage(er));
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

  const ip = q.data?.items[0]?.expectedIp;

  return (
    <div className="max-w-3xl">
      <p className="mb-4 text-sm text-muted">
        Requests for these hostnames reach this service through the edge proxy on <span className="font-mono">{s.node?.name ?? "its node"}</span>.
        Point an A record at {ip ? <span className="font-mono text-fg">{ip}</span> : "the node's public IP (set it on the node page)"}. Routing changes apply immediately, with no redeploy.
      </p>
      {err && <div className="mb-3"><ErrorBanner message={err} /></div>}
      {editable && (
        <form onSubmit={add} className="mb-4 flex items-end gap-2">
          <div className="flex-1"><Field label="Add a domain" htmlFor="d-host"><input id="d-host" className="input" placeholder="app.example.com" value={host} onChange={(e) => setHost(e.target.value)} /></Field></div>
          <Button type="submit" icon={<Plus className="h-3.5 w-3.5" />} loading={busy === "add"} disabled={!host.trim()}>Add</Button>
        </form>
      )}
      <div className="card divide-y divide-line">
        {q.data && q.data.items.length === 0 ? (
          <EmptyState icon={<Globe className="h-5 w-5" />} title="No domains" body="Without a domain the service is reachable only on the node's internal network." />
        ) : q.data?.items.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <a href={`http://${d.hostname}`} target="_blank" rel="noreferrer" className="font-mono text-[13px] hover:text-accent">{d.hostname}</a>
              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-subtle">
                {d.dnsStatus === "verified" ? <CheckCircle2 className="h-3.5 w-3.5 text-ok" /> : d.dnsStatus === "mismatch" ? <XCircle className="h-3.5 w-3.5 text-danger" /> : <HelpCircle className="h-3.5 w-3.5" />}
                <span>{d.dnsDetail ?? "DNS not checked yet"}</span>
                {d.dnsCheckedAt && <span>· {timeAgo(d.dnsCheckedAt)}</span>}
              </div>
            </div>
            <Badge tone={d.https ? "accent" : "neutral"}>{d.https ? "HTTPS when enabled" : "HTTP"}</Badge>
            <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={busy === d.id} onClick={() => verify(d.id)}>Check DNS</Button>
            {editable && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Remove ${d.hostname}`} onClick={() => remove(d.id)} />}
          </div>
        ))}
      </div>
      <p className="mt-3 text-2xs text-subtle">Public traffic enters through the shared Lodestar ingress. Point each domain at its IP, then verify DNS here. HTTPS certificates are issued there using the control-plane ACME email.</p>
    </div>
  );
}
