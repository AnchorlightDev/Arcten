"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileArchive, Upload } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { fmtBytes } from "./charts";
import { Button, ErrorBanner, Field, Modal } from "./ui";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export type Jar = { id: string; name: string; kind: "server" | "proxy"; mcVersion: string; filename: string; sha256: string; sizeBytes: number; createdAt: string; uploadedBy: string | null; usedBy: { id: string; name: string }[] };

export function useJars(kind?: "server" | "proxy") {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["mc-jars", org.id, kind ?? "all"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/jars", { params: { path: { orgId: org.id }, query: kind ? { kind } : {} } })),
  });
}

/** Uploads raw bytes with progress (fetch can't report upload progress). */
function uploadJar(orgId: string, file: File, q: { name: string; kind: string; mcVersion: string }, onProgress: (f: number) => void): Promise<Jar & { existing: boolean }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const qs = new URLSearchParams({ ...q, filename: file.name });
    xhr.open("POST", `/api/v1/organizations/${orgId}/minecraft/jars?${qs}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-arcten-csrf", "1");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: { error?: { message?: string } } & Record<string, unknown> = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as never);
      else reject(new Error(body.error?.message ?? (xhr.status === 413 ? "That file is larger than 200 MiB." : `Upload failed (HTTP ${xhr.status}).`)));
    };
    xhr.onerror = () => reject(new Error("Upload failed: the connection was interrupted."));
    xhr.send(file);
  });
}

/** Upload dialog. Guesses name and version from the file name (e.g. paper-1.21.4-230.jar). */
export function UploadJarModal({ open, onOpenChange, kind, onUploaded }: { open: boolean; onOpenChange: (o: boolean) => void; kind: "server" | "proxy"; onUploaded: (j: Jar & { existing: boolean }) => void }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  function pick(f: File | undefined) {
    setError(null);
    if (!f) return;
    if (!/\.jar$/i.test(f.name)) { setError("Choose a .jar file."); return; }
    setFile(f);
    const base = f.name.replace(/\.jar$/i, "");
    if (!name) setName(base);
    const v = /(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9]+)?)/.exec(base)?.[1];
    if (v && !version) setVersion(v);
  }
  async function submit() {
    if (!file) return;
    setError(null); setProgress(0);
    try {
      const j = await uploadJar(org.id, file, { name: name.trim(), kind, mcVersion: version.trim() }, setProgress);
      await qc.invalidateQueries({ queryKey: ["mc-jars", org.id] });
      onUploaded(j);
      setFile(null); setName(""); setVersion("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setProgress(null);
    }
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={kind === "proxy" ? "Upload a proxy jar" : "Upload a server jar"}
      description="Stored in this organisation's jar library. Nodes download it from Arcten and check its SHA-256 before running it."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={progress !== null} disabled={!file || !name.trim() || !version.trim()} onClick={submit}>Upload</Button></>}>
      <div className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <div className="flex items-center gap-3">
          <Button type="button" icon={<FileArchive className="h-3.5 w-3.5" />} onClick={() => input.current?.click()}>Choose .jar</Button>
          <input ref={input} type="file" accept=".jar,application/java-archive" className="hidden" aria-label="Jar file" onChange={(e) => pick(e.target.files?.[0])} />
          <span className="min-w-0 truncate text-[13px] text-muted">{file ? `${file.name} · ${fmtBytes(file.size)}` : "No file chosen"}</span>
        </div>
        <Field label="Name" htmlFor="jar-name" hint="How it appears in the jar list"><input id="jar-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={kind === "proxy" ? "Proxy version" : "Minecraft version"} htmlFor="jar-ver" hint={kind === "proxy" ? "e.g. 3.4.0" : "Used to pick the right Java, e.g. 1.21.4"}>
          <input id="jar-ver" className="input font-mono text-xs" value={version} onChange={(e) => setVersion(e.target.value)} />
        </Field>
        {progress !== null && (
          <div role="progressbar" aria-label="Upload progress" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-raised">
            <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Select an uploaded jar, or upload one on the spot. */
export function JarPicker({ kind, value, onChange, id, label = "Uploaded jar", action }: { kind: "server" | "proxy"; value: string; onChange: (jarId: string, jar?: Jar) => void; id: string; label?: string; action?: ReactNode }) {
  const jars = useJars(kind);
  const [open, setOpen] = useState(false);
  const items = jars.data?.items ?? [];
  const selected = items.find((j) => j.id === value);
  const hint = selected ? `Version ${selected.mcVersion} · ${fmtBytes(selected.sizeBytes)} · sha256 ${selected.sha256.slice(0, 12)}…` : items.length ? null : "Nothing uploaded yet. Upload a jar to choose it here.";
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      {/* Select and buttons share one row (wrapping on narrow screens); the hint sits below it so it can't push the buttons out of line. */}
      <div className="flex flex-wrap items-center gap-2">
        <select id={id} className="input min-w-0 flex-1 basis-56" value={value} onChange={(e) => onChange(e.target.value, items.find((j) => j.id === e.target.value))}>
          <option value="">{items.length ? "Choose a jar…" : "No jars uploaded"}</option>
          {items.map((j) => <option key={j.id} value={j.id}>{j.name} ({j.mcVersion})</option>)}
        </select>
        <div className="flex shrink-0 gap-2">
          <Button type="button" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => setOpen(true)}>Upload…</Button>
          {action}
        </div>
      </div>
      {hint && <p className="mt-1.5 text-xs text-muted">{hint}</p>}
      <UploadJarModal open={open} onOpenChange={setOpen} kind={kind} onUploaded={(j) => { setOpen(false); onChange(j.id, j); }} />
    </div>
  );
}
