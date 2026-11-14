"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, ExternalLink, GitBranch, Play, RotateCw, Rocket, Square } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { ServiceStatusBadge } from "@/components/service-status";
import { Button, cx, ErrorBanner, Skeleton } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { ServiceCtx } from "@/lib/service-context";
import { useMarkProjectEnvironment } from "@/components/shell-environment";
import { useConfirmedAction } from "@/components/confirm-action";

async function fetchService(orgId: string, serviceId: string) {
  return unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}", { params: { path: { orgId, serviceId } } }));
}


const TABS = [
  ["", "Overview"],
  ["/deployments", "Deployments"],
  ["/scheduled-jobs", "Scheduled jobs"],
  ["/sftp", "SFTP"],
  ["/ports", "Ports"],
  ["/logs", "Logs"],
  ["/console", "Console"],
  ["/environment", "Environment"],
  ["/domains", "Domains"],
  ["/settings", "Settings"],
] as const;

export default function ServiceLayout({ children }: { children: ReactNode }) {
  const { serviceId } = useParams<{ serviceId: string }>();
  const { org } = useOrg();
  const access = useResourceAccess("service", serviceId);
  const pathname = usePathname();
  const router = useRouter();
  const qc = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["service", org.id, serviceId],
    queryFn: () => fetchService(org.id, serviceId),
    refetchInterval: (query) => (query.state.data?.status === "deploying" ? 2000 : 8000),
  });
  useMarkProjectEnvironment(q.data?.projectId);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["service", org.id, serviceId] });
    qc.invalidateQueries({ queryKey: ["deployments", serviceId] });
  };
  const pendingAction = useRef<"start" | "stop" | "restart">("stop");
  const deployFlow = useConfirmedAction(
    (o) => unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId } }, body: { ...(o.confirmed ? { confirmed: true } : {}) } })),
    { actionLabel: "Deploy", onSuccess: (d) => { refresh(); router.push(`/services/${serviceId}/deployments/${d.id}`); }, onError: setActionError },
  );
  const actionFlow = useConfirmedAction(
    (o) => unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/actions", { params: { path: { orgId: org.id, serviceId } }, body: { action: pendingAction.current, ...(o.confirmed ? { confirmed: true } : {}) } })),
    { actionLabel: "Stop", onSuccess: () => setTimeout(refresh, 1500), onError: setActionError },
  );

  if (q.error instanceof ArctenApiError && q.error.status === 404) {
    return (
      <div className="card px-6 py-14 text-center">
        <h1 className="text-sm font-semibold">Service not found</h1>
        <Link href="/services" className="mt-4 inline-block text-sm text-accent-text hover:underline">Back to services</Link>
      </div>
    );
  }
  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const s = q.data;
  const base = `/services/${serviceId}`;

  async function deploy() {
    setBusy("deploy"); setActionError(null);
    try { await deployFlow.execute(); } finally { setBusy(null); }
  }
  async function action(a: "start" | "stop" | "restart") {
    setBusy(a); setActionError(null); pendingAction.current = a;
    try { await actionFlow.execute(); } finally { setBusy(null); }
  }

  return (
    <>
      {deployFlow.dialog}{actionFlow.dialog}
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/services" className="hover:text-fg">Services</Link>
        <ChevronRight className="h-3 w-3" />
        {s && <><Link href={`/projects/${s.projectId}`} className="hover:text-fg">{s.projectName}</Link><ChevronRight className="h-3 w-3" /></>}
        <span className="text-muted">{s?.name ?? "…"}</span>
      </nav>

      {!s ? <Skeleton className="h-16" /> : (
        <div className="mb-5 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight">{s.name}</h1>
              <ServiceStatusBadge status={s.status} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
              {s.kind !== "scheduled_job" && <span className="inline-flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5" />
                <span className="font-mono text-xs">{s.source.repoFullName ?? s.source.repoUrl ?? s.source.imageRef}</span>
                {s.source.branch && <span className="font-mono text-xs text-subtle">#{s.source.branch}</span>}
              </span>}
              {s.domains[0] && (
                <a href={`http://${s.domains[0]}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-accent-text">
                  {s.domains[0]} <ExternalLink className="h-3 w-3" />
                </a>
              )}
              {s.node && <span className="font-mono text-xs">on {s.node.name}</span>}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {s.currentRevision && (
              s.status === "stopped" ? (
                access.has("service.start") && <Button icon={<Play className="h-3.5 w-3.5" />} loading={busy === "start"} onClick={() => action("start")}>Start</Button>
              ) : (
                <>
                  {s.kind !== "scheduled_job" && access.has("service.restart") && <Button icon={<RotateCw className="h-3.5 w-3.5" />} loading={busy === "restart"} disabled={s.status === "deploying"} onClick={() => action("restart")}>Restart</Button>}
                  {access.has("service.stop") && <Button icon={<Square className="h-3.5 w-3.5" />} loading={busy === "stop"} disabled={s.status === "deploying"} onClick={() => action("stop")}>Stop</Button>}
                </>
              )
            )}
            {access.has("service.deploy") && (
              <Button variant="primary" icon={<Rocket className="h-3.5 w-3.5" />} loading={busy === "deploy"} onClick={deploy}>Deploy latest</Button>
            )}
          </div>
        </div>
      )}

      {actionError && <div className="mb-4"><ErrorBanner message={actionError} /></div>}

      <div className="no-scrollbar mb-6 flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line" role="tablist">
        {TABS.filter(([suffix]) =>
          (suffix === "/deployments" ? access.has("service.view") : true)
          && (suffix === "/scheduled-jobs" ? access.has("service.logs.view") : true)
          && (suffix === "/sftp" ? access.has("sftp.access") : true)
          && (suffix === "/ports" ? access.has("service.view") : true)
          && (suffix === "/logs" ? access.has("service.logs.view") : true)
          && (suffix === "/environment" ? access.has("service.view") : true)
          && (suffix === "/domains" ? access.has("service.view") : true)
          && (suffix === "/settings" ? access.has("service.view") : true)
          && (suffix !== "/scheduled-jobs" || ["web_application", "static_site", "background_worker", "scheduled_job"].includes(s?.kind ?? ""))
          && (suffix !== "/domains" || s?.kind === "web_application" || s?.kind === "static_site")
          && (suffix !== "/ports" || ["web_application", "static_site", "background_worker"].includes(s?.kind ?? ""))
        ).map(([suffix, label]) => {
          const href = base + suffix;
          const active = suffix === "" ? pathname === base : pathname.startsWith(href);
          return (
            <Link key={label} href={href} role="tab" aria-selected={active}
              className={cx("-mb-px shrink-0 border-b-2 pb-2.5 text-[13px] transition-colors", active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
              {label}
            </Link>
          );
        })}
      </div>

      {s ? <ServiceCtx.Provider value={{ service: s, refresh }}>{children}</ServiceCtx.Provider> : <Skeleton className="h-64" />}
    </>
  );
}
