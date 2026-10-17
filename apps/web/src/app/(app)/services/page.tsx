"use client";

import { useQuery } from "@tanstack/react-query";
import { Boxes, ExternalLink, GitBranch, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ServiceStatusBadge, shortSha } from "@/components/service-status";
import { Badge, Button, cx, EmptyState, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function ServicesPage() {
  const { org, can } = useOrg();
  const [q, setQ] = useState("");
  const list = useQuery({
    queryKey: ["services", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path: { orgId: org.id }, query: {} } })),
    refetchInterval: (query) => (query.state.data?.items.some((s) => s.status === "deploying") ? 2000 : 10_000),
  });
  const items = (list.data?.items ?? []).filter((s) => !q || `${s.name} ${s.slug} ${s.projectName}`.toLowerCase().includes(q.toLowerCase()));

  return (
    <>
      <PageHeader
        title="Services"
        description="Everything Arcten runs for you, across projects and nodes."
        actions={can("project.update") && <Link href="/services/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New service</Button></Link>}
      />
      {list.isError && <div className="mb-3"><ErrorBanner message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>}
      {list.data && list.data.items.length > 0 && (
        <div className="relative mb-3 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input className="input pl-8" placeholder="Search services" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search services" />
        </div>
      )}
      <div className="card overflow-x-auto">
        {!list.data ? (
          <div className="space-y-px">{[0, 1, 2].map((i) => <div key={i} className="px-4 py-4"><Skeleton className="h-5" /></div>)}</div>
        ) : list.data.items.length === 0 ? (
          <EmptyState
            icon={<Boxes className="h-5 w-5" />}
            title="No services yet"
            body="Deploy a web app or API from a Git repository. Manage Minecraft servers under Minecraft Servers and logical databases under Databases."
            action={can("project.update") && <Link href="/services/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New service</Button></Link>}
          />
        ) : (
          <table className="w-full min-w-[760px] text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Service</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Revision</th>
                <th className="px-4 py-2.5 font-medium">Node</th>
                <th className="px-4 py-2.5 font-medium">Domain</th>
                <th className="px-4 py-2.5 text-right font-medium">Last deploy</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((s) => (
                <tr key={s.id} className="group relative hover:bg-raised/40">
                  <td className="px-4 py-3">
                    <Link href={`/services/${s.id}`} className="after:absolute after:inset-0">
                      <div className="font-medium group-hover:text-accent-text">{s.name}</div>
                      <div className="flex items-center gap-1.5 text-2xs text-subtle">
                        <span>{s.projectName}</span>
                        <span aria-hidden>·</span>
                        {s.source.type === "github" ? <GitBranch className="h-3 w-3" /> : <GitBranch className="h-3 w-3" />}
                        <span className="truncate font-mono">{s.source.repoFullName ?? s.source.repoUrl?.replace(/^.*\//, "")}#{s.source.branch}</span>
                      </div>
                    </Link>
                  </td>
                  <td className="px-4 py-3"><ServiceStatusBadge status={s.status} /></td>
                  <td className="px-4 py-3">
                    {s.currentRevision ? (
                      <div>
                        <span className="font-mono text-xs">r{s.currentRevision.number}</span>
                        <span className="ml-1.5 font-mono text-2xs text-subtle">{shortSha(s.currentRevision.commitSha)}</span>
                        {s.envPendingRedeploy && <Badge tone="warn" className="ml-1.5">Env changed</Badge>}
                      </div>
                    ) : <span className="text-xs text-subtle">—</span>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">{s.node?.name ?? "—"}</td>
                  <td className="relative z-10 px-4 py-3">
                    {s.domains[0] ? (
                      <a href={`http://${s.domains[0]}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-muted hover:text-accent-text">
                        {s.domains[0]} <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : <span className="text-xs text-subtle">Internal</span>}
                  </td>
                  <td className="px-4 py-3 text-right text-xs text-subtle">
                    {s.lastDeployment ? (
                      <span className={cx(s.lastDeployment.status === "failed" && "text-danger")}>
                        {s.lastDeployment.status === "failed" ? "Failed " : ""}{timeAgo(s.lastDeployment.createdAt)}
                      </span>
                    ) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
