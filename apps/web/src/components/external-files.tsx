"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Download, File, FileText, Folder, FolderPlus, Home, Pencil, Save, Trash2, Upload, X } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { fmtBytes } from "./charts";
import { ReviewChangesModal } from "./line-diff";
import { Button, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "./ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { TEXT_FILE, validateStructuredFile } from "@/lib/structured-file";

/** The biggest text file the editor opens, and the biggest file of any kind that can be moved. They match the API's limits. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;

/** "/plugins" + "A.jar" is "/plugins/A.jar". The server's root is "/". */
const join = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);

type Dialog = { kind: "mkdir" } | { kind: "rename"; from: string } | { kind: "delete"; path: string; isDir: boolean };

/**
 * The files of a server at a hosting provider: browse folders, open and edit text files, upload,
 * download, rename and delete. Everyone who can see the server can browse. Opening, downloading and
 * changing files needs `canManage`, because server files hold passwords.
 */
export function ExternalFiles({ bindingId, provider, canManage }: { bindingId: string; provider: string; canManage: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const [dir, setDir] = useState("/");
  const [editing, setEditing] = useState<{ path: string; text: string; original: string } | null>(null);
  const [review, setReview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [discard, setDiscard] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const params = { path: { orgId: org.id, bindingId } };
  const base = `/api/v1/organizations/${org.id}/providers/servers/${bindingId}/files`;

  const list = useQuery({
    queryKey: ["provider-files", bindingId, dir],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files", { params: { ...params, query: { path: dir } } })),
    retry: false,
  });
  const reload = () => qc.invalidateQueries({ queryKey: ["provider-files", bindingId, dir] });

  /** Run one action, showing a spinner on whatever started it and the reason if it fails. */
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
      const f = await unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files/read", { params: { ...params, query: { path } } }));
      setEditing({ path, text: f.content, original: f.content });
      setDiscard(false);
    });
  }

  async function save() {
    if (!editing) return;
    const ok = await run("save", async () => {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files/write", { params, body: { path: editing.path, content: editing.text } }));
      setEditing({ ...editing, original: editing.text });
      void reload();
    });
    if (ok) setReview(false);
  }

  function reviewSave() {
    if (!editing || editing.text === editing.original) return;
    const problem = validateStructuredFile(editing.path, editing.text);
    setError(problem);
    if (!problem) setReview(true);
  }

  async function download(path: string) {
    await run(`dl:${path}`, async () => {
      const res = await fetch(`${base}/download?${new URLSearchParams({ path })}`, { credentials: "include" });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `Download failed (HTTP ${res.status}).`);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = path.split("/").pop()!;
      a.click();
      URL.revokeObjectURL(a.href);
    });
  }

  async function onUpload(files: FileList | null) {
    const f = files?.[0];
    if (upload.current) upload.current.value = "";
    if (!f) return;
    if (f.size > MAX_FILE_BYTES) return setError("Files up to 256 MB can be uploaded here.");
    if (list.data?.some((e) => e.name === f.name && e.isDirectory)) return setError(`There is already a folder called ${f.name} here.`);
    await run("upload", () => sendFile(`${base}/upload?${new URLSearchParams({ path: join(dir, f.name) })}`, f, setProgress));
    setProgress(null);
    void reload();
  }

  async function submitDialog(e: FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    const name = nameInput.trim();
    if (dialog.kind !== "delete" && (name.includes("/") || name.includes("\\") || name === "." || name === "..")) {
      return setError("A name can't contain a slash, and can't be a single or double dot.");
    }
    const ok = await run("dialog", async () => {
      if (dialog.kind === "mkdir") await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files/mkdir", { params, body: { path: join(dir, name) } }));
      if (dialog.kind === "rename") await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files/rename", { params, body: { oldPath: dialog.from, newPath: join(dir, name) } }));
      if (dialog.kind === "delete") await unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files", { params: { ...params, query: { path: dialog.path } } }));
    });
    if (ok) { setDialog(null); void reload(); }
  }

  const crumbs = dir === "/" ? [] : dir.slice(1).split("/");
  const dirty = editing !== null && editing.text !== editing.original;

  if (editing) {
    return (
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <FileText className="h-4 w-4 text-subtle" />
          <span className="font-mono text-xs">{editing.path}</span>
          {dirty && <span className="text-2xs text-warn">Unsaved changes</span>}
          <div className="ml-auto flex gap-1">
            <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => (dirty && !discard ? setDiscard(true) : (setEditing(null), setError(null)))}>{dirty && discard ? "Discard changes" : "Close"}</Button>
            <Button size="sm" variant="primary" icon={<Save className="h-3.5 w-3.5" />} loading={busy === "save"} disabled={!dirty} onClick={reviewSave}>Review changes</Button>
          </div>
        </div>
        {error && <div className="border-b border-line p-2"><ErrorBanner message={error} /></div>}
        <textarea className="block h-[60vh] w-full resize-none theme-term bg-term-bg p-3 font-mono text-[12px] leading-[1.6] text-term-fg focus:outline-none" spellCheck={false}
          value={editing.text} onChange={(e) => { setEditing({ ...editing, text: e.target.value }); setDiscard(false); }} aria-label={`Contents of ${editing.path}`}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); reviewSave(); } }} />
        <p className="border-t border-line px-3 py-2 text-2xs text-subtle">
          Most settings files are read at startup, so restart the server to apply changes. JSON and YAML are checked before saving. Saving replaces the file at {provider}, including
          any change made there since you opened it.
        </p>
        <ReviewChangesModal open={review} onOpenChange={setReview} before={editing.original} after={editing.text} onConfirm={() => void save()} busy={busy === "save"} error={error}
          title="Review file changes" description={`Review the changes to ${editing.path}. The file is saved at ${provider} only after you confirm.`} confirmLabel="Save file" />
      </div>
    );
  }

  const entries = list.data;
  const showModified = entries?.some((e) => e.modifiedAt) ?? false;

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <nav className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-[13px]" aria-label="Folder">
          <button type="button" onClick={() => setDir("/")} className="inline-flex items-center gap-1 text-muted hover:text-fg"><Home className="h-3.5 w-3.5" /> server</button>
          {crumbs.map((c, i) => (
            <span key={i} className="inline-flex items-center gap-1">
              <ChevronRight className="h-3 w-3 text-subtle" />
              <button type="button" onClick={() => setDir(`/${crumbs.slice(0, i + 1).join("/")}`)} className="font-mono text-xs hover:text-accent-text">{c}</button>
            </span>
          ))}
        </nav>
        {canManage && <Button size="sm" icon={<FolderPlus className="h-3.5 w-3.5" />} onClick={() => { setNameInput(""); setError(null); setDialog({ kind: "mkdir" }); }}>New folder</Button>}
        {canManage && <Button size="sm" icon={<Upload className="h-3.5 w-3.5" />} loading={busy === "upload"} onClick={() => upload.current?.click()}>
          {busy === "upload" && progress !== null ? (progress < 1 ? `Uploading ${Math.round(progress * 100)}%` : `Sending to ${provider}`) : "Upload"}
        </Button>}
        {canManage && <input ref={upload} type="file" className="hidden" onChange={(e) => void onUpload(e.target.files)} aria-label="Upload a file" />}
      </div>
      {error && !dialog && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <div className="card overflow-x-auto">
        {list.isError ? <div className="p-4"><ErrorBanner message={errorMessage(list.error)} onRetry={() => void list.refetch()} /></div>
          : !entries ? <div className="space-y-px">{[0, 1, 2, 3].map((i) => <div key={i} className="px-4 py-3"><Skeleton className="h-4" /></div>)}</div>
          : entries.length === 0 ? <p className="px-4 py-10 text-center text-[13px] text-muted">This folder is empty.</p>
          : (
            <table className="w-full sm:min-w-[520px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr>
                  <th className="px-4 py-2 font-medium">Name</th><th className="hidden px-4 py-2 text-right font-medium sm:table-cell">Size</th>
                  {showModified && <th className="hidden px-4 py-2 text-right font-medium sm:table-cell">Modified</th>}
                  <th className="px-2 py-2 sm:w-28"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {entries.map((e) => {
                  const editable = canManage && !e.isDirectory && (TEXT_FILE.test(e.name) || !e.name.includes(".")) && (e.size ?? 0) <= MAX_TEXT_BYTES;
                  return (
                    <tr key={e.name} className="group hover:bg-raised/40">
                      <td className="px-4 py-2">
                        {e.isDirectory ? (
                          <button type="button" onClick={() => { setError(null); setDir(e.path); }} className="inline-flex items-center gap-2 text-left hover:text-accent-text"><Folder className="h-4 w-4 shrink-0 text-accent-text" /><span className="break-all">{e.name}</span></button>
                        ) : editable ? (
                          <button type="button" onClick={() => void open(e.path)} disabled={busy === `open:${e.path}`} className="inline-flex items-center gap-2 text-left hover:text-accent-text"><FileText className="h-4 w-4 shrink-0 text-subtle" /><span className="break-all">{e.name}</span></button>
                        ) : (
                          <span className="inline-flex items-center gap-2"><File className="h-4 w-4 shrink-0 text-subtle" /><span className="break-all">{e.name}</span></span>
                        )}
                        {!e.isDirectory && e.size !== null && <div className="pl-6 font-mono text-2xs text-subtle sm:hidden">{fmtBytes(e.size)}</div>}
                      </td>
                      <td className="hidden px-4 py-2 text-right font-mono text-xs text-muted sm:table-cell">{e.isDirectory || e.size === null ? "" : fmtBytes(e.size)}</td>
                      {showModified && <td className="hidden px-4 py-2 text-right text-xs text-subtle sm:table-cell">{e.modifiedAt ? timeAgo(e.modifiedAt) : ""}</td>}
                      <td className="px-2 py-1">
                        {canManage && <div className="flex justify-end gap-0.5">
                          {!e.isDirectory && <IconBtn label={`Download ${e.name}`} busy={busy === `dl:${e.path}`} onClick={() => void download(e.path)}><Download className="h-3.5 w-3.5" /></IconBtn>}
                          {editable && <IconBtn label={`Edit ${e.name}`} busy={busy === `open:${e.path}`} onClick={() => void open(e.path)}><Pencil className="h-3.5 w-3.5" /></IconBtn>}
                          <IconBtn label={`Rename ${e.name}`} onClick={() => { setNameInput(e.name); setError(null); setDialog({ kind: "rename", from: e.path }); }}><span className="text-[10px] font-semibold">Aa</span></IconBtn>
                          <IconBtn label={`Delete ${e.name}`} danger onClick={() => { setError(null); setDialog({ kind: "delete", path: e.path, isDir: e.isDirectory }); }}><Trash2 className="h-3.5 w-3.5" /></IconBtn>
                        </div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
      </div>
      <p className="mt-2 text-2xs text-subtle">
        These files are on {provider}, and each action is passed on to them, so it takes a moment. {canManage
          ? "Uploading replaces a file with the same name. Uploads, edits, renames and deletes are recorded in the audit log."
          : "You can browse folders. Opening, downloading and changing files needs permission to manage providers."}
      </p>

      <Modal open={!!dialog} onOpenChange={(o) => !o && setDialog(null)}
        title={dialog?.kind === "mkdir" ? "New folder" : dialog?.kind === "rename" ? "Rename" : `Delete ${dialog?.kind === "delete" ? dialog.path : ""}?`}
        description={dialog?.kind === "delete" ? (dialog.isDir ? "Deletes the folder and everything in it. This can't be undone." : "This can't be undone.") : undefined}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
          <Button variant={dialog?.kind === "delete" ? "danger" : "primary"} loading={busy === "dialog"} type="submit" form="provider-file-dialog"
            disabled={dialog?.kind !== "delete" && !nameInput.trim()}>{dialog?.kind === "delete" ? "Delete" : dialog?.kind === "rename" ? "Rename" : "Create"}</Button></>}>
        <form id="provider-file-dialog" onSubmit={submitDialog}>
          {dialog?.kind !== "delete" ? (
            <Field label="Name" htmlFor="pf-name"><input id="pf-name" className="input font-mono text-xs" value={nameInput} onChange={(e) => setNameInput(e.target.value)} maxLength={255} autoFocus /></Field>
          ) : <p className="break-all font-mono text-xs text-muted">{dialog.path}</p>}
          {error && dialog && <div className="mt-3"><ErrorBanner message={error} /></div>}
        </form>
      </Modal>
    </>
  );
}

/** Send a file's bytes as they are, reporting how much has left the browser (fetch can't report that). */
export function sendFile(url: string, file: File, onProgress: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-arcten-csrf", "1");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.upload.onload = () => onProgress(1);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let message: string | undefined;
      try { message = (JSON.parse(xhr.responseText) as { error?: { message?: string } }).error?.message; } catch { /* not JSON */ }
      reject(new Error(message ?? (xhr.status === 413 ? "That file is larger than 256 MB." : `Upload failed (HTTP ${xhr.status}).`)));
    };
    xhr.onerror = () => reject(new Error("Upload failed: the connection was interrupted."));
    xhr.send(file);
  });
}

function IconBtn({ label, onClick, children, danger, busy }: { label: string; onClick: () => void; children: ReactNode; danger?: boolean; busy?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={busy}
      className={`grid h-9 w-9 place-items-center sm:h-7 sm:w-7 rounded text-subtle hover:bg-raised ${danger ? "hover:text-danger" : "hover:text-fg"} ${busy ? "animate-pulse" : ""}`}>{children}</button>
  );
}
