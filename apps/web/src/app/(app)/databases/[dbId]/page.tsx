"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Eye, Play, RotateCw, Square, Trash2, UploadCloud, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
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
  const backups = useQuery({ queryKey: ["database-backups", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/backups", { params: { path } })), enabled: !!q.data, refetchInterval: 5000 });
  const recoveryBackups = useQuery({ queryKey: ["organization-database-backups", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/database-backups", { params: { path: { orgId: org.id } } })), enabled: !!q.data && can("backups.manage") });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [restoreConsumersStopped, setRestoreConsumersStopped] = useState(false);
  const [crossBackupId, setCrossBackupId] = useState("");
  const [confirmCrossRestore, setConfirmCrossRestore] = useState(false);
  const [crossConsumersStopped, setCrossConsumersStopped] = useState(false);
  const [crossSourceFenced, setCrossSourceFenced] = useState(false);
  const [backupInterval, setBackupInterval] = useState("24");
  const [retentionCount, setRetentionCount] = useState("7");
  const [scheduleLoaded, setScheduleLoaded] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["database", org.id, dbId] });
  useEffect(() => {
    if (!scheduleLoaded && backups.data) {
      if (backups.data.schedule) {
        setBackupInterval(String(backups.data.schedule.intervalHours));
        setRetentionCount(String(backups.data.schedule.retentionCount));
      }
      setScheduleLoaded(true);
    }
  }, [backups.data, scheduleLoaded]);

  if (q.error instanceof ArctenApiError && q.error.status === 404) {
    return <div className="card px-6 py-14 text-center"><h1 className="text-sm font-semibold">Database not found</h1><Link href="/databases" className="mt-4 inline-block text-sm text-accent hover:underline">Back to databases</Link></div>;
  }
  const d = q.data;
  const operate = can("service.deploy");

  async function action(a: "start" | "stop" | "restart") {
    setBusy(a); setErr(null);
    try { await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/actions/{action}", { params: { path: { ...path, action: a } } })); refresh(); }
    catch (e) { setErr(errorMessage(e)); } finally { setBusy(null); }
  }

  async function createBackup() {
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/backups", { params: { path } }));
      await qc.invalidateQueries({ queryKey: ["database-backups", org.id, dbId] });
    } catch (e) { setBackupError(errorMessage(e)); } finally { setBackupBusy(false); }
  }

  async function restoreBackup() {
    if (!restoreId || !restoreConsumersStopped) return;
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/backups/{backupId}/restore", { params: { path: { ...path, backupId: restoreId } }, body: { confirm: true, targetConsumersStopped: true } }));
      setRestoreId(null);
      setRestoreConsumersStopped(false);
      await qc.invalidateQueries({ queryKey: ["database-backups", org.id, dbId] });
    } catch (e) { setBackupError(errorMessage(e)); } finally { setBackupBusy(false); }
  }

  async function deleteBackup(id: string) {
    if (!window.confirm("Delete this off-node backup permanently?")) return;
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/databases/{dbId}/backups/{backupId}", { params: { path: { ...path, backupId: id } } }));
      await qc.invalidateQueries({ queryKey: ["database-backups", org.id, dbId] });
    } catch (e) { setBackupError(errorMessage(e)); } finally { setBackupBusy(false); }
  }

  async function saveBackupSchedule(enabled: boolean) {
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/databases/{dbId}/backup-schedule", { params: { path }, body: { enabled, intervalHours: Number(backupInterval) as 24 | 168, retentionCount: Number(retentionCount) } }));
      await qc.invalidateQueries({ queryKey: ["database-backups", org.id, dbId] });
    } catch (e) { setBackupError(errorMessage(e)); } finally { setBackupBusy(false); }
  }

  async function restoreFromAnotherNode() {
    if (!crossBackupId || !crossConsumersStopped || !crossSourceFenced) return;
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/restore-from-backup", { params: { path }, body: { sourceBackupId: crossBackupId, confirm: true, targetConsumersStopped: true, sourceFenced: true } }));
      setConfirmCrossRestore(false);
      setCrossConsumersStopped(false);
      setCrossSourceFenced(false);
      await qc.invalidateQueries({ queryKey: ["database-backups", org.id, dbId] });
    } catch (e) { setBackupError(errorMessage(e)); } finally { setBackupBusy(false); }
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
            <p className="mt-1.5 text-sm text-muted">{d.engineName} {d.version} · {d.serverMode === "shared" ? "shared server" : "dedicated server"} · {d.projectName}{d.node ? ` · on ${d.node.name}` : ""}{d.address ? ` · ${d.address}` : ""}</p>
          </div>
          {operate && (
            <div className="flex flex-wrap gap-2">
              <Button icon={<Eye className="h-3.5 w-3.5" />} onClick={() => setReveal(true)}>Connection</Button>
              {d.serverMode === "dedicated" && (running
                ? <><Button icon={<RotateCw className="h-3.5 w-3.5" />} loading={busy === "restart"} onClick={() => action("restart")}>Restart</Button><Button icon={<Square className="h-3.5 w-3.5" />} loading={busy === "stop"} onClick={() => action("stop")}>Stop</Button></>
                : <Button variant="primary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === "start"} disabled={d.status === "node_offline"} onClick={() => action("start")}>Start</Button>)}
              <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDel(true)}>Delete</Button>
            </div>
          )}
        </div>
      )}
      {err && <div className="mb-4"><ErrorBanner message={err} /></div>}

      {d?.serverMode === "shared" && <div className="rounded-md border border-line bg-surface-2 px-3 py-2.5 text-xs text-muted">This database shares its engine server with other app databases. Server start and stop controls are managed at the shared server level to avoid interrupting other apps.</div>}

      {d && (
        <dl className="card grid grid-cols-2 gap-x-6 gap-y-2 p-4 text-[13px] sm:grid-cols-4">
          {[["Engine", `${d.engineName} ${d.version}`], ["Address", d.address ?? "—"], ["Database", d.engine === "redis" ? d.keyPrefix ?? "—" : d.dbName], ["Username", d.username], ["Node", d.node?.name ?? "—"], ["Memory", `${Math.round(d.memoryBytes / 1048576)} MiB`], ["CPU", `${(d.cpuMillis / 1000).toFixed(2)} vCPU`], ["Disk reservation", `${(d.diskBytes / 1073741824).toFixed(1)} GiB`], ["Port", String(d.port)]].map(([k, v]) => (
            <div key={k}><dt className="text-2xs uppercase tracking-wide text-subtle">{k}</dt><dd className="mt-0.5 truncate font-mono text-xs">{v}</dd></div>
          ))}
        </dl>
      )}

      {d && can("backups.manage") && <section className="card mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div><h2 className="text-[13px] font-semibold">Off-node backups</h2><p className="mt-0.5 text-xs text-muted">Logical dumps are uploaded to the configured backup bucket.</p></div>
          <Button size="sm" variant="secondary" icon={<UploadCloud className="h-3.5 w-3.5" />} loading={backupBusy && !restoreId} disabled={d.status !== "running"} onClick={() => void createBackup()}>Create backup</Button>
        </div>
        <div className="space-y-3 p-4">
          {backupError && <ErrorBanner message={backupError} />}
          {d.engine === "redis" && <p className="text-xs text-muted">Redis backups include only this database’s key prefix. Client pub/sub channels and server-wide configuration are not included.</p>}
          {<div className="flex flex-wrap items-end gap-3 rounded border border-line bg-surface-2 p-3">
            <label className="min-w-36 flex-1 text-xs text-subtle">Frequency<select className="input mt-1" value={backupInterval} onChange={(e) => setBackupInterval(e.target.value)}><option value="24">Daily</option><option value="168">Weekly</option></select></label>
            <label className="w-28 text-xs text-subtle">Keep backups<input className="input mt-1" type="number" min={1} max={100} value={retentionCount} onChange={(e) => setRetentionCount(e.target.value)} /></label>
            {backups.data?.schedule?.enabled
              ? <Button size="sm" variant="secondary" loading={backupBusy} onClick={() => void saveBackupSchedule(false)}>Pause schedule</Button>
              : <Button size="sm" variant="secondary" loading={backupBusy} onClick={() => void saveBackupSchedule(true)}>Enable schedule</Button>}
          </div>}
          {backups.data?.lastRestore && <p className="text-xs text-muted">Latest restore: {backups.data.lastRestore.status}{backups.data.lastRestore.error ? ` · ${backups.data.lastRestore.error}` : ""}</p>}
          {d.status === "running" && <div className="flex flex-wrap items-end gap-3 rounded border border-line bg-surface-2 p-3">
            <label className="min-w-52 flex-1 text-xs text-subtle">Recover from another node<select className="input mt-1" value={crossBackupId} onChange={(e) => setCrossBackupId(e.target.value)}>
              <option value="">Choose a compatible backup</option>
              {recoveryBackups.data?.items.filter((x) => x.databaseId !== d.id && x.nodeId !== d.node?.id && x.engine === d.engine && x.version === d.version).map((x) => <option key={x.backupId} value={x.backupId}>{x.databaseName} · {x.nodeName ?? "source node"} · {new Date(x.createdAt).toLocaleString()}</option>)}
            </select></label>
            <Button size="sm" variant="secondary" disabled={!crossBackupId || backupBusy} onClick={() => setConfirmCrossRestore(true)}>Recover to this database</Button>
          </div>}
          {backups.data?.items.length ? backups.data.items.map((backup) => <div key={backup.id} className="flex flex-wrap items-center gap-3 rounded border border-line px-3 py-2.5">
            <div className="min-w-0 flex-1"><div className="font-mono text-xs">{backup.id}</div><div className="mt-0.5 text-2xs text-muted">{backup.status} · {backup.sizeBytes == null ? "size pending" : `${(backup.sizeBytes / 1048576).toFixed(1)} MiB`} · {backup.offsite ? "off-node" : "local only"}{backup.error ? ` · ${backup.error}` : ""}</div></div>
            {backup.status === "succeeded" && backup.offsite && <Button size="sm" variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={d.status !== "running" || backupBusy} onClick={() => setRestoreId(backup.id)}>Restore</Button>}
            {backup.status !== "running" && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Delete backup ${backup.id}`} disabled={backupBusy} onClick={() => void deleteBackup(backup.id)}>Delete</Button>}
          </div>) : !backups.isLoading && <p className="text-[13px] text-muted">No off-node backups yet.</p>}
        </div>
      </section>}

      {d && <ConnectionModal open={reveal} onOpenChange={setReveal} orgId={org.id} dbId={dbId} />}
      <Modal open={!!restoreId} onOpenChange={(open) => { if (!open) { setRestoreId(null); setRestoreConsumersStopped(false); } }} title="Restore this database?" description="This replaces the current contents with the selected backup. Confirm that applications are stopped or in maintenance before continuing." footer={<><Button variant="ghost" onClick={() => { setRestoreId(null); setRestoreConsumersStopped(false); }}>Cancel</Button><Button variant="danger" loading={backupBusy} disabled={!restoreConsumersStopped} onClick={() => void restoreBackup()}>Restore database</Button></>}>
        <p className="text-xs text-muted">Backup <code className="font-mono">{restoreId}</code> will be checksum-verified before applying.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={restoreConsumersStopped} onChange={(e) => setRestoreConsumersStopped(e.target.checked)} /><span>I have stopped or placed every application using this database in maintenance.</span></label>
      </Modal>
      <Modal open={confirmCrossRestore} onOpenChange={(open) => { setConfirmCrossRestore(open); if (!open) { setCrossConsumersStopped(false); setCrossSourceFenced(false); } }} title="Recover onto this node?" description="This replaces the target from a compatible off-node backup. Stop target consumers and fence the source before switching traffic to the recovered copy." footer={<><Button variant="ghost" onClick={() => { setConfirmCrossRestore(false); setCrossConsumersStopped(false); setCrossSourceFenced(false); }}>Cancel</Button><Button variant="danger" loading={backupBusy} disabled={!crossConsumersStopped || !crossSourceFenced} onClick={() => void restoreFromAnotherNode()}>Recover database</Button></>}>
        <p className="text-xs text-muted">The backup is checksum-verified and the target's existing contents will be replaced. After recovery, update applications to use this target's connection.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={crossConsumersStopped} onChange={(e) => setCrossConsumersStopped(e.target.checked)} /><span>I have stopped or placed every application using the target database in maintenance.</span></label>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={crossSourceFenced} onChange={(e) => setCrossSourceFenced(e.target.checked)} /><span>The source is stopped or its host has been externally fenced, and I will redirect traffic only after recovery is ready.</span></label>
      </Modal>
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
              {[["host", conn.data.host ?? "—"], ["port", String(conn.data.port)], ["user", conn.data.username], ["database", conn.data.database], ...(conn.data.keyPrefix ? [["key prefix", conn.data.keyPrefix] as string[]] : []), ["password", conn.data.password]].map(([k, v]) => (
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
      description="The database and all of its data are permanently removed. This can't be undone."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" loading={busy} disabled={confirm !== slug} onClick={del}>Delete</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <Field label={`Type ${slug} to confirm`} htmlFor="d-confirm"><input id="d-confirm" className="input font-mono" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
    </Modal>
  );
}
