"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bell, BellOff, Boxes, CheckCircle2, Database, Pickaxe, Server, Shield } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { fmtBytes, fmtPct, fmtRate, TimeChart } from "@/components/charts";
import { RangePicker, rangeMinutes, type RangeValue } from "@/components/range-picker";
import { browserAlertNotificationsAvailable, browserAlertNotificationsEnabled, browserBackgroundPushAvailable, disableBrowserAlertNotifications, enableBrowserAlertNotifications } from "@/components/browser-alert-notifications";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Series = { bucketSeconds: number; network: boolean; points: { t: string; cpuPercent: number | null; memoryUsedBytes: number | null; rxBps: number | null; txBps: number | null }[] };

async function getSeries(orgId: string, minutes: number): Promise<Series> {
  const res = await fetch(`/api/v1/organizations/${orgId}/monitoring/series?minutes=${minutes}`, { credentials: "include", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Couldn't load metrics (${res.status})`);
  return res.json() as Promise<Series>;
}

const SEV: Record<string, "danger" | "warn" | undefined> = { critical: "danger", warning: "warn", info: undefined };

export default function MonitoringPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const [alertStatus, setAlertStatus] = useState<"active" | "resolved" | "all">("active");
  const [browserAlerts, setBrowserAlerts] = useState(false);
  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | "unsupported">("unsupported");
  const [browserAlertError, setBrowserAlertError] = useState<string | null>(null);
  useEffect(() => {
    const sync = () => {
      const available = browserAlertNotificationsAvailable();
      setBrowserPermission(available ? Notification.permission : "unsupported");
      setBrowserAlerts(available && browserAlertNotificationsEnabled() && Notification.permission === "granted");
    };
    sync();
    window.addEventListener("arcten:browser-alert-notifications-changed", sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener("arcten:browser-alert-notifications-changed", sync); window.removeEventListener("storage", sync); };
  }, []);
  const overview = useQuery({ queryKey: ["monitoring", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/monitoring/overview", { params: { path: { orgId: org.id } } })), refetchInterval: 10_000 });
  const protection = useQuery({ queryKey: ["monitoring-protection", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/monitoring/protection", { params: { path: { orgId: org.id } } })), refetchInterval: 30_000, retry: false });
  const alerts = useQuery({
    queryKey: ["alerts", org.id, alertStatus],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/alerts", { params: { path: { orgId: org.id }, query: { status: alertStatus } } })),
    refetchInterval: 10_000,
  });
  const push = useQuery({ queryKey: ["browser-push-config"], queryFn: () => unwrap(api.GET("/api/v1/settings/notifications/push")), retry: false });
  const manage = can("service.operate");
  const [range, setRange] = useState<RangeValue>("1h");
  useEffect(() => {
    try { const v = localStorage.getItem("arcten:monitoring-range"); if (v && ["15m", "1h", "6h", "24h", "7d"].includes(v)) setRange(v as RangeValue); } catch {}
  }, []);
  const pickRange = (v: RangeValue) => { setRange(v); try { localStorage.setItem("arcten:monitoring-range", v); } catch {} };
  const minutes = rangeMinutes(range);
  const series = useQuery({
    queryKey: ["monitoring-series", org.id, minutes],
    queryFn: () => getSeries(org.id, minutes),
    refetchInterval: minutes <= 60 ? 15_000 : 60_000,
    placeholderData: (prev) => prev,
  });

  async function act(id: string, action: "acknowledge" | "resolve") {
    await unwrap(api.POST("/api/v1/organizations/{orgId}/alerts/{alertId}/{action}", { params: { path: { orgId: org.id, alertId: id, action } } })).catch(() => {});
    qc.invalidateQueries({ queryKey: ["alerts", org.id] });
    qc.invalidateQueries({ queryKey: ["monitoring", org.id] });
  }

  async function toggleBrowserAlerts() {
    setBrowserAlertError(null);
    if (browserAlerts) {
      await disableBrowserAlertNotifications().catch((error) => setBrowserAlertError(errorMessage(error)));
      return;
    }
    try {
      const permission = await enableBrowserAlertNotifications();
      setBrowserPermission(permission);
      if (permission === "granted") qc.invalidateQueries({ queryKey: ["browser-alert-notifications"] });
    } catch (error) { setBrowserAlertError(errorMessage(error)); }
  }

  const o = overview.data;
  const tiles = [
    { label: "Services", icon: Boxes, total: o?.services.total, bad: o?.services.unhealthy, badLabel: "unhealthy" },
    { label: "Minecraft", icon: Pickaxe, total: o?.minecraft.total, bad: o?.minecraft.unhealthy, badLabel: "down" },
    { label: "Databases", icon: Database, total: o?.databases.total, bad: o?.databases.unhealthy, badLabel: "down" },
    { label: "Nodes", icon: Server, total: o?.nodes.total, bad: o?.nodes.offline, badLabel: "offline" },
  ];

  return (
    <>
      <PageHeader title="Monitoring" description="Health across your workloads and nodes, with alerts when something goes wrong." />
      {overview.isError && <ErrorBanner message={errorMessage(overview.error)} onRetry={() => overview.refetch()} />}

      <section className="card mt-4 flex flex-wrap items-center gap-3 p-3">
        {browserAlerts ? <Bell className="h-4 w-4 text-accent-text" aria-hidden /> : <BellOff className="h-4 w-4 text-subtle" aria-hidden />}
        <div className="min-w-0 flex-1"><h2 className="text-[13px] font-medium">Browser alerts</h2><p className="mt-0.5 text-xs text-muted">{browserPermission === "unsupported" ? "Browser notifications require a supported browser on HTTPS or localhost." : browserPermission === "denied" ? "Notifications are blocked in your browser settings." : push.data?.available && browserBackgroundPushAvailable() ? "Receive generic alert notifications even when Arcten is closed. Open Arcten to see alert details." : "Receive generic alert notifications while Arcten is open. Background push is unavailable or not configured on this installation."}</p></div>
        {browserPermission !== "unsupported" && browserPermission !== "denied" && <Button size="sm" variant={browserAlerts ? "secondary" : "primary"} onClick={() => void toggleBrowserAlerts()}>{browserAlerts ? "Disable" : "Enable"}</Button>}
        {browserAlertError && <p className="basis-full text-xs text-danger">{browserAlertError}</p>}
      </section>

      <section className="card mt-4 overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
          <Shield className="h-4 w-4 text-muted" aria-hidden />
          <div className="min-w-0 flex-1"><h2 className="text-[13px] font-semibold">Network protection</h2><p className="mt-0.5 text-xs text-muted">Verified provider coverage and exposed game ports.</p></div>
          {protection.data && <Badge tone={protection.data.provider.status === "protected" ? "ok" : protection.data.provider.status === "degraded" ? "warn" : undefined}>{protection.data.provider.status.replaceAll("_", " ")}</Badge>}
        </div>
        {protection.isError ? <div className="p-4 text-xs text-muted">Protection status is temporarily unavailable.</div>
          : !protection.data ? <div className="p-4"><Skeleton className="h-10" /></div>
          : <div className="grid gap-0 lg:grid-cols-2">
            <div className="border-b border-line p-4 lg:border-b-0 lg:border-r">
              <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-xs font-medium">Cloudflare web proxy</h3><span className="text-2xs text-subtle">HTTP · HTTPS only</span></div>
              {!protection.data.provider.configured ? <p className="text-xs text-muted">Not configured. No provider protection is claimed.</p>
                : protection.data.webEndpoints.length === 0 ? <p className="text-xs text-muted">No service domains are configured.</p>
                : <ul className="space-y-1.5">{protection.data.webEndpoints.map((endpoint) => <li key={endpoint.hostname} className="flex items-center justify-between gap-3 text-xs"><span className="truncate font-mono">{endpoint.hostname}</span><Badge tone={endpoint.status === "protected" ? "ok" : endpoint.status === "unknown" ? undefined : "warn"}>{endpoint.status.replaceAll("_", " ")}</Badge></li>)}</ul>}
              {!protection.data.provider.rangesCurrent && protection.data.provider.configured && <p className="mt-2 text-2xs text-warning">Cloudflare IP ranges are stale or unavailable; protection cannot be verified.</p>}
              <div className="mt-4 border-t border-line pt-3">
                <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium">Configured HTTP request limit</span><Badge tone={protection.data.httpRequestLimit.enabled ? "ok" : undefined}>{protection.data.httpRequestLimit.enabled ? "enabled" : "disabled"}</Badge></div>
                {protection.data.httpRequestLimit.enabled && <p className="mt-1 text-2xs text-muted">{protection.data.httpRequestLimit.averagePerSecond.toLocaleString()} requests/second per hostname · burst {protection.data.httpRequestLimit.burst.toLocaleString()}. Shared across clients.</p>}
                <p className="mt-1 text-2xs text-subtle">This policy limits HTTP requests. It is not IP-based and does not protect game TCP/UDP traffic.</p>
              </div>
            </div>
            <div className="p-4">
              <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-xs font-medium">Minecraft and other allocated ports</h3><span className="text-2xs text-subtle">TCP · UDP</span></div>
              {protection.data.gamePorts.length === 0 ? <p className="text-xs text-muted">No allocated ports found for workloads you can view.</p>
                : <ul className="max-h-36 space-y-1.5 overflow-auto">{protection.data.gamePorts.map((port, index) => <li key={`${port.name}-${port.protocol}-${port.port}-${index}`} className="flex items-center justify-between gap-3 text-xs"><span className="truncate">{port.name} <span className="font-mono text-muted">:{port.port}/{port.protocol}</span></span><Badge tone={port.exposure === "public" ? "warn" : undefined}>{port.exposure === "public" ? "public · unprotected" : "private · no DDoS provider"}</Badge></li>)}</ul>}
            </div>
          </div>}
        {!!protection.data?.networkTraffic.length && <div className="border-t border-line p-4">
          <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-xs font-medium">Observed node traffic</h3><span className="text-2xs text-subtle">Mbps · latest agent samples</span></div>
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{protection.data.networkTraffic.map((node) => <li key={node.nodeId} className="rounded border border-line bg-bg/30 px-3 py-2 text-xs">
            <div className="font-medium">{node.nodeName}</div>
            <div className="mt-1 flex gap-3 text-muted"><span>↓ {node.receiveMbps == null ? "—" : node.receiveMbps.toFixed(2)}</span><span>↑ {node.transmitMbps == null ? "—" : node.transmitMbps.toFixed(2)}</span></div>
            <div className="mt-1 text-2xs text-muted">{node.connectionTelemetryAvailable
              ? `TCP established ${node.tcpEstablishedConnections?.toLocaleString() ?? "—"} · SYN-RECV ${node.tcpSynReceivedConnections?.toLocaleString() ?? "—"}`
              : "TCP connection-state telemetry unavailable"}</div>
            <div className="mt-1 text-2xs text-subtle">{node.sampledAt ? `Sampled ${new Date(node.sampledAt).toLocaleTimeString()}` : "Waiting for samples"}</div>
          </li>)}</ul>
          <p className="mt-2 text-2xs text-subtle">Rates are calculated from recent host interface byte counters. They are operational telemetry, can include traffic from unrelated workloads or overlay interfaces, and do not identify attacks or confirm mitigation.</p>
        </div>}
        {!!protection.data?.workloadTraffic.length && <div className="border-t border-line p-4">
          <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-xs font-medium">Workload container traffic</h3><span className="text-2xs text-subtle">Mbps · web, static-site, and worker containers</span></div>
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{protection.data.workloadTraffic.map((workload) => <li key={workload.serviceId} className="rounded border border-line bg-bg/30 px-3 py-2 text-xs">
            <div className="truncate font-medium" title={workload.name}>{workload.name}</div>
            <div className="mt-1 text-2xs capitalize text-subtle">{workload.kind.replaceAll("_", " ")}</div>
            <div className="mt-1 flex gap-3 text-muted"><span>↓ {workload.receiveMbps == null ? "—" : workload.receiveMbps.toFixed(2)}</span><span>↑ {workload.transmitMbps == null ? "—" : workload.transmitMbps.toFixed(2)}</span></div>
            <div className="mt-1 text-2xs text-subtle">Sampled {new Date(workload.sampledAt).toLocaleTimeString()}</div>
          </li>)}</ul>
          <p className="mt-2 text-2xs text-subtle">Rates come from container network counters and include all interfaces, including internal proxy and overlay traffic. They do not identify connections or prove malicious activity.</p>
        </div>}
        {!!protection.data?.databaseTraffic.length && <div className="border-t border-line p-4">
          <div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-xs font-medium">Dedicated database traffic</h3><span className="text-2xs text-subtle">Mbps · latest container samples</span></div>
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{protection.data.databaseTraffic.map((database) => <li key={database.databaseId} className="rounded border border-line bg-bg/30 px-3 py-2 text-xs">
            <div className="truncate font-medium" title={database.name}>{database.name}</div>
            <div className="mt-1 text-2xs uppercase text-subtle">{database.engine} · dedicated</div>
            <div className="mt-1 flex gap-3 text-muted"><span>↓ {database.receiveMbps == null ? "—" : database.receiveMbps.toFixed(2)}</span><span>↑ {database.transmitMbps == null ? "—" : database.transmitMbps.toFixed(2)}</span></div>
            <div className="mt-1 text-2xs text-subtle">Sampled {timeAgo(database.sampledAt)}</div>
          </li>)}</ul>
          <p className="mt-2 text-2xs text-subtle">Dedicated database container rates include all interfaces and do not identify queries or clients. Shared per-engine servers are excluded because their network counters combine traffic from multiple logical databases.</p>
        </div>}
        <div className="border-t border-line px-4 py-2 text-2xs text-subtle">Arcten alerts on sustained host-wide SYN-RECV pressure and traffic spikes relative to each node’s recent baseline. These operational signals do not confirm an attack or apply mitigation. Per-workload rates cover web applications, static sites, and background workers; dedicated database rates are available when metrics permission is granted. Minecraft and shared-database per-workload rates and provider mitigation events remain unavailable. Cloudflare proxy status does not protect Minecraft TCP/UDP traffic; volumetric game protection requires a compatible upstream provider.</div>
      </section>

      <section className="mt-6" aria-labelledby="trends">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 id="trends" className="text-[13px] font-semibold">Workload trends</h2>
          <RangePicker value={range} onChange={pickRange} />
        </div>
        {series.isError ? <ErrorBanner message={errorMessage(series.error)} onRetry={() => series.refetch()} />
          : !series.data ? <div className="grid gap-3 lg:grid-cols-2"><Skeleton className="h-40" /><Skeleton className="h-40" /></div>
          : (
            <div className={`grid gap-3 lg:grid-cols-2 ${series.isFetching && series.isPlaceholderData ? "opacity-60" : ""}`}>
              <TimeChart title="CPU, all services (% of one core)" points={series.data.points.map((p) => ({ t: p.t, v: p.cpuPercent }))} format={fmtPct} live={minutes <= 60} />
              <TimeChart title="Memory, all services" points={series.data.points.map((p) => ({ t: p.t, v: p.memoryUsedBytes }))} format={fmtBytes} live={minutes <= 60} />
              {series.data.network && <>
                <TimeChart title="Network received (all nodes)" points={series.data.points.map((p) => ({ t: p.t, v: p.rxBps }))} format={fmtRate} />
                <TimeChart title="Network sent (all nodes)" points={series.data.points.map((p) => ({ t: p.t, v: p.txBps }))} format={fmtRate} />
              </>}
            </div>
          )}
        <p className="mt-1.5 text-2xs text-subtle">Averaged into {series.data ? `${series.data.bucketSeconds >= 60 ? `${Math.round(series.data.bucketSeconds / 60)}-minute` : `${series.data.bucketSeconds}-second`}` : ""} buckets. Gaps mean no samples or a counter reset. Focus a chart and use arrow keys to read exact values.</p>
      </section>

      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map((tl) => (
          <div key={tl.label} className="card p-4">
            <div className="flex items-center gap-2 text-xs text-muted"><tl.icon className="h-4 w-4" />{tl.label}</div>
            {o ? (
              <div className="mt-2 flex items-end justify-between">
                <div className="text-2xl font-semibold tabular-nums">{tl.total}</div>
                {tl.bad ? <Badge tone="danger">{tl.bad} {tl.badLabel}</Badge> : <span className="inline-flex items-center gap-1 text-xs text-ok"><CheckCircle2 className="h-3.5 w-3.5" /> healthy</span>}
              </div>
            ) : <Skeleton className="mt-2 h-8" />}
          </div>
        ))}
      </div>

      {!!o?.minecraftPerformance.length && (
        <section className="mt-8">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold"><Pickaxe className="h-4 w-4 text-muted" /> Minecraft tick performance</h2>
            <span className="text-2xs text-subtle">Spark readings, when available</span>
          </div>
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[1180px] text-left text-xs">
              <thead className="border-b border-line text-muted">
                <tr>{["Server", "State", "RX rate", "TX rate", "Traffic sample", "TPS 1m", "TPS 5m", "TPS 15m", "Mean MSPT", "Min MSPT", "Median MSPT", "P95 MSPT", "Max MSPT", "Tick sample"].map((label) => <th key={label} className="px-3 py-2 font-medium">{label}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-line">
                {o.minecraftPerformance.map((server) => (
                  <tr key={server.id}>
                    <td className="px-3 py-2"><a className="font-medium text-accent-text hover:underline" href={`/minecraft/${server.id}`}>{server.name}</a><span className="ml-1.5 text-subtle">{server.edition}</span></td>
                    <td className="px-3 py-2 capitalize">{server.state.replaceAll("_", " ")}</td>
                    <td className="px-3 py-2 tabular-nums">{server.networkRxBytesPerSecond == null ? "—" : fmtRate(server.networkRxBytesPerSecond)}</td>
                    <td className="px-3 py-2 tabular-nums">{server.networkTxBytesPerSecond == null ? "—" : fmtRate(server.networkTxBytesPerSecond)}</td>
                    <td className="px-3 py-2 text-subtle">{server.networkSampledAt ? timeAgo(server.networkSampledAt) : "No recent sample"}</td>
                    <td className="px-3 py-2 tabular-nums">{server.tps1m?.toFixed(1) ?? "—"}</td>
                    <td className="px-3 py-2 tabular-nums">{server.tps5m?.toFixed(1) ?? "—"}</td>
                    <td className="px-3 py-2 tabular-nums">{server.tps15m?.toFixed(1) ?? "—"}</td>
                    <td className="px-3 py-2 tabular-nums">{server.msptMean == null ? "—" : `${server.msptMean.toFixed(1)} ms`}</td>
                    <td className="px-3 py-2 tabular-nums">{server.msptMin == null ? "—" : `${server.msptMin.toFixed(1)} ms`}</td>
                    <td className="px-3 py-2 tabular-nums">{server.msptMedian == null ? "—" : `${server.msptMedian.toFixed(1)} ms`}</td>
                    <td className="px-3 py-2 tabular-nums">{server.msptP95 == null ? "—" : `${server.msptP95.toFixed(1)} ms`}</td>
                    <td className="px-3 py-2 tabular-nums">{server.msptMax == null ? "—" : `${server.msptMax.toFixed(1)} ms`}</td>
                    <td className="px-3 py-2 text-subtle">{server.sampledAt ? timeAgo(server.sampledAt) : "No recent sample"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="mt-8">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold"><AlertTriangle className="h-4 w-4 text-muted" /> {alertStatus === "active" ? "Open alerts" : alertStatus === "resolved" ? "Resolved alerts" : "Alert history"}{alertStatus === "active" && o && o.alerts.active > 0 && <Badge tone="danger">{o.alerts.active}</Badge>}</h2>
          <div className="flex rounded border border-line p-0.5" role="group" aria-label="Alert history filter">
            {([["active", "Open"], ["resolved", "Resolved"], ["all", "All"]] as const).map(([value, label]) => (
              <button key={value} type="button" aria-pressed={alertStatus === value} onClick={() => setAlertStatus(value)} className={`rounded px-2.5 py-1 text-xs ${alertStatus === value ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}>{label}</button>
            ))}
          </div>
        </div>
        {!alerts.data ? <div className="card p-4"><Skeleton className="h-10" /></div>
          : alerts.data.items.length === 0 ? <EmptyState icon={<CheckCircle2 className="h-5 w-5 text-ok" />} title={alertStatus === "active" ? "All clear" : "No alerts found"} body={alertStatus === "active" ? "No open alerts. Arcten raises an alert when a node goes offline or a workload fails or an uptime monitor is down, and clears it on recovery." : "There are no alerts in this view yet."} />
          : <div className="card divide-y divide-line">
              {alerts.data.items.map((a) => (
                <div key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                  <Badge tone={SEV[a.severity]}>{a.severity}</Badge>
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="text-[13px] font-medium break-words">{a.message}{a.platformWide && <span className="ml-2 text-2xs text-subtle">platform</span>}</div>
                    <div className="text-xs text-subtle">{a.targetType.replace("_", " ")} · since {timeAgo(a.firstSeenAt)}{a.status === "acknowledged" ? " · acknowledged" : ""}</div>
                  </div>
                  {manage && (
                    <div className="ml-auto flex shrink-0 gap-1.5">
                      {a.status !== "acknowledged" && <Button size="sm" variant="ghost" onClick={() => act(a.id, "acknowledge")}>Acknowledge</Button>}
                      <Button size="sm" variant="ghost" onClick={() => act(a.id, "resolve")}>Resolve</Button>
                    </div>
                  )}
                </div>
              ))}
            </div>}
      </section>

      <p className="mt-6 text-2xs text-subtle">Minecraft tick readings appear here when sampled within five minutes and in detail on each server page. Container network rates are sampled separately and include all interfaces, including internal and overlay traffic; they don&apos;t identify players or connections. Paper and Purpur report TPS and MSPT; Spark adds longer TPS windows and MSPT distribution metrics when available. The API exposes an organisation-scoped Prometheus scrape endpoint; alert notifications support browser push, email, Discord, and signed webhooks.</p>
    </>
  );
}
