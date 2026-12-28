"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Cpu, Database, HardDrive, Server } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { fmtBytes, fmtPct, fmtRate, TimeChart, TrendLine } from "@/components/charts";
import { cx, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const RANGES = [
  { minutes: 60, label: "1 hour" },
  { minutes: 1440, label: "24 hours" },
  { minutes: 10080, label: "7 days" },
  { minutes: 43200, label: "30 days" },
];

function StatCard({ icon: Icon, label, value, sub }: { icon: typeof Cpu; label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-lg border border-line p-4">
      <div className="flex items-center gap-2 text-muted">
        <Icon className="h-4 w-4" />
        <span className="text-xs font-medium uppercase tracking-wider">{label}</span>
      </div>
      <div className="mt-2 text-2xl font-semibold">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
    </div>
  );
}

function CountCard({ icon: Icon, label, total, active, activeLabel, inactiveLabel }: {
  icon: typeof Server; label: string; total: number; active: number; activeLabel: string; inactiveLabel: string;
}) {
  const inactive = total - active;
  return (
    <div className="rounded-lg border border-line p-4">
      <div className="flex items-center gap-2 text-muted">
        <Icon className="h-4 w-4" />
        <span className="text-xs font-medium uppercase tracking-wider">{label}</span>
      </div>
      <div className="mt-2 text-2xl font-semibold">{total}</div>
      <div className="mt-1 flex gap-3 text-xs">
        <span className="text-green-600 dark:text-green-400">{active} {activeLabel}</span>
        {inactive > 0 && <span className="text-muted">{inactive} {inactiveLabel}</span>}
      </div>
    </div>
  );
}

export default function ResourcesPage() {
  const { org } = useOrg();
  const [minutes, setMinutes] = useState(1440);

  const { data, isLoading, error } = useQuery({
    queryKey: ["resource-usage", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/resource-usage", { params: { path: { orgId: org.id } } })),
    refetchInterval: 15_000,
  });
  const history = useQuery({
    queryKey: ["resource-usage-history", org.id, minutes],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/resource-usage/history", { params: { path: { orgId: org.id }, query: { minutes } } })),
    // A longer range has wider steps, so it changes less often.
    refetchInterval: minutes <= 60 ? 30_000 : minutes <= 1440 ? 60_000 : 300_000,
    placeholderData: keepPreviousData,
  });
  const points = history.data?.points ?? [];
  const times = points.map((p) => p.t);
  const trends = new Map(history.data?.services.map((s) => [s.id, s]));
  // Every service is drawn to the same scale, so a taller line really does mean more.
  const most = (key: "cpuPercent" | "memoryUsedBytes") => Math.max(0, ...(data?.topServices ?? []).flatMap((s) => trends.get(s.id)?.[key] ?? []).map((v) => v ?? 0));
  const maxCpu = Math.max(1, most("cpuPercent")), maxMemory = most("memoryUsedBytes");
  const chart = (title: string, key: "cpuPercent" | "memoryUsedBytes" | "networkRxBytesPerSecond" | "networkTxBytesPerSecond", current: number, format: (v: number) => string) => (
    <TimeChart title={title} points={points.map((p) => ({ t: p.t, v: p[key] }))} current={current} format={format} height={140} />
  );

  return (
    <div className="space-y-6">
      <PageHeader title="Resource usage" />

      {error && <ErrorBanner message={errorMessage(error)} />}

      {isLoading && (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-lg" />)}
        </div>
      )}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <CountCard icon={Server} label="Services" total={data.services.total} active={data.services.running} activeLabel="running" inactiveLabel="stopped" />
            <CountCard icon={Database} label="Databases" total={data.databases.total} active={data.databases.running} activeLabel="running" inactiveLabel="stopped" />
            <CountCard icon={HardDrive} label="Nodes" total={data.nodes.total} active={data.nodes.online} activeLabel="online" inactiveLabel="offline" />
            <StatCard icon={HardDrive} label="Storage" value={fmtBytes(data.storageBytes)} />
          </div>

          {data.services.total > 0 && (
            <section aria-labelledby="usage-over-time">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 id="usage-over-time" className="text-sm font-semibold">Usage over time</h2>
                <div className="flex gap-1 rounded border border-line bg-surface p-0.5" role="group" aria-label="Time range">
                  {RANGES.map((r) => (
                    <button key={r.minutes} onClick={() => setMinutes(r.minutes)} aria-pressed={minutes === r.minutes}
                      className={cx("h-8 rounded px-3 text-xs transition-colors", minutes === r.minutes ? "bg-raised font-medium text-fg" : "text-muted hover:text-fg")}>
                      {r.label}
                    </button>
                  ))}
                </div>
              </div>
              {history.error && <div className="mb-3"><ErrorBanner message={errorMessage(history.error)} onRetry={() => history.refetch()} /></div>}
              {history.isLoading ? (
                <div className="grid gap-4 md:grid-cols-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-52 rounded-lg" />)}</div>
              ) : history.data && (
                <div className={cx("grid gap-4 transition-opacity md:grid-cols-2", history.isPlaceholderData && "opacity-60")}>
                  {chart("CPU, all services", "cpuPercent", data.compute.totalCpuPercent, fmtPct)}
                  {chart("Memory, all services", "memoryUsedBytes", data.compute.totalMemoryBytes, fmtBytes)}
                  {chart("Network in", "networkRxBytesPerSecond", data.compute.totalNetworkRxBytesPerSecond, fmtRate)}
                  {chart("Network out", "networkTxBytesPerSecond", data.compute.totalNetworkTxBytesPerSecond, fmtRate)}
                </div>
              )}
              <p className="mt-2 text-xs text-subtle">The figures are for right now. 100% CPU is one full core.</p>
            </section>
          )}

          {data.topServices.length > 0 && (
            <section className="card" aria-labelledby="top-services">
              <h2 id="top-services" className="border-b border-line px-4 py-3 text-sm font-semibold">Top services by CPU</h2>
              <ul className="divide-y divide-line">
                {data.topServices.map((svc) => {
                  const trend = trends.get(svc.id);
                  return (
                    <li key={svc.id} className="grid grid-cols-2 items-center gap-x-6 gap-y-3 px-4 py-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]">
                      <div className="col-span-2 min-w-0 sm:col-span-1">
                        <Link href={`/services/${svc.id}`} className="block truncate text-sm font-medium hover:text-accent-text">{svc.name}</Link>
                        {(svc.networkRxBytesPerSecond != null || svc.networkTxBytesPerSecond != null) && (
                          <div className="mt-0.5 text-xs text-muted">In {fmtRate(svc.networkRxBytesPerSecond ?? 0)} · Out {fmtRate(svc.networkTxBytesPerSecond ?? 0)}</div>
                        )}
                      </div>
                      <div>
                        <div className="mb-1 flex justify-between text-xs"><span className="text-muted">CPU</span><span className="font-medium tabular-nums">{fmtPct(svc.cpuPercent)}</span></div>
                        {trend && <TrendLine label={`${svc.name} CPU over time`} times={times} values={trend.cpuPercent} max={maxCpu} format={fmtPct} />}
                      </div>
                      <div>
                        <div className="mb-1 flex justify-between text-xs"><span className="text-muted">Memory</span><span className="font-medium tabular-nums">{fmtBytes(svc.memoryBytes)}</span></div>
                        {trend && <TrendLine label={`${svc.name} memory over time`} times={times} values={trend.memoryUsedBytes} max={maxMemory} format={fmtBytes} />}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {data.topServices.length === 0 && data.services.total > 0 && (
            <EmptyState icon={<Cpu className="h-10 w-10" />} title="No recent metrics" body="Waiting for service metrics data. Metrics are sampled every few minutes." />
          )}

          {data.services.total === 0 && data.databases.total === 0 && (
            <EmptyState icon={<Server className="h-10 w-10" />} title="No resources" body="Deploy a service or create a database to see resource usage here." />
          )}
        </>
      )}
    </div>
  );
}
