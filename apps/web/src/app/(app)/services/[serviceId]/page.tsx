"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, RotateCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useConfirmedAction } from "@/components/confirm-action";
import { fmtBytes, fmtCpu, TimeChart } from "@/components/charts";
import { LiveUsage } from "@/components/live-usage";
import { DeploymentStatusBadge, shortDigest, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { Button, ErrorBanner, Skeleton, timeAgo } from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { useResourceAccess } from "@/lib/resource-access";
import { useOrg } from "@/lib/org";
import { useService } from "@/lib/service-context";

export default function ServiceOverview() {
  const { service: s, refresh } = useService();
  const { org } = useOrg();
  const router = useRouter();
  const access = useResourceAccess("service", s.id);
  const [redeployError, setRedeployError] = useState<string | null>(null);
  // Re-runs the live revision with today's environment (no rebuild) — seconds, not a full build.
  const redeploy = useConfirmedAction(
    (o) => unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId: s.id } }, body: { revisionId: s.currentRevision!.id, ...(o.confirmed ? { confirmed: true } : {}) } })),
    { actionLabel: "Redeploy", onError: setRedeployError, onSuccess: (d) => { refresh(); router.push(`/services/${s.id}/deployments/${d.id}`); } },
  );
  const deps = useQuery({
    queryKey: ["deployments", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", { params: { path: { orgId: org.id, serviceId: s.id }, query: { limit: 5 } } })),
    refetchInterval: s.status === "deploying" ? 2000 : 10_000,
  });
  const usage = useQuery({
    queryKey: ["service-metrics", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/metrics", { params: { path: { orgId: org.id, serviceId: s.id }, query: { minutes: 60 } } })),
    enabled: s.kind !== "scheduled_job",
    refetchInterval: 15_000,
  });
  const r = s.currentRevision;
  const healthPoints = usage.data?.points.filter((point) => point.healthCheckOk !== null) ?? [];
  const latestHealth = healthPoints.at(-1);

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {s.status === "running" && <LiveUsage orgId={org.id} serviceId={s.id} memoryLimitBytes={s.memoryBytes} />}
        {s.envPendingRedeploy && (() => {
          const d = s.lastDeployment;
          const active = !!d && ["queued", "building", "deploying"].includes(d.status);
          const failed = !!d && !active && d.status === "failed" && !!r && Date.parse(d.createdAt) > Date.parse(r.createdAt);
          const what = s.envPendingReasons.includes("env") && s.envPendingReasons.includes("database_binding")
            ? "Environment variables and a bound database's connection details changed"
            : s.envPendingReasons.includes("database_binding") ? "A bound database's connection details changed" : "Environment variables changed";
          return (
            <div className="flex items-start gap-2.5 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
              <span>
                {what} since the running revision{r ? ` (r${r.number})` : ""} started.{" "}
                {active ? <>Deployment #{d!.number} is in progress{d!.stage ? ` (${d!.stage})` : ""} and applies them once it&apos;s live.</>
                  : failed ? <>The last deployment, #{d!.number}, failed{d!.previousKept ? " and the previous revision kept running" : ""}, so they aren&apos;t applied yet{d!.error ? <>: <span className="text-muted">{d!.error}</span></> : "."} </>
                  : "Restart keeps the old values. Redeploy re-runs this revision with the new ones, no rebuild. "}
                {failed && <Link href={`/services/${s.id}/deployments`} className="text-accent-text hover:underline">View deployments</Link>}
              </span>
              {!active && r && access.has("service.deploy") && (
                <Button size="sm" variant="primary" className="ml-auto shrink-0" icon={<RotateCw className="h-3.5 w-3.5" />} loading={redeploy.busy} onClick={() => { setRedeployError(null); void redeploy.execute(); }}>Redeploy now</Button>
              )}
            </div>
          );
        })()}
        {redeploy.dialog}
        {redeployError && <ErrorBanner message={redeployError} />}
        <section className="card p-4">
          <h2 className="text-[13px] font-semibold">Running revision</h2>
          {r ? (
            <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-4">
              <div><dt className="text-xs text-muted">Revision</dt><dd className="mt-0.5 font-mono">r{r.number}</dd></div>
              <div><dt className="text-xs text-muted">Commit</dt><dd className="mt-0.5 font-mono">{shortSha(r.commitSha)}</dd></div>
              <div><dt className="text-xs text-muted">Image</dt><dd className="mt-0.5 font-mono text-xs" title={r.imageDigest}>{shortDigest(r.imageDigest)}</dd></div>
              <div><dt className="text-xs text-muted">Since</dt><dd className="mt-0.5">{timeAgo(r.createdAt)}</dd></div>
              <div className="col-span-2 sm:col-span-4"><dt className="text-xs text-muted">Message</dt><dd className="mt-0.5 truncate">{r.commitMessage ?? "—"}</dd></div>
            </dl>
          ) : <p className="mt-2 text-sm text-muted">Nothing is running yet. The first deployment is in progress or failed. See Deployments.</p>}
        </section>

        {s.kind !== "scheduled_job" && <section className="space-y-3" aria-label="Resource usage">
          <div>
            <h2 className="text-[13px] font-semibold">Resource usage</h2>
            <p className="mt-1 text-xs text-muted">Live usage against this service’s configured CPU and memory limits.</p>
          </div>
          {(s.kind === "web_application" || s.kind === "static_site") && (
            <div className="card flex items-center justify-between px-4 py-3 text-[13px]">
              <div><div className="font-medium">HTTP health</div><div className="mt-0.5 text-xs text-muted">Private probe of {s.healthPath}</div></div>
              {latestHealth ? <div className={`font-medium ${latestHealth.healthCheckOk ? "text-ok" : "text-danger"}`}>{latestHealth.healthCheckOk ? "Healthy" : "Unhealthy"}<span className="ml-2 text-xs font-normal text-muted">{timeAgo(latestHealth.at)}</span></div> : <span className="text-xs text-muted">Waiting for the agent’s first check</span>}
            </div>
          )}
          {usage.data?.points.length ? <div className="grid gap-3 sm:grid-cols-2">
            <TimeChart title="CPU limit used" points={usage.data.points.map((point) => ({
              t: point.at, v: s.cpuMillis > 0 ? point.cpuPercent / (s.cpuMillis / 10) * 100 : null,
            }))} format={(value) => `${value.toFixed(0)}%`} max={100} />
            <TimeChart title="Memory limit used" points={usage.data.points.map((point) => ({
              t: point.at, v: s.memoryBytes > 0 ? point.memoryUsedBytes / s.memoryBytes * 100 : null,
            }))} format={(value) => `${value.toFixed(0)}%`} max={100} />
            {usage.data.points.some((point) => point.networkRxBytesPerSecond != null) && <TimeChart title="Container receive rate" points={usage.data.points.map((point) => ({
              t: point.at, v: point.networkRxBytesPerSecond == null ? null : point.networkRxBytesPerSecond * 8 / 1_000_000,
            }))} format={(value) => `${value.toFixed(2)} Mbps`} />}
            {usage.data.points.some((point) => point.networkTxBytesPerSecond != null) && <TimeChart title="Container transmit rate" points={usage.data.points.map((point) => ({
              t: point.at, v: point.networkTxBytesPerSecond == null ? null : point.networkTxBytesPerSecond * 8 / 1_000_000,
            }))} format={(value) => `${value.toFixed(2)} Mbps`} />}
          </div> : <div className="card px-4 py-8 text-center text-[13px] text-muted">
            {s.status === "running" ? "Collecting resource samples. Live measurements appear here as the agent reports them." : "No resource samples in this window."}
          </div>}
        </section>}

        <section className="card">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-[13px] font-semibold">Recent deployments</h2>
            <Link href={`/services/${s.id}/deployments`} className="flex items-center gap-1 text-xs text-muted hover:text-fg">All <ArrowRight className="h-3 w-3" /></Link>
          </div>
          {!deps.data ? <div className="p-4"><Skeleton className="h-16" /></div> : (
            <ul className="divide-y divide-line">
              {deps.data.items.map((d) => (
                <li key={d.id}>
                  <Link href={`/services/${s.id}/deployments/${d.id}`} className="flex items-center gap-3 px-4 py-3 text-[13px] hover:bg-raised/40">
                    <span className="w-8 font-mono text-xs text-subtle">#{d.number}</span>
                    <DeploymentStatusBadge status={d.status} live={d.revision?.id === r?.id} column />
                    <span className="min-w-0 flex-1 truncate">{d.commitMessage ?? TRIGGER_LABEL[d.trigger]}</span>
                    <span className="hidden font-mono text-xs text-subtle sm:inline">{shortSha(d.commitSha)}</span>
                    <span className="w-20 text-right text-xs text-subtle">{timeAgo(d.createdAt)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <aside className="space-y-6">
        <section aria-labelledby="cfg">
          <h2 id="cfg" className="mb-2 text-[13px] font-semibold">Configuration</h2>
          <dl className="card divide-y divide-line text-[13px]">
            {[
              ["Port", String(s.port)],
              ["Health check", `GET ${s.healthPath}`],
              ["CPU", fmtCpu(s.cpuMillis)],
              ["Memory", fmtBytes(s.memoryBytes)],
              ["Disk reservation", fmtBytes(s.diskBytes)],
              ["Dockerfile", s.source.dockerfilePath],
              ["Auto-deploy", s.source.type === "github" ? (s.source.autoDeploy ? "On push" : "Off") : "GitHub sources only"],
              ["Node", s.node ? `${s.node.name}${s.node.connected ? "" : " (offline)"}` : "—"],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4 px-4 py-2"><dt className="text-muted">{k}</dt><dd className="text-right font-mono text-xs">{v}</dd></div>
            ))}
          </dl>
        </section>
        <section aria-labelledby="dom">
          <h2 id="dom" className="mb-2 text-[13px] font-semibold">Domains</h2>
          <div className="card divide-y divide-line text-[13px]">
            {s.domains.length === 0 ? <p className="px-4 py-3 text-muted">Internal only. <Link href={`/services/${s.id}/domains`} className="text-accent-text hover:underline">Add a domain</Link></p>
              : s.domains.map((d) => <div key={d} className="px-4 py-2 font-mono text-xs">{d}</div>)}
          </div>
        </section>
      </aside>
    </div>
  );
}
