"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History, RotateCcw, RotateCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { DeploymentStatusBadge, shortDigest, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { Badge, Button, EmptyState, ErrorBanner, Modal, Skeleton, timeAgo, fmtDuration } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useConfirmedAction } from "@/components/confirm-action";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function DeploymentsTab() {
  const { service: s, refresh } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const router = useRouter();
  const qc = useQueryClient();
  const [rollback, setRollback] = useState<{ id: string; number: number; commit: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deps = useQuery({
    queryKey: ["deployments", s.id, "all"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId: s.id }, query: { limit: 50 } } })),
    refetchInterval: (q) => (q.state.data?.items.some((d) => ["queued", "building", "deploying"].includes(d.status)) ? 1500 : 8000),
  });
  const revs = useQuery({
    queryKey: ["revisions", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/revisions", { params: { path: { orgId: org.id, serviceId: s.id } } })),
  });

  const revTarget = useRef<string | null>(null);
  const revFlow = useConfirmedAction(
    (o) => unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { revisionId: revTarget.current!, ...(o.confirmed ? { confirmed: true } : {}) } })),
    { actionLabel: "Roll back", onError: setError, onSuccess: (d) => { setRollback(null); refresh(); qc.invalidateQueries({ queryKey: ["deployments", s.id] }); router.push(`/services/${s.id}/deployments/${d.id}`); } },
  );
  async function deployRevision(revisionId: string) {
    setBusy(true); setError(null); revTarget.current = revisionId;
    try { await revFlow.execute(); } finally { setBusy(false); }
  }


  return (
    <div className="grid gap-6 lg:grid-cols-3">
      {revFlow.dialog}
      <section className="min-w-0 lg:col-span-2" aria-labelledby="deps">
        <h2 id="deps" className="mb-2 text-[13px] font-semibold">Deployments</h2>
        {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
        <div className="card divide-y divide-line">
          {!deps.data ? <div className="p-4"><Skeleton className="h-24" /></div> : deps.data.items.length === 0 ? (
            <EmptyState icon={<History className="h-5 w-5" />} title="No deployments yet" body="Use Deploy latest to build the branch head." />
          ) : deps.data.items.map((d) => (
            <Link key={d.id} href={`/services/${s.id}/deployments/${d.id}`} className="block px-4 py-3 hover:bg-raised/40">
              <div className="flex flex-wrap items-center gap-2.5 text-[13px]">
                <span className="w-8 font-mono text-xs text-subtle">#{d.number}</span>
                <DeploymentStatusBadge status={d.status} live={!!d.revision && d.revision.id === s.currentRevision?.id} column />
                <span className="min-w-0 flex-1 truncate font-medium">{d.commitMessage ?? TRIGGER_LABEL[d.trigger]}</span>
                <span className="text-xs text-subtle">{timeAgo(d.createdAt)}</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-10 text-xs text-subtle">
                <span>{TRIGGER_LABEL[d.trigger]}{d.fromRevisionNumber && d.trigger === "rollback" ? ` to r${d.fromRevisionNumber}` : ""}</span>
                {d.commitSha && <span className="font-mono">{shortSha(d.commitSha)}</span>}
                {d.revision && <span className="font-mono">r{d.revision.number}</span>}
                {d.requestedBy && <span>by {d.requestedBy}</span>}
                {d.durationSeconds != null && <span>{fmtDuration(d.durationSeconds)}</span>}
                {["building", "deploying", "queued"].includes(d.status) && d.stage && <span className="text-accent-text">{d.stage}</span>}
              </div>
              {d.status === "failed" && (
                <div className="mt-1.5 pl-10 text-xs">
                  <span className="break-anywhere text-danger">{d.error}</span>
                  {d.previousKept && <span className="ml-1.5 text-muted">The previous revision kept serving.</span>}
                </div>
              )}
            </Link>
          ))}
        </div>
      </section>

      <aside className="min-w-0" aria-labelledby="revs">
        <h2 id="revs" className="mb-2 text-[13px] font-semibold">Revisions</h2>
        <div className="card divide-y divide-line">
          {!revs.data ? <div className="p-4"><Skeleton className="h-16" /></div> : revs.data.items.length === 0 ? <p className="px-4 py-4 text-sm text-muted">No revisions yet.</p> : revs.data.items.map((r) => (
            <div key={r.id} className="flex items-start gap-3 px-4 py-2.5 text-[13px]">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2"><span className="font-mono">r{r.number}</span>{r.current && <Badge tone="ok">Running</Badge>}</div>
                <div className="truncate text-xs text-subtle">{shortSha(r.commitSha)} · {r.commitMessage ?? "—"}</div>
                <div className="font-mono text-2xs text-subtle" title={r.imageDigest}>{shortDigest(r.imageDigest)}</div>
              </div>
              {access.has("service.deploy") && (
                r.current ? (
                  <Button size="sm" variant="ghost" icon={<RotateCw className="h-3 w-3" />} onClick={() => deployRevision(r.id)} disabled={busy} title="Same image with the current environment and settings">Redeploy</Button>
                ) : (
                  <Button size="sm" variant="ghost" icon={<RotateCcw className="h-3 w-3" />} onClick={() => setRollback({ id: r.id, number: r.number, commit: r.commitMessage })}>Roll back</Button>
                )
              )}
            </div>
          ))}
        </div>
        <p className="mt-2 text-2xs text-subtle">Rollback runs the exact image and environment a revision originally ran with. Redeploy reuses the image with today's settings.</p>
      </aside>

      <Modal open={!!rollback} onOpenChange={(o) => !o && setRollback(null)} title={`Roll back to revision ${rollback?.number}?`}
        description="Starts that revision's exact image and environment, checks its health, then switches traffic. Database schema changes are never reverted automatically."
        footer={<><Button variant="ghost" onClick={() => setRollback(null)}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => rollback && deployRevision(rollback.id)}>Roll back</Button></>}>
        <p className="text-sm text-muted">{rollback?.commit ?? ""}</p>
      </Modal>
    </div>
  );
}
