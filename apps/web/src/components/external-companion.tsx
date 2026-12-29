"use client";

import { DEFAULT_RESTART_MINUTES } from "@arcten/core/provider-restarts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Download } from "lucide-react";
import { useState } from "react";
import { RestartChoice, type Restart } from "@/components/external-plugins";
import { SoftwareLogo } from "@/components/software-logo";
import { Button, ErrorBanner, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const WHAT_IT_DOES = "The Arcten plugin shows restart countdowns that tick every second, on Velocity too, and reports how well the server is running. On Paper and Purpur it also finds what causes lag.";

export function useCompanions() {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["provider-companions", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/companions", { params: { path: { orgId: org.id } } })),
    refetchInterval: (q) => (q.state.data?.some((s) => s.busy) ? 5000 : 30_000),
  });
}
type Companion = NonNullable<ReturnType<typeof useCompanions>["data"]>[number];

/** Everything that changes once plugins are installed. */
function useRefresh() {
  const { org } = useOrg();
  const qc = useQueryClient();
  return () => {
    for (const key of ["provider-companions", "provider-server-plugins", "provider-server-restart"]) void qc.invalidateQueries({ queryKey: [key, org.id] });
  };
}

function useInstall() {
  const { org } = useOrg();
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: { bindingIds: string[]; restart: Restart; delayMinutes: number }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/companions", { params: { path: { orgId: org.id } }, body })),
    onSettled: refresh,
  });
}

/** What Arcten would put on a server. */
const installs = (s: Companion) => [
  ...(s.installedVersion === s.latestVersion ? [] : ["Arcten plugin"]),
  ...(s.spark === "missing" ? ["spark"] : []),
];

