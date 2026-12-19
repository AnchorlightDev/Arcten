"use client";

import { useQuery } from "@tanstack/react-query";
import { Cpu, Database, HardDrive, Network, Server, Activity } from "lucide-react";
import { EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type ResourceUsage = {
  services: { total: number; running: number; stopped: number };
  databases: { total: number; running: number; stopped: number };
  nodes: { total: number; online: number; offline: number };
  compute: {
    totalCpuPercent: number; totalMemoryBytes: number;
    totalNetworkRxBytesPerSecond: number; totalNetworkTxBytesPerSecond: number;
  };
  topServices: Array<{
    id: string; name: string; cpuPercent: number; memoryBytes: number;
    networkRxBytesPerSecond: number | null; networkTxBytesPerSecond: number | null;
  }>;
  storageBytes: number;
};

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(1)} ${units[i]}`;
}

function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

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

function UsageBar({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min((value / max) * 100, 100) : 0;
  const color = pct > 90 ? "bg-red-500" : pct > 70 ? "bg-yellow-500" : "bg-green-500";
  return (
    <div className="flex items-center gap-3">
      <div className="w-24 text-xs text-muted truncate">{label}</div>
      <div className="flex-1 h-2 rounded-full bg-bg-secondary overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="w-16 text-right text-xs font-medium">{pct.toFixed(1)}%</div>
    </div>
  );
}

export default function ResourcesPage() {
  const { org } = useOrg();

  const { data, isLoading, error } = useQuery({
    queryKey: ["resource-usage", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/resource-usage", { params: { path: { orgId: org.id } } })),
    refetchInterval: 15_000,
  });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-6">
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
            <StatCard icon={HardDrive} label="Storage" value={formatBytes(data.storageBytes)} />
          </div>

          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <StatCard icon={Cpu} label="Total CPU" value={`${data.compute.totalCpuPercent.toFixed(1)}%`} />
            <StatCard icon={Activity} label="Total memory" value={formatBytes(data.compute.totalMemoryBytes)} />
            <StatCard icon={Network} label="Network in" value={formatRate(data.compute.totalNetworkRxBytesPerSecond)} />
            <StatCard icon={Network} label="Network out" value={formatRate(data.compute.totalNetworkTxBytesPerSecond)} />
          </div>

          {data.topServices.length > 0 && (
            <div className="rounded-lg border border-line">
              <div className="border-b border-line px-4 py-3">
                <h3 className="text-sm font-semibold">Top services by CPU</h3>
              </div>
              <div className="divide-y divide-line">
                {data.topServices.map((svc) => (
                  <div key={svc.id} className="flex items-center gap-4 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{svc.name}</div>
                      <div className="mt-0.5 text-xs text-muted">
                        CPU {svc.cpuPercent.toFixed(1)}% · Mem {formatBytes(svc.memoryBytes)}
                        {svc.networkRxBytesPerSecond != null && ` · In ${formatRate(svc.networkRxBytesPerSecond)}`}
                        {svc.networkTxBytesPerSecond != null && ` · Out ${formatRate(svc.networkTxBytesPerSecond)}`}
                      </div>
                    </div>
                    <div className="w-32">
                      <UsageBar value={svc.cpuPercent} max={100} label="CPU" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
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
