"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Download, File, FileText, Folder, FolderPlus, Home, Pencil, Save, Trash2, X } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { fmtBytes } from "@/components/charts";
import { useFileUploads } from "@/components/file-uploads";
import { ReviewChangesModal } from "@/components/line-diff";
import { ServerFileCheck } from "@/components/server-file-check";
import { Button, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, ShownError, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { TEXT_FILE as TEXT_EXT, validateStructuredFile } from "@/lib/structured-file";

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

export default function MinecraftFiles() {
  const { server: s } = useMcServer();
  const { org, can } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);
  // A file marked as safe counts on every server.
  const everywhere = useResourceAccess("organization", org.id);
  const qc = useQueryClient();
  const [dir, setDir] = useState("");
  const [editing, setEditing] = useState<{ path: string; text: string; original: string; modifiedUnixMs: number } | null>(null);
  const [review, setReview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | { kind: "mkdir" } | { kind: "rename"; from: string } | { kind: "delete"; path: string; isDir: boolean }>(null);
  const [nameInput, setNameInput] = useState("");
  const [discard, setDiscard] = useState(false);
  const params = { path: { orgId: org.id, serverId: s.id } };

  const list = useQuery({
    queryKey: ["mc-files", s.id, dir],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files", { params: { ...params, query: { path: dir } } })),
    retry: false,
  });
  const reload = () => qc.invalidateQueries({ queryKey: ["mc-files", s.id, dir] });

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function open(path: string) {
    await run(`open:${path}`, async () => {
      const f = await unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/content", { params: { ...params, query: { path } } }));
      if (f.binary || f.text == null) throw new ShownError("That's a binary file. Download it instead.");
      setEditing({ path, text: f.text, original: f.text, modifiedUnixMs: f.modifiedUnixMs });
    });
  }

  async function save() {
    if (!editing) return;
    const ok = await run("save", async () => {
      const r = await unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/content", { params, body: { path: editing.path, text: editing.text, expectedModifiedUnixMs: editing.modifiedUnixMs } }));
      setEditing({ ...editing, original: editing.text, modifiedUnixMs: r.modifiedUnixMs });
      reload();
    });
    if (ok) setReview(false);
  }

  function reviewSave() {
    if (!editing || !dirty) return;
    const validationError = validateStructuredFile(editing.path, editing.text);
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setReview(true);
  }

  async function download(path: string) {
    await run(`dl:${path}`, async () => {
      const res = await fetch(`/api/v1/organizations/${org.id}/minecraft/servers/${s.id}/files/download?path=${encodeURIComponent(path)}`, { credentials: "include" });
      if (!res.ok) throw new ShownError((await res.json().catch(() => null))?.error?.message ?? `Download failed (HTTP ${res.status})`);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = path.split("/").pop()!;
      a.click();
      URL.revokeObjectURL(a.href);
    });
  }

  const uploads = useFileUploads({
    allowed: access.has("files.upload"), paused: !!editing || !!dialog, folder: dir ? `/${dir}` : "the server's main folder",
    entries: list.data?.entries.map((e) => ({ name: e.name, isDirectory: e.type === "dir" })),
    maxBytes: 48 * 1024 * 1024, maxLabel: "48 MiB", onError: setError, onDone: () => void reload(),
    send: async (f) => {
      const b64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
        r.onerror = () => reject(new ShownError("Couldn't read the file."));
        r.readAsDataURL(f);
      });
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/upload", { params, body: { path: join(dir, f.name), base64: b64 } }));
    },
  });

  async function submitDialog(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    const ok = await run("dialog", async () => {
      if (dialog.kind === "mkdir") await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/mkdir", { params, body: { path: join(dir, nameInput.trim()) } }));
      if (dialog.kind === "rename") await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/rename", { params, body: { from: dialog.from, to: join(dir, nameInput.trim()) } }));
      if (dialog.kind === "delete") {
        await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files", { params: { ...params, query: { path: dialog.path } } }));
        if (editing?.path === dialog.path) setEditing(null);
      }
    });
    if (ok) { setDialog(null); reload(); }
  }

  if (!access.has("files.view")) return <ErrorBanner message="You don’t have permission to view this server’s files." />;

  const crumbs = dir ? dir.split("/") : [];
  const dirty = editing && editing.text !== editing.original;

  if (editing) {
    return (
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <FileText className="h-4 w-4 text-subtle" />
          <span className="font-mono text-xs">{editing.path}</span>
          {dirty && <span className="text-2xs text-warn">Unsaved changes</span>}
          <div className="ml-auto flex gap-1">
            <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => (dirty && !discard ? setDiscard(true) : (setEditing(null), setDiscard(false)))}>{dirty && discard ? "Discard changes" : "Close"}</Button>
            {access.has("files.edit") && <Button size="sm" variant="primary" icon={<Save className="h-3.5 w-3.5" />} loading={busy === "save"} disabled={!dirty} onClick={reviewSave}>Review changes</Button>}
          </div>
        </div>
        {error && <div className="border-b border-line p-2"><ErrorBanner message={error} /></div>}
        <textarea className="block h-[60vh] w-full resize-none theme-term bg-term-bg p-3 font-mono text-[12px] leading-[1.6] text-term-fg focus:outline-none" spellCheck={false}
          value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} readOnly={!access.has("files.edit")} aria-label={`Contents of ${editing.path}`}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); reviewSave(); } }} />
        <p className="border-t border-line px-3 py-2 text-2xs text-subtle">Most settings files are read at startup. Restart the server to apply changes. JSON and YAML are syntax-checked before saving; TOML is not. Arcten won&apos;t overwrite a file that changed since you opened it.</p>
        <ReviewChangesModal open={review} onOpenChange={setReview} before={editing.original} after={editing.text} onConfirm={() => void save()} busy={busy === "save"} error={error}
          title="Review file changes" description={`Review the changes to ${editing.path}. The file is saved only after you confirm; changes made on the node since opening this file are still protected.`} confirmLabel="Save file" />
      </div>
    );
  }

  return (
    <>
      <ServerFileCheck bindingId={s.id} canCheck={access.has("mc.plugins.manage")} canTrust={can("providers.manage") || everywhere.has("mc.plugins.manage")} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <nav className="flex min-w-0 flex-1 items-center gap-1 text-[13px]" aria-label="Folder">
          <button type="button" onClick={() => setDir("")} className="inline-flex items-center gap-1 text-muted hover:text-fg"><Home className="h-3.5 w-3.5" /> server</button>
          {crumbs.map((c, i) => (
            <span key={i} className="inline-flex items-center gap-1">
              <ChevronRight className="h-3 w-3 text-subtle" />
              <button type="button" onClick={() => setDir(crumbs.slice(0, i + 1).join("/"))} className="font-mono text-xs hover:text-accent-text">{c}</button>
            </span>
          ))}
        </nav>
        {access.has("files.edit") && <Button size="sm" icon={<FolderPlus className="h-3.5 w-3.5" />} onClick={() => { setNameInput(""); setDialog({ kind: "mkdir" }); }}>New folder</Button>}
        {uploads.button}
      </div>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <div className="card overflow-x-auto">
        {list.isError ? <div className="p-4"><ErrorBanner message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>
          : !list.data ? <div className="space-y-px">{[0, 1, 2, 3].map((i) => <div key={i} className="px-4 py-3"><Skeleton className="h-4" /></div>)}</div>
          : list.data.entries.length === 0 ? <p className="px-4 py-10 text-center text-[13px] text-muted">This folder is empty.</p>
          : (
            <table className="w-full sm:min-w-[560px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr><th className="px-4 py-2 font-medium">Name</th><th className="hidden px-4 py-2 text-right font-medium sm:table-cell">Size</th><th className="hidden px-4 py-2 text-right font-medium sm:table-cell">Modified</th><th className="px-2 py-2 sm:w-28"><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.data.entries.map((e) => {
                  const p = join(dir, e.name);
                  const editable = e.type === "file" && (TEXT_EXT.test(e.name) || !e.name.includes(".")) && e.size <= 2 * 1024 * 1024;
                  return (
                    <tr key={e.name} className="group hover:bg-raised/40">
                      <td className="px-4 py-2">
                        {e.type === "dir" ? (
                          <button type="button" onClick={() => setDir(p)} className="inline-flex items-center gap-2 text-left hover:text-accent-text"><Folder className="h-4 w-4 shrink-0 text-accent-text" /><span className="break-all">{e.name}</span></button>
                        ) : editable ? (
                          <button type="button" onClick={() => void open(p)} disabled={busy === `open:${p}`} className="inline-flex items-center gap-2 text-left hover:text-accent-text"><FileText className="h-4 w-4 shrink-0 text-subtle" /><span className="break-all">{e.name}</span></button>
                        ) : (
                          <span className="inline-flex items-center gap-2"><File className="h-4 w-4 shrink-0 text-subtle" /><span className="break-all">{e.name}</span></span>
                        )}
                        <div className="pl-6 text-2xs text-subtle sm:hidden">{e.type === "file" && <span className="font-mono">{fmtBytes(e.size)}, </span>}{timeAgo(e.modifiedAt)}</div>
                      </td>
                      <td className="hidden px-4 py-2 text-right font-mono text-xs text-muted sm:table-cell">{e.type === "dir" ? "—" : fmtBytes(e.size)}</td>
                      <td className="hidden px-4 py-2 text-right text-xs text-subtle sm:table-cell">{timeAgo(e.modifiedAt)}</td>
                      <td className="px-2 py-1">
                        <div className="flex justify-end gap-0.5">
                          {e.type === "file" && <IconBtn label={`Download ${e.name}`} onClick={() => void download(p)}><Download className="h-3.5 w-3.5" /></IconBtn>}
                          {editable && access.has("files.edit") && <IconBtn label={`Edit ${e.name}`} onClick={() => void open(p)}><Pencil className="h-3.5 w-3.5" /></IconBtn>}
                          {access.has("files.edit") && <IconBtn label={`Rename ${e.name}`} onClick={() => { setNameInput(e.name); setDialog({ kind: "rename", from: p }); }}><span className="text-[10px] font-semibold">Aa</span></IconBtn>}
                          {access.has("files.delete") && <IconBtn label={`Delete ${e.name}`} danger onClick={() => setDialog({ kind: "delete", path: p, isDir: e.type === "dir" })}><Trash2 className="h-3.5 w-3.5" /></IconBtn>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
      </div>
      <p className="mt-2 text-2xs text-subtle">Files live on {s.node?.name ?? "the node"}. Arcten manages the server jar separately; it isn&apos;t shown here.{access.has("files.upload") && " Drop files anywhere on this page to upload them to this folder."}</p>

      {uploads.overlay}
      <Modal open={!!dialog} onOpenChange={(o) => !o && setDialog(null)}
        title={dialog?.kind === "mkdir" ? "New folder" : dialog?.kind === "rename" ? "Rename" : `Delete ${dialog?.kind === "delete" ? dialog.path : ""}?`}
        description={dialog?.kind === "delete" ? (dialog.isDir ? "Deletes the folder and everything in it. This can't be undone; take a backup first if unsure." : "This can't be undone.") : undefined}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
          <Button variant={dialog?.kind === "delete" ? "danger" : "primary"} loading={busy === "dialog"} type="submit" form="file-dialog"
            disabled={dialog?.kind !== "delete" && !nameInput.trim()}>{dialog?.kind === "delete" ? "Delete" : dialog?.kind === "rename" ? "Rename" : "Create"}</Button></>}>
        <form id="file-dialog" onSubmit={submitDialog}>
          {dialog?.kind !== "delete" ? (
            <Field label="Name" htmlFor="f-name"><input id="f-name" className="input font-mono text-xs" value={nameInput} onChange={(e) => setNameInput(e.target.value)} autoFocus /></Field>
          ) : <p className="break-all font-mono text-xs text-muted">{dialog.path}</p>}
          {error && dialog && <div className="mt-3"><ErrorBanner message={error} /></div>}
        </form>
      </Modal>
    </>
  );
}

function IconBtn({ label, onClick, children, danger }: { label: string; onClick: () => void; children: ReactNode; danger?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className={`grid h-9 w-9 place-items-center sm:h-7 sm:w-7 rounded text-subtle hover:bg-raised ${danger ? "hover:text-danger" : "hover:text-fg"}`}>{children}</button>
  );
}
