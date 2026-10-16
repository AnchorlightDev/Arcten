"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Boxes, CheckCircle2, Database, Pickaxe, Server } from "lucide-react";
import { useState } from "react";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const SEV: Record<string, "danger" | "warn" | undefined> = { critical: "danger", warning: "warn", info: undefined };

export default function MonitoringPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const [alertStatus, setAlertStatus] = useState<"active" | "resolved" | "all">("active");
  const overview = useQuery({ queryKey: ["monitoring", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/monitoring/overview", { params: { path: { orgId: org.id } } })), refetchInterval: 10_000 });
  const alerts = useQuery({
    queryKey: ["alerts", org.id, alertStatus],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/alerts", { params: { path: { orgId: org.id }, query: { status: alertStatus } } })),
    refetchInterval: 10_000,
  });
  const manage = can("service.operate");

  async function act(id: string, action: "acknowledge" | "resolve") {
    await unwrap(api.POST("/api/v1/organizations/{orgId}/alerts/{alertId}/{action}", { params: { path: { orgId: org.id, alertId: id, action } } })).catch(() => {});
    qc.invalidateQueries({ queryKey: ["alerts", org.id] });
    qc.invalidateQueries({ queryKey: ["monitoring", org.id] });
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

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
          : alerts.data.items.length === 0 ? <EmptyState icon={<CheckCircle2 className="h-5 w-5 text-ok" />} title={alertStatus === "active" ? "All clear" : "No alerts found"} body={alertStatus === "active" ? "No open alerts. Arcten raises an alert when a node goes offline or a workload fails, and clears it on recovery." : "There are no alerts in this view yet."} />
          : <div className="card divide-y divide-line">
              {alerts.data.items.map((a) => (
                <div key={a.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <Badge tone={SEV[a.severity]}>{a.severity}</Badge>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium">{a.message}{a.platformWide && <span className="ml-2 text-2xs text-subtle">platform</span>}</div>
                    <div className="text-xs text-subtle">{a.targetType.replace("_", " ")} · since {timeAgo(a.firstSeenAt)}{a.status === "acknowledged" ? " · acknowledged" : ""}</div>
                  </div>
                  {manage && (
                    <div className="flex gap-1.5">
                      {a.status !== "acknowledged" && <Button size="sm" variant="ghost" onClick={() => act(a.id, "acknowledge")}>Acknowledge</Button>}
                      <Button size="sm" variant="ghost" onClick={() => act(a.id, "resolve")}>Resolve</Button>
                    </div>
                  )}
                </div>
              ))}
            </div>}
      </section>

      <p className="mt-6 text-2xs text-subtle">Metrics time-series live on each node and server page. Paper and Purpur report TPS and MSPT; custom Java servers can report Spark metrics when their console supports Spark commands. The API exposes an organisation-scoped Prometheus scrape endpoint; alert notifications support email, Discord, and signed webhooks.</p>
    </>
  );
}
