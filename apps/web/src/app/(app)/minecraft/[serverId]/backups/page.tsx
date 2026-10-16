"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, CheckCircle2, Loader2, RotateCcw, Trash2, XCircle } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { fmtBytes } from "@/components/charts";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";

export default function MinecraftBackups() {
  const { server: s, refresh } = useMcServer();
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const params = { path: { orgId: org.id, serverId: s.id } };
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [intervalHours, setIntervalHours] = useState<24 | 168>(24);
  const [retentionCount, setRetentionCount] = useState("7");

  const list = useQuery({
    queryKey: ["mc-backups", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups", { params })),
    refetchInterval: (q) => (q.state.data?.items.some((b) => b.status === "running" || b.status === "deleting" || b.restoring) || q.state.data?.lastRestore?.status === "pending" ? 1500 : 10_000),
  });
  const reload = () => { void qc.invalidateQueries({ queryKey: ["mc-backups", s.id] }); refresh(); };

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError(null);
    try { await fn(); reload(); return true; } catch (e) { setError(errorMessage(e)); return false; } finally { setBusy(null); }
  }

  const items = list.data?.items ?? [];
  const schedule = list.data?.schedule;
  const running = items.some((b) => b.status === "running");
  const restoring = list.data?.lastRestore?.status === "pending";
  const target = items.find((b) => b.id === restoreId);
  const operate = can("service.operate");
  const manageBackups = can("backups.manage");
  useEffect(() => {
    if (!schedule) return;
    setScheduleEnabled(schedule.enabled);
    setIntervalHours(schedule.intervalHours);
    setRetentionCount(String(schedule.retentionCount));
  }, [schedule?.enabled, schedule?.intervalHours, schedule?.retentionCount]);

  async function saveSchedule(e: FormEvent) {
    e.preventDefault();
    await act("schedule", async () => {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backup-schedule", {
        params, body: { enabled: scheduleEnabled, intervalHours, retentionCount: Number(retentionCount) },
      }));
    });
  }

  return (
    <div className="space-y-4">
      {operate && (
        <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-end">
          <div className="flex-1">
            <Field label="Note (optional)" htmlFor="b-note" hint={s.status === "running" ? "The server keeps running. Autosave is paused and the world flushed while files are copied." : "The server is stopped, so files are copied as they are."}>
              <input id="b-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Before updating plugins" />
            </Field>
          </div>
          <Button variant="primary" icon={<Archive className="h-3.5 w-3.5" />} loading={busy === "create"} disabled={running || restoring}
            onClick={() => act("create", async () => { await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups", { params, body: note.trim() ? { note: note.trim() } : {} })); setNote(""); })}>
            Back up now
          </Button>
        </section>
      )}
      {manageBackups && s.edition !== "bedrock" && (
        <section className="card p-4">
          <h2 className="text-[13px] font-semibold">Automatic backups</h2>
          <p className="mt-1 text-xs text-muted">Backups run on this server&apos;s node. Retention only removes older scheduled backups; manual backups are kept.</p>
          <form onSubmit={saveSchedule} className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-2 text-[13px] sm:col-span-2">
              <input type="checkbox" checked={scheduleEnabled} onChange={(e) => setScheduleEnabled(e.target.checked)} />
              Enable automatic backups
            </label>
            <Field label="Run every" htmlFor="backup-interval">
              <select id="backup-interval" className="input" value={intervalHours} onChange={(e) => setIntervalHours(Number(e.target.value) as 24 | 168)}>
                <option value={24}>24 hours</option><option value={168}>7 days</option>
              </select>
            </Field>
            <Field label="Keep scheduled backups" htmlFor="backup-retention" hint="Between 1 and 100. Manual backups are kept until deleted.">
              <input id="backup-retention" className="input" type="number" min={1} max={100} value={retentionCount} onChange={(e) => setRetentionCount(e.target.value)} />
            </Field>
            <div className="flex items-center justify-between gap-3 sm:col-span-2">
              <p className="text-xs text-subtle">{schedule?.enabled && schedule.nextRunAt ? `Next backup ${new Date(schedule.nextRunAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" })}` : "Schedule disabled"}</p>
              <Button type="submit" size="sm" variant="primary" loading={busy === "schedule"} disabled={!retentionCount || Number(retentionCount) < 1 || Number(retentionCount) > 100}>Save schedule</Button>
            </div>
          </form>
        </section>
      )}
      {error && <ErrorBanner message={error} />}
      {list.data?.lastRestore && (
        <div className={`flex items-center gap-2 rounded-md border px-3 py-2.5 text-[13px] ${list.data.lastRestore.status === "failed" ? "border-danger/30 bg-danger/[.07]" : list.data.lastRestore.status === "pending" ? "border-accent/30 bg-accent/[.07]" : "border-ok/30 bg-ok/[.07]"}`} role="status">
          {list.data.lastRestore.status === "pending" ? <><Loader2 className="h-4 w-4 animate-spin text-accent" /> Restoring. The server is stopped while its files are replaced.</>
            : list.data.lastRestore.status === "failed" ? <><XCircle className="h-4 w-4 text-danger" /> Last restore failed: {list.data.lastRestore.error} The previous files were kept.</>
            : <><CheckCircle2 className="h-4 w-4 text-ok" /> Restored {timeAgo(list.data.lastRestore.finishedAt ?? list.data.lastRestore.createdAt)}.</>}
        </div>
      )}

      <div className="card overflow-x-auto">
        {!list.data ? <div className="p-4"><Skeleton className="h-20" /></div>
          : items.length === 0 ? <EmptyState icon={<Archive className="h-5 w-5" />} title="No backups yet" body="Take a backup now, or configure an automatic schedule above. Off-node storage is not available yet." />
          : (
            <table className="w-full min-w-[640px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr><th className="px-4 py-2 font-medium">Taken</th><th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 font-medium">Note</th><th className="px-4 py-2 text-right font-medium">Size</th><th className="w-48 px-2 py-2"><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((b) => (
                  <tr key={b.id}>
                    <td className="px-4 py-2.5">
                      <div>{new Date(b.createdAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" })}</div>
                      <div className="text-2xs text-subtle">{b.requestedBy ?? "System"}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      {b.status === "running" ? <Badge tone="accent"><Loader2 className="h-3 w-3 animate-spin" />Running</Badge>
                        : b.status === "deleting" ? <Badge tone="accent"><Loader2 className="h-3 w-3 animate-spin" />Applying retention</Badge>
                        : b.status === "succeeded" ? <Badge tone={b.error ? "warn" : "ok"} title={b.error ?? undefined}>{b.error ? "Complete · cleanup issue" : "Complete"}</Badge>
                        : <Badge tone="danger" className="max-w-[260px]"><span className="truncate" title={b.error ?? ""}>Failed{b.error ? `: ${b.error}` : ""}</span></Badge>}
                    </td>
                    <td className="max-w-[240px] truncate px-4 py-2.5 text-muted">{b.note ?? "—"}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs" title={b.sha256 ? `sha256 ${b.sha256}` : undefined}>{b.sizeBytes != null ? fmtBytes(b.sizeBytes) : "—"}</td>
                    <td className="px-2 py-1.5">
                      {operate && b.status !== "running" && b.status !== "deleting" && (
                        <div className="flex justify-end gap-1">
                          {b.status === "succeeded" && <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={restoring || running} onClick={() => setRestoreId(b.id)}>Restore</Button>}
                          <Button size="sm" variant="ghost" aria-label="Delete backup" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleteId(b.id)} />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
      <p className="text-2xs text-subtle">Backups are stored on {s.node?.name ?? "the node"} next to the server, so they don&apos;t protect against losing the node. Off-node storage (S3 or a separate local target) is still planned.</p>

      <Modal open={!!restoreId} onOpenChange={(o) => !o && setRestoreId(null)} title="Restore this backup?"
        description={`Stops the server, replaces all of its files with the backup from ${target ? new Date(target.createdAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" }) : ""}, then starts it again if it was running. Anything since then is lost.`}
        footer={<><Button variant="ghost" onClick={() => setRestoreId(null)}>Cancel</Button>
          <Button variant="danger" loading={busy === "restore"} onClick={async () => { if (await act("restore", () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups/{backupId}/restore", { params: { path: { ...params.path, backupId: restoreId! } }, body: { confirm: true } })))) setRestoreId(null); }}>Restore</Button></>}>
        <p className="text-[13px] text-muted">Tip: take a fresh backup first if you might want today&apos;s world back.</p>
      </Modal>
      <Modal open={!!deleteId} onOpenChange={(o) => !o && setDeleteId(null)} title="Delete this backup?" description="The archive is removed from the node. This can't be undone."
        footer={<><Button variant="ghost" onClick={() => setDeleteId(null)}>Cancel</Button>
          <Button variant="danger" loading={busy === "delete"} onClick={async () => { if (await act("delete", () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups/{backupId}", { params: { path: { ...params.path, backupId: deleteId! } } })))) setDeleteId(null); }}>Delete</Button></>}>
        <span />
      </Modal>
    </div>
  );
}
