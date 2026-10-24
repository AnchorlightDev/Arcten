"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function ServicePortsPage() {
  const { service } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", service.id);
  const qc = useQueryClient();
  const [protocol, setProtocol] = useState<"tcp" | "udp">("tcp");
  const [hostPort, setHostPort] = useState("");
  const [autoPort, setAutoPort] = useState(true);
  const [containerPort, setContainerPort] = useState("");
  const [label, setLabel] = useState("");
  const [exposure, setExposure] = useState<"private" | "public">("private");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = ["service-ports", service.id];
  const ports = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/ports", { params: { path: { orgId: org.id, serviceId: service.id } } })),
    refetchInterval: 5000,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: key });
    qc.invalidateQueries({ queryKey: ["service", org.id, service.id] });
    qc.invalidateQueries({ queryKey: ["deployments", service.id] });
  };

  async function addPort(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/ports", {
        params: { path: { orgId: org.id, serviceId: service.id } },
        body: { protocol, containerPort: Number(containerPort), ...(!autoPort && hostPort ? { hostPort: Number(hostPort) } : {}), exposure, label },
      }));
      setHostPort(""); setContainerPort(""); setLabel(""); refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function removePort(portId: string) {
    setBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/ports/{portId}", { params: { path: { orgId: org.id, serviceId: service.id, portId } } }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return <div className="max-w-3xl space-y-5">
    <div>
      <h2 className="text-sm font-semibold">Additional TCP/UDP ports</h2>
      <p className="mt-1 text-xs text-muted">Ports are applied through a config deployment. Public ports listen on every node interface; private ports bind to the node’s WireGuard address, or loopback if the node has no mesh address.</p>
    </div>
    {error && <ErrorBanner message={error} />}
    {ports.isError && <ErrorBanner message={errorMessage(ports.error)} onRetry={() => ports.refetch()} />}
    <section className="card divide-y divide-line">
      {(ports.data?.ports ?? []).length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted">No additional ports allocated.</p> :
        ports.data!.ports.map((port) => <div key={port.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <div className="font-mono text-sm">{port.protocol.toUpperCase()} {port.hostPort} → {port.containerPort}</div>
            <div className="mt-0.5 text-xs text-muted">{port.label || "Unlabelled"} · {port.exposure}{port.pendingDelete ? " · awaiting deployment to release" : ""}</div>
          </div>
          {access.has("ports.allocate") && (!service.currentRevision || access.has("service.deploy")) && !port.pendingDelete && <Button variant="danger" loading={busy} onClick={() => void removePort(port.id)}>Release</Button>}
        </div>)}
    </section>
    {access.has("ports.allocate") && service.currentRevision && !access.has("service.deploy") && <p className="text-xs text-muted">Your role can manage port allocations, but a deployed service also requires deployment permission to apply port changes.</p>}
    {access.has("ports.allocate") && (!service.currentRevision || access.has("service.deploy")) && <form onSubmit={(event) => void addPort(event)} className="card space-y-4 p-4">
      <h3 className="text-[13px] font-semibold">Allocate a port</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-muted">Protocol<select className="input mt-1 w-full" value={protocol} onChange={(e) => setProtocol(e.target.value as "tcp" | "udp")}><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
        <label className="text-xs text-muted">Exposure<select className="input mt-1 w-full" value={exposure} onChange={(e) => setExposure(e.target.value as "private" | "public")}><option value="private">Private (default)</option><option value="public">Public</option></select></label>
        <label className="text-xs text-muted">Container port<input className="input mt-1 w-full" required type="number" min="1" max="65535" value={containerPort} onChange={(e) => setContainerPort(e.target.value)} /></label>
        <div className="text-xs text-muted">
          <label className="flex items-center gap-2"><input type="checkbox" checked={autoPort} onChange={(e) => setAutoPort(e.target.checked)} /> Choose a free host port automatically</label>
          {autoPort ? <p className="mt-1 text-2xs text-subtle">Picks a port Arcten hasn't allocated and nothing on the node is using. Range 30,000–40,000.</p>
            : <input className="input mt-1 w-full" type="number" min="1024" max="65535" required aria-label="Host port" placeholder="Host port" value={hostPort} onChange={(e) => setHostPort(e.target.value)} />}
        </div>
        <label className="text-xs text-muted sm:col-span-2">Label<input className="input mt-1 w-full" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="For example: metrics" /></label>
      </div>
      <Button type="submit" variant="primary" loading={busy} disabled={!containerPort}>Allocate port</Button>
    </form>}
  </div>;
}
