"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Boxes, CheckCircle2, Circle, FolderKanban, Network, Server, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ActivityList } from "@/components/activity";
import { Badge, EnvBadge, ErrorBanner, initials, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

function Stat({ label, value, icon, href, pending }: { label: string; value?: ReactNode; icon: ReactNode; href?: string; pending?: string }) {
  const body = (
    <div className="card group h-full p-4 transition-colors hover:border-line-strong">
      <div className="flex items-center justify-between text-xs text-muted">
        <span>{label}</span>
        <span className="text-subtle">{icon}</span>
      </div>
      {pending ? (
        <div className="mt-3">
          <div className="text-[13px] text-subtle">Not available yet</div>
          <div className="mt-1 text-2xs text-subtle">{pending}</div>
        </div>
      ) : (
        <div className="mt-2.5 text-2xl font-semibold tabular-nums tracking-tight">{value ?? <Skeleton className="h-7 w-10" />}</div>
      )}
    </div>
  );
  return href && !pending ? <Link href={href}>{body}</Link> : body;
}

export default function OverviewPage() {
  const { org, user, can } = useOrg();
  const q = useQuery({
    queryKey: ["overview", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/overview", { params: { path: { orgId: org.id } } })),
    refetchInterval: 30_000,
  });
  const platform = user.platformRole !== "none";
  const nodes = useQuery({
    queryKey: ["nodes"],
    queryFn: () => unwrap(api.GET("/api/v1/nodes")),
    enabled: platform,
    refetchInterval: 15_000,
  });
  const nodeItems = nodes.data?.items;
  const d = q.data;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  const steps = [
    { done: (d?.projects.total ?? 0) > 0, label: "Create your first project", href: "/projects", available: true },
    { done: (d?.members ?? 0) > 1 || (d?.pendingInvitations ?? 0) > 0, label: "Invite a teammate", href: "/settings/members", available: true },
    { done: (nodeItems?.length ?? 0) > 0, label: "Register a hosting node", href: "/nodes", available: platform, note: platform ? undefined : "Platform admins" },
    { done: false, label: "Deploy a web app or Minecraft server", note: "Milestones 2–3", available: false },
  ];

  return (
    <>
      <PageHeader title={`${greeting}, ${user.displayName.split(" ")[0]}`} description={`Here's what's happening in ${org.name}.`} />
      {q.isError && <div className="mb-6"><ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} /></div>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Projects" value={d?.projects.total} icon={<FolderKanban className="h-4 w-4" />} href="/projects" />
        <Stat label="Members" value={d ? <>{d.members}{d.pendingInvitations > 0 && <span className="ml-2 text-xs font-normal text-muted">+{d.pendingInvitations} invited</span>}</> : undefined} icon={<Users className="h-4 w-4" />} href="/settings/members" />
        {platform ? (
          <Stat
            label="Nodes"
            icon={<Server className="h-4 w-4" />}
            href="/nodes"
            value={nodeItems ? <>{nodeItems.filter((n) => n.status === "online").length}<span className="ml-1 text-sm font-normal text-muted">/ {nodeItems.length} online</span></> : undefined}
          />
        ) : (
          <Stat label="Nodes" icon={<Server className="h-4 w-4" />} pending="Visible to platform administrators" />
        )}
        <Stat label="Services" icon={<Boxes className="h-4 w-4" />} pending="Workloads arrive in Milestones 2–4" />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <section className="card lg:col-span-3" aria-labelledby="recent-projects">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 id="recent-projects" className="text-[13px] font-semibold">Recently updated projects</h2>
            <Link href="/projects" className="flex items-center gap-1 text-xs text-muted hover:text-fg">All projects <ArrowRight className="h-3 w-3" /></Link>
          </div>
          {!d ? (
            <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9" />)}</div>
          ) : d.recentProjects.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-muted">
              No projects yet.{" "}
              {can("project.create") && <Link href="/projects?new=1" className="text-accent hover:underline">Create one</Link>}
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {d.recentProjects.map((p) => (
                <li key={p.id}>
                  <Link href={`/projects/${p.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-raised/40">
                    <span className="grid h-7 w-7 place-items-center rounded border border-line-strong bg-raised text-2xs font-semibold text-muted">{initials(p.name)}</span>
                    <span className="flex-1 truncate text-[13px] font-medium">{p.name}</span>
                    <EnvBadge env={p.environment} />
                    <span className="hidden w-20 text-right text-xs text-subtle sm:block">{timeAgo(p.updatedAt)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card lg:col-span-2" aria-labelledby="getting-started">
          <div className="border-b border-line px-4 py-3">
            <h2 id="getting-started" className="text-[13px] font-semibold">Getting started</h2>
          </div>
          <ol className="space-y-1 p-2">
            {steps.map((s) => {
              const inner = (
                <div className={`flex items-center gap-2.5 rounded px-2 py-2 text-[13px] ${s.available && !s.done ? "hover:bg-raised/50" : ""}`}>
                  {s.done ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <Circle className="h-4 w-4 text-line-strong" />}
                  <span className={s.done ? "text-muted line-through decoration-subtle" : s.available ? "" : "text-subtle"}>{s.label}</span>
                  {s.note && <Badge className="ml-auto">{s.note}</Badge>}
                </div>
              );
              return <li key={s.label}>{s.available && !s.done && s.href ? <Link href={s.href}>{inner}</Link> : inner}</li>;
            })}
          </ol>
        </section>
      </div>

      <section className="card mt-6" aria-labelledby="recent-activity">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 id="recent-activity" className="text-[13px] font-semibold">Recent activity</h2>
          {can("org.audit.read") && <Link href="/activity" className="flex items-center gap-1 text-xs text-muted hover:text-fg">Full audit log <ArrowRight className="h-3 w-3" /></Link>}
        </div>
        {!d ? (
          <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-6" />)}</div>
        ) : !can("org.audit.read") ? (
          <p className="px-4 py-6 text-sm text-muted">Your role doesn't include access to the activity log.</p>
        ) : d.recentActivity.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted">No activity recorded yet.</p>
        ) : (
          <ActivityList items={d.recentActivity} />
        )}
      </section>

      <p className="mt-6 flex items-center gap-2 text-xs text-subtle">
        <Network className="h-3.5 w-3.5" /> Minecraft networks, nodes and deployments appear here as they're delivered in later milestones.
      </p>
    </>
  );
}
