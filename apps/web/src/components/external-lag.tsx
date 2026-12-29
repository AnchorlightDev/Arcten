"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Download, MapPin } from "lucide-react";
import { useState } from "react";
import { useCompanions } from "@/components/external-companion";
import { Button, ErrorBanner, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const WAITING = { database: "Waiting for its database", web: "Waiting for the internet", disk: "Reading or writing files", chunks: "Waiting for chunks" } as const;
const secs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
/** How long to look out for a report that was asked for. */
const ASKED_MS = 7 * 60_000;

function useLagReports(bindingId: string, enabled: boolean, waiting: boolean) {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["provider-lag-reports", org.id, bindingId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/lag-reports", { params: { path: { orgId: org.id, bindingId } } })),
    enabled, refetchInterval: waiting ? 10_000 : 60_000,
  });
}
type Report = NonNullable<ReturnType<typeof useLagReports>["data"]>[number];

const what = (r: Report) => (r.kind === "freeze" ? `Froze for ${secs(r.worstMs)}` : r.kind === "slow" ? `Ran slowly, ${secs(r.averageMs)} per tick` : "Checked on request");

/** Lag the Arcten plugin noticed on one server, and what caused it. */
export function ExternalLag({ bindingId, canManage }: { bindingId: string; canManage: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const server = useCompanions().data?.find((s) => s.bindingId === bindingId);
  const watched = !!server?.enabled && !/velocity/i.test(server.software ?? "");
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const reports = useLagReports(bindingId, watched, askedAt !== null);
  const waiting = askedAt !== null && Date.now() - askedAt < ASKED_MS && !reports.data?.some((r) => r.kind === "asked" && Date.parse(r.happenedAt) > askedAt - 60_000);
  const ask = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/lag-reports", { params: { path: { orgId: org.id, bindingId } } })),
    onSuccess: () => { setAskedAt(Date.now()); void qc.invalidateQueries({ queryKey: ["provider-lag-reports", org.id, bindingId] }); },
  });
  const download = useMutation({
    mutationFn: async (path: string) => {
      const res = await fetch(`/api/v1/organizations/${org.id}/${server?.own ? "minecraft" : "providers"}/servers/${bindingId}/files/download?${new URLSearchParams({ path })}`, { credentials: "include" });
      if (!res.ok) throw new Error("spark's file is no longer on the server. Only the last five are kept.");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = path.split("/").pop()!;
      a.click();
      URL.revokeObjectURL(a.href);
    },
  });
  if (!watched) return null;
  const list = reports.data ?? [];
  const shown = open ?? list[0]?.id;
  const failure = reports.error ?? ask.error ?? download.error;

  return (
    <section className="card mt-4" aria-labelledby="lag-title">
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
        <div className="min-w-0 max-w-3xl">
          <h2 id="lag-title" className="text-sm font-semibold">Lag</h2>
          <p className="mt-0.5 text-xs text-muted">When the server freezes for a second or runs below about 16 ticks a second, Arcten looks for the plugin or the part of the game that caused it.</p>
        </div>
        {canManage && <Button size="sm" icon={<Activity className="h-3.5 w-3.5" />} loading={ask.isPending || waiting} disabled={!server.running} onClick={() => ask.mutate()}>{waiting ? "Checking" : "Check now"}</Button>}
      </div>
      {waiting && <p role="status" className="border-t border-line px-4 py-2 text-xs text-muted">Making a report. It shows here in a minute or so, sometimes a few.</p>}
      {failure && <div className="px-4 pb-3"><ErrorBanner message={errorMessage(failure)} /></div>}
      {reports.data && list.length === 0 && !waiting && (
        <p className="border-t border-line px-4 py-3 text-xs text-muted">{server.running ? "No lag noticed in the last 30 days." : "Lag is noticed once the Arcten plugin is running."}</p>
      )}
      {list.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {list.map((r) => (
            <li key={r.id}>
              <button type="button" aria-expanded={shown === r.id} onClick={() => setOpen(shown === r.id ? "none" : r.id)} className="flex w-full flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-4 py-2.5 text-left hover:bg-accent-soft/30">
                <span className="text-sm font-medium">{r.headline}</span>
                <span className="text-xs text-muted">{what(r)}, {timeAgo(r.happenedAt)}</span>
              </button>
              {shown === r.id && <ReportDetail report={r} onDownload={canManage && r.profilePath ? () => download.mutate(r.profilePath!) : null} downloading={download.isPending} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ReportDetail({ report: r, onDownload, downloading }: { report: Report; onDownload: (() => void) | null; downloading: boolean }) {
  return (
    <div className="space-y-4 px-4 pb-4 text-sm">
      <p className="max-w-3xl">{r.detail}</p>
      {r.places.length > 0 && (
        <div>
          <h3 className="text-xs text-muted">Where to look</h3>
          <ul className="mt-1 space-y-1.5">
            {r.places.map((p) => (
              <li key={`${p.world} ${p.x} ${p.z}`} className="flex items-start gap-2">
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-subtle" aria-hidden />
                <span><span className="font-mono">{p.world} {p.x}, {p.z}</span> <span className="text-muted">{p.what}{p.players.some((x) => x.distance > 0) && `. Nearby: ${p.players.map((x) => `${x.name} (${x.distance} blocks)`).join(", ")}`}</span></span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.causes.length > 0 && (
        <div>
          <h3 className="text-xs text-muted">What used the time</h3>
          <ul className="mt-1 max-w-3xl space-y-1.5">
            {r.causes.map((c) => (
              <li key={`${c.kind} ${c.name}`}>
                <div className="flex items-baseline justify-between gap-3"><span>{c.name}{c.kind === "plugin" && <span className="text-xs text-muted"> plugin</span>}</span><span className="font-mono text-xs">{Math.round(c.share * 100)}%</span></div>
                <div className="mt-0.5 h-1.5 rounded-full bg-line" aria-hidden><div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(1, c.share * 100)}%` }} /></div>
                {(c.method || c.waiting) && <p className="mt-0.5 break-all text-xs text-subtle">{c.waiting && `${WAITING[c.waiting]}. `}{c.method && <span className="font-mono">{c.method}</span>}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
        <span>{r.playersOnline} player{r.playersOnline === 1 ? "" : "s"} online, {r.entities.toLocaleString()} entities</span>
        {onDownload && <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" />} loading={downloading} onClick={onDownload}>spark&apos;s file</Button>}
        {onDownload && <span>Open it at <a href="https://spark.lucko.me" target="_blank" rel="noreferrer" className="text-accent-text hover:underline">spark.lucko.me</a> to see everything.</span>}
      </div>
    </div>
  );
}
