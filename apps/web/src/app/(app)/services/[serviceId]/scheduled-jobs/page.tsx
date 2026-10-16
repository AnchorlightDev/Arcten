"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, Pause, Play, Plus, Trash2 } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useService } from "@/lib/service-context";

export default function ScheduledJobsPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const { service } = useService();
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 * * * *");
  const [timeZone, setTimeZone] = useState("UTC");
  const [command, setCommand] = useState("");
  const [persistentMountPath, setPersistentMountPath] = useState("");
  const [timeoutSeconds, setTimeoutSeconds] = useState("600");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string; cron: string; timeZone: string; command: string; timeoutSeconds: number; persistentMountPath: string } | null>(null);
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
        body: { name, cron, timeZone, command, timeoutSeconds: Number(timeoutSeconds), persistentMountPath: persistentMountPath.trim() || null, enabled: true },
      }));
      setName(""); setCommand(""); setPersistentMountPath(""); refresh();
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
        body: { name: editing.name, cron: editing.cron, timeZone: editing.timeZone, command: editing.command, timeoutSeconds: editing.timeoutSeconds, persistentMountPath: editing.persistentMountPath.trim() || null },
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

  return <>
    <PageHeader title="Scheduled jobs" description="Run one-off commands against this service’s current image. Schedules use the selected time zone and never replace the live service." />
    {error && <div className="mb-4"><ErrorBanner message={error} /></div>}
    {service.status === "never_deployed" && <div className="mb-4"><ErrorBanner message="Deploy this service before creating scheduled jobs." /></div>}
    {can("project.update") && <form onSubmit={create} className="card mb-5 space-y-4 p-4">
      <h2 className="text-sm font-semibold">Add a scheduled command</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="field"><span className="label">Name</span><input className="input" required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Daily cleanup" /></label>
        <label className="field"><span className="label">Cron</span><input className="input font-mono" required value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 3 * * *" /><span className="text-xs text-subtle">Minute hour day month weekday</span></label>
        <label className="field"><span className="label">Time zone</span><input className="input" required maxLength={100} value={timeZone} onChange={(e) => setTimeZone(e.target.value)} placeholder="Australia/Sydney" /><span className="text-xs text-subtle">IANA name. Your browser’s zone is selected by default.</span></label>
        <label className="field sm:col-span-2"><span className="label">Command</span><input className="input font-mono" required maxLength={1000} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="node scripts/cleanup.js" /></label>
        <label className="field"><span className="label">Maximum run time (seconds)</span><input className="input" type="number" min={10} max={3600} value={timeoutSeconds} onChange={(e) => setTimeoutSeconds(e.target.value)} /></label>
        <label className="field"><span className="label">Persistent data path (optional)</span><input className="input font-mono" maxLength={240} value={persistentMountPath} onChange={(e) => setPersistentMountPath(e.target.value)} placeholder="/app/data" /><span className="text-xs text-subtle">Keeps files between runs on this node. Use a container path such as /app/data.</span></label>
      </div>
      <div className="flex items-center justify-between gap-3"><p className="max-w-2xl text-xs text-muted">Each run uses the current deployed revision, its frozen environment, and the service CPU/memory limits. Persistent data stays on the selected node and is not included in off-node backups.</p><Button variant="primary" type="submit" disabled={!service.currentRevision} loading={busy === "create"} icon={<Plus className="h-3.5 w-3.5" />}>Add job</Button></div>
    </form>}
    {!jobs.data ? <Skeleton className="h-32" /> : jobs.data.items.length === 0 ? <div className="card px-5 py-10 text-center text-sm text-muted"><Clock3 className="mx-auto mb-2 h-5 w-5" />No scheduled commands yet.</div> : <div className="space-y-4">
      {jobs.data.items.map((job) => <section key={job.id} className="card overflow-hidden">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div><h2 className="text-sm font-semibold">{job.name} <span className={`ml-2 text-xs ${job.enabled ? "text-success" : "text-subtle"}`}>{job.enabled ? "Enabled" : "Paused"}</span></h2><p className="mt-1 font-mono text-xs text-muted">{job.cron} · {job.timeZone} · next {new Date(job.nextRunAt).toLocaleString(undefined, { timeZone: job.timeZone })}</p><p className="mt-1 break-all font-mono text-xs text-subtle">{job.command}</p>{job.persistentMountPath && <p className="mt-1 font-mono text-xs text-subtle">Persistent data: {job.persistentMountPath}</p>}</div>
          {can("project.update") && <div className="flex gap-2"><Button size="sm" onClick={() => setEditing({ id: job.id, name: job.name, cron: job.cron, timeZone: job.timeZone, command: job.command, timeoutSeconds: job.timeoutSeconds, persistentMountPath: job.persistentMountPath ?? "" })}>Edit</Button><Button size="sm" loading={busy === job.id} icon={job.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />} onClick={() => toggle(job.id, !job.enabled)}>{job.enabled ? "Pause" : "Resume"}</Button><Button size="sm" variant="danger" loading={busy === job.id} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(job.id, job.name)}>Delete</Button></div>}
        </header>
        {editing?.id === job.id && <form onSubmit={update} className="grid gap-3 border-b border-line bg-bg/30 p-4 sm:grid-cols-2">
          <label className="field"><span className="label">Name</span><input className="input" required minLength={2} maxLength={80} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
          <label className="field"><span className="label">Cron</span><input className="input font-mono" required value={editing.cron} onChange={(e) => setEditing({ ...editing, cron: e.target.value })} /></label>
          <label className="field"><span className="label">Time zone</span><input className="input" required maxLength={100} value={editing.timeZone} onChange={(e) => setEditing({ ...editing, timeZone: e.target.value })} /></label>
          <label className="field sm:col-span-2"><span className="label">Command</span><input className="input font-mono" required maxLength={1000} value={editing.command} onChange={(e) => setEditing({ ...editing, command: e.target.value })} /></label>
          <label className="field"><span className="label">Timeout (seconds)</span><input className="input" type="number" min={10} max={3600} value={editing.timeoutSeconds} onChange={(e) => setEditing({ ...editing, timeoutSeconds: Number(e.target.value) })} /></label>
          <label className="field"><span className="label">Persistent data path (optional)</span><input className="input font-mono" maxLength={240} value={editing.persistentMountPath} onChange={(e) => setEditing({ ...editing, persistentMountPath: e.target.value })} placeholder="/app/data" /><span className="text-xs text-subtle">Clear this field to stop mounting persistent data.</span></label>
          <div className="flex items-end justify-end gap-2"><Button type="button" onClick={() => setEditing(null)}>Cancel</Button><Button variant="primary" type="submit" loading={busy === job.id}>Save changes</Button></div>
        </form>}
        <div className="divide-y divide-line">
          {job.runs.length === 0 ? <p className="px-4 py-3 text-xs text-muted">No runs yet.</p> : job.runs.map((run) => <div key={run.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-xs">
            <span className={`w-20 font-medium ${run.status === "failed" || run.status === "timed_out" ? "text-danger" : run.status === "succeeded" ? "text-success" : "text-muted"}`}>{run.status}</span>
            <span className="text-muted">{timeAgo(run.startedAt)}</span>
            {run.error && <span className="min-w-0 flex-1 text-danger">{run.error}</span>}
            {run.logs.length > 0 && <details className="basis-full rounded bg-bg/50 px-3 py-2"><summary className="cursor-pointer text-muted">View run output ({run.logs.length} lines)</summary><pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted">{run.logs.map((line) => `[${new Date(line.at).toLocaleTimeString()} ${line.stream}] ${line.line}`).join("\n")}</pre></details>}
          </div>)}
        </div>
      </section>)}
    </div>}
  </>;
}
