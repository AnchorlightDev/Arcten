"use client";

import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, FileArchive, Trash2, Upload } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { fmtBytes } from "@/components/charts";
import { UploadJarModal, useJars, type Jar } from "@/components/jar-picker";
import { Badge, Button, EmptyState, ErrorBanner, Modal, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function JarLibraryPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const jars = useJars();
  const [upload, setUpload] = useState<null | "server" | "proxy">(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [del, setDel] = useState<Jar | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = can("service.deploy");

  async function remove() {
    if (!del) return;
    setBusy(true); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/jars/{jarId}", { params: { path: { orgId: org.id, jarId: del.id } } }));
      await qc.invalidateQueries({ queryKey: ["mc-jars", org.id] });
      setDel(null);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/minecraft" className="hover:text-fg">Minecraft Servers</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">Jar library</span>
      </nav>
      <PageHeader title="Jar library" description="Your own server and proxy jars, such as patched or custom builds. Use them when creating servers and networks, or switch an existing server to one."
        actions={edit && <div className="flex gap-2">
          <Button icon={<Upload className="h-4 w-4" />} onClick={() => setUpload("proxy")}>Upload proxy jar</Button>
          <Button variant="primary" icon={<Upload className="h-4 w-4" />} onClick={() => setUpload("server")}>Upload server jar</Button>
        </div>} />
      {notice && <div className="mb-3 rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-[13px]" role="status">{notice}</div>}
      {jars.isError && <div className="mb-3"><ErrorBanner message={errorMessage(jars.error)} onRetry={() => jars.refetch()} /></div>}
      <div className="card overflow-x-auto">
        {!jars.data ? <div className="p-4"><Skeleton className="h-24" /></div> : jars.data.items.length === 0 ? (
          <EmptyState icon={<FileArchive className="h-5 w-5" />} title="No jars uploaded" body="Most servers don't need this: Arcten downloads Paper, Purpur, Vanilla and Velocity for you. Upload a jar when you run your own build." />
        ) : (
          <table className="w-full min-w-[720px] text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr><th className="px-4 py-2.5 font-medium">Jar</th><th className="px-4 py-2.5 font-medium">Type</th><th className="px-4 py-2.5 font-medium">Version</th><th className="px-4 py-2.5 font-medium">Used by</th><th className="px-4 py-2.5 text-right font-medium">Size</th><th className="w-12" /></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {jars.data.items.map((j) => (
                <tr key={j.id}>
                  <td className="px-4 py-2.5">
                    <div className="font-medium">{j.name}</div>
                    <div className="font-mono text-2xs text-subtle" title={j.sha256}>{j.filename} · sha256 {j.sha256.slice(0, 16)}… · {timeAgo(j.createdAt)}{j.uploadedBy ? ` by ${j.uploadedBy}` : ""}</div>
                  </td>
                  <td className="px-4 py-2.5"><Badge>{j.kind === "proxy" ? "Proxy" : "Server"}</Badge></td>
                  <td className="px-4 py-2.5 font-mono text-xs">{j.mcVersion}</td>
                  <td className="px-4 py-2.5 text-xs">{j.usedBy.length ? j.usedBy.map((u, i) => <span key={u.id}>{i > 0 && ", "}<Link href={`/minecraft/${u.id}`} className="hover:text-accent-text">{u.name}</Link></span>) : <span className="text-subtle">Not used</span>}</td>
                  <td className="px-4 py-2.5 text-right font-mono text-xs text-muted">{fmtBytes(j.sizeBytes)}</td>
                  <td className="px-2">{edit && <button type="button" aria-label={`Delete ${j.name}`} onClick={() => { setError(null); setDel(j); }} className="grid h-7 w-7 place-items-center rounded text-subtle hover:bg-raised hover:text-danger"><Trash2 className="h-3.5 w-3.5" /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <UploadJarModal open={!!upload} onOpenChange={(o) => !o && setUpload(null)} kind={upload ?? "server"}
        onUploaded={(j) => { setUpload(null); setNotice(j.existing ? `That file is already in the library as "${j.name}".` : `Uploaded ${j.name}.`); }} />
      <Modal open={!!del} onOpenChange={(o) => !o && setDel(null)} title={`Delete ${del?.name ?? ""}?`} description="Servers already running it keep their copy, but you can't create new servers from it."
        footer={<><Button variant="ghost" onClick={() => setDel(null)}>Cancel</Button><Button variant="danger" loading={busy} onClick={remove}>Delete</Button></>}>
        {error ? <ErrorBanner message={error} /> : <span />}
      </Modal>
    </>
  );
}
