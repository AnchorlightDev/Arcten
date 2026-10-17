"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Bookmark, CheckCircle2, Loader2, RotateCcw, Trash2, XCircle } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { fmtBytes } from "@/components/charts";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function MinecraftBackups() {
  const { server: s, refresh } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);
  const qc = useQueryClient();
  const params = { path: { orgId: org.id, serverId: s.id } };
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [restoreConsumersStopped, setRestoreConsumersStopped] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [recoveryId, setRecoveryId] = useState("");
  const [confirmRecovery, setConfirmRecovery] = useState(false);
  const [sourceFenced, setSourceFenced] = useState(false);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [intervalHours, setIntervalHours] = useState<24 | 168>(24);
  const [retentionCount, setRetentionCount] = useState("7");

  const list = useQuery({
    queryKey: ["mc-backups", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups", { params })),
    refetchInterval: (q) => (q.state.data?.items.some((b) => b.status === "running" || b.status === "deleting" || b.restoring) || q.state.data?.lastRestore?.status === "pending" ? 1500 : 10_000),
  });
  const recoveryList = useQuery({
    queryKey: ["minecraft-recovery-backups", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft-backups", { params: { path: { orgId: org.id } } })),
    enabled: access.has("backups.restore"),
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
  const recoverySource = recoveryList.data?.items.find((b) => b.backupId === recoveryId);
  const manageBackups = access.has("backups.manage");
  const restoreBackups = access.has("backups.restore");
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
      {manageBackups && (
        <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-end">
          <div className="flex-1">
            <Field label="Note (optional)" htmlFor="b-note" hint={s.status !== "running" ? "The server is stopped, so files are copied as they are." : s.edition === "bedrock" ? "The Bedrock server stops cleanly while its files are copied, then starts again." : "The Java server keeps running. Autosave is paused and the world flushed while files are copied."}>
              <input id="b-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Before updating plugins" />
            </Field>
          </div>
          <Button variant="primary" icon={<Archive className="h-3.5 w-3.5" />} loading={busy === "create"} disabled={running || restoring}
            onClick={() => act("create", async () => { await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups", { params, body: note.trim() ? { note: note.trim() } : {} })); setNote(""); })}>
            Back up now
          </Button>
        </section>
      )}
      {manageBackups && (
        <section className="card p-4">
          <h2 className="text-[13px] font-semibold">Automatic backups</h2>
          <p className="mt-1 text-xs text-muted">Backups are created on this server&apos;s node{items.some((b) => b.offsite) ? " and copied to off-node storage" : ""}. Protect completed off-node copies to keep them outside automatic retention; release protection before deleting.</p>
          {s.edition === "bedrock" && <p className="mt-2 text-xs text-warn">A running Bedrock server stops cleanly during each backup and starts again when the archive is ready.</p>}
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
      {restoreBackups && s.kind === "server" && !s.network && s.status === "stopped" && s.desiredState === "stopped" && (
        <section className="card flex flex-col gap-3 p-4 sm:flex-row sm:items-end">
          <div className="flex-1"><Field label="Recover from an off-node backup" htmlFor="mc-recovery-source" hint="Prepare a compatible standalone server on this node and keep it stopped until the source is fenced.">
            <select id="mc-recovery-source" className="input" value={recoveryId} onChange={(e) => setRecoveryId(e.target.value)}>
              <option value="">Choose a compatible backup</option>
              {recoveryList.data?.items.filter((b) => b.serverId !== s.id && b.nodeId !== s.node?.id && b.kind === "server" && !b.networkId && b.edition === s.edition && b.software === s.software && b.version === s.version).map((b) => <option key={b.backupId} value={b.backupId}>{b.serverName}{b.sourceDeleted ? " · source removed" : ""} · {b.nodeName ?? "source node"} · {new Date(b.createdAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" })}</option>)}
            </select>
          </Field></div>
          <Button variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={!recoveryId || restoring || running} onClick={() => setConfirmRecovery(true)}>Recover onto this node</Button>
        </section>
      )}
      {error && <ErrorBanner message={error} />}
      {list.data?.lastRestore && (
        <div className={`flex items-center gap-2 rounded-md border px-3 py-2.5 text-[13px] ${list.data.lastRestore.status === "failed" ? "border-danger/30 bg-danger/[.07]" : list.data.lastRestore.status === "pending" ? "border-accent/30 bg-accent/[.07]" : "border-ok/30 bg-ok/[.07]"}`} role="status">
          {list.data.lastRestore.status === "pending" ? <><Loader2 className="h-4 w-4 animate-spin text-accent-text" /> Restoring. The server is stopped while its files are replaced.</>
            : list.data.lastRestore.status === "failed" ? <><XCircle className="h-4 w-4 text-danger" /> Last restore failed: {list.data.lastRestore.error} The previous files were kept.</>
            : <><CheckCircle2 className="h-4 w-4 text-ok" /> Restored {timeAgo(list.data.lastRestore.finishedAt ?? list.data.lastRestore.createdAt)}.</>}
        </div>
      )}

      <div className="card overflow-x-auto">
        {!list.data ? <div className="p-4"><Skeleton className="h-20" /></div>
          : items.length === 0 ? <EmptyState icon={<Archive className="h-5 w-5" />} title="No backups yet" body="Take a backup now, or configure an automatic schedule above. Configure an off-node target in Settings → Backup storage to protect against node loss." />
          : (
            <table className="w-full min-w-[640px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr><th className="px-4 py-2 font-medium">Taken</th><th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 font-medium">Storage</th><th className="px-4 py-2 font-medium">Note</th><th className="px-4 py-2 text-right font-medium">Size</th><th className="w-48 px-2 py-2"><span className="sr-only">Actions</span></th></tr>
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
                        : b.status === "succeeded" ? <span title={b.error ?? undefined}><Badge tone={b.error ? "warn" : "ok"}>{b.error ? "Complete · cleanup issue" : "Complete"}</Badge></span>
                        : <Badge tone="danger" className="max-w-[260px]"><span className="truncate" title={b.error ?? ""}>Failed{b.error ? `: ${b.error}` : ""}</span></Badge>}
                    </td>
                    <td className="px-4 py-2.5"><div className="flex flex-wrap gap-1"><Badge tone={b.offsite ? "ok" : "neutral"}>{b.offsite ? "Node + off-node" : "Node only"}</Badge>{b.protectedAt && <Badge tone="warn">Protected</Badge>}</div></td>
                    <td className="max-w-[240px] truncate px-4 py-2.5 text-muted">{b.note ?? "—"}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs" title={b.sha256 ? `sha256 ${b.sha256}` : undefined}>{b.sizeBytes != null ? fmtBytes(b.sizeBytes) : "—"}</td>
                    <td className="px-2 py-1.5">
                      {(manageBackups || restoreBackups) && b.status !== "running" && b.status !== "deleting" && (
                        <div className="flex justify-end gap-1">
                          {restoreBackups && b.status === "succeeded" && <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={restoring || running} onClick={() => setRestoreId(b.id)}>Restore</Button>}
                          {manageBackups && b.status === "succeeded" && b.offsite && <Button size="sm" variant="ghost" icon={<Bookmark className="h-3.5 w-3.5" />} disabled={busy === "protect"} onClick={() => act("protect", () => unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups/{backupId}/protection", { params: { path: { ...params.path, backupId: b.id } }, body: { protected: !b.protectedAt } })))}>{b.protectedAt ? "Release" : "Protect"}</Button>}
                          {manageBackups && <Button size="sm" variant="ghost" aria-label="Delete backup" icon={<Trash2 className="h-3.5 w-3.5" />} disabled={!!b.protectedAt} onClick={() => setDeleteId(b.id)} />}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
      <p className="text-2xs text-subtle">Backups always keep a local archive on {s.node?.name ?? "the node"}{items.some((b) => b.offsite) ? "; backups marked Node + off-node also have an S3-compatible copy that can be restored if the local archive is missing." : ". Configure an S3-compatible target in Settings → Backup storage to protect against losing the node."}</p>

      {restoreBackups && <Modal open={!!restoreId} onOpenChange={(o) => { if (!o) { setRestoreId(null); setRestoreConsumersStopped(false); } }} title="Restore this backup?"
        description={`Stops the server, replaces all of its files with the backup from ${target ? new Date(target.createdAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" }) : ""}, then starts it again if it was running. Anything since then is lost.`}
        footer={<><Button variant="ghost" onClick={() => { setRestoreId(null); setRestoreConsumersStopped(false); }}>Cancel</Button>
          <Button variant="danger" loading={busy === "restore"} disabled={!restoreConsumersStopped} onClick={async () => { if (await act("restore", () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups/{backupId}/restore", { params: { path: { ...params.path, backupId: restoreId! } }, body: { confirm: true, targetConsumersStopped: true } })))) { setRestoreId(null); setRestoreConsumersStopped(false); } }}>Restore</Button></>}>
        <p className="text-[13px] text-muted">Tip: take a fresh backup first if you might want today&apos;s world back.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={restoreConsumersStopped} onChange={(e) => setRestoreConsumersStopped(e.target.checked)} /><span>I have stopped applications and players from using this server during recovery.</span></label>
      </Modal>}
      {restoreBackups && <Modal open={confirmRecovery} onOpenChange={(open) => { setConfirmRecovery(open); if (!open) setSourceFenced(false); }} title="Recover this world onto this node?"
        description={`This replaces all files on ${s.name} with the verified off-node backup from ${recoverySource?.serverName ?? "the selected server"}${recoverySource?.sourceDeleted ? ", whose original server has been removed" : ""}. The recovered target remains stopped. Fence or stop the source and switch player traffic before you start the target.`}
        footer={<><Button variant="ghost" onClick={() => { setConfirmRecovery(false); setSourceFenced(false); }}>Cancel</Button><Button variant="danger" loading={busy === "cross-restore"} disabled={!sourceFenced} onClick={async () => { if (await act("cross-restore", () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/restore-from-backup", { params, body: { sourceBackupId: recoveryId, confirm: true, sourceFenced: true } })))) { setConfirmRecovery(false); setSourceFenced(false); } }}>Recover world</Button></>}>
        <p className="text-[13px] text-muted">The target must already be stopped and will remain stopped after restore. Its game address may differ from the original server.</p>
        <label className="mt-3 flex items-start gap-2 text-xs text-muted"><input type="checkbox" checked={sourceFenced} onChange={(e) => setSourceFenced(e.target.checked)} /><span>I have stopped the source or confirmed its node is fenced, and redirected player traffic away from it.</span></label>
      </Modal>}
      {manageBackups && <Modal open={!!deleteId} onOpenChange={(o) => !o && setDeleteId(null)} title="Delete this backup?" description="The archive is removed from the node and, if present, off-node storage. This can't be undone."
        footer={<><Button variant="ghost" onClick={() => setDeleteId(null)}>Cancel</Button>
          <Button variant="danger" loading={busy === "delete"} onClick={async () => { if (await act("delete", () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups/{backupId}", { params: { path: { ...params.path, backupId: deleteId! } } })))) setDeleteId(null); }}>Delete</Button></>}>
        <span />
      </Modal>}
    </div>
  );
}
