"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, X } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function SftpPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const { org } = useOrg();
  const qc = useQueryClient();
  const key = ["sftp", org.id, serverId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/{serverId}/sftp", { params: { path: { orgId: org.id, serverId } } })) });
  const access = useResourceAccess("minecraft_server", serverId);
  const manage = access.has("sftp.manage");
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  async function revoke(credId: string) {
    setRowError(null);
    setRowNotice(null);
    try {
      const result = await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/{serverId}/sftp/credentials/{credId}", { params: { path: { orgId: org.id, serverId, credId } } }));
      if (typeof result === "object" && result !== null && "status" in result && result.status === "revocation_pending" && "operationId" in result) {
        setRowNotice(`The credential is revoked in Arcten, but this node is offline. Existing sessions and cached credentials may remain usable until the node reconnects and applies the revocation (operation ${result.operationId}).`);
      }
    }
    catch (err) { setRowError(errorMessage(err)); }
    refresh();
  }

  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;

  return (
    <div className="space-y-6">
      <section className="card p-4">
        <h2 className="mb-3 flex items-center gap-2 text-[13px] font-semibold"><KeyRound className="h-4 w-4 text-muted" /> Connection</h2>
        {!q.data ? <Skeleton className="h-16" /> : (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-4">
            <Detail label="Host" value={q.data.host ?? "—"} mono copyable />
            <Detail label="Port" value={q.data.port ? String(q.data.port) : "—"} mono />
            <Detail label="Host key" value={q.data.fingerprint ?? "unknown"} mono copyable />
            <div><dt className="text-2xs uppercase tracking-wide text-subtle">Node</dt><dd className="mt-0.5">{q.data.nodeOnline ? <Badge tone="ok">Online</Badge> : <Badge>Offline</Badge>}</dd></div>
          </dl>
        )}
        <p className="mt-3 text-xs text-muted">Connect with any SFTP client. There is no shell access, and each credential is confined to this server&apos;s files. Verify the host-key fingerprint on first connect.</p>
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[13px] font-semibold">Credentials</h2>
          {manage && <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New credential</Button>}
        </div>
        {rowError && <div className="mb-3"><ErrorBanner message={rowError} /></div>}
        {rowNotice && <div className="mb-3 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px] text-muted" role="status">{rowNotice}</div>}
        {!q.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
          : q.data.credentials.length === 0 ? <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No SFTP credentials" body="Create one to upload plugins, edit configs or pull backups over SFTP." />
          : <div className="card divide-y divide-line">
              {q.data.credentials.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[13px] font-medium">
                      <span className="font-mono">{c.username}</span>
                      {c.readOnly ? <Badge>Read-only</Badge> : <Badge tone="accent">Read/write</Badge>}
                      {c.label && <span className="text-xs font-normal text-subtle">{c.label}</span>}
                    </div>
                    <div className="text-xs text-subtle">
                      {c.hasPassword ? "password" : "key-only"}{c.keyCount > 0 ? ` · ${c.keyCount} key${c.keyCount > 1 ? "s" : ""}` : ""}
                      {c.expiresAt ? ` · expires ${new Date(c.expiresAt).toLocaleDateString("en-AU", { dateStyle: "medium" })}` : ""}
                      {` · ${c.lastUsedAt ? `last used ${timeAgo(c.lastUsedAt)}` : "never used"}`}
                    </div>
                  </div>
                  {manage && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => revoke(c.id)}>Revoke</Button>}
                </div>
              ))}
            </div>}
      </section>

      {q.data && q.data.sessions.length > 0 && (
        <section>
          <h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2>
          <div className="card divide-y divide-line">
            {q.data.sessions.map((s, i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-2.5 text-xs">
                <span className="font-mono font-medium">{s.username}</span>
                <span className="text-subtle">{s.remoteIp ?? "unknown IP"}</span>
                <span className="flex-1" />
                <span className="text-subtle">since {timeAgo(s.startedAt)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <CreateModal orgId={org.id} serverId={serverId} open={creating} onOpenChange={setCreating} onDone={refresh} />
    </div>
  );
}

function Detail({ label, value, mono, copyable }: { label: string; value: string; mono?: boolean; copyable?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="min-w-0">
      <dt className="text-2xs uppercase tracking-wide text-subtle">{label}</dt>
      <dd className={`mt-0.5 flex items-center gap-1.5 truncate ${mono ? "font-mono text-xs" : ""}`}>
        <span className="truncate">{value}</span>
        {copyable && value !== "—" && value !== "unknown" && (
          <button aria-label={`Copy ${label}`} onClick={() => { navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {}); }}>
            {copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3 text-subtle" />}
          </button>
        )}
      </dd>
    </div>
  );
}

function CreateModal({ orgId, serverId, open, onOpenChange, onDone }: { orgId: string; serverId: string; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [label, setLabel] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [keys, setKeys] = useState("");
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setLabel(""); setReadOnly(false); setKeys(""); setCreated(null); setError(null); setCopied(false); } }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    const publicKeys = keys.split("\n").map((k) => k.trim()).filter(Boolean);
    try {
      const r = await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/{serverId}/sftp/credentials", { params: { path: { orgId, serverId } }, body: { label, readOnly, publicKeys } }));
      setCreated({ username: r.username, password: r.password });
      onDone();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={created ? "Credential created" : "New SFTP credential"}
      description={created ? "Copy the password now — it's shown once and Arcten only stores its hash." : "Generates a username and password confined to this server's files."}
      footer={created
        ? <Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>
        : <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="sftp-new" loading={busy}>Create</Button></>}>
      {created ? (
        <div className="space-y-2 font-mono text-xs">
          <div className="flex justify-between rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">user</span><span>{created.username}</span></div>
          <div className="flex items-center justify-between gap-2 rounded border border-line-strong bg-surface-2 px-2 py-1.5">
            <span className="text-subtle">pass</span>
            <span className="truncate">{created.password}</span>
            <button aria-label="Copy password" onClick={() => { navigator.clipboard?.writeText(created.password).then(() => setCopied(true), () => {}); }}>
              {copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      ) : (
        <form id="sftp-new" onSubmit={submit} className="space-y-4" noValidate>
          {error && <ErrorBanner message={error} />}
          <Field label="Label (optional)" htmlFor="s-label"><input id="s-label" className="input" autoFocus value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ben's laptop" /></Field>
          <label className="flex cursor-pointer items-start gap-2.5 rounded border border-line-strong px-3 py-2">
            <input type="checkbox" className="mt-0.5 accent-[rgb(var(--accent))]" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
            <span><span className="block text-[13px] font-medium">Read-only</span><span className="block text-xs text-muted">Can browse and download, but not change files.</span></span>
          </label>
          <Field label="SSH public keys (optional, one per line)" htmlFor="s-keys">
            <textarea id="s-keys" className="input h-20 font-mono text-xs" value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="ssh-ed25519 AAAA..." />
          </Field>
        </form>
      )}
    </Modal>
  );
}
