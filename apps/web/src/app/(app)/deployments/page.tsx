"use client";

import { useQuery } from "@tanstack/react-query";
import { Rocket } from "lucide-react";
import Link from "next/link";
import { DeploymentStatusBadge, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { EmptyState, ErrorBanner, PageHeader, Skeleton, timeAgo, fmtDuration } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function DeploymentsPage() {
  const { org } = useOrg();
  const q = useQuery({
    queryKey: ["org-deployments", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/deployments", { params: { path: { orgId: org.id }, query: { limit: 50 } } })),
    refetchInterval: (query) => (query.state.data?.items.some((d) => ["queued", "building", "deploying"].includes(d.status)) ? 2000 : 10_000),
  });
  return (
    <>
      <PageHeader title="Deployments" description="Every build and rollout across your services, newest first." />
      {q.isError && <div className="mb-3"><ErrorBanner message={errorMessage(q.error)} /></div>}
      <div className="card overflow-x-auto">
        {!q.data ? <div className="p-4"><Skeleton className="h-40" /></div> : q.data.items.length === 0 ? (
          <EmptyState icon={<Rocket className="h-5 w-5" />} title="No deployments yet" body="Create a service to see its builds and rollouts here." />
        ) : (
          <table className="w-full min-w-[720px] text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr><th className="px-4 py-2.5 font-medium">Service</th><th className="px-4 py-2.5 font-medium">Status</th><th className="px-4 py-2.5 font-medium">Change</th><th className="px-4 py-2.5 font-medium">Trigger</th><th className="px-4 py-2.5 text-right font-medium">When</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {q.data.items.map((d) => (
                <tr key={d.id} className="group relative hover:bg-raised/40">
                  <td className="px-4 py-2.5">
                    <Link href={`/services/${d.serviceId}/deployments/${d.id}`} className="after:absolute after:inset-0">
                      <div className="font-medium group-hover:text-accent-text">{d.serviceName} <span className="font-mono text-xs text-subtle">#{d.number}</span></div>
                      <div className="text-2xs text-subtle">{d.projectName}</div>
                    </Link>
                  </td>
                  <td className="px-4 py-2.5"><DeploymentStatusBadge status={d.status} live={false} /></td>
                  <td className="max-w-[320px] px-4 py-2.5">
                    <div className="truncate">{d.commitMessage ?? "—"}</div>
                    <div className="font-mono text-2xs text-subtle">{shortSha(d.commitSha)}{d.revision ? ` · r${d.revision.number}` : ""}{d.status === "failed" && d.error ? <span className="break-anywhere font-sans text-danger"> · {d.error}</span> : null}</div>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted">{TRIGGER_LABEL[d.trigger]}{d.requestedBy ? ` · ${d.requestedBy}` : ""}</td>
                  <td className="px-4 py-2.5 text-right text-xs text-subtle">{timeAgo(d.createdAt)}{d.durationSeconds != null ? ` · ${fmtDuration(d.durationSeconds)}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
