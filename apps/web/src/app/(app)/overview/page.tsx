"use client";

import { useQuery } from "@tanstack/react-query";
import { Activity, ArrowRight, Boxes, Check, CheckCircle2, Cpu, Database, FolderKanban, Globe, HardDrive, Loader2, MemoryStick, Pickaxe, Plus, Rocket, Server, ShieldCheck, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ActivityList } from "@/components/activity";
import { SEVERITY_META, type Severity } from "@/components/health-band";
import { DeploymentStatusBadge, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { ProjectLogo } from "@/components/project-logo";
import { Badge, Button, EnvBadge, ErrorBanner, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** One cell of the hero's summary strip (Midnight Navy band, ReliStack structure). */
function HeroStat({ label, value, icon, href, detail }: { label: string; value?: ReactNode; icon: ReactNode; href?: string; detail?: ReactNode }) {
  const body = (
    <div className="group relative h-full px-5 py-4 transition-colors hover:bg-hero-hover sm:px-6 sm:py-5">
      <div className="flex items-center gap-2 text-[13px] font-medium text-muted">
        <span className="text-cyan" aria-hidden>{icon}</span>{label}
        {href && <ArrowRight className="ml-auto h-3.5 w-3.5 text-subtle opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" aria-hidden />}
      </div>
      <div className="mt-2.5 text-[28px] font-bold leading-none tabular-nums" data-metric>{value ?? <Skeleton className="h-7 w-10 bg-hero-hover" />}</div>
      <div className="mt-2 min-h-4 text-xs text-subtle">{detail ?? <Skeleton className="h-3 w-24 bg-hero-hover" />}</div>
    </div>
  );
  return href ? <Link href={href} className="block focus-visible:outline-offset-[-2px]">{body}</Link> : body;
}

/** Compact count row for the workspace card. */
function CountRow({ label, value, icon, href, detail }: { label: string; value?: ReactNode; icon: ReactNode; href: string; detail?: ReactNode }) {
  return (
    <Link href={href} className="group flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-hover sm:px-5">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent-soft-fg" aria-hidden>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium">{label}</span>
        <span className="mt-0.5 block truncate text-xs text-subtle">{detail ?? <Skeleton className="h-3 w-24" />}</span>
      </span>
      <span className="text-xl font-bold tabular-nums" data-metric>{value ?? <Skeleton className="h-6 w-6" />}</span>
      <ArrowRight className="h-4 w-4 text-subtle transition-transform group-hover:translate-x-0.5" aria-hidden />
    </Link>
  );
}

type Tally = { total: number; failed: number; degraded: number };
type Health = {
  services: Tally; minecraft: Tally; databases: Tally;
  /** How many of the game servers are at a hosting provider, not on a node. */
  externalServers: number;
  nodes: { total: number; offline: number; degraded: number };
  alerts: { active: number; critical: number };
  attention: { id: string; severity: Severity; kind: string; title: string; reason: string; href: string; since: string | null }[];
  recentDeployments: { id: string; serviceId: string; serviceName: string; number: number; status: string; trigger: string; commitSha: string | null; commitMessage: string | null; error: string | null; createdAt: string; finishedAt: string | null }[];
  uptime: { monitorsTotal: number; monitorsUp: number; monitorsPending: number; overallStatus: "operational" | "degraded" | "outage" | "pending" | "none" };
  resources: { totalCpuPercent: number | null; totalMemoryUsedBytes: number | null; totalStorageBytes: number | null };
  deploymentStats: { last30d: number; succeeded: number; failed: number; successRate: number | null };
};

function fmtB(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(1)} GB`;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "include", headers: { accept: "application/json" } });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { message?: string; error?: { message?: string } | string } | null;
    const msg = body?.message
      ?? (typeof body?.error === "string" ? body.error : body?.error?.message)
      ?? `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

function SubCounts({ total, none = "None yet", parts }: { total: number; none?: string; parts: { n: number; label: string; tone: "danger" | "warn" }[] }) {
  const shown = parts.filter((p) => p.n > 0);
  // Nothing to be healthy yet: say so instead of a reassuring tick.
  if (total === 0) return <span className="text-subtle">{none}</span>;
  if (!shown.length) return <span className="inline-flex items-center gap-1 text-ok"><Check className="h-3 w-3" aria-hidden />All healthy</span>;
  return <>{shown.map((p, i) => <span key={p.label} className={p.tone === "danger" ? "text-danger" : "text-warn"}>{i > 0 && <span className="mx-1 text-line-strong">·</span>}{p.n} {p.label}</span>)}</>;
}

function Panel({ id, title, subtitle, icon, href, hrefLabel = "View all", children }: { id: string; title: string; subtitle?: string; icon?: ReactNode; href?: string; hrefLabel?: string; children: ReactNode }) {
  return (
    <section className="card overflow-hidden" aria-labelledby={id}>
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2.5">{icon && <span className="grid h-8 w-8 place-items-center rounded-md bg-accent-soft text-accent-soft-fg">{icon}</span>}<div><h2 id={id} className="text-sm font-semibold">{title}</h2>{subtitle && <p className="mt-0.5 text-xs text-subtle">{subtitle}</p>}</div></div>
        {href && <Link href={href} className="flex shrink-0 items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-accent-text">{hrefLabel} <ArrowRight className="h-3.5 w-3.5" /></Link>}
      </div>
      {children}
    </section>
  );
}

export default function OverviewPage() {
  const { org, user, can } = useOrg();
  const q = useQuery({
    queryKey: ["overview", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/overview", { params: { path: { orgId: org.id } } })),
    refetchInterval: 30_000,
  });
  const health = useQuery({
    queryKey: ["monitoring", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/monitoring/overview", { params: { path: { orgId: org.id } } })),
    refetchInterval: 15_000,
  });
  const healthAgg = useQuery({
    queryKey: ["overview-health", org.id],
    queryFn: () => getJson<Health>(`/api/v1/organizations/${org.id}/overview/health`),
    refetchInterval: 15_000,
  });
  const ha = healthAgg.data;
  const platform = user.platformRole !== "none";
  const nodes = useQuery({ queryKey: ["nodes"], queryFn: () => unwrap(api.GET("/api/v1/nodes")), enabled: platform, refetchInterval: 15_000 });
  const d = q.data;
  const h = health.data;
  const nodeItems = nodes.data?.items;
  const nodeOnline = nodeItems?.filter((n) => n.status === "online").length;
  const nodeTotal = nodeItems?.length;
  const workloads = h ? h.services.total + h.minecraft.total + h.databases.total : undefined;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const firstName = user.displayName.trim().split(/\s+/)[0] || "there";

  const steps = [
    { done: (d?.projects.total ?? 0) > 0, label: "Create your first project", href: "/projects?new=1", available: can("project.create"), icon: FolderKanban },
    { done: (d?.members ?? 0) > 1 || (d?.pendingInvitations ?? 0) > 0, label: "Invite a teammate", href: "/settings/members", available: can("org.members.manage"), icon: Users },
    { done: (nodeTotal ?? 0) > 0, label: "Register a hosting node", href: "/nodes", available: platform, icon: Server },
    { done: (workloads ?? 0) > 0, label: "Deploy your first workload", href: "/services/new", available: can("project.update"), icon: Boxes },
  ].filter((step) => step.available);
  const stepCount = steps.filter((s) => s.done).length;
  const setupComplete = stepCount === steps.length;

  const verdict = (() => {
    if (!ha) return { state: "loading" as const, title: healthAgg.isError ? "Health summary unavailable" : "Checking workspace health…", detail: healthAgg.isError ? errorMessage(healthAgg.error) : undefined, href: undefined };
    const top = ha.attention[0];
    const workloadCount = ha.services.total + ha.minecraft.total + ha.databases.total;
    if (!top && workloadCount === 0) {
      return { state: "ok" as const, title: "Nothing running yet", detail: `${ha.nodes.total ? `${ha.nodes.total} node${ha.nodes.total === 1 ? "" : "s"} ready` : "No nodes connected"} · deploy a service, game server or database to get started`, href: undefined };
    }
    if (!top) return { state: "ok" as const, title: "All systems healthy", detail: `${workloadCount - ha.externalServers} workload${workloadCount - ha.externalServers === 1 ? "" : "s"}${ha.nodes.total ? ` on ${ha.nodes.total} node${ha.nodes.total === 1 ? "" : "s"}` : ""}${ha.externalServers ? ` · ${ha.externalServers} at a hosting provider` : ""} · nothing needs attention`, href: undefined };
    const more = ha.attention.length - 1;
    return { state: top.severity, title: top.title, detail: <>{top.reason}{more > 0 && <span className="ml-1.5 font-medium text-fg">+{more} more issue{more === 1 ? "" : "s"}</span>}</>, href: top.href };
  })();
  const vm = verdict.state === "ok" || verdict.state === "loading"
    ? { Icon: verdict.state === "ok" ? CheckCircle2 : Loader2, text: verdict.state === "ok" ? "text-ok" : "text-subtle", ring: verdict.state === "ok" ? "ring-ok/30" : "ring-hero-line" }
    : { Icon: SEVERITY_META[verdict.state].Icon, text: SEVERITY_META[verdict.state].text, ring: verdict.state === "critical" ? "ring-danger/40" : verdict.state === "warning" ? "ring-warn/40" : "ring-accent/40" };
  const verdictBody = (
    <span className="flex items-start gap-3">
      <span className={`mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-hero-hover ring-1 ${vm.ring} ${vm.text}`}><vm.Icon className={`h-[18px] w-[18px] ${verdict.state === "loading" ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden /></span>
      <span className="min-w-0">
        <span className={`block text-[15px] font-semibold ${verdict.state === "loading" ? "text-muted" : ""}`}>{verdict.title}</span>
        {verdict.detail && <span className="mt-0.5 block text-xs text-muted">{verdict.detail}</span>}
      </span>
      {verdict.href && <ArrowRight className="ml-1 mt-2 h-4 w-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5" aria-hidden />}
    </span>
  );

  return (
    <div className="space-y-6">
      <section className="theme-hero relative overflow-hidden rounded-xl bg-hero-bg shadow-2" aria-label="Workspace overview">
        {/* Orbit arcs from the Arcten presentation artwork: the one decorative motif, kept faint. */}
        <svg aria-hidden className="pointer-events-none absolute -right-24 -top-40 h-[420px] w-[420px] text-cyan/[.10]" viewBox="0 0 420 420" fill="none">
          <circle cx="210" cy="210" r="208" stroke="currentColor" />
          <circle cx="210" cy="210" r="150" stroke="currentColor" />
        </svg>
        <div className="relative flex flex-col gap-5 px-5 pb-5 pt-6 sm:px-7 sm:pt-7 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <p className="text-2xs font-semibold uppercase tracking-[.16em] text-cyan">{org.name}</p>
            <h1 className="mt-2 text-2xl font-bold sm:text-[30px] sm:leading-9">{greeting}, {firstName}</h1>
            <div className="mt-4" role="status" aria-live="polite">
              {verdict.href
                ? <Link href={verdict.href} className="group -m-2 inline-block rounded-lg p-2 transition-colors hover:bg-hero-hover">{verdictBody}</Link>
                : verdictBody}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {can("project.update") && <Link href="/services/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New service</Button></Link>}
            {can("project.create") && <Link href="/projects?new=1"><Button variant="secondary" className="!bg-transparent" icon={<FolderKanban className="h-4 w-4" />}>New project</Button></Link>}
          </div>
        </div>
        <div aria-label="Workload health" role="group" className="relative grid grid-cols-2 border-t border-hero-line xl:grid-cols-4 [&>*]:border-hero-line [&>*:nth-child(odd)]:border-r xl:[&>*]:border-r xl:[&>*:last-child]:border-r-0 [&>*:nth-child(-n+2)]:border-b xl:[&>*:nth-child(-n+2)]:border-b-0">
          <HeroStat label="Services" value={ha?.services.total} icon={<Boxes className="h-4 w-4" />} href="/services"
            detail={ha ? <SubCounts total={ha.services.total} parts={[{ n: ha.services.failed, label: "failed", tone: "danger" }, { n: ha.services.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
          <HeroStat label="Game servers" value={ha?.minecraft.total} icon={<Pickaxe className="h-4 w-4" />} href="/minecraft"
            detail={ha ? <SubCounts total={ha.minecraft.total} parts={[{ n: ha.minecraft.failed, label: "down", tone: "danger" }, { n: ha.minecraft.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
          <HeroStat label="Databases" value={ha?.databases.total} icon={<Database className="h-4 w-4" />} href="/databases"
            detail={ha ? <SubCounts total={ha.databases.total} parts={[{ n: ha.databases.failed, label: "failed", tone: "danger" }, { n: ha.databases.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
          <HeroStat label="Hosting nodes" value={platform ? (nodeOnline == null ? undefined : <>{nodeOnline}<span className="ml-1 text-base font-medium text-subtle">/ {nodeTotal}</span></>) : ha?.nodes.total}
            icon={<Server className="h-4 w-4" />} href={platform ? "/nodes" : "/monitoring"}
            detail={ha ? <SubCounts total={ha.nodes.total} none="No nodes yet" parts={[{ n: ha.nodes.offline, label: "offline", tone: "danger" }, { n: ha.nodes.degraded, label: "low disk", tone: "warn" }]} /> : undefined} />
        </div>
      </section>

      {q.isError && <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />}
      {health.isError && <ErrorBanner message={errorMessage(health.error)} onRetry={() => health.refetch()} />}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,1fr)]">
        <div className="min-w-0 space-y-5">
          <Panel id="needs-attention" title="Needs attention" subtitle="Most important first" href="/monitoring" hrefLabel="Monitoring">
            {!ha ? <div className="space-y-2 p-4">{[0, 1].map((i) => <Skeleton key={i} className="h-10" />)}</div>
              : ha.attention.length === 0 ? (
                <div className="flex items-center gap-3 px-5 py-5 text-sm text-muted"><ShieldCheck className="h-5 w-5 text-ok" aria-hidden />Nothing needs attention right now.{ha.alerts.active > 0 && <Link href="/monitoring" className="ml-auto text-xs font-medium text-accent-text hover:underline">{ha.alerts.active} open alert{ha.alerts.active === 1 ? "" : "s"}</Link>}</div>
              ) : (
                <ul className="divide-y divide-line">
                  {ha.attention.map((a) => {
                    const m = SEVERITY_META[a.severity];
                    return (
                      <li key={a.id}>
                        <Link href={a.href} className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-raised/40 sm:px-5">
                          <span className={`mt-0.5 inline-flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-2xs font-medium ${m.text} ${m.bg} ${m.border}`}><m.Icon className="h-3 w-3" aria-hidden />{m.label}</span>
                          <span className="min-w-0 flex-1"><span className="block text-[13px] font-medium group-hover:text-accent-text">{a.title}</span><span className="mt-0.5 block text-xs text-muted">{a.reason}</span></span>
                          {a.since && <span className="shrink-0 text-2xs text-subtle">{timeAgo(a.since)}</span>}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
          </Panel>

          <Panel id="recent-deployments" title="Recent deployments" subtitle="Latest releases across your services" icon={<Rocket className="h-4 w-4" />} href="/deployments">
            {!ha ? <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9" />)}</div>
              : ha.recentDeployments.length === 0 ? <p className="px-5 py-7 text-sm text-muted">No deployments yet.</p>
              : (
                <ul className="divide-y divide-line">
                  {ha.recentDeployments.map((dep) => (
                    <li key={dep.id}>
                      <Link href={`/services/${dep.serviceId}`} className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-raised/40 sm:px-5">
                        <DeploymentStatusBadge status={dep.status} live={false} column />
                        <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium group-hover:text-accent-text">{dep.serviceName} <span className="font-normal text-subtle">#{dep.number}</span></span>
                          <span className="mt-0.5 block truncate text-xs text-subtle">{TRIGGER_LABEL[dep.trigger] ?? dep.trigger}{dep.commitSha && <> · <span className="font-mono">{shortSha(dep.commitSha)}</span></>}{dep.commitMessage && <> · {dep.commitMessage.split("\n")[0]}</>}</span></span>
                        <span className="shrink-0 text-2xs text-subtle">{timeAgo(dep.createdAt)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
          </Panel>

          <section className="card overflow-hidden" aria-labelledby="recent-projects">
            <div className="flex items-center justify-between border-b border-line px-4 py-3.5 sm:px-5">
              <div><h2 id="recent-projects" className="text-sm font-semibold">Recent projects</h2><p className="mt-0.5 text-xs text-subtle">Your latest workspace activity</p></div>
              <Link href="/projects" className="flex items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-accent-text">All projects <ArrowRight className="h-3.5 w-3.5" /></Link>
            </div>
            {!d ? (
              <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>
            ) : d.recentProjects.length === 0 ? (
              <div className="flex min-h-[204px] flex-col items-center justify-center px-5 py-8 text-center">
                <div className="grid h-11 w-11 place-items-center rounded-lg bg-accent-soft text-accent-soft-fg"><FolderKanban className="h-5 w-5" /></div>
                <h3 className="mt-3 text-sm font-semibold">Start with a project</h3>
                <p className="mt-1 max-w-xs text-xs leading-5 text-muted">Projects keep your services, game servers, and databases together.</p>
                {can("project.create") && <Link href="/projects?new=1" className="mt-4"><Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />}>Create a project</Button></Link>}
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {d.recentProjects.map((p) => (
                  <li key={p.id}>
                    <Link href={`/projects/${p.id}`} className="group flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-raised/40 sm:px-5">
                      <ProjectLogo name={p.name} url={p.logoUrl} />
                      <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium group-hover:text-accent-text">{p.name}</span><span className="mt-0.5 block text-xs text-subtle">Updated {timeAgo(p.updatedAt)}</span></span>
                      <EnvBadge env={p.environment} />
                      <ArrowRight className="ml-1 h-4 w-4 text-subtle opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="min-w-0 space-y-5">
          {/* Hidden once every step is done, so the column leads with live information. */}
          {!setupComplete && (
            <section className="card overflow-hidden" aria-labelledby="getting-started">
              <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
                <div><h2 id="getting-started" className="text-sm font-semibold">Getting started</h2><p className="mt-0.5 text-xs text-subtle">Set up your workspace at your pace</p></div>
                <Badge tone={setupComplete ? "ok" : "accent"}>{setupComplete ? "Ready" : `${stepCount} of ${steps.length}`}</Badge>
              </div>
              {setupComplete ? (
                <div className="flex min-h-[204px] flex-col items-center justify-center px-5 py-8 text-center">
                  <span className="grid h-11 w-11 place-items-center rounded-full border border-ok/25 bg-ok/10 text-ok"><ShieldCheck className="h-5 w-5" /></span>
                  <h3 className="mt-3 text-sm font-semibold">Your workspace is ready</h3>
                  <p className="mt-1 max-w-xs text-xs leading-5 text-muted">Head to monitoring to see how your workloads are doing.</p>
                  <Link href="/monitoring" className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-accent-text hover:underline">View monitoring <ArrowRight className="h-3 w-3" /></Link>
                </div>
              ) : (
                <ol className="space-y-1 p-2.5">
                  {steps.map((s) => {
                    const row = (
                      <div className={`flex items-center gap-3 rounded-lg px-2.5 py-3 transition-colors ${s.available && !s.done ? "hover:bg-raised/60" : ""}`}>
                        {s.done ? <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ok/10 text-ok"><Check className="h-3.5 w-3.5" /></span> : <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full border border-line-strong text-subtle"><s.icon className="h-3 w-3" /></span>}
                        <span className={`min-w-0 flex-1 text-[13px] ${s.done ? "text-muted" : s.available ? "font-medium" : "text-subtle"}`}>{s.label}</span>
                        {s.available && !s.done ? <ArrowRight className="h-3.5 w-3.5 text-subtle" /> : null}
                      </div>
                    );
                    return <li key={s.label}>{s.available && !s.done && s.href ? <Link href={s.href}>{row}</Link> : row}</li>;
                  })}
                </ol>
              )}
            </section>
          )}

          <section className="card overflow-hidden" aria-labelledby="workspace-summary">
            <div className="border-b border-line px-4 py-3.5 sm:px-5"><h2 id="workspace-summary" className="text-sm font-semibold">Workspace</h2><p className="mt-0.5 text-xs text-subtle">Projects and people in {org.name}</p></div>
            <div className="divide-y divide-line">
              <CountRow label="Projects" value={d?.projects.total} icon={<FolderKanban className="h-4 w-4" />} href="/projects"
                detail={d ? <>{d.projects.byEnvironment.production} prod <span className="mx-1 text-line-strong">·</span> {d.projects.byEnvironment.staging} staging <span className="mx-1 text-line-strong">·</span> {d.projects.byEnvironment.development} dev</> : undefined} />
              <CountRow label="Team members" value={d?.members} icon={<Users className="h-4 w-4" />} href="/settings/members"
                detail={d ? d.pendingInvitations ? `${d.pendingInvitations} invitation${d.pendingInvitations === 1 ? "" : "s"} pending` : "People in this organisation" : undefined} />
            </div>
          </section>

          <section className="card overflow-hidden" aria-labelledby="recent-activity">
            <div className="flex items-center justify-between border-b border-line px-4 py-3.5 sm:px-5">
              <div className="flex items-center gap-2.5"><span className="grid h-8 w-8 place-items-center rounded-md bg-accent-soft text-accent-soft-fg"><Activity className="h-4 w-4" /></span><div><h2 id="recent-activity" className="text-sm font-semibold">Recent activity</h2><p className="mt-0.5 text-xs text-subtle">The latest changes across your organisation</p></div></div>
              {can("org.audit.read") && <Link href="/activity" className="flex items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-accent-text">View all <ArrowRight className="h-3.5 w-3.5" /></Link>}
            </div>
            {!d ? (
              <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-7" />)}</div>
            ) : !can("org.audit.read") ? (
              <p className="px-5 py-7 text-sm text-muted">Your role doesn&apos;t include access to the activity log.</p>
            ) : d.recentActivity.length === 0 ? (
              <div className="px-5 py-8 text-center"><p className="text-sm font-medium">Nothing here yet</p><p className="mt-1 text-xs text-muted">Activity will appear as your team works in Arcten.</p></div>
            ) : <ActivityList items={d.recentActivity} />}
          </section>

          {ha && <Panel id="uptime-overview" title="Uptime" icon={<Globe className="h-4 w-4" />} href="/status" hrefLabel="Status page">
            <div className="px-4 py-4 sm:px-5">
              {ha.uptime.overallStatus === "none" ? (
                <p className="text-sm text-muted">No uptime monitors configured yet.</p>
              ) : (
                <div className="flex items-center gap-4">
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${ha.uptime.overallStatus === "operational" ? "bg-ok/10 text-ok" : ha.uptime.overallStatus === "degraded" ? "bg-warn/10 text-warn" : ha.uptime.overallStatus === "pending" ? "bg-muted/10 text-muted" : "bg-danger/10 text-danger"}`}>
                    {ha.uptime.overallStatus === "operational" ? "All operational" : ha.uptime.overallStatus === "degraded" ? "Degraded" : ha.uptime.overallStatus === "pending" ? "Not checked yet" : "Outage"}
                  </span>
                  <span className="text-xs text-subtle">{ha.uptime.monitorsUp} of {ha.uptime.monitorsTotal} monitors up{ha.uptime.monitorsPending > 0 && ha.uptime.overallStatus !== "pending" ? `, ${ha.uptime.monitorsPending} not checked yet` : ""}</span>
                </div>
              )}
            </div>
          </Panel>}

          {ha && <Panel id="resource-summary" title="Resources" icon={<Cpu className="h-4 w-4" />} href="/resources" hrefLabel="Dashboard">
            <div className="grid grid-cols-3 divide-x divide-line">
              <div className="px-4 py-3.5 text-center">
                <Cpu className="mx-auto h-4 w-4 text-subtle" />
                <div className="mt-1.5 text-lg font-bold tabular-nums">{ha.resources.totalCpuPercent != null ? `${ha.resources.totalCpuPercent.toFixed(1)}%` : "--"}</div>
                <div className="text-2xs text-subtle">Avg CPU</div>
              </div>
              <div className="px-4 py-3.5 text-center">
                <MemoryStick className="mx-auto h-4 w-4 text-subtle" />
                <div className="mt-1.5 text-lg font-bold tabular-nums">{ha.resources.totalMemoryUsedBytes != null ? fmtB(ha.resources.totalMemoryUsedBytes) : "--"}</div>
                <div className="text-2xs text-subtle">Memory</div>
              </div>
              <div className="px-4 py-3.5 text-center">
                <HardDrive className="mx-auto h-4 w-4 text-subtle" />
                <div className="mt-1.5 text-lg font-bold tabular-nums">{ha.resources.totalStorageBytes != null ? fmtB(ha.resources.totalStorageBytes) : "--"}</div>
                <div className="text-2xs text-subtle">Storage</div>
              </div>
            </div>
          </Panel>}

          {ha && <Panel id="deploy-stats" title="Deployment success" subtitle="Last 30 days" icon={<Rocket className="h-4 w-4" />} href="/deployments">
            <div className="px-4 py-4 sm:px-5">
              {ha.deploymentStats.last30d === 0 ? (
                <p className="text-sm text-muted">No deployments in the last 30 days.</p>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center gap-3">
                    <span className="text-2xl font-bold tabular-nums">{ha.deploymentStats.successRate}%</span>
                    <span className="text-xs text-subtle">{ha.deploymentStats.succeeded} succeeded, {ha.deploymentStats.failed} failed of {ha.deploymentStats.last30d}</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-raised">
                    <div className="h-full rounded-full bg-ok transition-all" style={{ width: `${ha.deploymentStats.successRate ?? 0}%` }} />
                  </div>
                </div>
              )}
            </div>
          </Panel>}
        </div>
      </div>
    </div>
  );
}
