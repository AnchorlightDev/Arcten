"use client";

import { useQuery } from "@tanstack/react-query";
import { Activity, ArrowRight, Boxes, Check, Database, FolderKanban, Pickaxe, Plus, Rocket, Server, ShieldCheck, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ActivityList } from "@/components/activity";
import { HealthBand, SEVERITY_META, type Severity } from "@/components/health-band";
import { DeploymentStatusBadge, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { Badge, Button, EnvBadge, ErrorBanner, initials, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

function Stat({ label, value, icon, href, detail, tone = "blue" }: { label: string; value?: ReactNode; icon: ReactNode; href?: string; detail?: ReactNode; tone?: "blue" | "green" | "amber" | "violet" }) {
  const color = { blue: "bg-accent/10 text-accent-text", green: "bg-ok/10 text-ok", amber: "bg-warn/10 text-warn", violet: "bg-indigo-400/10 text-indigo-300" }[tone];
  const body = (
    <div className="group relative h-full overflow-hidden rounded-xl border border-line bg-surface p-4 transition-all duration-150 hover:border-line-strong hover:bg-raised/50 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="text-[13px] font-medium text-muted">{label}</div>
        <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ${color}`}>{icon}</span>
      </div>
      <div className="mt-5 text-[30px] font-semibold leading-none tracking-tight tabular-nums">{value ?? <Skeleton className="h-8 w-12" />}</div>
      <div className="mt-2 min-h-4 text-xs text-subtle">{detail ?? <Skeleton className="h-3 w-28" />}</div>
      {href && <ArrowRight className="absolute bottom-5 right-4 h-4 w-4 text-subtle opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" aria-hidden />}
    </div>
  );
  return href ? <Link href={href} className="rounded-xl focus-visible:outline-offset-4">{body}</Link> : body;
}

type Tally = { total: number; failed: number; degraded: number };
type Health = {
  services: Tally; minecraft: Tally; databases: Tally;
  nodes: { total: number; offline: number; degraded: number };
  alerts: { active: number; critical: number };
  attention: { id: string; severity: Severity; kind: string; title: string; reason: string; href: string; since: string | null }[];
  recentDeployments: { id: string; serviceId: string; serviceName: string; number: number; status: string; trigger: string; commitSha: string | null; commitMessage: string | null; error: string | null; createdAt: string; finishedAt: string | null }[];
};

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "include", headers: { accept: "application/json" } });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(body?.message ?? body?.error ?? `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

function SubCounts({ parts }: { parts: { n: number; label: string; tone: "danger" | "warn" }[] }) {
  const shown = parts.filter((p) => p.n > 0);
  if (!shown.length) return <span className="inline-flex items-center gap-1 text-ok"><Check className="h-3 w-3" aria-hidden />All healthy</span>;
  return <>{shown.map((p, i) => <span key={p.label} className={p.tone === "danger" ? "text-danger" : "text-warn"}>{i > 0 && <span className="mx-1 text-line-strong">·</span>}{p.n} {p.label}</span>)}</>;
}

function Panel({ id, title, subtitle, icon, href, hrefLabel = "View all", children }: { id: string; title: string; subtitle?: string; icon?: ReactNode; href?: string; hrefLabel?: string; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface" aria-labelledby={id}>
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2.5">{icon && <span className="grid h-8 w-8 place-items-center rounded-lg bg-raised text-muted">{icon}</span>}<div><h2 id={id} className="text-sm font-semibold">{title}</h2>{subtitle && <p className="mt-0.5 text-xs text-subtle">{subtitle}</p>}</div></div>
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

  return (
    <div className="space-y-6 sm:space-y-7">
      <section className="theme-hero relative overflow-hidden rounded-xl border border-hero-line bg-hero-bg bg-[radial-gradient(ellipse_at_85%_0%,rgb(var(--accent)/.22),transparent_42%)] shadow-2 px-5 py-6 sm:px-7 sm:py-7">
        <div aria-hidden className="absolute -right-12 -top-28 h-64 w-64 rounded-full border border-accent/10" />
        <div aria-hidden className="absolute -right-1 -top-16 h-44 w-44 rounded-full border border-accent/10" />
        <div className="relative flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-2xs font-semibold uppercase tracking-[.16em] text-accent-text">Workspace overview <span className="mx-1.5 text-line-strong">/</span> {org.name}</p>
            <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-[30px]">{greeting}, {firstName}</h1>
            <p className="mt-2 text-sm text-muted">A clear view of your projects, workloads, and infrastructure.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {can("project.update") && <Link href="/services/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New service</Button></Link>}
            {can("project.create") && <Link href="/projects?new=1"><Button variant="secondary" icon={<FolderKanban className="h-4 w-4" />}>New project</Button></Link>}
          </div>
        </div>
      </section>

      {q.isError && <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />}
      {health.isError && <ErrorBanner message={errorMessage(health.error)} onRetry={() => health.refetch()} />}

      {(() => {
        if (!ha) return <HealthBand state="loading" title={healthAgg.isError ? "Health summary unavailable" : "Checking workspace health…"} detail={healthAgg.isError ? errorMessage(healthAgg.error) : undefined} />;
        const top = ha.attention[0];
        if (!top) return <HealthBand state="ok" title="All systems healthy" detail={`${(ha.services.total + ha.minecraft.total + ha.databases.total)} workloads${ha.nodes.total ? ` on ${ha.nodes.total} node${ha.nodes.total === 1 ? "" : "s"}` : ""} · nothing needs attention`} />;
        const more = ha.attention.length - 1;
        return <HealthBand state={top.severity} title={top.title} href={top.href} detail={<>{top.reason}{more > 0 && <span className="ml-1.5 font-medium text-fg">+{more} more issue{more === 1 ? "" : "s"}</span>}</>}
          action={<ArrowRight className="h-4 w-4 shrink-0 text-subtle" aria-hidden />} />;
      })()}

      <section aria-label="Workload health" className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <Stat label="Services" value={ha?.services.total} icon={<Boxes className="h-[18px] w-[18px]" />} href="/services" tone={ha?.services.failed ? "amber" : "green"}
          detail={ha ? <SubCounts parts={[{ n: ha.services.failed, label: "failed", tone: "danger" }, { n: ha.services.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
        <Stat label="Game servers" value={ha?.minecraft.total} icon={<Pickaxe className="h-[18px] w-[18px]" />} href="/minecraft" tone={ha?.minecraft.failed ? "amber" : "green"}
          detail={ha ? <SubCounts parts={[{ n: ha.minecraft.failed, label: "down", tone: "danger" }, { n: ha.minecraft.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
        <Stat label="Databases" value={ha?.databases.total} icon={<Database className="h-[18px] w-[18px]" />} href="/databases" tone={ha?.databases.failed ? "amber" : "green"}
          detail={ha ? <SubCounts parts={[{ n: ha.databases.failed, label: "failed", tone: "danger" }, { n: ha.databases.degraded, label: "degraded", tone: "warn" }]} /> : undefined} />
        <Stat label="Hosting nodes" value={platform ? (nodeOnline == null ? undefined : <>{nodeOnline}<span className="ml-1.5 text-base font-medium text-muted">/ {nodeTotal}</span></>) : ha?.nodes.total}
          icon={<Server className="h-[18px] w-[18px]" />} href={platform ? "/nodes" : "/monitoring"} tone={ha?.nodes.offline ? "amber" : "green"}
          detail={ha ? <SubCounts parts={[{ n: ha.nodes.offline, label: "offline", tone: "danger" }, { n: ha.nodes.degraded, label: "low disk", tone: "warn" }]} /> : undefined} />
      </section>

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

      <section aria-label="Workspace summary" className="grid grid-cols-2 gap-3 sm:gap-4">
        <Stat label="Projects" value={d?.projects.total} icon={<FolderKanban className="h-[18px] w-[18px]" />} href="/projects"
          detail={d ? <>{d.projects.byEnvironment.production} prod <span className="mx-1 text-line-strong">·</span> {d.projects.byEnvironment.staging} staging <span className="mx-1 text-line-strong">·</span> {d.projects.byEnvironment.development} dev</> : undefined} />
        <Stat label="Team members" value={d?.members} icon={<Users className="h-[18px] w-[18px]" />} href="/settings/members" tone="violet"
          detail={d ? d.pendingInvitations ? `${d.pendingInvitations} invitation${d.pendingInvitations === 1 ? "" : "s"} pending` : "People in this organisation" : undefined} />
      </section>

      <Panel id="recent-deployments" title="Recent deployments" subtitle="Latest releases across your services" icon={<Rocket className="h-4 w-4" />} href="/deployments">
        {!ha ? <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9" />)}</div>
          : ha.recentDeployments.length === 0 ? <p className="px-5 py-7 text-sm text-muted">No deployments yet.</p>
          : (
            <ul className="divide-y divide-line">
              {ha.recentDeployments.map((dep) => (
                <li key={dep.id}>
                  <Link href={`/services/${dep.serviceId}`} className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-raised/40 sm:px-5">
                    <DeploymentStatusBadge status={dep.status} live={false} />
                    <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium group-hover:text-accent-text">{dep.serviceName} <span className="font-normal text-subtle">#{dep.number}</span></span>
                      <span className="mt-0.5 block truncate text-xs text-subtle">{TRIGGER_LABEL[dep.trigger] ?? dep.trigger}{dep.commitSha && <> · <span className="font-mono">{shortSha(dep.commitSha)}</span></>}{dep.commitMessage && <> · {dep.commitMessage.split("\n")[0]}</>}</span></span>
                    <span className="shrink-0 text-2xs text-subtle">{timeAgo(dep.createdAt)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
      </Panel>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(320px,1fr)]">
        <section className="overflow-hidden rounded-xl border border-line bg-surface" aria-labelledby="recent-projects">
          <div className="flex items-center justify-between border-b border-line px-4 py-3.5 sm:px-5">
            <div><h2 id="recent-projects" className="text-sm font-semibold">Recent projects</h2><p className="mt-0.5 text-xs text-subtle">Your latest workspace activity</p></div>
            <Link href="/projects" className="flex items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-accent-text">All projects <ArrowRight className="h-3.5 w-3.5" /></Link>
          </div>
          {!d ? (
            <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : d.recentProjects.length === 0 ? (
            <div className="flex min-h-[204px] flex-col items-center justify-center px-5 py-8 text-center">
              <div className="grid h-11 w-11 place-items-center rounded-xl border border-line-strong bg-raised text-muted"><FolderKanban className="h-5 w-5" /></div>
              <h3 className="mt-3 text-sm font-semibold">Start with a project</h3>
              <p className="mt-1 max-w-xs text-xs leading-5 text-muted">Projects keep your services, game servers, and databases together.</p>
              {can("project.create") && <Link href="/projects?new=1" className="mt-4"><Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />}>Create a project</Button></Link>}
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {d.recentProjects.map((p) => (
                <li key={p.id}>
                  <Link href={`/projects/${p.id}`} className="group flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-raised/40 sm:px-5">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-line-strong bg-raised text-xs font-semibold text-muted">{initials(p.name)}</span>
                    <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium group-hover:text-accent-text">{p.name}</span><span className="mt-0.5 block text-xs text-subtle">Updated {timeAgo(p.updatedAt)}</span></span>
                    <EnvBadge env={p.environment} />
                    <ArrowRight className="ml-1 h-4 w-4 text-subtle opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="overflow-hidden rounded-xl border border-line bg-surface" aria-labelledby="getting-started">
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
      </div>

      <section className="overflow-hidden rounded-xl border border-line bg-surface" aria-labelledby="recent-activity">
        <div className="flex items-center justify-between border-b border-line px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5"><span className="grid h-8 w-8 place-items-center rounded-lg bg-raised text-muted"><Activity className="h-4 w-4" /></span><div><h2 id="recent-activity" className="text-sm font-semibold">Recent activity</h2><p className="mt-0.5 text-xs text-subtle">The latest changes across your organisation</p></div></div>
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
    </div>
  );
}