/** Offers the Arcten plugin and spark for the servers that don't have them. Shows nothing when there are none. */
export function ExternalCompanionSetup({ canManage }: { canManage: boolean }) {
  const { org } = useOrg();
  const list = useCompanions();
  const install = useInstall();
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [restart, setRestart] = useState<Restart>("none");
  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const storageKey = `arcten.companion-setup-hidden.${org.id}`;
  const [hidden, setHidden] = useState(() => typeof window !== "undefined" && window.localStorage.getItem(storageKey) === "1");

  const servers = (list.data ?? []).filter((s) => !s.unsupported && !s.enabled);
  if (!canManage || hidden || servers.length === 0) return null;
  const needSpark = servers.some((s) => s.spark === "missing");
  const chosen = servers.filter((s) => !s.busy && !skipped.has(s.bindingId));
  const quiet = chosen.length > 0 && chosen.every((s) => s.quietTime);
  const when: Restart = restart === "quiet" && !quiet ? "none" : restart;
  const errors = new Map((install.data?.results ?? []).map((r) => [r.bindingId, r.error]));
  const toggle = (id: string) => setSkipped((old) => {
    const next = new Set(old);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <section className="card mb-4" aria-labelledby="companion-setup-title">
      <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0 max-w-3xl">
          <h2 id="companion-setup-title" className="text-sm font-medium">Install the Arcten plugin{needSpark && " and spark"}</h2>
          <p className="mt-0.5 text-xs text-muted">{WHAT_IT_DOES} {needSpark ? "spark finds what causes lag, and Paper and Purpur have it built in since Minecraft 1.21. Arcten then keeps both installed." : "Arcten then keeps it up to date. These servers already have spark."}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => { window.localStorage.setItem(storageKey, "1"); setHidden(true); }}>Hide</Button>
      </div>
      <ul className="divide-y divide-line">
        {servers.map((s) => (
          <li key={s.bindingId} className="px-4 py-2.5 text-sm">
            <label className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <input type="checkbox" checked={!s.busy && !skipped.has(s.bindingId)} disabled={s.busy || install.isPending} onChange={() => toggle(s.bindingId)} />
              <SoftwareLogo software={s.software} className="h-5 w-5" />
              <span className="font-medium">{s.name}</span>
              <span className="text-xs text-muted">{s.busy ? "Plugins are being updated" : installs(s).join(" and ") || "Already there"}</span>
            </label>
            {errors.get(s.bindingId) && <p className="mt-1 text-xs text-danger">{errors.get(s.bindingId)}</p>}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3">
        <RestartChoice id="companion-setup" value={when} onChange={setRestart} delay={delay} onDelay={setDelay} disabled={install.isPending} quiet={quiet ? "At each server's quiet time" : null} />
        <Button variant="primary" icon={<Download className="h-4 w-4" />} loading={install.isPending} disabled={chosen.length === 0}
          onClick={() => install.mutate({ bindingIds: chosen.map((s) => s.bindingId), restart: when, delayMinutes: delay })}>
          Install on {chosen.length} server{chosen.length === 1 ? "" : "s"}
        </Button>
      </div>
      {install.isError && <div className="px-4 pb-3"><ErrorBanner message={errorMessage(install.error)} /></div>}
    </section>
  );
}

const SPARK = {
  included: "spark is part of this server's software.",
  installed: "spark is installed.",
  missing: "spark isn't installed.",
} as const;

/** The Arcten plugin on one server: install it, see that it runs, or take it off. */
export function ExternalCompanion({ bindingId, canManage }: { bindingId: string; canManage: boolean }) {
  const { org } = useOrg();
  const refresh = useRefresh();
  const list = useCompanions();
  const install = useInstall();
  const [restart, setRestart] = useState<Restart>("none");
  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/companion", { params: { path: { orgId: org.id, bindingId } } })),
    onSettled: refresh,
  });
  const s = list.data?.find((x) => x.bindingId === bindingId);
  if (!s || s.unsupported) return null;

  const when: Restart = restart === "quiet" && !s.quietTime ? "none" : restart;
  const refused = install.data?.results[0]?.error;
  const failure = install.error ?? remove.error;
  const state = !s.enabled ? null
    : s.running ? `Version ${s.runningVersion} is running.${s.installedVersion && s.installedVersion !== s.runningVersion ? ` Version ${s.installedVersion} loads at the next restart.` : ""}`
    : s.installedVersion ? "Installed. It loads when the server next restarts, and shows here a few minutes later."
    : s.busy ? "Being installed." : "Not on the server yet. Arcten installs it at its next check.";

  return (
    <section className="card mt-4" aria-labelledby="companion-title">
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
        <div className="min-w-0 max-w-3xl">
          <h2 id="companion-title" className="flex items-center gap-1.5 text-sm font-semibold">Arcten plugin {s.running && <CheckCircle2 className="h-4 w-4 text-ok" aria-hidden />}</h2>
          <p className="mt-0.5 text-xs text-muted">{state ?? WHAT_IT_DOES} {SPARK[s.spark]}</p>
        </div>
        {s.enabled && canManage && (
          <Button size="sm" variant="ghost" loading={remove.isPending} disabled={s.busy}
            onClick={() => { if (confirm("Take the Arcten plugin off this server? It stays loaded until the server restarts. spark isn't touched.")) remove.mutate(); }}>Remove</Button>
        )}
      </div>
      {s.running && s.tps !== null && (
        <dl className="flex flex-wrap gap-x-8 gap-y-2 border-t border-line px-4 py-3 text-sm">
          <div><dt className="text-xs text-muted">Ticks per second (20 is best)</dt><dd className={`font-mono ${s.tps < 18 ? "text-danger" : ""}`}>{Math.min(20, s.tps).toFixed(1)}</dd></div>
          {s.mspt !== null && <div><dt className="text-xs text-muted">Time per tick (50 ms at most)</dt><dd className={`font-mono ${s.mspt > 50 ? "text-danger" : ""}`}>{s.mspt.toFixed(1)} ms</dd></div>}
          {s.checkedAt && <div><dt className="text-xs text-muted">Read</dt><dd>{timeAgo(s.checkedAt)}</dd></div>}
        </dl>
      )}
      {s.enabled && s.error && <p className="border-t border-line px-4 py-3 text-xs text-danger">{s.error}</p>}
      {!s.enabled && canManage && (
        <div className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3">
          <RestartChoice id="companion" value={when} onChange={setRestart} delay={delay} onDelay={setDelay} disabled={install.isPending} quiet={s.quietTime ? "At its quiet time" : null} />
          <Button variant="primary" icon={<Download className="h-4 w-4" />} loading={install.isPending} disabled={s.busy} onClick={() => install.mutate({ bindingIds: [bindingId], restart: when, delayMinutes: delay })}>
            Install {installs(s).join(" and ") || "and keep updated"}
          </Button>
        </div>
      )}
      {(failure || refused) && <div className="px-4 pb-3"><ErrorBanner message={refused ?? errorMessage(failure)} /></div>}
    </section>
  );
}
