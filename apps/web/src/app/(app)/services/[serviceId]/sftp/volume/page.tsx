"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, X } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function ServiceVolumeSftpPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const { org } = useOrg();
  const qc = useQueryClient();
  const access = useResourceAccess("service", serviceId);
  const key = ["service-volume-sftp", org.id, serviceId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/sftp-volume", { params: { path: { orgId: org.id, serviceId } } })), refetchInterval: 10_000 });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const manage = access.has("sftp.manage");
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  async function revoke(credId: string) {
    setError(null); setNotice(null);
    try {
      const result = await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/sftp-volume/credentials/{credId}", { params: { path: { orgId: org.id, serviceId, credId } } }));
      if (typeof result === "object" && result !== null && "status" in result && result.status === "revocation_pending" && "operationId" in result) setNotice(`Revocation is queued until the node reconnects (operation ${result.operationId}).`);
    } catch (err) { setError(errorMessage(err)); }
    refresh();
  }

  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => void q.refetch()} />;
  if (!q.data) return <Skeleton className="h-32" />;
  return <div className="space-y-6">
    <section className="card p-4">
      <h2 className="mb-3 flex items-center gap-2 text-[13px] font-semibold"><KeyRound className="h-4 w-4 text-muted" />Persistent service volume</h2>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-4">
        <Detail label="Host" value={q.data.host ?? "—"} copyable />
        <Detail label="Port" value={q.data.port ? String(q.data.port) : "—"} />
        <Detail label="Host key" value={q.data.fingerprint ?? "unknown"} copyable />
        <div><dt className="text-2xs uppercase tracking-wide text-subtle">Node</dt><dd className="mt-0.5">{q.data.nodeOnline ? <Badge tone="ok">Online</Badge> : <Badge>Offline</Badge>}</dd></div>
      </dl>
      <p className="mt-3 text-xs text-muted">SFTP root is limited to the persistent data mounted at <code className="font-mono">{q.data.mountPath}</code>. Deployment images, temporary writable layers, scheduled-job data, and node files are outside this account.</p>
    </section>

    {error && <ErrorBanner message={error} />}
    {notice && <p role="status" className="rounded border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs text-muted">{notice}</p>}
    <section>
      <div className="mb-3 flex items-center justify-between"><h2 className="text-[13px] font-semibold">Credentials</h2>{manage && <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New credential</Button>}</div>
      {q.data.credentials.length === 0 ? <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No SFTP credentials" body="Create a scoped account for this service’s persistent volume." /> : <div className="card divide-y divide-line">
        {q.data.credentials.map((credential) => <div key={credential.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-[13px] font-medium"><span className="font-mono">{credential.username}</span>{credential.readOnly ? <Badge>Read-only</Badge> : <Badge tone="accent">Read/write</Badge>}{credential.label && <span className="text-xs font-normal text-subtle">{credential.label}</span>}</div>
            <div className="text-xs text-subtle">{credential.hasPassword ? "password" : "key-only"}{credential.keyCount ? ` · ${credential.keyCount} keys` : ""}{credential.expiresAt ? ` · expires ${new Date(credential.expiresAt).toLocaleDateString()}` : ""} · {credential.lastUsedAt ? `last used ${timeAgo(credential.lastUsedAt)}` : "never used"}</div></div>
          {manage && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => void revoke(credential.id)}>Revoke</Button>}
        </div>)}
      </div>}
    </section>

    {q.data.sessions.length > 0 && <section><h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2><div className="card divide-y divide-line">{q.data.sessions.map((session, index) => <div key={index} className="flex items-center gap-3 px-4 py-2.5 text-xs"><span className="font-mono font-medium">{session.username}</span><span className="text-subtle">{session.remoteIp ?? "unknown IP"}</span><span className="flex-1" /><span className="text-subtle">since {timeAgo(session.startedAt)}</span></div>)}</div></section>}
    <CreateVolumeSftpModal orgId={org.id} serviceId={serviceId} open={creating} onOpenChange={setCreating} onDone={refresh} />
  </div>;
}

function Detail({ label, value, copyable }: { label: string; value: string; copyable?: boolean }) {
  const [copied, setCopied] = useState(false);
  return <div className="min-w-0"><dt className="text-2xs uppercase tracking-wide text-subtle">{label}</dt><dd className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-xs"><span className="truncate">{value}</span>{copyable && value !== "—" && value !== "unknown" && <button aria-label={`Copy ${label}`} onClick={() => { void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }); }}>{copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3 text-subtle" />}</button>}</dd></div>;
}

function CreateVolumeSftpModal({ orgId, serviceId, open, onOpenChange, onDone }: { orgId: string; serviceId: string; open: boolean; onOpenChange: (open: boolean) => void; onDone: () => void }) {
  const [label, setLabel] = useState(""); const [readOnly, setReadOnly] = useState(false); const [keys, setKeys] = useState("");
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null); const [copied, setCopied] = useState(false); const [error, setError] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setLabel(""); setReadOnly(false); setKeys(""); setCreated(null); setError(null); setCopied(false); } }, [open]);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/sftp-volume/credentials", { params: { path: { orgId, serviceId } }, body: { label, readOnly, publicKeys: keys.split("\n").map((key) => key.trim()).filter(Boolean) } }));
      setCreated({ username: result.username, password: result.password }); onDone();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return <Modal open={open} onOpenChange={onOpenChange} title={created ? "Credential created" : "New SFTP credential"} description={created ? "Copy the password now; it is shown once and only its hash is stored." : "This credential can access only this service’s persistent volume."} footer={created ? <Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button> : <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="service-volume-sftp-new" loading={busy}>Create</Button></>}>
    {created ? <div className="space-y-2 font-mono text-xs"><div className="flex justify-between rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">user</span><span>{created.username}</span></div><div className="flex items-center justify-between gap-2 rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">pass</span><span className="truncate">{created.password}</span><button aria-label="Copy password" onClick={() => { void navigator.clipboard?.writeText(created.password).then(() => setCopied(true)); }}>{copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5 text-subtle" />}</button></div></div> : <form id="service-volume-sftp-new" onSubmit={submit} className="space-y-4" noValidate>
      {error && <ErrorBanner message={error} />}<Field label="Label (optional)" htmlFor="service-volume-sftp-label"><input id="service-volume-sftp-label" className="input" autoFocus value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Content editor" /></Field>
      <label className="flex cursor-pointer items-start gap-2.5 rounded border border-line-strong px-3 py-2"><input type="checkbox" className="mt-0.5 accent-[rgb(var(--accent))]" checked={readOnly} onChange={(event) => setReadOnly(event.target.checked)} /><span><span className="block text-[13px] font-medium">Read-only</span><span className="block text-xs text-muted">Can browse and download, but not change files.</span></span></label>
      <Field label="SSH public keys (optional, one per line)" htmlFor="service-volume-sftp-keys"><textarea id="service-volume-sftp-keys" className="input h-20 font-mono text-xs" value={keys} onChange={(event) => setKeys(event.target.value)} placeholder="ssh-ed25519 AAAA..." /></Field>
    </form>}
  </Modal>;
}
