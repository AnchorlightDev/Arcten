"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Network, Plus, X } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function PortsPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const { org } = useOrg();
  const qc = useQueryClient();
  const key = ["mc-ports", org.id, serverId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/{serverId}/ports", { params: { path: { orgId: org.id, serverId } } })) });
  const access = useResourceAccess("minecraft_server", serverId);
  const manage = access.has("ports.allocate");
  const [adding, setAdding] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  async function release(portId: string) {
    setRowError(null);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/{serverId}/ports/{portId}", { params: { path: { orgId: org.id, serverId, portId } } })); }
    catch (err) { setRowError(errorMessage(err)); }
    refresh();
  }

  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted">Extra ports for plugins like Dynmap, BlueMap, Geyser or Simple Voice Chat.</p>
        {manage && <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding(true)}>Add port</Button>}
      </div>

      {q.data?.restartRequired && (
        <div className="rounded border border-warn/40 bg-warn/[.07] px-3 py-2 text-xs text-fg">
          Port changes apply when the container is recreated. <span className="text-muted">Restart the server to publish them.</span>
        </div>
      )}
      {rowError && <ErrorBanner message={rowError} />}

      {!q.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
        : q.data.ports.length === 0 ? <EmptyState icon={<Network className="h-5 w-5" />} title="No additional ports" body="The game port is published automatically. Add ports here for plugins that listen on their own port." />
        : <div className="card divide-y divide-line">
            {q.data.ports.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
                <span className="font-mono font-medium">{q.data!.host ?? "—"}:{p.hostPort}</span>
                <Badge>{p.protocol.toUpperCase()}</Badge>
                <span className="text-subtle">→ container {p.containerPort}</span>
                {p.exposure === "private" && <Badge>Private</Badge>}
                {p.label && <span className="text-xs text-subtle">{p.label}</span>}
                <span className="flex-1" />
                {manage && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => release(p.id)}>Release</Button>}
              </div>
            ))}
          </div>}

      <p className="text-2xs text-subtle">The address shown is the node&apos;s. Public reachability also depends on the node&apos;s firewall and any upstream NAT — verify by connecting.</p>

      <AddModal orgId={org.id} serverId={serverId} open={adding} onOpenChange={setAdding} onDone={refresh} />
    </div>
  );
}

function AddModal({ orgId, serverId, open, onOpenChange, onDone }: { orgId: string; serverId: string; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [protocol, setProtocol] = useState<"tcp" | "udp">("tcp");
  const [containerPort, setContainerPort] = useState("");
  const [hostPort, setHostPort] = useState("");
  const [autoPort, setAutoPort] = useState(true);
  const [exposure, setExposure] = useState<"public" | "private">("public");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setProtocol("tcp"); setContainerPort(""); setHostPort(""); setAutoPort(true); setExposure("public"); setLabel(""); setError(null); } }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/{serverId}/ports", {
        params: { path: { orgId, serverId } },
        body: { protocol, containerPort: Number(containerPort), exposure, label, ...(!autoPort && hostPort ? { port: Number(hostPort) } : {}) },
      }));
      onDone(); onOpenChange(false);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Add a port"
      description="The container port is what the plugin listens on. Leave the external port blank to auto-assign one."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="port-new" loading={busy} disabled={!containerPort}>Add</Button></>}>
      <form id="port-new" onSubmit={submit} className="space-y-4" noValidate>
        {error && <ErrorBanner message={error} />}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Protocol" htmlFor="p-proto">
            <select id="p-proto" className="input" value={protocol} onChange={(e) => setProtocol(e.target.value as "tcp")}>
              <option value="tcp">TCP</option><option value="udp">UDP</option>
            </select>
          </Field>
          <Field label="Exposure" htmlFor="p-exp">
            <select id="p-exp" className="input" value={exposure} onChange={(e) => setExposure(e.target.value as "public")}>
              <option value="public">Public</option><option value="private">Private</option>
            </select>
          </Field>
          <Field label="Container port" htmlFor="p-cont">
            <input id="p-cont" inputMode="numeric" className="input font-mono" autoFocus value={containerPort} onChange={(e) => setContainerPort(e.target.value.replace(/\D/g, ""))} placeholder="8123" />
          </Field>
          <Field label="External port" htmlFor="p-host" hint={autoPort ? "Picks a port Arcten hasn't allocated and nothing on the node is using." : undefined}>
            <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={autoPort} onChange={(e) => setAutoPort(e.target.checked)} /> Choose automatically</label>
            {!autoPort && <input id="p-host" inputMode="numeric" className="input mt-1 font-mono" required value={hostPort} onChange={(e) => setHostPort(e.target.value.replace(/\D/g, ""))} placeholder="25600" />}
          </Field>
        </div>
        <Field label="Label (optional)" htmlFor="p-label"><input id="p-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="BlueMap" /></Field>
      </form>
    </Modal>
  );
}
