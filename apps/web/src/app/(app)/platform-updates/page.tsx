"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle, CalendarClock, ChevronRight, KeyRound, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { OneTimeSecret } from "@/components/one-time-secret";
import { CopyButton } from "@/components/copy-button";

const RUN_TONE = { scheduled: "accent", running: "accent", succeeded: "ok", failed: "danger", cancelled: "neutral" } as const;
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : "unknown");

export default function PlatformUpdatesPage() {
  const { user } = useOrg();
  const platform = user.platformRole !== "none";
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["platform-updates"], queryFn: () => unwrap(api.GET("/api/v1/platform-updates")), enabled: platform,
    refetchInterval: (x) => (x.state.data?.runs.some((r) => r.status === "running") ? 3000 : 30_000),
  });
  const reload = () => void qc.invalidateQueries({ queryKey: ["platform-updates"] });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [when, setWhen] = useState("");
  const [agents, setAgents] = useState(true);
  const [token, setToken] = useState<string | null>(null);

  if (!platform) {
    return <><PageHeader title="Platform updates" /><div className="card"><EmptyState icon={<ShieldAlert className="h-5 w-5" />} title="Platform administrators only" body="Updating the control plane affects every organisation." /></div></>;
  }
  const d = q.data;
  const pending = d?.runs.find((r) => r.status === "scheduled" || r.status === "running");

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); reload(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  const schedule = (e: FormEvent) => {
    e.preventDefault();
    void act(() => unwrap(api.POST("/api/v1/platform-updates/runs", { body: { ...(when ? { scheduledFor: new Date(when).toISOString() } : {}), rollOutAgents: agents } })));
  };

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/nodes" className="hover:text-fg">Nodes</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">Platform updates</span>
      </nav>
      <PageHeader title="Platform updates"
        description="Arcten watches its own branch for new commits. Schedule an update and the host updater deploys that exact commit with a backup and health checks first, then rolls the newest agent release out to your nodes."
        actions={<Button icon={<RefreshCw className="h-4 w-4" />} disabled={busy} onClick={() => void act(() => unwrap(api.POST("/api/v1/platform-updates/check")))}>Check now</Button>} />
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}
      {!d ? <Skeleton className="h-48" /> : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6 lg:col-span-2">
            <section className="card p-4 space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <ArrowUpCircle className="h-5 w-5 text-accent-text" />
                <div className="flex-1 text-sm">
                  <div>Installed <span className="font-mono text-xs">{short(d.installedCommit)}</span> · Latest on <span className="font-mono text-xs">{d.settings.branch}</span>: <span className="font-mono text-xs">{short(d.latest?.commit)}</span></div>
                  {d.latest?.message && <div className="text-muted text-xs mt-0.5">{d.latest.message}</div>}
                  {d.latest && <div className="text-subtle text-xs">Checked {timeAgo(d.latest.checkedAt)}</div>}
                  {d.lastCheckError && <div className="text-danger text-xs">Last check failed: {d.lastCheckError}</div>}
                </div>
                {d.updateAvailable ? <Badge tone="accent">Update available</Badge> : d.latest ? <Badge tone="ok">Up to date</Badge> : null}
              </div>
              {pending ? (
                <div className="flex items-center gap-3 rounded-md border border-line px-3 py-2 text-sm">
                  <CalendarClock className="h-4 w-4" />
                  <span className="flex-1">{pending.status === "running" ? `Updating to ${short(pending.commitSha)} now…` : `${pending.requestedBy ? "Update" : "Automatic update"} to ${short(pending.commitSha)} scheduled for ${new Date(pending.scheduledFor).toLocaleString()}`}</span>
                  {pending.status === "scheduled" && <Button disabled={busy} icon={<XCircle className="h-4 w-4" />} onClick={() => void act(() => unwrap(api.POST("/api/v1/platform-updates/runs/{runId}/cancel", { params: { path: { runId: pending.id } } })))}>Cancel</Button>}
                </div>
              ) : (
                <form onSubmit={schedule} className="grid gap-3 sm:grid-cols-[1fr_auto] items-end">
                  <Field label="When" htmlFor="pu-when" hint="Leave empty to update now. Uses your local time.">
                    <input id="pu-when" type="datetime-local" className="input text-xs" value={when} onChange={(e) => setWhen(e.target.value)} />
                  </Field>
                  <Button type="submit" disabled={busy || !d.updateAvailable || !d.updater.online}>{when ? "Schedule update" : "Update now"}</Button>
                  <label className="flex items-center gap-2 text-[13px] sm:col-span-2"><input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} /> Roll the newest agent release out to nodes afterwards</label>
                  {!d.updater.online && <p className="text-xs text-warn sm:col-span-2">The host updater must check in before an update can be scheduled. Set it up or bring it online first.</p>}
                </form>
              )}
            </section>
            <section className="card">
              <h2 className="px-4 pt-4 text-sm font-medium">History</h2>
              {d.runs.length === 0 ? <div className="p-4 text-sm text-muted">No updates yet.</div> : (
                <ul className="divide-y divide-line">
                  {d.runs.map((r) => (
                    <li key={r.id} className="px-4 py-3 text-sm">
                      <div className="flex items-center gap-2">
                        <Badge tone={RUN_TONE[r.status]}>{r.status}</Badge>
                        <span className="font-mono text-xs">{short(r.commitSha)}</span>
                        <span className="text-muted truncate flex-1">{r.commitMessage ?? ""}</span>
                        <span className="text-subtle text-xs">{timeAgo(r.finishedAt ?? r.startedAt ?? r.createdAt)}</span>
                      </div>
                      {r.error && <div className={`mt-1 text-xs ${r.status === "succeeded" ? "text-muted" : "text-danger"}`}>{r.error}</div>}
                      {r.agentRolloutId && <Link href="/nodes/updates" className="mt-1 block text-xs text-accent-text">Agent rollout started →</Link>}
                      {r.status === "running"
                        ? <RunLog log={r.logTail} live />
                        : r.logTail && <details className="mt-1"><summary className="cursor-pointer text-xs text-subtle">Log</summary><RunLog log={r.logTail} /></details>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          <aside className="space-y-6">
            <Tracking s={d.settings} onSaved={reload} />
            <section className="card p-4 space-y-2 text-sm">
              <h2 className="font-medium">Host updater</h2>
              <p className="text-muted text-xs">{d.updater.configured ? (d.updater.lastSeenAt ? `${d.updater.online ? "Online" : "Offline"} · ${d.updater.host ?? ""} · seen ${timeAgo(d.updater.lastSeenAt)}` : "Token created; waiting for the updater to check in.") : "Not set up."}</p>
              <Button icon={<KeyRound className="h-4 w-4" />} disabled={busy} onClick={() => void act(async () => setToken((await unwrap(api.POST("/api/v1/platform-updates/updater-token"))).token))}>{d.updater.configured ? "Replace token" : "Create token"}</Button>
              {token && (
                <OneTimeSecret value={token} label="Updater token" onDismiss={() => setToken(null)}
                  commands={`sudo install -d -o root -g arcten -m 0750 /etc/arcten
printf '%s\\n' '${token}' | sudo tee /etc/arcten/updater.token >/dev/null
printf '%s\\n' 'ARCTEN_UPDATER_API_URL=${typeof window !== "undefined" ? window.location.origin : ""}' | sudo tee /etc/arcten/updater.env >/dev/null
sudo chown root:arcten /etc/arcten/updater.env /etc/arcten/updater.token && sudo chmod 0640 /etc/arcten/updater.env /etc/arcten/updater.token
sudo install -m 0644 /opt/arcten/deploy/docker/arcten-updater.service /etc/systemd/system/
sudo install -m 0644 /opt/arcten/deploy/docker/arcten-updater.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now arcten-updater.timer`} />
              )}
            </section>
          </aside>
        </div>
      )}
    </>
  );
}

type TrackingSettings = {
  repoFullName: string; branch: string; githubInstallationId: number | null; checkIntervalMinutes: number; autoImportAgentReleases: boolean;
  autoApply: boolean; windowStart: string; windowEnd: string; windowTimeZone: string;
};

function Tracking({ s, onSaved }: { s: TrackingSettings; onSaved: () => void }) {
  const [f, setF] = useState({ ...s, installation: s.githubInstallationId ? String(s.githubInstallationId) : "" });
  useEffect(() => setF({ ...s, installation: s.githubInstallationId ? String(s.githubInstallationId) : "" }), [s]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const branchesQ = useQuery({
    queryKey: ["platform-updates-branches"],
    queryFn: async () => {
      const res = await fetch("/api/v1/platform-updates/branches");
      if (!res.ok) return { branches: [] as { name: string; isDefault: boolean }[] };
      return res.json() as Promise<{ branches: { name: string; isDefault: boolean }[] }>;
    },
    enabled: !!s.githubInstallationId,
    staleTime: 60_000,
  });
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await unwrap(api.PUT("/api/v1/platform-updates/settings", { body: {
        repoFullName: f.repoFullName.trim(), branch: f.branch.trim(), githubInstallationId: f.installation ? Number(f.installation) : null,
        checkIntervalMinutes: Number(f.checkIntervalMinutes), autoImportAgentReleases: f.autoImportAgentReleases,
        autoApply: f.autoApply, windowStart: f.windowStart, windowEnd: f.windowEnd, windowTimeZone: f.windowTimeZone.trim(),
      } }));
      onSaved();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const branches = branchesQ.data?.branches;
  return (
    <form onSubmit={save} className="card p-4 space-y-3 text-sm">
      <h2 className="font-medium">Tracking</h2>
      {error && <ErrorBanner message={error} />}
      <Field label="Repository" htmlFor="pu-repo"><input id="pu-repo" className="input font-mono text-xs" value={f.repoFullName} onChange={(e) => setF({ ...f, repoFullName: e.target.value })} /></Field>
      <Field label="Branch" htmlFor="pu-branch">
        {branches ? (
          <select id="pu-branch" className="input font-mono text-xs" value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })}>
            {branches.map((b) => <option key={b.name} value={b.name}>{b.name}{b.isDefault ? " (default)" : ""}</option>)}
            {!branches.some((b) => b.name === f.branch) && <option value={f.branch}>{f.branch}</option>}
          </select>
        ) : (
          <input id="pu-branch" className="input font-mono text-xs" value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })} />
        )}
      </Field>
      <Field label="GitHub App installation ID" htmlFor="pu-inst" hint="Only for a private repository. Leave empty for public."><input id="pu-inst" className="input font-mono text-xs" value={f.installation} onChange={(e) => setF({ ...f, installation: e.target.value.replace(/\D/g, "") })} /></Field>
      <Field label="Check every" htmlFor="pu-int">
        <select id="pu-int" className="input text-xs" value={String(f.checkIntervalMinutes)} onChange={(e) => setF({ ...f, checkIntervalMinutes: Number(e.target.value) })}>
          <option value="5">5 minutes</option><option value="15">15 minutes</option><option value="60">Hour</option><option value="360">6 hours</option><option value="1440">Day</option>
        </select>
      </Field>
      <label className="flex items-start gap-2 text-[13px]"><input type="checkbox" className="mt-0.5" checked={f.autoImportAgentReleases} onChange={(e) => setF({ ...f, autoImportAgentReleases: e.target.checked })} /> Import new signed agent releases from this repository&apos;s GitHub Releases automatically (public repos only; still verified against your trusted keys)</label>
      <fieldset className="space-y-3 rounded-md border border-line p-3">
        <label className="flex items-start gap-2 text-[13px]"><input type="checkbox" className="mt-0.5" checked={f.autoApply} onChange={(e) => setF({ ...f, autoApply: e.target.checked })} /> Update automatically when new commits land, then roll the agent out to nodes</label>
        {f.autoApply && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Window from" htmlFor="pu-ws"><input id="pu-ws" type="time" className="input text-xs" value={f.windowStart} onChange={(e) => setF({ ...f, windowStart: e.target.value })} /></Field>
              <Field label="Until" htmlFor="pu-we"><input id="pu-we" type="time" className="input text-xs" value={f.windowEnd} onChange={(e) => setF({ ...f, windowEnd: e.target.value })} /></Field>
            </div>
            <Field label="Time zone" htmlFor="pu-tz" hint="Set the same start and end time to update as soon as a commit is found.">
              <input id="pu-tz" className="input font-mono text-xs" value={f.windowTimeZone} onChange={(e) => setF({ ...f, windowTimeZone: e.target.value })} placeholder="Australia/Sydney" />
            </Field>
          </>
        )}
      </fieldset>
      <Button type="submit" disabled={busy}>Save</Button>
    </form>
  );
}

/** An update's log. While it runs, it refreshes every few seconds and follows the end unless you scroll up. */
function RunLog({ log, live = false }: { log: string | null; live?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (el && live && follow) el.scrollTop = el.scrollHeight;
  }, [log, live, follow]);
  return (
    <div className="mt-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {live ? <span className="flex items-center gap-1.5 text-xs text-subtle"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" /> Live log{log ? "" : ": waiting for the host updater…"}</span> : <span />}
        {log && <CopyButton text={log} label="Copy log" />}
      </div>
      {log && (
        <pre ref={ref} onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24); }}
          className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-anywhere rounded bg-raised p-2 text-[11px]">{log}</pre>
      )}
      {live && <p className="mt-1 text-2xs text-subtle">The panel restarts near the end of an update, so the log can pause for a minute before the result arrives.</p>}
    </div>
  );
}
