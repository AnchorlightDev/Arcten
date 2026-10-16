"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Eye, Play, RotateCw, Square, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const TONE: Record<string, "ok" | "warn" | "danger" | "accent" | undefined> = {
  running: "ok", provisioning: "accent", starting: "accent", stopping: "accent", stopped: undefined, failed: "danger", node_offline: "warn", unknown: undefined,
};

export default function DatabasePage() {
  const { dbId } = useParams<{ dbId: string }>();
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const router = useRouter();
  const path = { orgId: org.id, dbId };
  const q = useQuery({ queryKey: ["database", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}", { params: { path } })), refetchInterval: 4000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["database", org.id, dbId] });

  if (q.error instanceof LodestarApiError && q.error.status === 404) {
    return <div className="card px-6 py-14 text-center"><h1 className="text-sm font-semibold">Database not found</h1><Link href="/databases" className="mt-4 inline-block text-sm text-accent hover:underline">Back to databases</Link></div>;
  }
  const d = q.data;
  const operate = can("service.deploy");

  async function action(a: "start" | "stop" | "restart") {
    setBusy(a); setErr(null);
    try { await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/actions/{action}", { params: { path: { ...path, action: a } } })); refresh(); }
    catch (e) { setErr(errorMessage(e)); } finally { setBusy(null); }
  }

  const running = d && ["running", "starting", "provisioning"].includes(d.status);

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/databases" className="hover:text-fg">Databases</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">{d?.name ?? "…"}</span>
      </nav>
      {!d ? <Skeleton className="h-20" /> : (
        <div className="mb-5 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight">{d.name}</h1>
              <Badge tone={TONE[d.status]}>{d.status.replace("_", " ")}</Badge>
            </div>
            <p className="mt-1.5 text-sm text-muted">{d.engineName} {d.version} · {d.projectName}{d.node ? ` · on ${d.node.name}` : ""}{d.address ? ` · ${d.address}` : ""}</p>
          </div>
          {operate && (
            <div className="flex flex-wrap gap-2">
              <Button icon={<Eye className="h-3.5 w-3.5" />} onClick={() => setReveal(true)}>Connection</Button>
              {running
                ? <><Button icon={<RotateCw className="h-3.5 w-3.5" />} loading={busy === "restart"} onClick={() => action("restart")}>Restart</Button><Button icon={<Square className="h-3.5 w-3.5" />} loading={busy === "stop"} onClick={() => action("stop")}>Stop</Button></>
                : <Button variant="primary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === "start"} disabled={d.status === "node_offline"} onClick={() => action("start")}>Start</Button>}
              <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDel(true)}>Delete</Button>
            </div>
          )}
        </div>
      )}
      {err && <div className="mb-4"><ErrorBanner message={err} /></div>}

      {d && (
        <dl className="card grid grid-cols-2 gap-x-6 gap-y-2 p-4 text-[13px] sm:grid-cols-4">
          {[["Engine", `${d.engineName} ${d.version}`], ["Address", d.address ?? "—"], ["Database", d.engine === "redis" ? "—" : d.dbName], ["Username", d.engine === "redis" ? "default" : d.username], ["Node", d.node?.name ?? "—"], ["Memory", `${Math.round(d.memoryBytes / 1048576)} MiB`], ["CPU", `${(d.cpuMillis / 1000).toFixed(2)} vCPU`], ["Port", String(d.port)]].map(([k, v]) => (
            <div key={k}><dt className="text-2xs uppercase tracking-wide text-subtle">{k}</dt><dd className="mt-0.5 truncate font-mono text-xs">{v}</dd></div>
          ))}
        </dl>
      )}

      {d && <ConnectionModal open={reveal} onOpenChange={setReveal} orgId={org.id} dbId={dbId} />}
      {d && <DeleteModal open={confirmDel} onOpenChange={setConfirmDel} orgId={org.id} dbId={dbId} slug={d.slug} onDone={() => { qc.invalidateQueries({ queryKey: ["databases", org.id] }); router.replace("/databases"); }} />}
    </>
  );
}

function ConnectionModal({ open, onOpenChange, orgId, dbId }: { open: boolean; onOpenChange: (o: boolean) => void; orgId: string; dbId: string }) {
  const [copied, setCopied] = useState(false);
  const conn = useQuery({ queryKey: ["db-conn", orgId, dbId], enabled: open, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/connection", { params: { path: { orgId, dbId } } })) });
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Connection details"
      description="Revealing these is recorded in the audit log. Treat the password as a secret."
      footer={<Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>}>
      {conn.isError ? <ErrorBanner message={errorMessage(conn.error)} />
        : !conn.data ? <Skeleton className="h-24" />
        : <div className="space-y-2 text-xs">
            <div>
              <div className="label">Connection string</div>
              <div className="flex items-center gap-2 rounded border border-line-strong bg-surface-2 px-2 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono">{conn.data.connectionString}</code>
                <button aria-label="Copy" onClick={() => { navigator.clipboard?.writeText(conn.data!.connectionString).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {}); }}>{copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}</button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 font-mono">
              {[["host", conn.data.host ?? "—"], ["port", String(conn.data.port)], ["user", conn.data.username], ["database", conn.data.database], ["password", conn.data.password]].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2 rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">{k}</span><span className="truncate">{v}</span></div>
              ))}
            </div>
          </div>}
    </Modal>
  );
}

function DeleteModal({ open, onOpenChange, orgId, dbId, slug, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; orgId: string; dbId: string; slug: string; onDone: () => void }) {
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function del() {
    setBusy(true); setError(null);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/databases/{dbId}", { params: { path: { orgId, dbId } }, body: { confirmSlug: confirm } })); onDone(); }
    catch (e) { setError(errorMessage(e)); setBusy(false); }
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Delete this database?"
      description="The container and its data volume are permanently removed. This can't be undone."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" loading={busy} disabled={confirm !== slug} onClick={del}>Delete</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <Field label={`Type ${slug} to confirm`} htmlFor="d-confirm"><input id="d-confirm" className="input font-mono" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
    </Modal>
  );
}
