"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, Check, ChevronRight, Copy, Download, Eye, Play, RotateCw, Square, Trash2, UploadCloud, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, Skeleton } from "@/components/ui";
import { TransferDatabase } from "@/components/transfer-database";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const TONE: Record<string, "ok" | "warn" | "danger" | "accent" | undefined> = {
  running: "ok", provisioning: "accent", starting: "accent", stopping: "accent", stopped: undefined, failed: "danger", node_offline: "warn", unknown: undefined,
};

export default function DatabasePage() {
  const { dbId } = useParams<{ dbId: string }>();
  const { org, user } = useOrg();
  const qc = useQueryClient();
  const router = useRouter();
  const path = { orgId: org.id, dbId };
  const q = useQuery({ queryKey: ["database", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}", { params: { path } })), refetchInterval: 4000 });
  const access = useResourceAccess("project", q.data?.projectId ?? "");
  const replicas = useQuery({ queryKey: ["database-replica", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/replicas", { params: { path } })), enabled: !!q.data && q.data.engine === "postgres" && q.data.serverMode === "shared" && access.has("service.view"), refetchInterval: 10_000 });
  const replicaTargets = useQuery({ queryKey: ["database-replica-targets", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/replica-targets", { params: { path } })), enabled: !!q.data && q.data.engine === "postgres" && q.data.serverMode === "shared" && access.has("service.deploy") });
  const backups = useQuery({ queryKey: ["database-backups", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/backups", { params: { path } })), enabled: !!q.data && access.has("service.view"), refetchInterval: 5000 });
  const recoveryBackups = useQuery({ queryKey: ["organization-database-backups", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/database-backups", { params: { path: { orgId: org.id } } })), enabled: !!q.data && access.has("backups.restore") });
  const imports = useQuery({ queryKey: ["database-imports", org.id, dbId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases/{dbId}/imports", { params: { path } })), enabled: !!q.data && access.has("service.deploy"), refetchInterval: 5000 });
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
  const [replicaTargetId, setReplicaTargetId] = useState("");
  const [replicaBusy, setReplicaBusy] = useState(false);
  const [autoFailoverBusy, setAutoFailoverBusy] = useState(false);
  const [replicaError, setReplicaError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discardConfirmed, setDiscardConfirmed] = useState(false);
  const [confirmPromotion, setConfirmPromotion] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [importConn, setImportConn] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [sourceFenced, setSourceFenced] = useState(false);
  const [dataLossAccepted, setDataLossAccepted] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  const [limitCpu, setLimitCpu] = useState("");
  const [limitMemory, setLimitMemory] = useState("");
  const [limitsBusy, setLimitsBusy] = useState(false);
  const [limitsError, setLimitsError] = useState<string | null>(null);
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
    return <div className="card px-6 py-14 text-center"><h1 className="text-sm font-semibold">Database not found</h1><Link href="/databases" className="mt-4 inline-block text-sm text-accent-text hover:underline">Back to databases</Link></div>;
  }
  const d = q.data;
  const canDeploy = access.has("service.deploy");
  const canManageBackups = access.has("backups.manage");
  const canRestoreBackups = access.has("backups.restore");

  async function action(a: "start" | "stop" | "restart") {
    setBusy(a); setErr(null);
    try { await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/actions/{action}", { params: { path: { ...path, action: a } } })); refresh(); }
    catch (e) { setErr(errorMessage(e)); } finally { setBusy(null); }
  }

  // A shared server's limits cover every project's databases on the node, so only platform admins change them.
  const canChangeLimits = d?.serverMode === "shared" && user.platformRole !== "none";
  const limitCpuMillis = Math.round(Number(limitCpu) * 1000);
  const limitMemoryMiB = Number(limitMemory);
  const limitsValid = limitCpu.trim() !== "" && limitMemory.trim() !== "" && limitCpuMillis >= 100 && limitCpuMillis <= 32000
    && Number.isInteger(limitMemoryMiB) && limitMemoryMiB >= 64 && limitMemoryMiB <= 65536;

  function openLimits() {
    if (!d) return;
    setLimitCpu(String(d.cpuMillis / 1000));
    setLimitMemory(String(Math.round(d.memoryBytes / 1048576)));
    setLimitsError(null);
    setShowLimits(true);
  }

  async function saveLimits() {
    if (!limitsValid) return;
    setLimitsBusy(true); setLimitsError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/databases/{dbId}/server-limits", { params: { path }, body: { cpuMillis: limitCpuMillis, memoryBytes: limitMemoryMiB * 1048576 } }));
      setShowLimits(false);
      await refresh();
    } catch (e) { setLimitsError(errorMessage(e)); } finally { setLimitsBusy(false); }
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

  async function protectBackup(id: string, protect: boolean) {
    setBackupBusy(true); setBackupError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/databases/{dbId}/backups/{backupId}/protection", { params: { path: { ...path, backupId: id } }, body: { protected: protect } }));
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

  async function createReplica() {
    if (!replicaTargetId) return;
    setReplicaBusy(true); setReplicaError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/replicas", { params: { path }, body: { targetNodeId: replicaTargetId } }));
      setReplicaTargetId("");
      await qc.invalidateQueries({ queryKey: ["database-replica", org.id, dbId] });
    } catch (e) { setReplicaError(errorMessage(e)); } finally { setReplicaBusy(false); }
  }

  async function setAutoFailover(enabled: boolean) {
    if (enabled && !window.confirm("Automatic promotion can lose transactions that never reached the asynchronous standby. Arcten will promote only while both node agents are connected and the primary confirms it has stopped. Continue?")) return;
    setAutoFailoverBusy(true); setReplicaError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/databases/{dbId}/replicas/auto-failover", { params: { path }, body: { enabled, ...(enabled ? { confirmPossibleDataLoss: true as const } : {}) } }));
      await qc.invalidateQueries({ queryKey: ["database-replica", org.id, dbId] });
    } catch (e) { setReplicaError(errorMessage(e)); } finally { setAutoFailoverBusy(false); }
  }

  async function promoteReplica() {
    if (!sourceFenced || !dataLossAccepted) return;
    setReplicaBusy(true); setReplicaError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/replicas/promote", { params: { path }, body: { sourceFenced: true, acceptPossibleDataLoss: true } }));
      setConfirmPromotion(false); setSourceFenced(false); setDataLossAccepted(false);
      await qc.invalidateQueries({ queryKey: ["database-replica", org.id, dbId] });
      await qc.invalidateQueries({ queryKey: ["database", org.id, dbId] });
    } catch (e) { setReplicaError(errorMessage(e)); } finally { setReplicaBusy(false); }
  }

  async function discardFailedReplica() {
    if (!discardConfirmed) return;
    setReplicaBusy(true); setReplicaError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/replicas/discard", { params: { path }, body: { confirm: true } }));
      setConfirmDiscard(false); setDiscardConfirmed(false);
      await qc.invalidateQueries({ queryKey: ["database-replica", org.id, dbId] });
      await qc.invalidateQueries({ queryKey: ["database-replica-targets", org.id, dbId] });
    } catch (e) { setReplicaError(errorMessage(e)); } finally { setReplicaBusy(false); }
  }

  async function startImport() {
    if (!importConn.trim()) return;
    setImportBusy(true); setImportError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/databases/{dbId}/import", { params: { path }, body: { connectionString: importConn.trim(), confirm: true } as never }));
      setShowImport(false); setImportConn("");
      await qc.invalidateQueries({ queryKey: ["database-imports", org.id, dbId] });
    } catch (e) { setImportError(errorMessage(e)); } finally { setImportBusy(false); }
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
          {(access.has("service.secrets.manage") || access.has("service.start") || access.has("service.stop") || access.has("service.restart") || access.has("service.delete")) && (
            <div className="flex flex-wrap gap-2">
              {access.has("service.secrets.manage") && <Button icon={<Eye className="h-3.5 w-3.5" />} onClick={() => setReveal(true)}>Connection</Button>}
              {d.serverMode === "dedicated" && (running
                ? <>{access.has("service.restart") && <Button icon={<RotateCw className="h-3.5 w-3.5" />} loading={busy === "restart"} onClick={() => action("restart")}>Restart</Button>}{access.has("service.stop") && <Button icon={<Square className="h-3.5 w-3.5" />} loading={busy === "stop"} onClick={() => action("stop")}>Stop</Button>}</>
                : access.has("service.start") && <Button variant="primary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === "start"} disabled={d.status === "node_offline"} onClick={() => action("start")}>Start</Button>)}
              {access.has("service.delete") && <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDel(true)}>Delete</Button>}
            </div>
          )}
        </div>
      )}
      {err && <div className="mb-4"><ErrorBanner message={err} /></div>}

      {d?.serverMode === "shared" && <div className="rounded-md border border-line bg-surface-2 px-3 py-2.5 text-xs text-muted">This database shares its engine server with other app databases. Server start and stop controls are managed at the shared server level to avoid interrupting other apps.</div>}

      {d?.engine === "postgres" && d.serverMode === "shared" && <section className="card mt-4">
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-[13px] font-semibold">PostgreSQL standby</h2>
          <p className="mt-0.5 text-xs text-muted">Physical replication keeps a full copy of this shared PostgreSQL server on another node. Promotion is manual; applications must use the new connection after promotion.</p>
        </div>
        <div className="space-y-3 p-4">
          {replicaError && <ErrorBanner message={replicaError} />}
          {replicas.isLoading ? <Skeleton className="h-12" /> : replicas.data?.replica ? <div className="rounded border border-line bg-surface-2 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={replicas.data.replica.status === "streaming" ? "ok" : ["failed", "lagging"].includes(replicas.data.replica.status) ? "warn" : "accent"}>{replicas.data.replica.status}</Badge>
              <span className="text-[13px]">{replicas.data.replica.primaryNodeName} → {replicas.data.replica.replicaNodeName}</span>
            </div>
            <div className="mt-1 text-xs text-muted">
              Standby endpoint: <code className="font-mono">{replicas.data.replica.address ?? "unavailable"}:{replicas.data.replica.port}</code>
              {replicas.data.replica.lagBytes != null && <> · {replicas.data.replica.lagBytes.toLocaleString()} bytes behind</>}
              {replicas.data.replica.lastError && <span className="text-danger"> · {replicas.data.replica.lastError}</span>}
            </div>
            {replicas.data.replica.status === "promoted" && replicas.data.replica.primaryRetirementState !== "stopped" && <div className="mt-3 rounded border border-danger/30 bg-danger/[.07] px-3 py-2 text-xs text-danger" role="alert">
              The old primary is not confirmed stopped ({replicas.data.replica.primaryRetirementPending ? "stop in progress" : replicas.data.replica.primaryRetirementState}). Keep its external fence in place until Arcten reports it stopped.
            </div>}
            {replicas.data.replica.status === "promoted" && replicas.data.replica.primaryRetirementState === "stopped" && <p className="mt-2 text-xs text-success">Arcten confirmed the old primary is stopped.</p>}
            <p className="mt-1 text-2xs text-subtle">Updated {new Date(replicas.data.replica.updatedAt).toLocaleString()}</p>
            <div className="mt-3 rounded border border-line bg-surface-2 p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><p className="text-xs font-medium">Shared server automatic failover</p><p className="mt-0.5 text-2xs text-subtle">Applies to every logical database on this PostgreSQL server. State: {replicas.data.replica.autoFailoverState.replaceAll("_", " ")}{replicas.data.replica.autoFailoverEnabled ? " · armed" : ""}</p></div>
                {canDeploy && ["streaming", "lagging"].includes(replicas.data.replica.status) && <Button size="sm" variant={replicas.data.replica.autoFailoverEnabled ? "secondary" : "primary"} loading={autoFailoverBusy} disabled={replicaBusy} onClick={() => void setAutoFailover(!replicas.data.replica!.autoFailoverEnabled)}>{replicas.data.replica.autoFailoverEnabled ? "Disarm" : "Arm automatic failover"}</Button>}
              </div>
              {replicas.data.replica.autoFailoverError && <p className="mt-2 text-xs text-danger">{replicas.data.replica.autoFailoverError}</p>}
              <p className="mt-2 text-2xs text-subtle">Arcten promotes only after both nodes remain reachable, the primary confirms it has stopped, and the standby confirms it replayed all received WAL. If the primary node is unreachable, external fencing and manual promotion are still required. Async replication can lose transactions that never reached the standby.</p>
            </div>
            {canDeploy && ["streaming", "lagging"].includes(replicas.data.replica.status) && <Button className="mt-3" size="sm" variant="danger" disabled={replicaBusy} onClick={() => setConfirmPromotion(true)}>Promote standby</Button>}
            {canDeploy && replicas.data.replica.canDiscard && <Button className="mt-3" size="sm" variant="danger" disabled={replicaBusy} onClick={() => setConfirmDiscard(true)}>Discard failed standby</Button>}
          </div> : <p className="text-[13px] text-muted">No physical standby is configured for this server.</p>}
          {canDeploy && !replicas.isLoading && !replicas.data?.replica && <div className="flex flex-wrap items-end gap-3 rounded border border-line bg-surface-2 p-3">
            <label className="min-w-52 flex-1 text-xs text-subtle">Standby node<select className="input mt-1" value={replicaTargetId} onChange={(e) => setReplicaTargetId(e.target.value)} disabled={replicaBusy}>
              <option value="">Choose a connected WireGuard node</option>
              {replicaTargets.data?.items.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
            </select></label>
            <Button size="sm" variant="secondary" loading={replicaBusy} disabled={!replicaTargetId || !replicaTargets.data?.items.length} onClick={() => void createReplica()}>Create standby</Button>
            {!replicaTargets.isLoading && !replicaTargets.data?.items.length && <p className="basis-full text-2xs text-subtle">No eligible node is currently hosting this organisation’s workloads with WireGuard workload routing enabled and a free shared PostgreSQL slot.</p>}
          </div>}
          <p className="text-2xs text-subtle">Replication is asynchronous. A promotion during a source outage may lose transactions that had not reached the standby. Keep an external fence active until Arcten confirms the old primary is stopped. Bound services receive the promoted endpoint and are redeployed; clients using copied connection strings require a manual update.</p>
        </div>
      </section>}

      {d && (
        <dl className="card grid grid-cols-2 gap-x-6 gap-y-2 p-4 text-[13px] sm:grid-cols-4">
          {[["Engine", `${d.engineName} ${d.version}`], ["Address", d.address ?? "—"], ["Database", d.engine === "redis" ? d.keyPrefix ?? "—" : d.dbName], ["Username", d.username], ["Node", d.node?.name ?? "—"], ["Memory", `${Math.round(d.memoryBytes / 1048576)} MiB`], ["CPU", `${(d.cpuMillis / 1000).toFixed(2)} vCPU`], ["Disk reservation", `${(d.diskBytes / 1073741824).toFixed(1)} GiB`], ["Data quota", d.storageQuotaState === "enforced" ? "Enforced" : d.storageQuotaState === "pending" ? "Applying" : "Unavailable"], ["Port", String(d.port)]].map(([k, v]) => (
            <div key={k}><dt className="text-2xs uppercase tracking-wide text-subtle">{k}</dt><dd className="mt-0.5 truncate font-mono text-xs">{v}</dd></div>
          ))}
        </dl>
      )}
      {canChangeLimits && <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-2xs text-subtle">Memory and CPU are shared by every database on this server.</p>
        <Button size="sm" variant="secondary" disabled={!d?.node?.connected} onClick={openLimits}>Change limits</Button>
      </div>}
      {canChangeLimits && <Modal open={showLimits} onOpenChange={(open) => { setShowLimits(open); if (!open) setLimitsError(null); }} title="Change server limits"
        description="These limits apply to the whole shared server, so every database on it gets them. They take effect straight away, without a restart."
        footer={<><Button variant="ghost" onClick={() => setShowLimits(false)}>Cancel</Button><Button loading={limitsBusy} disabled={!limitsValid} onClick={() => void saveLimits()}>Save limits</Button></>}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="CPU (vCPU)" htmlFor="limit-cpu" hint="0.1 to 32">
            <input id="limit-cpu" className="input" type="number" inputMode="decimal" min={0.1} max={32} step={0.1} value={limitCpu} onChange={(e) => setLimitCpu(e.target.value)} disabled={limitsBusy} />
          </Field>
          <Field label="Memory (MiB)" htmlFor="limit-memory" hint="64 to 65536">
            <input id="limit-memory" className="input" type="number" inputMode="numeric" min={64} max={65536} step={64} value={limitMemory} onChange={(e) => setLimitMemory(e.target.value)} disabled={limitsBusy} />
          </Field>
        </div>
        <p className="mt-3 text-xs text-muted">More memory only helps once the database engine is set to use it. Memory can't be lowered below what the server is using now, plus a little room.</p>
        {limitsError && <div className="mt-3"><ErrorBanner message={limitsError} /></div>}
      </Modal>}
      {d?.storageQuotaError && <div className="mt-2 rounded border border-danger/30 bg-danger/[.07] px-3 py-2 text-xs text-danger" role="status">Storage quota: {d.storageQuotaError}</div>}
      {d?.storageQuotaState === "unavailable" && <p className="mt-2 text-2xs text-subtle">Hard database-volume quotas require Docker storage on XFS with project quotas enabled and the updated node installer.</p>}

      {d && canDeploy && <section className="card mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div><h2 className="text-[13px] font-semibold">Data imports</h2><p className="mt-0.5 text-xs text-muted">Import data from an external database. The source password is encrypted and discarded after the import completes.</p></div>
          <Button size="sm" variant="secondary" icon={<Download className="h-3.5 w-3.5" />} disabled={d.status !== "running"} onClick={() => { setImportError(null); setShowImport(true); }}>Import data</Button>
        </div>
        <div className="space-y-3 p-4">
          {imports.data?.items.length ? imports.data.items.map((imp: { id: string; engine: string; sourceHost: string; status: string; error?: string | null; createdAt: string; finishedAt?: string | null }) => (
            <div key={imp.id} className="flex flex-wrap items-center gap-3 rounded border border-line px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-xs">{imp.sourceHost}</div>
                <div className="mt-0.5 text-2xs text-muted">
                  <Badge tone={imp.status === "succeeded" ? "ok" : imp.status === "failed" ? "danger" : "accent"}>{imp.status}</Badge>
                  {" "}{imp.engine} · {new Date(imp.createdAt).toLocaleString()}
                  {imp.finishedAt && ` · finished ${new Date(imp.finishedAt).toLocaleString()}`}
                  {imp.error && <span className="text-danger"> · {imp.error}</span>}
                </div>
              </div>
            </div>
          )) : !imports.isLoading && <p className="text-[13px] text-muted">No imports yet.</p>}
        </div>
      </section>}

      {canDeploy && <Modal open={showImport} onOpenChange={(open) => { setShowImport(open); if (!open) { setImportConn(""); setImportError(null); } }} title="Import from external database"
        description={`Paste the connection string for the external ${d?.engineName ?? "database"} to import its data into this database.`}
        footer={<><Button variant="ghost" onClick={() => setShowImport(false)}>Cancel</Button><Button variant="primary" loading={importBusy} disabled={!importConn.trim()} onClick={() => void startImport()}>Start import</Button></>}>
        {importError && <div className="mb-3"><ErrorBanner message={importError} /></div>}
        <Field label="Connection string" htmlFor="imp-conn" hint={d?.engine === "redis" ? "redis://user:pass@host:6379/0" : `${d?.engine === "postgres" ? "postgresql" : d?.engine}://user:pass@host:port/dbname`}>
          <input id="imp-conn" className="input font-mono text-xs" value={importConn} onChange={(e) => setImportConn(e.target.value)} placeholder={d?.engine === "redis" ? "redis://user:pass@host:6379/0" : `${d?.engine === "postgres" ? "postgresql" : d?.engine}://user:pass@host:port/dbname`} autoFocus />
        </Field>
        <p className="mt-3 text-xs text-muted">{d?.engine === "redis" ? "Every key already in this database is replaced." : "Tables with the same name are replaced. Other tables stay."} The source is only read, so it doesn't change. Stop the app that uses the source first, or newer changes won't be copied.{d?.engine !== "redis" && " If the source has no encryption, add ?ssl=false to the end."}</p>
      </Modal>}

      {d && (canManageBackups || canRestoreBackups) && <section className="card mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div><h2 className="text-[13px] font-semibold">Off-node backups</h2><p className="mt-0.5 text-xs text-muted">Logical dumps are uploaded to the configured backup bucket. Protect a completed copy to exclude it from retention; release protection before deleting.</p></div>
          {canManageBackups && <Button size="sm" variant="secondary" icon={<UploadCloud className="h-3.5 w-3.5" />} loading={backupBusy && !restoreId} disabled={d.status !== "running"} onClick={() => void createBackup()}>Create backup</Button>}
        </div>
        <div className="space-y-3 p-4">
          {backupError && <ErrorBanner message={backupError} />}
          {d.engine === "redis" && <p className="text-xs text-muted">Redis backups include only this database’s key prefix. Client pub/sub channels and server-wide configuration are not included.</p>}
          {canManageBackups && <div className="flex flex-wrap items-end gap-3 rounded border border-line bg-surface-2 p-3">
            <label className="min-w-36 flex-1 text-xs text-subtle">Frequency<select className="input mt-1" value={backupInterval} onChange={(e) => setBackupInterval(e.target.value)}><option value="24">Daily</option><option value="168">Weekly</option></select></label>
            <label className="w-28 text-xs text-subtle">Keep backups<input className="input mt-1" type="number" min={1} max={100} value={retentionCount} onChange={(e) => setRetentionCount(e.target.value)} /></label>
            {backups.data?.schedule?.enabled
              ? <Button size="sm" variant="secondary" loading={backupBusy} onClick={() => void saveBackupSchedule(false)}>Pause schedule</Button>
              : <Button size="sm" variant="secondary" loading={backupBusy} onClick={() => void saveBackupSchedule(true)}>Enable schedule</Button>}
          </div>}
          {backups.data?.lastRestore && <p className="text-xs text-muted">Latest restore: {backups.data.lastRestore.status}{backups.data.lastRestore.error ? ` · ${backups.data.lastRestore.error}` : ""}</p>}
          {canRestoreBackups && d.status === "running" && <div className="flex flex-wrap items-end gap-3 rounded border border-line bg-surface-2 p-3">
            <label className="min-w-52 flex-1 text-xs text-subtle">Recover from another node<select className="input mt-1" value={crossBackupId} onChange={(e) => setCrossBackupId(e.target.value)}>
              <option value="">Choose a compatible backup</option>
              {recoveryBackups.data?.items.filter((x) => x.databaseId !== d.id && x.nodeId !== d.node?.id && x.engine === d.engine && x.version === d.version).map((x) => <option key={x.backupId} value={x.backupId}>{x.databaseName} · {x.nodeName ?? "source node"} · {new Date(x.createdAt).toLocaleString()}</option>)}
            </select></label>
            <Button size="sm" variant="secondary" disabled={!crossBackupId || backupBusy} onClick={() => setConfirmCrossRestore(true)}>Recover to this database</Button>
          </div>}
          {backups.data?.items.length ? backups.data.items.map((backup) => <div key={backup.id} className="flex flex-wrap items-center gap-3 rounded border border-line px-3 py-2.5">
            <div className="min-w-0 flex-1"><div className="font-mono text-xs">{backup.id}</div><div className="mt-0.5 text-2xs text-muted">{backup.status} · {backup.sizeBytes == null ? "size pending" : `${(backup.sizeBytes / 1048576).toFixed(1)} MiB`} · {backup.offsite ? "off-node" : "local only"}{backup.error ? ` · ${backup.error}` : ""}</div></div>
            {backup.protectedAt && <Badge tone="warn">Protected recovery point</Badge>}
            {canRestoreBackups && backup.status === "succeeded" && backup.offsite && <Button size="sm" variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={d.status !== "running" || backupBusy} onClick={() => setRestoreId(backup.id)}>Restore</Button>}
            {canManageBackups && backup.status === "succeeded" && backup.offsite && <Button size="sm" variant="ghost" icon={<Bookmark className="h-3.5 w-3.5" />} disabled={backupBusy} onClick={() => void protectBackup(backup.id, !backup.protectedAt)}>{backup.protectedAt ? "Release" : "Protect"}</Button>}
            {canManageBackups && backup.status !== "running" && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Delete backup ${backup.id}`} disabled={backupBusy || !!backup.protectedAt} onClick={() => void deleteBackup(backup.id)}>Delete</Button>}
          </div>) : !backups.isLoading && <p className="text-[13px] text-muted">No off-node backups yet.</p>}
        </div>
      </section>}

      {d && access.has("service.secrets.manage") && <ConnectionModal open={reveal} onOpenChange={setReveal} orgId={org.id} dbId={dbId} />}
      {canRestoreBackups && <Modal open={!!restoreId} onOpenChange={(open) => { if (!open) { setRestoreId(null); setRestoreConsumersStopped(false); } }} title="Restore this database?" description="This replaces the current contents with the selected backup. Confirm that applications are stopped or in maintenance before continuing." footer={<><Button variant="ghost" onClick={() => { setRestoreId(null); setRestoreConsumersStopped(false); }}>Cancel</Button><Button variant="danger" loading={backupBusy} disabled={!restoreConsumersStopped} onClick={() => void restoreBackup()}>Restore database</Button></>}>
        <p className="text-xs text-muted">Backup <code className="font-mono">{restoreId}</code> will be checksum-verified before applying.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={restoreConsumersStopped} onChange={(e) => setRestoreConsumersStopped(e.target.checked)} /><span>I have stopped or placed every application using this database in maintenance.</span></label>
      </Modal>}
      {canRestoreBackups && <Modal open={confirmCrossRestore} onOpenChange={(open) => { setConfirmCrossRestore(open); if (!open) { setCrossConsumersStopped(false); setCrossSourceFenced(false); } }} title="Recover onto this node?" description="This replaces the target from a compatible off-node backup. Stop target consumers and fence the source before switching traffic to the recovered copy." footer={<><Button variant="ghost" onClick={() => { setConfirmCrossRestore(false); setCrossConsumersStopped(false); setCrossSourceFenced(false); }}>Cancel</Button><Button variant="danger" loading={backupBusy} disabled={!crossConsumersStopped || !crossSourceFenced} onClick={() => void restoreFromAnotherNode()}>Recover database</Button></>}>
        <p className="text-xs text-muted">The backup is checksum-verified and the target's existing contents will be replaced. After recovery, update applications to use this target's connection.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={crossConsumersStopped} onChange={(e) => setCrossConsumersStopped(e.target.checked)} /><span>I have stopped or placed every application using the target database in maintenance.</span></label>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={crossSourceFenced} onChange={(e) => setCrossSourceFenced(e.target.checked)} /><span>The source is stopped or its host has been externally fenced, and I will redirect traffic only after recovery is ready.</span></label>
      </Modal>}
      {canDeploy && <Modal open={confirmPromotion} onOpenChange={(open) => { setConfirmPromotion(open); if (!open) { setSourceFenced(false); setDataLossAccepted(false); } }} title="Promote PostgreSQL standby?" description="Promotion makes the standby writable and redirects Arcten database records to its node. Update every application connection before resuming traffic." footer={<><Button variant="ghost" onClick={() => setConfirmPromotion(false)}>Cancel</Button><Button variant="danger" loading={replicaBusy} disabled={!sourceFenced || !dataLossAccepted} onClick={() => void promoteReplica()}>Promote standby</Button></>}>
        <p className="text-xs text-muted">If the old primary is connected, Arcten attempts to stop its shared server and checks that the standby has replayed all received WAL. If the old primary is unreachable, you must fence that host outside Arcten before proceeding.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={sourceFenced} onChange={(e) => setSourceFenced(e.target.checked)} /><span>I confirm the old primary cannot accept writes; I will externally fence its host if Arcten cannot reach it.</span></label>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={dataLossAccepted} onChange={(e) => setDataLossAccepted(e.target.checked)} /><span>I accept that writes not received by the standby may be lost.</span></label>
      </Modal>}
      {canDeploy && <Modal open={confirmDiscard} onOpenChange={(open) => { setConfirmDiscard(open); if (!open) setDiscardConfirmed(false); }} title="Discard failed standby?" description="This deletes the failed standby's container and data volume, then revokes its replication slot and account on the primary. The primary databases are not removed." footer={<><Button variant="ghost" onClick={() => setConfirmDiscard(false)}>Cancel</Button><Button variant="danger" loading={replicaBusy} disabled={!discardConfirmed} onClick={() => void discardFailedReplica()}>Discard standby</Button></>}>
        <p className="text-xs text-muted">Both nodes must be connected so Arcten can remove the standby data and revoke its access on the primary. After cleanup, you can create a fresh standby.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={discardConfirmed} onChange={(e) => setDiscardConfirmed(e.target.checked)} /><span>I understand this permanently deletes the failed standby copy. The primary remains intact.</span></label>
      </Modal>}
      {d && access.has("service.delete") && <TransferDatabase database={{ id: d.id, name: d.name, slug: d.slug }} />}
      {d && access.has("service.delete") && <DeleteModal open={confirmDel} onOpenChange={setConfirmDel} orgId={org.id} dbId={dbId} slug={d.slug} onDone={() => { qc.invalidateQueries({ queryKey: ["databases", org.id] }); router.replace("/databases"); }} />}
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
