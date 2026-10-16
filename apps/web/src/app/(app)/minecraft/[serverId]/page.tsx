"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, XCircle } from "lucide-react";
import { useState } from "react";
import { fmtBytes, fmtCpu, fmtPct, TimeChart } from "@/components/charts";
import { cx, timeAgo } from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";

const WINDOWS = [[60, "1 h"], [360, "6 h"], [1440, "24 h"]] as const;

export default function MinecraftOverview() {
  const { server: s } = useMcServer();
  const { org } = useOrg();
  const [minutes, setMinutes] = useState<number>(60);
  const metrics = useQuery({
    queryKey: ["mc-metrics", s.id, minutes],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/metrics", { params: { path: { orgId: org.id, serverId: s.id }, query: { minutes } } })),
    refetchInterval: 10_000,
  });
  const pts = metrics.data?.points ?? [];
  const latestTick = [...pts].reverse().find((point) => point.tps1m != null || point.tps5m != null || point.tps15m != null || point.msptMean != null || point.msptMedian != null || point.msptP95 != null);

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {s.lastError && ["failed", "crashed", "unknown"].includes(s.status) && (
          <div className="flex items-start gap-2.5 rounded-md border border-danger/30 bg-danger/[.07] px-3 py-2.5 text-[13px]" role="alert">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" /><span>{s.lastError}</span>
          </div>
        )}
        {s.restartRequired && (
          <div className="flex items-start gap-2.5 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
            <span>Settings changed since the server last started. They apply the next time you start or restart it.</span>
          </div>
        )}

        <section className="card grid grid-cols-2 divide-line sm:grid-cols-4 sm:divide-x">
          {[
            ["Players", s.status === "running" && s.playersOnline != null ? `${s.playersOnline} / ${s.playersMax}` : "—"],
            ["Version", s.reportedVersion ?? s.version],
            ["Up since", s.status === "running" && s.startedAt ? timeAgo(s.startedAt) : "—"],
            [s.edition === "bedrock" ? "Edition" : "Java", s.edition === "bedrock" ? "Bedrock" : String(s.javaVersion ?? "—")],
          ].map(([k, v]) => (
            <div key={k} className="px-4 py-3">
              <div className="text-xs text-muted">{k}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{v}</div>
            </div>
          ))}
        </section>

        {latestTick && (
          <section className="card px-4 py-3" aria-label="Latest tick performance">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[13px] font-semibold">Latest tick performance</h2>
              <span className="text-2xs text-subtle">Sampled {timeAgo(latestTick.at)}</span>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                ["TPS · 1m", latestTick.tps1m, (value: number) => value.toFixed(1)],
                ["TPS · 5m Spark", latestTick.tps5m, (value: number) => value.toFixed(1)],
                ["TPS · 15m Spark", latestTick.tps15m, (value: number) => value.toFixed(1)],
                ["Mean MSPT", latestTick.msptMean, (value: number) => `${value.toFixed(1)} ms`],
                ["Median MSPT · Spark", latestTick.msptMedian, (value: number) => `${value.toFixed(1)} ms`],
                ["P95 MSPT · Spark", latestTick.msptP95, (value: number) => `${value.toFixed(1)} ms`],
              ].filter((item): item is [string, number, (value: number) => string] => item[1] != null).map(([label, value, format]) => (
                <div key={label}>
                  <div className="text-xs text-muted">{label}</div>
                  <div className="mt-0.5 text-lg font-semibold tabular-nums">{format(value)}</div>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="card">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-[13px] font-semibold">Activity</h2>
            <div className="flex gap-1" role="group" aria-label="Time window">
              {WINDOWS.map(([m, l]) => (
                <button key={m} type="button" aria-pressed={minutes === m} onClick={() => setMinutes(m)}
                  className={cx("rounded px-2 py-0.5 text-xs", minutes === m ? "bg-raised text-fg" : "text-muted hover:text-fg")}>{l}</button>
              ))}
            </div>
          </div>
          {pts.length < 2 ? (
            <p className="px-4 py-8 text-center text-[13px] text-muted">
              {s.status === "running" ? "Collecting samples. The node reports every 10 seconds." : "No samples in this window. Charts fill in while the server runs."}
            </p>
          ) : (
            <div className="grid gap-4 p-4">
              <TimeChart title="Players online" points={pts.map((p) => ({ t: p.at, v: p.players }))} format={(v) => String(Math.round(v))} />
              <TimeChart title="CPU (% of one core)" points={pts.map((p) => ({ t: p.at, v: p.cpuPercent }))} format={fmtPct} />
              <TimeChart title="Memory" points={pts.map((p) => ({ t: p.at, v: p.memoryUsedBytes }))} format={fmtBytes} max={s.memoryBytes} />
              {pts.some((p) => p.tps1m != null) && <TimeChart title="TPS (1 minute)" points={pts.filter((p) => p.tps1m != null).map((p) => ({ t: p.at, v: p.tps1m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.tps5m != null) && <TimeChart title="TPS (5 minutes, Spark)" points={pts.filter((p) => p.tps5m != null).map((p) => ({ t: p.at, v: p.tps5m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.tps15m != null) && <TimeChart title="TPS (15 minutes, Spark)" points={pts.filter((p) => p.tps15m != null).map((p) => ({ t: p.at, v: p.tps15m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.msptMean != null) && <TimeChart title="Mean MSPT" points={pts.filter((p) => p.msptMean != null).map((p) => ({ t: p.at, v: p.msptMean! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptMedian != null) && <TimeChart title="MSPT median (1 minute, Spark)" points={pts.filter((p) => p.msptMedian != null).map((p) => ({ t: p.at, v: p.msptMedian! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptP95 != null) && <TimeChart title="MSPT (95th percentile, 1 minute)" points={pts.filter((p) => p.msptP95 != null).map((p) => ({ t: p.at, v: p.msptP95! }))} format={(v) => `${v.toFixed(1)} ms`} />}
            </div>
          )}
          <p className="border-t border-line px-4 py-2 text-2xs text-subtle">Paper and Purpur report one-minute TPS and mean MSPT. Spark adds five- and fifteen-minute TPS plus one-minute median and p95 tick duration when available. Custom Java jars can report Spark metrics when their console supports the Spark commands.</p>
        </section>
      </div>

      <aside>
        <h2 className="mb-2 text-[13px] font-semibold">Configuration</h2>
        <dl className="card divide-y divide-line text-[13px]">
          {[
            ["Software", `${s.softwareName} ${s.version}${s.build ? ` #${s.build}` : ""}`],
            ["Memory", fmtBytes(s.memoryBytes)],
            ["Disk reservation", fmtBytes(s.diskBytes)],
            ["CPU", fmtCpu(s.cpuMillis)],
            ["Port", `${s.port ?? "—"}${s.edition === "bedrock" ? " / UDP" : ""}`],
            ...(s.edition === "bedrock" ? [] : [["JVM flags", s.jvmPreset === "aikar" ? "Aikar's" : "Defaults"] as [string, string]]),
            ["Node", s.node ? `${s.node.name}${s.node.connected ? "" : " (offline)"}` : "—"],
            ["EULA accepted", new Date(s.eulaAcceptedAt).toLocaleDateString("en-AU", { dateStyle: "medium" })],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 px-4 py-2"><dt className="text-muted">{k}</dt><dd className="text-right font-mono text-xs">{v}</dd></div>
          ))}
        </dl>
      </aside>
    </div>
  );
}
