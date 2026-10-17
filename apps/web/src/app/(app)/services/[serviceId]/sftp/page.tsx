"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, X } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function ServiceSftpPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const { org } = useOrg();
  const params = useSearchParams();
  const qc = useQueryClient();
  const access = useResourceAccess("service", serviceId);
  const jobsKey = ["service-sftp-targets", org.id, serviceId];
  const jobs = useQuery({ queryKey: jobsKey, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/sftp-targets", { params: { path: { orgId: org.id, serviceId } } })) });
  const schedules = jobs.data?.items ?? [];
  const persistentVolume = jobs.data?.persistentVolume ?? null;
  const [scheduleId, setScheduleId] = useState(params.get("scheduleId") ?? "");
  useEffect(() => { if (!schedules.some((job) => job.id === scheduleId)) setScheduleId(schedules[0]?.id ?? ""); }, [schedules, scheduleId]);
  const key = ["service-sftp", org.id, serviceId, scheduleId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/schedules/{scheduleId}/sftp", { params: { path: { orgId: org.id, serviceId, scheduleId } } })),
    enabled: !!scheduleId,
    refetchInterval: 10_000,
  });
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<string | null>(null);
  const manage = access.has("sftp.manage");
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  async function revoke(credId: string) {
    setRowError(null); setRowNotice(null);
    try {
      const result = await unwrap(api.DELETE("/api/v1/organizations/{orgId}/services/{serviceId}/schedules/{scheduleId}/sftp/credentials/{credId}", { params: { path: { orgId: org.id, serviceId, scheduleId, credId } } }));
      if (typeof result === "object" && result !== null && "status" in result && result.status === "revocation_pending" && "operationId" in result) {
        setRowNotice(`Revocation is queued until the node reconnects. Existing sessions may remain usable until it applies (operation ${result.operationId}).`);
      }
    } catch (err) { setRowError(errorMessage(err)); }
    refresh();
  }

  if (jobs.isError) return <ErrorBanner message={errorMessage(jobs.error)} onRetry={() => jobs.refetch()} />;
  if (!jobs.data) return <Skeleton className="h-32" />;
  if (!schedules.length && !persistentVolume) return <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No persistent data" body="Configure a persistent service volume or add a scheduled job with a persistent data path. SFTP is confined to the selected data directory and cannot browse deployment images or node files." />;

  if (!schedules.length && persistentVolume) return <section className="card flex flex-wrap items-center gap-3 p-4">
    <KeyRound className="h-4 w-4 text-muted" /><div className="min-w-0 flex-1"><h2 className="text-[13px] font-semibold">Service persistent volume</h2><p className="mt-1 text-xs text-muted">SFTP is limited to the service’s persistent data mounted at {persistentVolume.mountPath}.</p></div>
    <Link className="inline-flex h-9 items-center rounded border border-accent-solid bg-accent-solid px-3.5 text-sm font-medium text-accent-fg" href={`/services/${serviceId}/sftp/volume`}>Manage SFTP access</Link>
  </section>;

  const selected = schedules.find((job) => job.id === scheduleId);
  return <div className="space-y-6">
    {persistentVolume && <section className="card flex flex-wrap items-center gap-3 p-4">
      <KeyRound className="h-4 w-4 text-muted" /><div className="min-w-0 flex-1"><h2 className="text-[13px] font-semibold">Service persistent volume</h2><p className="mt-1 text-xs text-muted">SFTP access to {persistentVolume.mountPath} is managed separately from scheduled-job directories.</p></div>
      <Link className="inline-flex h-9 items-center rounded border border-line-strong bg-raised px-3.5 text-sm font-medium text-fg hover:border-subtle" href={`/services/${serviceId}/sftp/volume`}>Manage volume SFTP</Link>
    </section>}
    <section className="card p-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Persistent data directory" htmlFor="sftp-schedule">
          <select id="sftp-schedule" className="input min-w-64" value={scheduleId} onChange={(event) => setScheduleId(event.target.value)}>
        {schedules.map((job) => <option key={job.id} value={job.id}>{job.name} · {job.mountPath}</option>)}
          </select>
        </Field>
        {selected && <p className="text-xs text-muted">Container path {selected.mountPath} is stored under this schedule’s isolated node directory.</p>}
      </div>
      <p className="mt-3 text-xs text-muted">This SFTP account can access only the selected schedule’s persistent data. It has no shell access and cannot reach other services or node files. Keep an off-node backup for recovery after node loss.</p>
    </section>

    {q.isError && <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />}
    {q.data && <>
      <section className="card p-4">
        <h2 className="mb-3 flex items-center gap-2 text-[13px] font-semibold"><KeyRound className="h-4 w-4 text-muted" /> Connection</h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-4">
          <Detail label="Host" value={q.data.host ?? "—"} copyable />
          <Detail label="Port" value={q.data.port ? String(q.data.port) : "—"} />
          <Detail label="Host key" value={q.data.fingerprint ?? "unknown"} copyable />
          <div><dt className="text-2xs uppercase tracking-wide text-subtle">Node</dt><dd className="mt-0.5">{q.data.nodeOnline ? <Badge tone="ok">Online</Badge> : <Badge>Offline</Badge>}</dd></div>
        </dl>
        <p className="mt-2 text-xs text-subtle">SFTP root: {q.data.mountPath}</p>
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between"><h2 className="text-[13px] font-semibold">Credentials</h2>{manage && <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New credential</Button>}</div>
        {rowError && <div className="mb-3"><ErrorBanner message={rowError} /></div>}
        {rowNotice && <div className="mb-3 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px] text-muted" role="status">{rowNotice}</div>}
        {q.data.credentials.length === 0 ? <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No SFTP credentials" body="Create a restricted account for this scheduled job’s persistent files." /> : <div className="card divide-y divide-line">
          {q.data.credentials.map((credential) => <div key={credential.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-[13px] font-medium"><span className="font-mono">{credential.username}</span>{credential.readOnly ? <Badge>Read-only</Badge> : <Badge tone="accent">Read/write</Badge>}{credential.label && <span className="text-xs font-normal text-subtle">{credential.label}</span>}</div>
              <div className="text-xs text-subtle">{credential.hasPassword ? "password" : "key-only"}{credential.keyCount ? ` · ${credential.keyCount} key${credential.keyCount === 1 ? "" : "s"}` : ""}{credential.expiresAt ? ` · expires ${new Date(credential.expiresAt).toLocaleDateString()}` : ""}{` · ${credential.lastUsedAt ? `last used ${timeAgo(credential.lastUsedAt)}` : "never used"}`}</div>
            </div>
            {manage && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => void revoke(credential.id)}>Revoke</Button>}
          </div>)}
        </div>}
      </section>
      {q.data.sessions.length > 0 && <section><h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2><div className="card divide-y divide-line">{q.data.sessions.map((session, index) => <div key={index} className="flex items-center gap-3 px-4 py-2.5 text-xs"><span className="font-mono font-medium">{session.username}</span><span className="text-subtle">{session.remoteIp ?? "unknown IP"}</span><span className="flex-1" /><span className="text-subtle">since {timeAgo(session.startedAt)}</span></div>)}</div></section>}
      <CreateServiceSftpModal orgId={org.id} serviceId={serviceId} scheduleId={scheduleId} open={creating} onOpenChange={setCreating} onDone={refresh} />
    </>}
  </div>;
}

