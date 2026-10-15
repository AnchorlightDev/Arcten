"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, CheckCircle2, Loader2, RotateCcw, Trash2, XCircle } from "lucide-react";
import { useState } from "react";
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

  const list = useQuery({
    queryKey: ["mc-backups", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/backups", { params })),
    refetchInterval: (q) => (q.state.data?.items.some((b) => b.status === "running" || b.restoring) || q.state.data?.lastRestore?.status === "pending" ? 1500 : 10_000),
  });
  const reload = () => { void qc.invalidateQueries({ queryKey: ["mc-backups", s.id] }); refresh(); };

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError(null);
    try { await fn(); reload(); return true; } catch (e) { setError(errorMessage(e)); return false; } finally { setBusy(null); }
  }

  const items = list.data?.items ?? [];
  const running = items.some((b) => b.status === "running");
  const restoring = list.data?.lastRestore?.status === "pending";
  const target = items.find((b) => b.id === restoreId);
  const operate = can("service.operate");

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
          : items.length === 0 ? <EmptyState icon={<Archive className="h-5 w-5" />} title="No backups yet" body="Take a backup before updates or big changes. Scheduled backups and off-node storage arrive in Milestone 5." />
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
                        : b.status === "succeeded" ? <Badge tone="ok">Complete</Badge>
                        : <Badge tone="danger" className="max-w-[260px]"><span className="truncate" title={b.error ?? ""}>Failed{b.error ? `: ${b.error}` : ""}</span></Badge>}
                    </td>
                    <td className="max-w-[240px] truncate px-4 py-2.5 text-muted">{b.note ?? "—"}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs" title={b.sha256 ? `sha256 ${b.sha256}` : undefined}>{b.sizeBytes != null ? fmtBytes(b.sizeBytes) : "—"}</td>
                    <td className="px-2 py-1.5">
                      {operate && b.status !== "running" && (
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
      <p className="text-2xs text-subtle">Backups are stored on {s.node?.name ?? "the node"} next to the server, so they don&apos;t protect against losing the node. Off-node storage (S3, local targets) arrives in Milestone 5.</p>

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
