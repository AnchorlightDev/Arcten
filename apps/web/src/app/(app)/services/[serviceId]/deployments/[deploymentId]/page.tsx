"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Copy, Download } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { DeployPipeline, derivePipeline, groupBuildLog } from "@/components/deploy-pipeline";
import { DeploymentStatusBadge, shortDigest, shortSha, TRIGGER_LABEL } from "@/components/service-status";
import { Button, cx, ErrorBanner, Modal, Skeleton, fmtDuration } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

type Line = { seq: number; at: string; stream: string; line: string };

function useElapsed(start: string | null | undefined, end: string | null | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!start || end) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [start, end]);
  if (!start) return null;
  const secs = Math.max(0, Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

function LogRow({ l }: { l: Line }) {
  return (
    <div className="flex gap-2 whitespace-pre-wrap break-all sm:gap-3">
      <span className="shrink-0 select-none text-term-muted">{l.at.slice(11, 19)}</span>
      <span className={cx(l.stream === "stderr" && "text-term-error", l.stream === "system" && "text-term-info")}>{l.line}</span>
    </div>
  );
}

export default function DeploymentPage() {
  const { deploymentId } = useParams<{ deploymentId: string }>();
  const { service: s, refresh } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const [build, setBuild] = useState<Line[]>([]);
  const [deploy, setDeploy] = useState<Line[]>([]);
  const [tab, setTab] = useState<"build" | "deploy">("build");
  const [follow, setFollow] = useState(true);
  const [cancelErr, setCancelErr] = useState<string | null>(null);
  const router = useRouter();
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overriding, setOverriding] = useState(false);
  const [overrideErr, setOverrideErr] = useState<string | null>(null);
  const after = useRef({ build: 0, deploy: 0 });
  const box = useRef<HTMLDivElement>(null);

  const q = useQuery({
    queryKey: ["deployment", deploymentId],
    queryFn: async () => {
      const r = await unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/deployments/{deploymentId}", {
        params: { path: { orgId: org.id, serviceId: s.id, deploymentId }, query: { afterBuild: after.current.build, afterDeploy: after.current.deploy } },
      }));
      // Incremental log fetch: append only new lines.
      if (r.logs.build.length) {
        after.current.build = r.logs.build[r.logs.build.length - 1]!.seq;
        setBuild((b) => [...b, ...r.logs.build].slice(-5000));
      }
      if (r.logs.deploy.length) {
        after.current.deploy = r.logs.deploy[r.logs.deploy.length - 1]!.seq;
        setDeploy((b) => [...b, ...r.logs.deploy].slice(-5000));
      }
      return r.deployment;
    },
    refetchInterval: (query) => (query.state.data && ["succeeded", "failed", "cancelled", "superseded"].includes(query.state.data.status) ? false : 1000),
  });
  const d = q.data;
  const elapsed = useElapsed(d?.startedAt ?? d?.createdAt, d && ["succeeded", "failed", "cancelled", "superseded"].includes(d.status) ? (d.finishedAt ?? d.startedAt ?? d.createdAt) : null);
  const [grouped, setGrouped] = useState(false);
  const [copied, setCopied] = useState(false);
  const sections = useMemo(() => groupBuildLog(build), [build]);

  // Switch to the deploy log automatically once the build is done.
  useEffect(() => {
    if (d?.status === "deploying" || (deploy.length && d?.status !== "building")) setTab("deploy");
  }, [d?.status, deploy.length]);
  useEffect(() => {
    if (d && ["succeeded", "failed"].includes(d.status)) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.status]);
  const lines = tab === "build" ? build : deploy;
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length, follow, tab]);

  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  if (!d) return <Skeleton className="h-96" />;

  const rebuild = d.trigger !== "rollback" && d.trigger !== "redeploy";
  const stages = derivePipeline(d, deploy.map((l) => l.line));
  const logText = () => lines.map((l) => `${l.at} ${l.stream} ${l.line}`).join("\n");
  async function copyLog() {
    try { await navigator.clipboard.writeText(logText()); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* denied */ }
  }
  function downloadLog() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([logText()], { type: "text/plain" }));
    a.download = `${s.slug}-deployment-${d!.number}-${tab}.log`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** Re-deploys the image this deployment built, logging the scan findings instead of blocking on them. This deployment only. */
  async function deployAnyway() {
    if (!d?.revision) return;
    setOverriding(true); setOverrideErr(null);
    try {
      const next = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments", {
        params: { path: { orgId: org.id, serviceId: s.id } }, body: { revisionId: d.revision.id, scanOverride: true, confirmed: true },
      }));
      setOverrideOpen(false);
      router.push(`/services/${s.id}/deployments/${next.id}`);
    } catch (err) { setOverrideErr(errorMessage(err)); } finally { setOverriding(false); }
  }

  async function cancel() {
    setCancelErr(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/deployments/{deploymentId}/cancel", { params: { path: { orgId: org.id, serviceId: s.id, deploymentId } } }));
      q.refetch();
    } catch (err) { setCancelErr(errorMessage(err)); }
  }

  return (
    <>
      <Link href={`/services/${s.id}/deployments`} className="mb-3 inline-flex items-center gap-1 text-xs text-muted hover:text-fg"><ChevronLeft className="h-3 w-3" /> All deployments</Link>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold">Deployment #{d.number}</h2>
            <DeploymentStatusBadge status={d.status} live={d.revision?.id === s.currentRevision?.id} />
          </div>
          <p className="mt-1 text-sm text-muted">
            {TRIGGER_LABEL[d.trigger]}{d.fromRevisionNumber && d.trigger === "rollback" ? ` to r${d.fromRevisionNumber}` : ""}
            {d.commitSha && <> · <span className="font-mono text-xs">{shortSha(d.commitSha)}</span> {d.commitMessage}</>}
            {d.requestedBy && <> · by {d.requestedBy}</>}
            {elapsed && <> · <span className="font-mono text-xs tabular-nums" title="Elapsed">{elapsed}</span></>}
          </p>
        </div>
        {access.has("service.deploy") && ["queued", "building"].includes(d.status) && <Button variant="danger" size="sm" onClick={cancel}>Cancel</Button>}
      </div>
      {cancelErr && <div className="mb-3"><ErrorBanner message={cancelErr} /></div>}

      <DeployPipeline stages={stages} trigger={d.trigger} status={d.status} />
      {d.stage && !["succeeded", "failed"].includes(d.status) && <p className="-mt-2 mb-4 text-xs text-muted">{d.stage}</p>}

      {d.status === "failed" && (
        <div className="mb-4 rounded-md border border-danger/30 bg-danger/[.07] px-3 py-2.5 text-[13px]">
          <div className="break-anywhere font-medium text-danger">{d.error}</div>
          <div className="mt-0.5 text-muted">
            {d.previousKept === true ? "Nothing changed for users: the previous revision kept serving." : d.previousKept === false ? "There was no previous revision running." : "The node didn't report back. Check the node before retrying."}
          </div>
          {/^Image scan blocked/i.test(d.error ?? "") && d.revision && access.has("service.settings.edit") && access.has("service.deploy") && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="danger" onClick={() => { setOverrideErr(null); setOverrideOpen(true); }}>Deploy anyway…</Button>
              <span className="text-xs text-muted">Deploys this image once without changing the service&apos;s scan policy.</span>
            </div>
          )}
        </div>
      )}
      {d.scanOverride && (
        <p className="-mt-2 mb-4 text-xs text-warn">Image scan overridden for this deployment: findings are logged but didn&apos;t block it.</p>
      )}
      <Modal open={overrideOpen} onOpenChange={setOverrideOpen} title="Deploy despite the scan findings?"
        description="The image is deployed as it is. Fixable critical issues stay in it until you update the affected packages. This applies to this deployment only, and is recorded in the audit log."
        footer={<><Button variant="ghost" onClick={() => setOverrideOpen(false)}>Cancel</Button><Button variant="danger" loading={overriding} onClick={() => void deployAnyway()}>Deploy anyway</Button></>}>
        {overrideErr ? <ErrorBanner message={overrideErr} /> : <p className="text-[13px] text-muted">Embedded secrets still block the deployment.</p>}
      </Modal>
      {d.status === "succeeded" && d.revision && (
        <div className="mb-4 rounded-md border border-ok/30 bg-ok/[.07] px-3 py-2.5 text-[13px]">
          Revision <span className="font-mono">r{d.revision.number}</span> (<span className="font-mono text-xs">{shortDigest(d.revision.imageDigest)}</span>) went live{d.durationSeconds != null ? ` in ${fmtDuration(d.durationSeconds)}` : ""}.
        </div>
      )}

      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-line bg-bg/40 px-2">
          <div className="no-scrollbar flex min-w-0 overflow-x-auto" role="tablist">
            {(["build", "deploy"] as const).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
                className={cx("-mb-px whitespace-nowrap border-b-2 px-3 py-2.5 text-xs", tab === t ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
                {t === "build" ? <>Build<span className="hidden sm:inline"> output</span> ({build.length})</> : <>Deploy<span className="hidden sm:inline"> output</span> ({deploy.length})</>}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-1 px-1">
            {tab === "build" && sections.length > 1 && (
              <label className="flex items-center gap-1.5 whitespace-nowrap px-2 text-xs text-muted"><input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} /> Group<span className="hidden sm:inline"> by step</span></label>
            )}
            <label className="flex items-center gap-1.5 whitespace-nowrap px-2 text-xs text-muted">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
            </label>
            <Button size="sm" variant="ghost" icon={<Copy className="h-3.5 w-3.5" />} onClick={copyLog} disabled={!lines.length} aria-label={copied ? "Copied" : "Copy log"}><span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span></Button>
            <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" />} onClick={downloadLog} disabled={!lines.length} aria-label="Download log"><span className="hidden sm:inline">Download</span></Button>
          </div>
        </div>
        <div ref={box} className="h-[60vh] overflow-auto theme-term bg-term-bg p-2 font-mono sm:h-[460px] sm:p-3 text-[11.5px] leading-[1.55] text-term-fg" role="log" tabIndex={0} aria-live="off" aria-label={`${tab} log`}>
          {lines.length === 0 ? (
            <div className="text-term-muted">{tab === "build" && !rebuild ? "This deployment reuses an existing image, so there's no build." : "Waiting for output…"}</div>
          ) : tab === "build" && grouped && sections.length > 1 ? sections.map((sec, i) => (
            <details key={i} open={i === sections.length - 1 || sec.lines.some((l) => l.stream === "stderr")} className="mb-1">
              <summary className="cursor-pointer select-none py-0.5 font-semibold text-term-info">{sec.title} <span className="font-normal text-term-muted">({sec.lines.length + sec.details.length})</span></summary>
              <div className="pl-3">
                {sec.lines.map((l) => <LogRow key={`b-${l.seq}`} l={l} />)}
                {sec.details.length > 0 && (
                  <details className="text-term-muted">
                    <summary className="cursor-pointer select-none"><ChevronRight className="inline h-3 w-3" /> Details ({sec.details.length})</summary>
                    {sec.details.map((l) => <LogRow key={`bd-${l.seq}`} l={l} />)}
                  </details>
                )}
              </div>
            </details>
          )) : lines.map((l) => <LogRow key={`${tab}-${l.seq}`} l={l} />)}
        </div>
      </div>
    </>
  );
}
