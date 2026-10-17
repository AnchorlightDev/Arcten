"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ChevronRight, CircleDashed, KeyRound, Loader2, Pause, Play, Plus, Rocket, ShieldAlert, Trash2, Upload, XCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, cx, EmptyState, ErrorBanner, Field, Modal, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const NODE_STATE: Record<string, { label: string; tone: "ok" | "danger" | "warn" | "neutral" | "accent"; Icon: typeof CheckCircle2; spin?: boolean }> = {
  pending: { label: "Waiting", tone: "neutral", Icon: CircleDashed },
  updating: { label: "Installing", tone: "accent", Icon: Loader2, spin: true },
  verifying: { label: "Restarting", tone: "accent", Icon: Loader2, spin: true },
  succeeded: { label: "Updated", tone: "ok", Icon: CheckCircle2 },
  failed: { label: "Failed", tone: "danger", Icon: XCircle },
  skipped: { label: "Skipped", tone: "neutral", Icon: CircleDashed },
};
const ROLLOUT_TONE: Record<string, "ok" | "danger" | "warn" | "neutral" | "accent"> = { running: "accent", paused: "warn", completed: "ok", cancelled: "neutral", superseded: "neutral" };

export default function AgentUpdatesPage() {
  const { user } = useOrg();
  const platform = user.platformRole !== "none";
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["update-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/updates")), enabled: platform });
  const releases = useQuery({ queryKey: ["agent-releases"], queryFn: () => unwrap(api.GET("/api/v1/agent-releases")), enabled: platform, refetchInterval: 10_000 });
  const rollouts = useQuery({
    queryKey: ["agent-rollouts"], queryFn: () => unwrap(api.GET("/api/v1/agent-rollouts")), enabled: platform,
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.status === "running") ? 2000 : 10_000),
  });
  const active = rollouts.data?.items.find((r) => r.status === "running" || r.status === "paused") ?? rollouts.data?.items[0];
  const reload = () => { void qc.invalidateQueries({ queryKey: ["agent-rollouts"] }); void qc.invalidateQueries({ queryKey: ["agent-releases"] }); void qc.invalidateQueries({ queryKey: ["agent-rollout"] }); };

  if (!platform) {
    return <><PageHeader title="Agent updates" /><div className="card"><EmptyState icon={<ShieldAlert className="h-5 w-5" />} title="Platform administrators only" body="Agent updates change every node. Ask a Platform Administrator." /></div></>;
  }

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/nodes" className="hover:text-fg">Nodes</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">Agent updates</span>
        <Link href="/platform-updates" className="ml-auto text-accent-text hover:underline">Platform (control-plane) updates →</Link>
      </nav>
      <PageHeader title="Agent updates" description="Publish a signed agent release and Arcten rolls it out: one canary node first, then in batches. Each node must reconnect on the new version before the next batch starts. A node that can't puts its previous version back on its own." />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {active ? <RolloutCard id={active.id} onChange={reload} /> : rollouts.data && (
            <div className="card"><EmptyState icon={<Rocket className="h-5 w-5" />} title="No rollouts yet" body="Publish a release to update your nodes." /></div>
          )}
          <Publish keysTrusted={(settings.data?.trustedKeys.length ?? 0) > 0} autoRollout={settings.data?.autoRollout ?? true} onDone={reload} />
          <Releases items={releases.data?.items} onChange={reload} />
        </div>
        <aside className="space-y-6">
          {settings.data ? <Policy s={settings.data} /> : <Skeleton className="h-40" />}
          {settings.data && <Keys keys={settings.data.trustedKeys} />}
        </aside>
      </div>
    </>
  );
}

