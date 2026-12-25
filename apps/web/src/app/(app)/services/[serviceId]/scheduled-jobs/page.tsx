"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, Clock3, Pause, Play, Plus, Trash2 } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { fmtBytes } from "@/components/charts";
import { Button, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function ScheduledJobsPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const { service } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", serviceId);
  const canManage = access.has("service.settings.edit");
  const canRun = access.has("service.deploy");
  const canBackUp = access.has("backups.manage");
  const canRestore = access.has("backups.restore");
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 * * * *");
  const [timeZone, setTimeZone] = useState("UTC");
  const [command, setCommand] = useState("");
  const [persistentMountPath, setPersistentMountPath] = useState("");
  const [quotaEnabled, setQuotaEnabled] = useState(true);
  const [dataLimitGiB, setDataLimitGiB] = useState("10");
  const [dataLimitInodes, setDataLimitInodes] = useState("100000");
  const [timeoutSeconds, setTimeoutSeconds] = useState("600");
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [backupSettings, setBackupSettings] = useState<Record<string, { enabled: boolean; intervalHours: 24 | 168; retentionCount: number }>>({});
  const [usage, setUsage] = useState<Record<string, { initialized: boolean; allocatedBytes: number; inodeCount: number; sampledAt: string }>>({});
  const [editing, setEditing] = useState<{ id: string; name: string; cron: string; timeZone: string; command: string; timeoutSeconds: number; maxConcurrentRuns: number; persistentMountPath: string; dataLimitGiB: string; dataLimitInodes: string; quotaEnabled: boolean } | null>(null);
  useEffect(() => { setTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"); }, []);
  const jobs = useQuery({
    queryKey: ["scheduled-jobs", org.id, serviceId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs", { params: { path: { orgId: org.id, serviceId } } })),
    refetchInterval: 10_000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["scheduled-jobs", org.id, serviceId] });
  async function create(e: FormEvent) {
    e.preventDefault(); setBusy("create"); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs", {
        params: { path: { orgId: org.id, serviceId } },
        body: { name, cron, timeZone, command, timeoutSeconds: Number(timeoutSeconds), maxConcurrentRuns: Number(maxConcurrentRuns), persistentMountPath: persistentMountPath.trim() || null, persistentDataLimitBytes: persistentMountPath.trim() && quotaEnabled ? Math.round(Number(dataLimitGiB) * 1024 ** 3) : null, persistentDataLimitInodes: persistentMountPath.trim() && quotaEnabled ? Number(dataLimitInodes) : null, enabled: true },
      }));
      setName(""); setCommand(""); setPersistentMountPath(""); setMaxConcurrentRuns("1"); refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function toggle(id: string, enabled: boolean) {
    setBusy(id); setError(null);
    try { await unwrap(api.PATCH("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}", { params: { path: { orgId: org.id, serviceId, scheduleId: id } }, body: { enabled } })); refresh(); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function update(e: FormEvent) {
    e.preventDefault(); if (!editing) return;
    setBusy(editing.id); setError(null);
    try {
      await unwrap(api.PATCH("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}", {
        params: { path: { orgId: org.id, serviceId, scheduleId: editing.id } },
        body: { name: editing.name, cron: editing.cron, timeZone: editing.timeZone, command: editing.command, timeoutSeconds: editing.timeoutSeconds, maxConcurrentRuns: editing.maxConcurrentRuns, persistentMountPath: editing.persistentMountPath.trim() || null, persistentDataLimitBytes: editing.persistentMountPath.trim() && editing.quotaEnabled ? Math.round(Number(editing.dataLimitGiB) * 1024 ** 3) : null, persistentDataLimitInodes: editing.persistentMountPath.trim() && editing.quotaEnabled ? Number(editing.dataLimitInodes) : null },
      }));
      setEditing(null); refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function remove(id: string, jobName: string) {
    if (!window.confirm(`Delete scheduled job “${jobName}” and its run history?`)) return;
    setBusy(id); setError(null);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}", { params: { path: { orgId: org.id, serviceId, scheduleId: id } } })); refresh(); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function runNow(id: string) {
    setBusy(id); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/run", {
        params: { path: { orgId: org.id, serviceId, scheduleId: id } },
      }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function sampleDataUsage(id: string) {
    setBusy(`usage:${id}`); setError(null);
    try {
      const result = await unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/data-usage", { params: { path: { orgId: org.id, serviceId, scheduleId: id } } }));
      setUsage((current) => ({ ...current, [id]: { initialized: result.initialized, allocatedBytes: result.allocatedBytes, inodeCount: result.inodeCount, sampledAt: result.sampledAt } }));
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(null); }
  }

  async function backupData(id: string) {
    setBusy(`backup:${id}`); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/backups", { params: { path: { orgId: org.id, serviceId, scheduleId: id } } }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function saveBackupSchedule(id: string, current: { enabled: boolean; intervalHours: number; retentionCount: number } | null, override?: { enabled: boolean; intervalHours: 24 | 168; retentionCount: number }) {
    const settings = override ?? backupSettings[id] ?? { enabled: current?.enabled ?? false, intervalHours: (current?.intervalHours === 168 ? 168 : 24) as 24 | 168, retentionCount: current?.retentionCount ?? 7 };
    setBusy(`backup-schedule:${id}`); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/backup-schedule", {
        params: { path: { orgId: org.id, serviceId, scheduleId: id } },
        body: { enabled: settings.enabled, intervalHours: settings.intervalHours, retentionCount: settings.retentionCount },
      }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function restoreData(id: string, backupId: string) {
    if (!window.confirm("Restore this backup over the schedule’s current data directory? The schedule must remain paused until you inspect the restored data.")) return;
    setBusy(`restore:${backupId}`); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/backups/{backupId}/restore", {
        params: { path: { orgId: org.id, serviceId, scheduleId: id, backupId } }, body: { confirm: true },
      }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function recoverDataFromBackup(scheduleId: string) {
    const sourceBackupId = window.prompt("Enter the completed backup ID from the source schedule:")?.trim();
    if (!sourceBackupId) return;
    if (!window.confirm("Recover this backup onto this schedule on another node? The target data may be replaced. Confirm the source schedule is paused and idle, or its node has been externally fenced and will remain fenced until recovery is verified.")) return;
    setBusy(`recover:${scheduleId}`); setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/restore-from-backup", {
        params: { path: { orgId: org.id, serviceId, scheduleId } }, body: { sourceBackupId, confirm: true, sourceQuiesced: true },
      }));
      setError(null);
      refresh();
      window.alert(`Cross-node restore queued (${result.restoreId}). Keep this schedule paused and check its data before resuming.`);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function deleteDataBackup(id: string, backupId: string) {
    if (!window.confirm("Permanently delete this off-node data backup? This cannot be undone.")) return;
    setBusy(`delete-backup:${backupId}`); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/backups/{backupId}", { params: { path: { orgId: org.id, serviceId, scheduleId: id, backupId } } }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  async function protectDataBackup(id: string, backupId: string, protect: boolean) {
    setBusy(`protect-backup:${backupId}`); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/services/{serviceId}/scheduled-jobs/{scheduleId}/backups/{backupId}/protection", {
        params: { path: { orgId: org.id, serviceId, scheduleId: id, backupId } }, body: { protected: protect },
      }));
      refresh();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(null); }
  }

  return <>
    <PageHeader title="Scheduled jobs" description="Run one-off commands against this service’s current image. Schedules use the selected time zone and never replace the live service." />
    {error && <div className="mb-4"><ErrorBanner message={error} /></div>}
    {service.status === "never_deployed" && <div className="mb-4"><ErrorBanner message="Deploy this service before creating scheduled jobs." /></div>}
    {canManage && <form onSubmit={create} className="card mb-5 space-y-4 p-4">
      <h2 className="text-sm font-semibold">Add a scheduled command</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="field"><span className="label">Name</span><input className="input" required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Daily cleanup" /></label>
        <label className="field"><span className="label">Cron</span><input className="input font-mono" required value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 3 * * *" /><span className="text-xs text-subtle">Minute hour day month weekday</span></label>
        <label className="field"><span className="label">Time zone</span><input className="input" required maxLength={100} value={timeZone} onChange={(e) => setTimeZone(e.target.value)} placeholder="Australia/Sydney" /><span className="text-xs text-subtle">IANA name. Your browser’s zone is selected by default.</span></label>
        <label className="field sm:col-span-2"><span className="label">Command</span><input className="input font-mono" required maxLength={1000} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="node scripts/cleanup.js" /></label>
        <label className="field"><span className="label">Maximum run time (seconds)</span><input className="input" type="number" min={10} max={3600} value={timeoutSeconds} onChange={(e) => setTimeoutSeconds(e.target.value)} /></label>
        <label className="field"><span className="label">Persistent data path (optional)</span><input className="input font-mono" maxLength={240} value={persistentMountPath} onChange={(e) => { setPersistentMountPath(e.target.value); if (e.target.value.trim()) setMaxConcurrentRuns("1"); }} placeholder="/app/data" /><span className="text-xs text-subtle">Keeps files between runs on this node. Use a container path such as /app/data.</span></label>
        {persistentMountPath.trim() && <><label className="flex items-start gap-2 text-xs text-muted sm:col-span-2"><input type="checkbox" checked={quotaEnabled} onChange={(e) => setQuotaEnabled(e.target.checked)} /><span>Enforce hard limits (requires XFS project quotas on the node; unchecked leaves persistent data uncapped)</span></label>{quotaEnabled && <><label className="field"><span className="label">Data limit (GiB)</span><input className="input" type="number" min={0.0625} max={1024} step="0.5" value={dataLimitGiB} onChange={(e) => setDataLimitGiB(e.target.value)} /></label><label className="field"><span className="label">Inode limit</span><input className="input" type="number" min={1000} max={10000000} step={1000} value={dataLimitInodes} onChange={(e) => setDataLimitInodes(e.target.value)} /><span className="text-xs text-subtle">Hard limits require an XFS node with project quotas enabled.</span></label></>}</>}
        <label className="field"><span className="label">Maximum concurrent runs</span><input className="input" type="number" min={1} max={10} disabled={!!persistentMountPath.trim()} value={persistentMountPath.trim() ? "1" : maxConcurrentRuns} onChange={(e) => setMaxConcurrentRuns(e.target.value)} /><span className="text-xs text-subtle">1–10 runs per schedule. Persistent data requires 1 to prevent concurrent writes.</span></label>
      </div>
      <div className="flex items-center justify-between gap-3"><p className="max-w-2xl text-xs text-muted">Each run uses the current deployed revision, its frozen environment, and the service CPU/memory limits. Persistent data stays on the selected node; pause the schedule to back it up off-node.</p><Button variant="primary" type="submit" disabled={!service.currentRevision} loading={busy === "create"} icon={<Plus className="h-3.5 w-3.5" />}>Add job</Button></div>
    </form>}
    {!jobs.data ? <Skeleton className="h-32" /> : jobs.data.items.length === 0 ? <div className="card px-5 py-10 text-center text-sm text-muted"><Clock3 className="mx-auto mb-2 h-5 w-5" />No scheduled commands yet.</div> : <div className="space-y-4">
      {jobs.data.items.map((job) => <section key={job.id} className="card overflow-hidden">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div><h2 className="text-sm font-semibold">{job.name} <span className={`ml-2 text-xs ${job.enabled ? "text-ok" : "text-subtle"}`}>{job.enabled ? "Enabled" : "Paused"}</span>{job.runRequestedAt && <span className="ml-2 text-xs text-warn">Manual run queued</span>}</h2><p className="mt-1 font-mono text-xs text-muted">{job.cron} · {job.timeZone} · next {new Date(job.nextRunAt).toLocaleString(undefined, { timeZone: job.timeZone })}</p><p className="mt-1 break-all font-mono text-xs text-subtle">{job.command}</p><p className="mt-1 text-xs text-subtle">Active runs: {job.activeRuns} / {job.maxConcurrentRuns}{job.persistentMountPath ? ` · Persistent data: ${job.persistentMountPath}` : ""}</p></div>
          {(canManage || canRun || canBackUp) && <div className="flex flex-wrap gap-2">{canRun && <Button size="sm" disabled={!!job.runRequestedAt || job.activeRuns >= job.maxConcurrentRuns} loading={busy === job.id} icon={<Play className="h-3.5 w-3.5" />} onClick={() => runNow(job.id)}>{job.runRequestedAt ? "Run queued" : job.activeRuns >= job.maxConcurrentRuns ? "At run limit" : "Run now"}</Button>}{canBackUp && job.persistentMountPath && <Button size="sm" disabled={job.enabled || job.activeRuns > 0 || job.backups.some((backup) => backup.status === "running" || backup.status === "deleting") || job.restores.some((restore) => restore.status === "pending")} loading={busy === `backup:${job.id}`} onClick={() => backupData(job.id)}>Back up data</Button>}{canManage && <><Button size="sm" onClick={() => setEditing({ id: job.id, name: job.name, cron: job.cron, timeZone: job.timeZone, command: job.command, timeoutSeconds: job.timeoutSeconds, maxConcurrentRuns: job.maxConcurrentRuns, persistentMountPath: job.persistentMountPath ?? "", dataLimitGiB: String((job.persistentDataLimitBytes ?? 10 * 1024 ** 3) / 1024 ** 3), dataLimitInodes: String(job.persistentDataLimitInodes ?? 100000), quotaEnabled: job.persistentDataLimitBytes != null && job.persistentDataLimitInodes != null })}>Edit</Button><Button size="sm" loading={busy === job.id} icon={job.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />} onClick={() => toggle(job.id, !job.enabled)}>{job.enabled ? "Pause" : "Resume"}</Button><Button size="sm" variant="danger" loading={busy === job.id} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(job.id, job.name)}>Delete</Button></>}</div>}
        </header>
        {job.persistentMountPath && access.has("files.view") && <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 text-xs">
          <span className="font-medium">Persistent data usage</span>
          {(usage[job.id] ?? job.persistentDataUsage) ? <span className="text-muted">{(usage[job.id] ?? job.persistentDataUsage)!.initialized ? `${fmtBytes((usage[job.id] ?? job.persistentDataUsage)!.allocatedBytes)} allocated · ${(usage[job.id] ?? job.persistentDataUsage)!.inodeCount.toLocaleString()} inodes` : "Data directory not created yet"} · sampled {timeAgo((usage[job.id] ?? job.persistentDataUsage)!.sampledAt)}</span> : <span className="text-subtle">Not sampled yet</span>}
          <Button size="sm" className="ml-auto" disabled={job.activeRuns > 0 || job.backups.some((backup) => backup.status === "running" || backup.status === "deleting") || job.restores.some((restore) => restore.status === "pending")} loading={busy === `usage:${job.id}`} onClick={() => void sampleDataUsage(job.id)}>Sample usage</Button>
        </div>}
        {canManage && editing?.id === job.id && <form onSubmit={update} className="grid gap-3 border-b border-line bg-bg/30 p-4 sm:grid-cols-2">
          <label className="field"><span className="label">Name</span><input className="input" required minLength={2} maxLength={80} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
          <label className="field"><span className="label">Cron</span><input className="input font-mono" required value={editing.cron} onChange={(e) => setEditing({ ...editing, cron: e.target.value })} /></label>
          <label className="field"><span className="label">Time zone</span><input className="input" required maxLength={100} value={editing.timeZone} onChange={(e) => setEditing({ ...editing, timeZone: e.target.value })} /></label>
          <label className="field sm:col-span-2"><span className="label">Command</span><input className="input font-mono" required maxLength={1000} value={editing.command} onChange={(e) => setEditing({ ...editing, command: e.target.value })} /></label>
          <label className="field"><span className="label">Timeout (seconds)</span><input className="input" type="number" min={10} max={3600} value={editing.timeoutSeconds} onChange={(e) => setEditing({ ...editing, timeoutSeconds: Number(e.target.value) })} /></label>
          <label className="field"><span className="label">Persistent data path (optional)</span><input className="input font-mono" maxLength={240} value={editing.persistentMountPath} onChange={(e) => setEditing({ ...editing, persistentMountPath: e.target.value, ...(e.target.value.trim() ? { maxConcurrentRuns: 1 } : {}) })} placeholder="/app/data" /><span className="text-xs text-subtle">Clear this field to stop mounting persistent data.</span></label>
          {editing.persistentMountPath.trim() && <><label className="flex items-start gap-2 text-xs text-muted sm:col-span-2"><input type="checkbox" checked={editing.quotaEnabled} onChange={(e) => setEditing({ ...editing, quotaEnabled: e.target.checked })} /><span>Enforce hard limits (requires XFS project quotas; turning this off removes the configured caps)</span></label>{editing.quotaEnabled && <><label className="field"><span className="label">Data limit (GiB)</span><input className="input" type="number" min={0.0625} max={1024} step="0.5" value={editing.dataLimitGiB} onChange={(e) => setEditing({ ...editing, dataLimitGiB: e.target.value })} /></label><label className="field"><span className="label">Inode limit</span><input className="input" type="number" min={1000} max={10000000} step={1000} value={editing.dataLimitInodes} onChange={(e) => setEditing({ ...editing, dataLimitInodes: e.target.value })} /></label></>}</>}
          <label className="field"><span className="label">Maximum concurrent runs</span><input className="input" type="number" min={1} max={10} disabled={!!editing.persistentMountPath.trim()} value={editing.persistentMountPath.trim() ? "1" : editing.maxConcurrentRuns} onChange={(e) => setEditing({ ...editing, maxConcurrentRuns: Number(e.target.value) })} /><span className="text-xs text-subtle">Persistent data requires 1 concurrent run.</span></label>
          <div className="flex items-end justify-end gap-2"><Button type="button" onClick={() => setEditing(null)}>Cancel</Button><Button variant="primary" type="submit" loading={busy === job.id}>Save changes</Button></div>
        </form>}
        <div className="divide-y divide-line">
          {job.persistentMountPath && canBackUp && <div className="border-b border-line px-4 py-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold">Automatic off-node backups</h3>
                <p className="mt-1 text-xs text-subtle">Backups run only when this job is idle. Protect completed off-node copies to keep them outside automatic retention; release protection before deleting.</p>
                {job.backupSchedule?.lastError && <p className="mt-1 text-xs text-danger">Latest backup status: {job.backupSchedule.lastError}</p>}
                {job.backupSchedule?.enabled && job.backupSchedule.nextRunAt && <p className="mt-1 text-xs text-muted">Next backup {new Date(job.backupSchedule.nextRunAt).toLocaleString()}</p>}
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="field"><span className="label">Frequency</span><select className="input" value={(backupSettings[job.id]?.intervalHours ?? job.backupSchedule?.intervalHours ?? 24)} onChange={(e) => setBackupSettings((prev) => ({ ...prev, [job.id]: { enabled: prev[job.id]?.enabled ?? job.backupSchedule?.enabled ?? false, intervalHours: Number(e.target.value) as 24 | 168, retentionCount: prev[job.id]?.retentionCount ?? job.backupSchedule?.retentionCount ?? 7 } }))}><option value={24}>Daily</option><option value={168}>Weekly</option></select></label>
                <label className="field"><span className="label">Keep automatic copies</span><input className="input w-24" type="number" min={1} max={100} value={backupSettings[job.id]?.retentionCount ?? job.backupSchedule?.retentionCount ?? 7} onChange={(e) => setBackupSettings((prev) => ({ ...prev, [job.id]: { enabled: prev[job.id]?.enabled ?? job.backupSchedule?.enabled ?? false, intervalHours: (prev[job.id]?.intervalHours ?? job.backupSchedule?.intervalHours ?? 24) as 24 | 168, retentionCount: Number(e.target.value) } }))} /></label>
                <Button size="sm" variant="secondary" loading={busy === `backup-schedule:${job.id}`} onClick={() => void saveBackupSchedule(job.id, job.backupSchedule ?? null)}>{job.backupSchedule?.enabled ? "Save schedule" : "Save backup settings"}</Button>
                <Button size="sm" variant={job.backupSchedule?.enabled ? "secondary" : "primary"} disabled={!job.backupSchedule?.enabled && !job.persistentMountPath} loading={busy === `backup-schedule:${job.id}`} onClick={() => { const current = backupSettings[job.id] ?? { enabled: job.backupSchedule?.enabled ?? false, intervalHours: (job.backupSchedule?.intervalHours === 168 ? 168 : 24) as 24 | 168, retentionCount: job.backupSchedule?.retentionCount ?? 7 }; void saveBackupSchedule(job.id, job.backupSchedule ?? null, { ...current, enabled: !current.enabled }); }}>{job.backupSchedule?.enabled ? "Pause" : "Enable"}</Button>
              </div>
            </div>
          </div>}
          {job.persistentMountPath && (job.backups.length > 0 || job.restores.length > 0 || canRestore) && <div className="px-4 py-3">
            <h3 className="text-xs font-semibold">Off-node data backups</h3>
            <div className="mt-2 space-y-2">
              {job.backups.map((backup) => <div key={backup.id} className="flex flex-wrap items-center gap-2 text-xs">
                <span className={`w-20 font-medium ${backup.status === "failed" ? "text-danger" : backup.status === "succeeded" ? "text-success" : "text-muted"}`}>{backup.status}</span>
                {backup.protectedAt && <span className="rounded border border-warn/30 px-1.5 py-0.5 text-warn">Protected recovery point</span>}
                <span className="text-muted">{timeAgo(backup.createdAt)}</span>
                {backup.sizeBytes != null && <span className="text-subtle">{fmtBytes(backup.sizeBytes)}</span>}
                <code className="font-mono text-2xs text-subtle">{backup.id}</code>
                {backup.error && <span className="basis-full text-danger">{backup.error}</span>}
                {backup.status === "succeeded" && canRestore && <Button size="sm" disabled={job.enabled || job.activeRuns > 0 || job.restores.some((restore) => restore.status === "pending")} loading={busy === `restore:${backup.id}`} onClick={() => restoreData(job.id, backup.id)}>Restore</Button>}
                {backup.status === "succeeded" && canBackUp && <Button size="sm" variant="secondary" icon={<Bookmark className="h-3.5 w-3.5" />} loading={busy === `protect-backup:${backup.id}`} onClick={() => void protectDataBackup(job.id, backup.id, !backup.protectedAt)}>{backup.protectedAt ? "Release" : "Protect"}</Button>}
                {!['deleted', 'deleting', 'running'].includes(backup.status) && canBackUp && <Button size="sm" variant="danger" disabled={!!backup.protectedAt} loading={busy === `delete-backup:${backup.id}`} onClick={() => deleteDataBackup(job.id, backup.id)}>Delete backup</Button>}
              </div>)}
              {job.restores.map((restore) => <p key={restore.id} className={`text-xs ${restore.status === "failed" ? "text-danger" : "text-muted"}`}>Restore {restore.status} · {timeAgo(restore.createdAt)}{restore.error ? ` · ${restore.error}` : ""}</p>)}
              {canRestore && job.persistentMountPath && <Button size="sm" disabled={job.enabled || !!job.runRequestedAt || job.activeRuns > 0 || job.backups.some((backup) => backup.status === "running" || backup.status === "deleting") || job.restores.some((restore) => restore.status === "pending")} loading={busy === `recover:${job.id}`} onClick={() => void recoverDataFromBackup(job.id)}>Recover from another node</Button>}
            </div>
          </div>}
          {job.runs.length === 0 ? <p className="px-4 py-3 text-xs text-muted">No runs yet.</p> : job.runs.map((run) => <div key={run.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-xs">
            <span className={`w-20 font-medium ${run.status === "failed" || run.status === "timed_out" ? "text-danger" : run.status === "succeeded" ? "text-success" : "text-muted"}`}>{run.status}</span>
            <span className="text-muted">{timeAgo(run.startedAt)}</span>
            {run.error && <span className="min-w-0 flex-1 text-danger">{run.error}</span>}
            {run.logs.length > 0 && <details className="basis-full rounded bg-bg/50 px-3 py-2"><summary className="cursor-pointer text-muted">View run output ({run.logs.length} lines)</summary><pre tabIndex={0} className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted">{run.logs.map((line) => `[${new Date(line.at).toLocaleTimeString()} ${line.stream}] ${line.line}`).join("\n")}</pre></details>}
          </div>)}
        </div>
      </section>)}
    </div>}
  </>;
}
