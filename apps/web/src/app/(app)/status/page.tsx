"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, AlertTriangle, CheckCircle2, Clock, Globe, Plus, Power, PowerOff, Trash2, XCircle } from "lucide-react";
import { useState } from "react";
import { Button, cx, EmptyState, ErrorBanner, Modal, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Monitor = {
  id: string; name: string; url: string; method: string;
  intervalSeconds: number; timeoutSeconds: number; expectedStatus: number;
  enabled: boolean; lastCheckedAt: string | null; lastStatus: string | null;
  lastLatencyMs: number | null; lastError: string | null;
  consecutiveFailures: number; createdAt: string;
};

type Incident = {
  id: string; title: string; status: string; severity: string;
  message: string; startedAt: string; resolvedAt: string | null; createdAt: string;
};

type UptimeSummary = {
  totalMonitors: number; monitorsUp: number; monitorsDown: number; monitorsPending: number;
  overallStatus: "none" | "pending" | "operational" | "degraded" | "outage";
};

function StatusBadge({ status }: { status: string | null }) {
  if (status === "up") return <span className="inline-flex items-center gap-1 rounded-full bg-green-500/10 px-2 py-0.5 text-xs font-medium text-green-600 dark:text-green-400"><CheckCircle2 className="h-3 w-3" /> Up</span>;
  if (status === "down") return <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-600 dark:text-red-400"><XCircle className="h-3 w-3" /> Down</span>;
  if (status === "degraded") return <span className="inline-flex items-center gap-1 rounded-full bg-yellow-500/10 px-2 py-0.5 text-xs font-medium text-yellow-600 dark:text-yellow-400"><AlertTriangle className="h-3 w-3" /> Degraded</span>;
  return <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/10 px-2 py-0.5 text-xs font-medium text-muted"><Clock className="h-3 w-3" /> Not checked yet</span>;
}

function SeverityBadge({ severity }: { severity: string }) {
  const colors: Record<string, string> = {
    minor: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400",
    major: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
    critical: "bg-red-500/10 text-red-600 dark:text-red-400",
  };
  return <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", colors[severity] ?? colors.minor)}>{severity}</span>;
}

function IncidentStatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    investigating: "bg-red-500/10 text-red-600 dark:text-red-400",
    identified: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
    monitoring: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
    resolved: "bg-green-500/10 text-green-600 dark:text-green-400",
  };
  return <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", colors[status] ?? colors.investigating)}>{status}</span>;
}

function OverallStatus({ summary }: { summary: UptimeSummary }) {
  const pending = { icon: Clock, label: "Not checked yet", bg: "bg-zinc-500/10 border-line", text: "text-muted" };
  const config = {
    none: pending, pending,
    operational: { icon: CheckCircle2, label: "All monitors are up", bg: "bg-green-500/10 border-green-500/20", text: "text-green-600 dark:text-green-400" },
    degraded: { icon: AlertTriangle, label: "Some monitors are down", bg: "bg-yellow-500/10 border-yellow-500/20", text: "text-yellow-600 dark:text-yellow-400" },
    outage: { icon: XCircle, label: "Every monitor is down", bg: "bg-red-500/10 border-red-500/20", text: "text-red-600 dark:text-red-400" },
  }[summary.overallStatus];
  return (
    <div className={cx("flex items-center gap-3 rounded-lg border p-4", config.bg)}>
      <config.icon className={cx("h-6 w-6", config.text)} />
      <div>
        <div className={cx("text-sm font-semibold", config.text)}>{config.label}</div>
        <div className="text-xs text-muted">{summary.monitorsUp} of {summary.totalMonitors} monitors up{summary.monitorsDown > 0 ? `, ${summary.monitorsDown} down` : ""}{summary.monitorsPending > 0 ? `, ${summary.monitorsPending} not checked yet` : ""}</div>
      </div>
    </div>
  );
}

function CreateMonitorModal({ orgId, open, onOpenChange }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [method, setMethod] = useState("GET");
  const [interval, setInterval] = useState("60");
  const [timeout, setTimeout] = useState("10");
  const [expectedStatus, setExpectedStatus] = useState("200");

  const create = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/uptime-monitors", {
      params: { path: { orgId } },
      body: { name, url, method: method as "GET" | "HEAD" | "POST", intervalSeconds: Number(interval), timeoutSeconds: Number(timeout), expectedStatus: Number(expectedStatus) },
    })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["uptime-monitors"] }); qc.invalidateQueries({ queryKey: ["uptime-summary"] }); setName(""); setUrl(""); setMethod("GET"); setInterval("60"); setTimeout("10"); setExpectedStatus("200"); onOpenChange(false); },
  });

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New uptime monitor">
      <form onSubmit={(e) => { e.preventDefault(); create.mutate(); }} className="space-y-4">
        {create.error && <ErrorBanner message={errorMessage(create.error)} />}
        <div>
          <label className="mb-1 block text-sm font-medium">Name</label>
          <input className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">URL</label>
          <input className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/health" required />
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="mb-1 block text-sm font-medium">Method</label>
            <select className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option>GET</option><option>HEAD</option><option>POST</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Interval (s)</label>
            <input type="number" className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={interval} onChange={(e) => setInterval(e.target.value)} min={15} max={3600} />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Timeout (s)</label>
            <input type="number" className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={timeout} onChange={(e) => setTimeout(e.target.value)} min={1} max={60} />
          </div>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">Expected status code</label>
          <input type="number" className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={expectedStatus} onChange={(e) => setExpectedStatus(e.target.value)} min={100} max={599} />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={create.isPending}>{create.isPending ? "Creating..." : "Create monitor"}</Button>
        </div>
      </form>
    </Modal>
  );
}