function RolloutCard({ id, onChange }: { id: string; onChange: () => void }) {
  const q = useQuery({
    queryKey: ["agent-rollout", id], queryFn: () => unwrap(api.GET("/api/v1/agent-rollouts/{rolloutId}", { params: { path: { rolloutId: id } } })),
    refetchInterval: (x) => (x.state.data?.status === "running" ? 1500 : 10_000),
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const r = q.data;
  if (!r) return <Skeleton className="h-48" />;
  const done = r.counts.succeeded + r.counts.skipped;
  async function act(action: "pause" | "resume" | "cancel") {
    setBusy(action); setError(null);
    try { await unwrap(api.POST("/api/v1/agent-rollouts/{rolloutId}/{action}", { params: { path: { rolloutId: id, action } } })); onChange(); void q.refetch(); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  return (
    <section className="card" aria-labelledby="ro-title">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
        <h2 id="ro-title" className="text-[13px] font-semibold">Rollout of {r.version}</h2>
        <Badge tone={ROLLOUT_TONE[r.status] ?? "neutral"}>{r.status === "running" ? <><Loader2 className="h-3 w-3 animate-spin" />Rolling out</> : r.status[0]!.toUpperCase() + r.status.slice(1)}</Badge>
        <span className="text-xs text-subtle">{r.channel} · batches of {r.batchPercent}% · started {timeAgo(r.createdAt)}{r.createdBy ? ` by ${r.createdBy}` : ""}</span>
        <div className="ml-auto flex gap-1.5">
          {r.status === "running" && <Button size="sm" icon={<Pause className="h-3.5 w-3.5" />} loading={busy === "pause"} onClick={() => act("pause")}>Pause rollout</Button>}
          {r.status === "paused" && <Button size="sm" variant="primary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === "resume"} onClick={() => act("resume")}>Resume</Button>}
          {(r.status === "running" || r.status === "paused") && <Button size="sm" variant="ghost" loading={busy === "cancel"} onClick={() => act("cancel")}>Cancel</Button>}
        </div>
      </div>
      <div className="space-y-3 p-4">
        {r.pausedReason && r.status !== "completed" && (
          <div className={cx("rounded-md border px-3 py-2.5 text-[13px]", r.status === "paused" ? "border-warn/30 bg-warn/[.07]" : "border-line bg-bg/40")} role="status">{r.pausedReason}</div>
        )}
        {error && <ErrorBanner message={error} />}
        <div>
          <div className="mb-1 flex justify-between text-xs text-muted"><span>{done} of {r.counts.total} nodes done</span>{r.counts.failed > 0 && <span className="text-danger">{r.counts.failed} failed</span>}</div>
          <div className="flex h-2 overflow-hidden rounded-full bg-raised" role="progressbar" aria-valuemin={0} aria-valuemax={r.counts.total} aria-valuenow={done} aria-label="Rollout progress">
            <div className="bg-ok" style={{ width: `${(r.counts.succeeded / Math.max(1, r.counts.total)) * 100}%` }} />
            <div className="bg-accent" style={{ width: `${(r.counts.inProgress / Math.max(1, r.counts.total)) * 100}%` }} />
            <div className="bg-danger" style={{ width: `${(r.counts.failed / Math.max(1, r.counts.total)) * 100}%` }} />
          </div>
        </div>
        <table className="w-full text-[13px]">
          <thead className="text-left text-xs text-subtle"><tr><th className="py-1.5 font-medium">Node</th><th className="py-1.5 font-medium">State</th><th className="py-1.5 font-medium">From → to</th><th className="py-1.5 font-medium"><span className="sr-only">Detail</span></th></tr></thead>
          <tbody className="divide-y divide-line">
            {r.nodes?.map((n, i) => {
              const st = NODE_STATE[n.state] ?? NODE_STATE.pending!;
              return (
                <tr key={n.nodeId}>
                  <td className="py-2 pr-3"><Link href={`/nodes/${n.nodeId}`} className="font-mono text-xs hover:text-accent-text">{n.nodeName}</Link>{i === 0 && <Badge className="ml-2">Canary</Badge>}</td>
                  <td className="whitespace-nowrap py-2 pr-3"><Badge tone={st.tone}><st.Icon className={cx("h-3 w-3", st.spin && "animate-spin")} aria-hidden />{st.label}</Badge>{!n.connected && n.state === "pending" && <span className="ml-2 text-2xs text-subtle">offline, waits</span>}</td>
                  <td className="whitespace-nowrap py-2 pr-3 font-mono text-xs text-muted">{n.fromVersion ?? "—"} → {r.version}{n.currentVersion && n.currentVersion !== r.version && n.currentVersion !== n.fromVersion ? ` (now ${n.currentVersion})` : ""}</td>
                  <td className="max-w-[320px] py-2 text-xs text-muted">{n.error}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Publish({ keysTrusted, autoRollout, onDone }: { keysTrusted: boolean; autoRollout: boolean; onDone: () => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [pkg, setPkg] = useState<{ name: string; data: unknown; version: string; channel: string } | null>(null);
  const [notes, setNotes] = useState("");
  const [rollout, setRollout] = useState(autoRollout);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [releaseUrl, setReleaseUrl] = useState("");
  const [preview, setPreview] = useState<{ version: string; channel: "stable" | "beta"; notes: string | null; keyId: string; assetName: string; htmlUrl: string } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  useEffect(() => setRollout(autoRollout), [autoRollout]);

  async function previewRelease() {
    setPreviewBusy(true); setError(null); setResult(null); setPreview(null);
    try {
      const p = await unwrap(api.POST("/api/v1/agent-releases/import-preview", { body: { releaseUrl: releaseUrl.trim() } }));
      setPreview(p);
    } catch (err) { setError(errorMessage(err)); } finally { setPreviewBusy(false); }
  }

  async function importRelease() {
    if (!preview) return;
    setImportBusy(true); setError(null); setResult(null);
    try {
      const r = await unwrap(api.POST("/api/v1/agent-releases/import", { body: { releaseUrl: releaseUrl.trim(), rollout, ...(notes.trim() ? { notes: notes.trim() } : {}) } }));
      setResult(`Published ${r.release.version}. ${r.rolloutNote ?? "Not rolled out yet."}`);
      setPreview(null); setReleaseUrl(""); setNotes(""); onDone();
    } catch (err) { setError(errorMessage(err)); } finally { setImportBusy(false); }
  }

  async function pick(f: File | undefined) {
    setError(null); setResult(null); setPkg(null);
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const m = JSON.parse(data.manifest ?? "{}");
      if (data.format !== "arcten-release/1" || !m.version) throw new Error("That file isn't an Arcten release package (make one with: arcten release pack).");
      setPkg({ name: f.name, data, version: m.version, channel: m.channel });
    } catch (e) {
      setError(e instanceof SyntaxError ? "That file isn't valid JSON." : (e as Error).message);
    }
  }
  async function publish(e: FormEvent) {
    e.preventDefault();
    if (!pkg) return;
    setBusy(true); setError(null);
    try {
      const r = await unwrap(api.POST("/api/v1/agent-releases", { body: { package: pkg.data as never, rollout, ...(notes.trim() ? { notes: notes.trim() } : {}) } }));
      setResult(`Published ${r.release.version}. ${r.rolloutNote ?? "Not rolled out yet."}`);
      setPkg(null); setNotes("");
      if (file.current) file.current.value = "";
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-[13px] font-semibold">Publish a release</h2>
        <p className="mt-0.5 text-xs text-muted">Import a public GitHub Release or upload a package made with <code className="font-mono">arcten release pack</code>. Signatures are checked here and again on every node.</p>
      </div>
      <form onSubmit={publish} className="space-y-3 p-4">
        {!keysTrusted && <div className="rounded border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs">Add your release signing key first (right). Without it nothing can be published.</div>}
        {error && <ErrorBanner message={error} />}
        {result && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-[13px]" role="status">{result}</div>}
        <div className="space-y-2 rounded-md border border-line bg-bg/30 p-3">
          <Field label="Public GitHub Release URL" htmlFor="release-url" hint="Private releases can be downloaded and uploaded below.">
            <input id="release-url" className="input" type="url" value={releaseUrl} onChange={(e) => { setReleaseUrl(e.target.value); setPreview(null); }} placeholder="https://github.com/owner/repo/releases/tag/arcten-agent-0.1.1" />
          </Field>
          <div className="flex justify-end"><Button type="button" loading={previewBusy} disabled={!keysTrusted || !releaseUrl.trim()} onClick={() => void previewRelease()}>Preview release</Button></div>
          {preview && <div className="space-y-1 rounded border border-ok/30 bg-ok/[.05] px-3 py-2 text-xs" role="status">
            <p>Verified version <span className="font-mono font-medium">{preview.version}</span> · {preview.channel} · signing key <span className="font-mono">{preview.keyId}</span></p>
            <p>Package: <span className="font-mono">{preview.assetName}</span></p>
            {preview.notes && <p className="whitespace-pre-wrap text-muted">{preview.notes}</p>}
            <a className="text-accent-text hover:underline" href={preview.htmlUrl} target="_blank" rel="noreferrer">View GitHub Release</a>
          </div>}
          {preview && <div className="flex justify-end"><Button type="button" variant="primary" loading={importBusy} disabled={!keysTrusted} onClick={() => void importRelease()}>Import and publish</Button></div>}
        </div>
        <div className="flex items-center gap-2 text-xs text-subtle"><span className="h-px flex-1 bg-line" /><span>or upload a package</span><span className="h-px flex-1 bg-line" /></div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => file.current?.click()} disabled={!keysTrusted}>Choose package</Button>
          <input ref={file} type="file" accept=".json,application/json" className="hidden" aria-label="Release package" onChange={(e) => void pick(e.target.files?.[0])} />
          {pkg && <span className="text-[13px]"><span className="font-mono">{pkg.name}</span> · version <span className="font-mono">{pkg.version}</span> · {pkg.channel}</span>}
        </div>
        <Field label="Release notes (optional)" htmlFor="rel-notes"><textarea id="rel-notes" rows={2} className="input h-auto py-2" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} /></Field>
        <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={rollout} onChange={(e) => setRollout(e.target.checked)} /> Start rolling it out to nodes now</label>
        <div className="flex justify-end"><Button variant="primary" type="submit" loading={busy} disabled={!pkg}>Publish</Button></div>
      </form>
    </section>
  );
}

function Releases({ items, onChange }: { items?: { id: string; version: string; channel: string; keyId: string; notes: string | null; createdAt: string; withdrawnAt: string | null; nodesOnVersion: number; publishedBy: string | null }[]; onChange: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  async function act(id: string, kind: "rollout" | "withdraw") {
    setBusy(id + kind); setError(null);
    try {
      if (kind === "rollout") await unwrap(api.POST("/api/v1/agent-releases/{releaseId}/rollouts", { params: { path: { releaseId: id } }, body: {} }));
      else await unwrap(api.POST("/api/v1/agent-releases/{releaseId}/withdraw", { params: { path: { releaseId: id } } }));
      onChange();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  return (
    <section className="card">
      <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Releases</h2>
      {error && <div className="p-3"><ErrorBanner message={error} /></div>}
      {!items ? <div className="p-4"><Skeleton className="h-16" /></div> : items.length === 0 ? <p className="px-4 py-6 text-center text-[13px] text-muted">Nothing published yet.</p> : (
        <ul className="divide-y divide-line">
          {items.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
              <span className="font-mono font-medium">{r.version}</span>
              <Badge tone={r.channel === "beta" ? "warn" : "neutral"}>{r.channel}</Badge>
              {r.withdrawnAt && <Badge tone="danger">Withdrawn</Badge>}
              <span className="text-xs text-subtle">{timeAgo(r.createdAt)}{r.publishedBy ? ` by ${r.publishedBy}` : ""} · key {r.keyId} · {r.nodesOnVersion} node{r.nodesOnVersion === 1 ? "" : "s"} on it</span>
              {r.notes && <span className="w-full text-xs text-muted">{r.notes}</span>}
              {!r.withdrawnAt && (
                <span className="ml-auto flex gap-1">
                  <Button size="sm" variant="ghost" loading={busy === r.id + "rollout"} onClick={() => act(r.id, "rollout")}>Roll out</Button>
                  <Button size="sm" variant="ghost" loading={busy === r.id + "withdraw"} onClick={() => act(r.id, "withdraw")}>Withdraw</Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Policy({ s }: { s: { autoRollout: boolean; batchPercent: number; verifyTimeoutSeconds: number } }) {
  const qc = useQueryClient();
  const [auto, setAuto] = useState(s.autoRollout);
  const [pct, setPct] = useState(String(s.batchPercent));
  const [timeout, setTimeoutS] = useState(String(s.verifyTimeoutSeconds));
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function save(e: FormEvent) {
    e.preventDefault();
    setMsg(null); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/settings/updates", { body: { autoRollout: auto, batchPercent: Number(pct), verifyTimeoutSeconds: Number(timeout) } }));
      void qc.invalidateQueries({ queryKey: ["update-settings"] });
      setMsg("Saved.");
    } catch (err) { setError(errorMessage(err)); }
  }
  return (
    <section className="card">
      <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Rollout policy</h2>
      <form onSubmit={save} className="space-y-3 p-4">
        {error && <ErrorBanner message={error} />}
        {msg && <p className="text-xs text-ok" role="status">{msg}</p>}
        <label className="flex items-start gap-2 text-[13px]"><input type="checkbox" className="mt-0.5" checked={auto} onChange={(e) => setAuto(e.target.checked)} /><span>Roll out automatically when a release is published</span></label>
        <Field label="Batch size (% of nodes)" htmlFor="pol-pct" hint="After the canary succeeds."><input id="pol-pct" className="input" inputMode="numeric" value={pct} onChange={(e) => setPct(e.target.value)} /></Field>
        <Field label="Reconnect deadline (seconds)" htmlFor="pol-to" hint="How long a node has to come back on the new version before it counts as failed."><input id="pol-to" className="input" inputMode="numeric" value={timeout} onChange={(e) => setTimeoutS(e.target.value)} /></Field>
        <div className="flex justify-end"><Button type="submit" variant="primary" size="sm">Save policy</Button></div>
      </form>
    </section>
  );
}

function Keys({ keys }: { keys: { keyId: string; label: string; addedAt: string }[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pem, setPem] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const reload = () => qc.invalidateQueries({ queryKey: ["update-settings"] });
  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/settings/updates/keys", { body: { publicKeyPem: pem, label } }));
      setOpen(false); setPem(""); setLabel("");
      void reload();
    } catch (err) { setError(errorMessage(err)); }
  }
  return (
    <section className="card">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <h2 className="text-[13px] font-semibold">Trusted signing keys</h2>
        <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setOpen(true)}>Add key</Button>
      </div>
      {keys.length === 0 ? <p className="px-4 py-4 text-xs text-muted">None yet. Create one with <code className="font-mono">arcten release keygen</code> and add its public half here.</p> : (
        <ul className="divide-y divide-line">
          {keys.map((k) => (
            <li key={k.keyId} className="flex items-center gap-2 px-4 py-2.5 text-[13px]">
              <KeyRound className="h-3.5 w-3.5 text-subtle" />
              <span className="min-w-0 flex-1"><span className="block truncate">{k.label}</span><span className="font-mono text-2xs text-subtle">{k.keyId} · added {timeAgo(k.addedAt)}</span></span>
              <button type="button" aria-label={`Remove ${k.label}`} className="grid h-7 w-7 place-items-center rounded text-subtle hover:bg-raised hover:text-danger"
                onClick={async () => { await unwrap(api.DELETE("/api/v1/settings/updates/keys/{keyId}", { params: { path: { keyId: k.keyId } } })).catch(() => {}); void reload(); }}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-line px-4 py-2.5 text-2xs text-subtle">Nodes pin these keys when they first connect. After that, a new key is only accepted inside a release signed by a key they already trust, so a compromised panel can&apos;t push code to your nodes.</p>
      <Modal open={open} onOpenChange={setOpen} title="Trust a release signing key"
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" type="submit" form="key-form" disabled={!pem.trim() || !label.trim()}>Add key</Button></>}>
        <form id="key-form" onSubmit={add} className="space-y-3">
          {error && <ErrorBanner message={error} />}
          <Field label="Label" htmlFor="k-label"><input id="k-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Arcten release key 2026" /></Field>
          <Field label="Public key (PEM)" htmlFor="k-pem"><textarea id="k-pem" rows={4} className="input h-auto py-2 font-mono text-[11px]" value={pem} onChange={(e) => setPem(e.target.value)} placeholder="-----BEGIN PUBLIC KEY-----" /></Field>
        </form>
      </Modal>
    </section>
  );
}
