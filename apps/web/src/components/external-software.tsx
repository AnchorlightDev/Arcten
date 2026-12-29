"use client";

import { DEFAULT_RESTART_MINUTES } from "@arcten/core/provider-restarts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle, CheckCircle2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { serverHref, useUpkeep } from "@/components/external-servers";
import { SoftwareLogo } from "@/components/software-logo";
import { Button, ErrorBanner, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** How long players can be warned before an update. 0 updates straight away. */
const DELAYS = [0, 1, 2, 5, 10, 15, 30];

/**
 * The software a server runs (Paper, Purpur or Velocity), whether a newer build
 * is out, and a button to update to it. Arcten's worker looks for updates every few hours. An update
 * is applied by restarting the server, so it goes through the same countdown as a
 * restart and shows up in the Restarts card until it happens.
 */
export function ExternalSoftware({ bindingId, provider, running, canManage }: {
  bindingId: string;
  /** The provider's name, such as "Shockbyte". Null for one of Arcten's own servers. */
  provider: string | null;
  /** Whether the server is running. A stopped server has nobody to warn. */
  running: boolean;
  canManage: boolean;
}) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const path = { orgId: org.id, bindingId };
  const key = ["provider-server-software", org.id, bindingId];
  const state = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/software", { params: { path } })),
    // While a check or an update is under way the answer changes within seconds. Otherwise it changes every few hours.
    refetchInterval: (q) => (q.state.data?.checking || q.state.data?.pending || q.state.data?.lastUpdate?.outcome === "waiting" ? 3000 : 60_000),
  });
  const done = (data: NonNullable<typeof state.data>) => {
    qc.setQueryData(key, data);
    // An update starts a countdown, which the Restarts card and the server lists show.
    void qc.invalidateQueries({ queryKey: ["provider-server-restart", org.id, bindingId] });
    void qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
    void qc.invalidateQueries({ queryKey: ["provider-upkeep", org.id] });
  };

  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const check = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/software/check", { params: { path } })),
    onSuccess: done,
  });
  const update = useMutation({
    mutationFn: (target: "build" | "version") => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/software/update", {
      params: { path }, body: { target, delayMinutes: running ? delay : 0 },
    })),
    onSuccess: done,
  });

  const s = state.data;
  if (state.isError) return <div className="mt-4"><ErrorBanner message={errorMessage(state.error)} onRetry={() => void state.refetch()} /></div>;
  // Nothing is shown for software Arcten can't check, such as Forge or Vanilla.
  if (!s || !s.supported) return null;

  const known = s.build !== null;
  const waiting = s.lastUpdate?.outcome === "waiting";
  const canUpdate = canManage && !s.pending && !waiting;
  const warning = (
    <div>
      <label className="label" htmlFor="update-delay">Warn players for</label>
      <select id="update-delay" className="input w-auto" value={running ? delay : 0} disabled={!running} onChange={(e) => setDelay(Number(e.target.value))}>
        {DELAYS.map((m) => <option key={m} value={m}>{m === 0 ? "No warning, update now" : `${m} minute${m === 1 ? "" : "s"}`}</option>)}
      </select>
    </div>
  );

  return (
    <section className="card mt-4 p-4" aria-labelledby="software-title">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id="software-title" className="text-sm font-semibold">Software</h2>
          <p className="mt-1 text-sm">
            {known
              ? <>{s.name} {s.version}, <span className="font-mono text-[13px]">build {s.build}</span></>
              : <span className="text-muted">{s.checking ? `Working out which ${s.name} build this server runs.` : `Arcten doesn't know which ${s.name} build this server runs yet.`}</span>}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-subtle">
          {s.checking ? <span role="status">Checking now</span> : s.checkedAt && <span>Checked {timeAgo(s.checkedAt)}</span>}
          {canManage && <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={check.isPending || s.checking} onClick={() => check.mutate()}>Check now</Button>}
        </div>
      </div>

      {s.pending ? (
        <p role="status" className="mt-3 rounded-lg border border-warn-dot/40 bg-warn-soft px-3 py-2.5 text-sm">
          {s.pending.status === "restarting" ? "The update is being applied now." : s.pending.status === "cancelling" ? "The update is being cancelled."
            : "An update is counting down. You can cancel it under Restarts, above."}
        </p>
      ) : waiting ? (
        // The old build is still on file until the server has restarted, so the update isn't offered again yet.
        <p role="status" className="mt-3 rounded-lg border border-line px-3 py-2.5 text-sm">
          {provider ? `${provider} accepted the update.` : "The new build is in place."} Waiting for the server to come back on the new build, which can take a few minutes.
        </p>
      ) : s.updateAvailable ? (
        <div className="mt-3 rounded-lg border border-accent/40 bg-accent-soft/40 px-3 py-2.5">
          <div className="flex items-center gap-2 text-sm font-medium">
            <ArrowUpCircle className="h-4 w-4 text-accent-text" aria-hidden />
            Build {s.latestBuild} of {s.name} {s.version} is out, {s.buildsBehind} build{s.buildsBehind === 1 ? "" : "s"} newer than this server&apos;s.
          </div>
          <p className="mt-1 text-xs text-muted">
            {running
              ? `${provider ?? "Arcten"} restarts the server to apply an update, which disconnects players. They are warned first, the same way as for a restart.`
              : `The server is stopped, so the update is saved${provider ? ` at ${provider}` : ""} now and applies when the server next starts.`}
          </p>
          {canUpdate && (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              {warning}
              <Button variant="primary" icon={<ArrowUpCircle className="h-4 w-4" />} loading={update.isPending && update.variables === "build"} onClick={() => update.mutate("build")}>
                Update to build {s.latestBuild}
              </Button>
            </div>
          )}
        </div>
      ) : known && s.latestBuild !== null ? (
        <p className="mt-3 flex items-center gap-2 text-sm text-muted"><CheckCircle2 className="h-4 w-4 text-ok" aria-hidden /> This is the newest build of {s.name} {s.version}{s.unofferedBuild !== null && ` that ${provider} offers`}.</p>
      ) : known && !s.error && !s.checking ? (
        <p className="mt-3 text-sm text-muted">{s.name} no longer lists builds for {s.version}, so there is nothing newer to move to on this version.</p>
      ) : null}

      {s.unofferedBuild !== null && !s.pending && !waiting && (
        <p className="mt-2 text-xs text-muted">{s.name} has released build {s.unofferedBuild}, but {provider} doesn&apos;t offer it yet. Arcten keeps looking and offers it here once it does.</p>
      )}

      {s.newerVersion && !s.pending && !waiting && (s.canUpdateVersion ? (
        <div className="mt-3 rounded-lg border border-line px-3 py-2.5">
          <p className="text-sm">{s.name} {s.newerVersion} is out. New builds are only made for the newest version.</p>
          <p className="mt-1 text-xs text-muted">A new version can need newer plugins, so check yours support it first. {provider && `${provider} picks the newest version it offers, which can be a little behind.`}</p>
          {canUpdate && (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              {!s.updateAvailable && warning}
              <Button icon={<ArrowUpCircle className="h-4 w-4" />} loading={update.isPending && update.variables === "version"} onClick={() => update.mutate("version")}>
                Update to {s.newerVersion}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted">
          {s.name} for Minecraft {s.newerVersion} is also out. It isn&apos;t installed from here, because the world is converted and can&apos;t go back.
          To move to it, take a backup and change the version in {provider ? `${provider}'s panel` : "Settings"}.
        </p>
      ))}

      {s.lastUpdate?.outcome === "unchanged" && !s.pending && (
        <p className="mt-3 text-xs text-danger">
          {provider ? `${provider} accepted the last update` : "The last update was installed"}, but the server still runs build {s.lastUpdate.fromBuild}.
          {provider ? ` If it has been started since, its build may be fixed in ${provider}'s panel: check the server's version settings there.` : " Its console may say why."}
        </p>
      )}
      {s.error && <p className="mt-3 text-xs text-danger">{s.error}</p>}
      {check.isError && <div className="mt-3"><ErrorBanner message={errorMessage(check.error)} /></div>}
      {update.isError && <div className="mt-3"><ErrorBanner message={errorMessage(update.error)} /></div>}
    </section>
  );
}

/**
 * Every server with a newer build out, with one button to update them together.
 * Each server gets its own countdown and its own line in the audit log, and its result is shown beside
 * it, so one server that can't be updated doesn't hold up the rest. Shows nothing when all are up to date.
 */
export function ExternalSoftwareUpdates({ canManage }: { canManage: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const servers = useUpkeep();
  /** Servers someone unticked. Everything with an update starts ticked. */
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const update = useMutation({
    mutationFn: (bindingIds: string[]) => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/software/update", {
      params: { path: { orgId: org.id } }, body: { bindingIds, delayMinutes: delay },
    })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
    void qc.invalidateQueries({ queryKey: ["provider-upkeep", org.id] });
      void qc.invalidateQueries({ queryKey: ["provider-server-restart", org.id] });
      void qc.invalidateQueries({ queryKey: ["provider-server-software", org.id] });
    },
  });

  const due = (servers.data ?? []).filter((s) => s.updateAvailable).map((s) => ({ ...s, id: s.bindingId }));
  if (due.length === 0) return null;
  const results = new Map((update.data?.results ?? []).map((r) => [r.bindingId, r]));
  // A server whose update has started keeps its old build until it has restarted, so it stays in this list for a while.
  const ready = due.filter((s) => !skipped.has(s.id) && !results.get(s.id)?.started);
  const toggle = (id: string) => setSkipped((old) => {
    const next = new Set(old);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <section className="card mb-4" aria-labelledby="updates-title">
      <div className="border-b border-line px-4 py-3">
        <h2 id="updates-title" className="text-sm font-medium">Software updates</h2>
        <p className="mt-0.5 text-xs text-muted">
          {due.length === 1 ? "A newer build is out for one server." : `Newer builds are out for ${due.length} servers.`} A server restarts to apply an update, after players are warned.
        </p>
      </div>
      <ul className="divide-y divide-line">
        {due.map((s) => {
          const r = results.get(s.id);
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
              <label className="flex min-w-0 flex-1 items-center gap-2.5">
                {canManage && <input type="checkbox" checked={!skipped.has(s.id) && !r?.started} disabled={update.isPending || r?.started} onChange={() => toggle(s.id)} aria-label={`Update ${s.name}`} />}
                <SoftwareLogo software={s.software} className="h-5 w-5" />
                <Link href={serverHref(s)} className="truncate font-medium hover:text-accent-text">{s.name}</Link>
              </label>
              <span className="text-xs text-muted">
                <span className="capitalize">{s.software}</span> {s.version}{s.softwareBuild !== null && s.latestBuild !== null && <>, <span className="font-mono">build {s.softwareBuild} to {s.latestBuild}</span></>}
              </span>
              {r?.started && <span role="status" className="w-full text-xs text-muted sm:w-auto">Update started</span>}
              {r && !r.started && <span className="w-full text-xs text-danger">{r.error}</span>}
            </li>
          );
        })}
      </ul>
      {canManage && (
        <div className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3">
          <div>
            <label className="label" htmlFor="updates-delay">Warn players for</label>
            <select id="updates-delay" className="input w-auto" value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {DELAYS.map((m) => <option key={m} value={m}>{m === 0 ? "No warning, update now" : `${m} minute${m === 1 ? "" : "s"}`}</option>)}
            </select>
          </div>
          <Button variant="primary" icon={<ArrowUpCircle className="h-4 w-4" />} loading={update.isPending} disabled={ready.length === 0} onClick={() => update.mutate(ready.map((s) => s.id))}>
            {ready.length === 1 ? "Update 1 server" : `Update ${ready.length} servers`}
          </Button>
        </div>
      )}
      {update.isError && <div className="px-4 pb-3"><ErrorBanner message={errorMessage(update.error)} /></div>}
    </section>
  );
}