function Detail({ label, value, copyable }: { label: string; value: string; copyable?: boolean }) {
  const [copied, setCopied] = useState(false);
  return <div className="min-w-0"><dt className="text-2xs uppercase tracking-wide text-subtle">{label}</dt><dd className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-xs"><span className="truncate">{value}</span>{copyable && value !== "—" && value !== "unknown" && <button aria-label={`Copy ${label}`} onClick={() => { void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }); }}>{copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3 text-subtle" />}</button>}</dd></div>;
}

function CreateServiceSftpModal({ orgId, serviceId, scheduleId, open, onOpenChange, onDone }: { orgId: string; serviceId: string; scheduleId: string; open: boolean; onOpenChange: (open: boolean) => void; onDone: () => void }) {
  const [label, setLabel] = useState(""); const [readOnly, setReadOnly] = useState(false); const [keys, setKeys] = useState("");
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null); const [copied, setCopied] = useState(false); const [error, setError] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setLabel(""); setReadOnly(false); setKeys(""); setCreated(null); setError(null); setCopied(false); } }, [open]);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/schedules/{scheduleId}/sftp/credentials", { params: { path: { orgId, serviceId, scheduleId } }, body: { label, readOnly, publicKeys: keys.split("\n").map((key) => key.trim()).filter(Boolean) } }));
      setCreated({ username: result.username, password: result.password }); onDone();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return <Modal open={open} onOpenChange={onOpenChange} title={created ? "Credential created" : "New SFTP credential"} description={created ? "Copy the password now; it is shown once and only its hash is stored." : "This credential is confined to the selected persistent data directory."} footer={created ? <Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button> : <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="service-sftp-new" loading={busy}>Create</Button></>}>
    {created ? <div className="space-y-2 font-mono text-xs"><div className="flex justify-between rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">user</span><span>{created.username}</span></div><div className="flex items-center justify-between gap-2 rounded border border-line-strong bg-surface-2 px-2 py-1.5"><span className="text-subtle">pass</span><span className="truncate">{created.password}</span><button aria-label="Copy password" onClick={() => { void navigator.clipboard?.writeText(created.password).then(() => setCopied(true)); }}>{copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5 text-subtle" />}</button></div></div> : <form id="service-sftp-new" onSubmit={submit} className="space-y-4" noValidate>
      {error && <ErrorBanner message={error} />}<Field label="Label (optional)" htmlFor="service-sftp-label"><input id="service-sftp-label" className="input" autoFocus value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Build server" /></Field>
      <label className="flex cursor-pointer items-start gap-2.5 rounded border border-line-strong px-3 py-2"><input type="checkbox" className="mt-0.5 accent-[rgb(var(--accent))]" checked={readOnly} onChange={(event) => setReadOnly(event.target.checked)} /><span><span className="block text-[13px] font-medium">Read-only</span><span className="block text-xs text-muted">Can browse and download, but not change files.</span></span></label>
      <Field label="SSH public keys (optional, one per line)" htmlFor="service-sftp-keys"><textarea id="service-sftp-keys" className="input h-20 font-mono text-xs" value={keys} onChange={(event) => setKeys(event.target.value)} placeholder="ssh-ed25519 AAAA..." /></Field>
    </form>}
  </Modal>;
}