function CreateIncidentModal({ orgId, open, onOpenChange }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [severity, setSeverity] = useState<"minor" | "major" | "critical">("minor");
  const [message, setMessage] = useState("");

  const create = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/incidents", {
      params: { path: { orgId } },
      body: { title, severity, message },
    })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["incidents"] }); setTitle(""); setSeverity("minor"); setMessage(""); onOpenChange(false); },
  });

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Declare incident">
      <form onSubmit={(e) => { e.preventDefault(); create.mutate(); }} className="space-y-4">
        {create.error && <ErrorBanner message={errorMessage(create.error)} />}
        <div>
          <label className="mb-1 block text-sm font-medium">Title</label>
          <input className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={title} onChange={(e) => setTitle(e.target.value)} required />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">Severity</label>
          <select className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" value={severity} onChange={(e) => setSeverity(e.target.value as typeof severity)}>
            <option value="minor">Minor</option><option value="major">Major</option><option value="critical">Critical</option>
          </select>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">Description</label>
          <textarea className="w-full rounded border border-line bg-bg px-3 py-2 text-sm" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={create.isPending}>{create.isPending ? "Declaring..." : "Declare incident"}</Button>
        </div>
      </form>
    </Modal>
  );
}

export default function StatusPage() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const [showCreateMonitor, setShowCreateMonitor] = useState(false);
  const [showCreateIncident, setShowCreateIncident] = useState(false);
  const [tab, setTab] = useState<"monitors" | "incidents">("monitors");

  const summary = useQuery({
    queryKey: ["uptime-summary", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/uptime-summary", { params: { path: { orgId: org.id } } })),
    refetchInterval: 10_000,
  });

  const monitors = useQuery({
    queryKey: ["uptime-monitors", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/uptime-monitors", { params: { path: { orgId: org.id } } })),
    refetchInterval: 10_000,
  });

  const incidents = useQuery({
    queryKey: ["incidents", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/incidents", { params: { path: { orgId: org.id }, query: { limit: 50 } } })),
  });

  const toggleMonitor = useMutation({
    mutationFn: (m: Monitor) => unwrap(api.PATCH("/api/v1/organizations/{orgId}/uptime-monitors/{monitorId}", {
      params: { path: { orgId: org.id, monitorId: m.id } }, body: { enabled: !m.enabled },
    })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["uptime-monitors"] }); qc.invalidateQueries({ queryKey: ["uptime-summary"] }); },
  });

  const deleteMonitor = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/organizations/{orgId}/uptime-monitors/{monitorId}", {
      params: { path: { orgId: org.id, monitorId: id } },
    })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["uptime-monitors"] }); qc.invalidateQueries({ queryKey: ["uptime-summary"] }); },
  });

  const updateIncident = useMutation({
    mutationFn: ({ id, ...body }: { id: string; status?: "investigating" | "identified" | "monitoring" | "resolved" }) => unwrap(api.PATCH("/api/v1/organizations/{orgId}/incidents/{incidentId}", {
      params: { path: { orgId: org.id, incidentId: id } }, body,
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["incidents"] }),
  });

  const deleteIncident = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/organizations/{orgId}/incidents/{incidentId}", {
      params: { path: { orgId: org.id, incidentId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["incidents"] }),
  });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-6">
      <PageHeader title="Status" />

      {summary.data && summary.data.totalMonitors > 0 && <OverallStatus summary={summary.data} />}
      {summary.isLoading && <Skeleton className="h-16 rounded-lg" />}

      <div className="flex flex-wrap items-center gap-2 border-b border-line">
        <button className={cx("border-b-2 px-3 py-2 text-sm font-medium", tab === "monitors" ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg")} onClick={() => setTab("monitors")}>Uptime monitors</button>
        <button className={cx("border-b-2 px-3 py-2 text-sm font-medium", tab === "incidents" ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg")} onClick={() => setTab("incidents")}>Incidents</button>
        <div className="flex-1" />
        {tab === "monitors" && <Button variant="primary" onClick={() => setShowCreateMonitor(true)}><Plus className="mr-1 h-4 w-4" />Add monitor</Button>}
        {tab === "incidents" && <Button variant="primary" onClick={() => setShowCreateIncident(true)}><Plus className="mr-1 h-4 w-4" />Declare incident</Button>}
      </div>

      {tab === "monitors" && (
        <>
          {monitors.error && <ErrorBanner message={errorMessage(monitors.error)} />}
          {monitors.isLoading && <Skeleton className="h-48" />}
          {monitors.data && monitors.data.items.length === 0 && (
            <EmptyState icon={<Globe className="h-10 w-10" />} title="No uptime monitors" body="Add monitors to track the availability of your endpoints." />
          )}
          {monitors.data && monitors.data.items.length > 0 && (
            <div className="divide-y divide-line rounded-lg border border-line">
              {monitors.data.items.map((m) => (
                <div key={m.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4 sm:flex-nowrap">
                  <StatusBadge status={m.lastStatus} />
                  <div className="order-last min-w-0 basis-full sm:order-none sm:flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{m.name}</span>
                      {!m.enabled && <span className="rounded bg-zinc-500/10 px-1.5 py-0.5 text-2xs text-muted">Paused</span>}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted">{m.method} {m.url}</div>
                    {m.lastError && <div className="mt-0.5 break-words text-xs text-red-500">{m.lastError}</div>}
                  </div>
                  {m.lastLatencyMs != null && (
                    <div className="text-right">
                      <div className="text-sm font-medium">{m.lastLatencyMs}ms</div>
                      <div className="text-xs text-muted">latency</div>
                    </div>
                  )}
                  <div className="ml-auto text-right text-xs text-muted">
                    every {m.intervalSeconds}s
                    {m.lastCheckedAt && <div title={new Date(m.lastCheckedAt).toLocaleString()}>checked {new Date(m.lastCheckedAt).toLocaleTimeString()}</div>}
                  </div>
                  <div className="flex items-center gap-1">
                    <button className="rounded p-1 hover:bg-bg-secondary" title={m.enabled ? "Pause" : "Enable"} onClick={() => toggleMonitor.mutate(m)}>
                      {m.enabled ? <PowerOff className="h-4 w-4 text-muted" /> : <Power className="h-4 w-4 text-green-500" />}
                    </button>
                    <button className="rounded p-1 hover:bg-bg-secondary" title="Delete" onClick={() => deleteMonitor.mutate(m.id)}>
                      <Trash2 className="h-4 w-4 text-muted hover:text-red-500" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {tab === "incidents" && (
        <>
          {incidents.error && <ErrorBanner message={errorMessage(incidents.error)} />}
          {incidents.isLoading && <Skeleton className="h-48" />}
          {incidents.data && incidents.data.items.length === 0 && (
            <EmptyState icon={<Activity className="h-10 w-10" />} title="No incidents" body="When something goes wrong, declare an incident to track its resolution." />
          )}
          {incidents.data && incidents.data.items.length > 0 && (
            <div className="divide-y divide-line rounded-lg border border-line">
              {incidents.data.items.map((inc) => (
                <div key={inc.id} className="p-4">
                  <div className="flex items-center gap-3">
                    <SeverityBadge severity={inc.severity} />
                    <IncidentStatusBadge status={inc.status} />
                    <span className="flex-1 truncate text-sm font-medium">{inc.title}</span>
                    <span className="text-xs text-muted">{new Date(inc.startedAt).toLocaleString()}</span>
                    {inc.status !== "resolved" && (
                      <select
                        className="rounded border border-line bg-bg px-2 py-1 text-xs"
                        value={inc.status}
                        onChange={(e) => updateIncident.mutate({ id: inc.id, status: e.target.value as "investigating" | "identified" | "monitoring" | "resolved" })}
                      >
                        <option value="investigating">Investigating</option>
                        <option value="identified">Identified</option>
                        <option value="monitoring">Monitoring</option>
                        <option value="resolved">Resolved</option>
                      </select>
                    )}
                    <button className="rounded p-1 hover:bg-bg-secondary" title="Delete" onClick={() => deleteIncident.mutate(inc.id)}>
                      <Trash2 className="h-4 w-4 text-muted hover:text-red-500" />
                    </button>
                  </div>
                  {inc.message && <p className="mt-2 text-sm text-muted">{inc.message}</p>}
                  {inc.resolvedAt && <p className="mt-1 text-xs text-green-600 dark:text-green-400">Resolved {new Date(inc.resolvedAt).toLocaleString()}</p>}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <CreateMonitorModal orgId={org.id} open={showCreateMonitor} onOpenChange={setShowCreateMonitor} />
      <CreateIncidentModal orgId={org.id} open={showCreateIncident} onOpenChange={setShowCreateIncident} />
    </div>
  );
}
