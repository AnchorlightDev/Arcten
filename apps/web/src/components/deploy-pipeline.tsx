"use client";

import { Ban, Check, Circle, CornerUpLeft, Loader2, SkipForward, X } from "lucide-react";
import { cx } from "@/components/ui";

export type StageState = "done" | "active" | "failed" | "pending" | "skipped" | "cancelled";
export type PipelineStage = { key: string; label: string; state: StageState };

type Dep = { status: string; trigger: string; stage: string | null; revision: unknown | null };

/** Derives Queued → Building → Deploying → Health check → Live from a deployment's status/stage and deploy log text. */
export function derivePipeline(d: Dep, deployLog: string[]): PipelineStage[] {
  const reuse = d.trigger === "rollback" || d.trigger === "redeploy";
  const sawHealth = deployLog.some((l) => /health/i.test(l)) || /health/i.test(d.stage ?? "");
  const order = ["queued", "build", "deploy", "health", "live"] as const;
  // Index of the stage the deployment is in (or stopped at).
  let at: number;
  switch (d.status) {
    case "queued": at = 0; break;
    case "building": at = 1; break;
    case "deploying": at = sawHealth ? 3 : 2; break;
    case "succeeded": at = 5; break;
    default: // failed / cancelled / superseded
      at = !d.revision && !reuse ? (d.status === "failed" || /build/i.test(d.stage ?? "") ? 1 : 0) : sawHealth ? 3 : 2;
  }
  const terminalBad = d.status === "failed" ? "failed" : d.status === "cancelled" || d.status === "superseded" ? "cancelled" : null;
  const labels: Record<(typeof order)[number], string> = { queued: "Queued", build: reuse ? "Reuse image" : "Building", deploy: "Deploying", health: "Health check", live: "Live" };
  return order.map((key, i) => {
    let state: StageState = i < at ? "done" : i === at ? (terminalBad ?? "active") : "pending";
    if (key === "build" && reuse && state !== "failed") state = i <= at ? "skipped" : "pending";
    if (key === "live" && d.status === "succeeded") state = "done";
    return { key, label: labels[key], state };
  });
}

export function DeployPipeline({ stages, trigger, status }: { stages: PipelineStage[]; trigger?: string; status?: string }) {
  return (
    <div className="mb-4">
      {(trigger === "rollback" || status === "superseded" || status === "cancelled") && (
        <div className="mb-2 flex items-center gap-1.5 text-xs text-muted">
          {trigger === "rollback" && <><CornerUpLeft className="h-3.5 w-3.5" /> Rollback to a previous revision</>}
          {status === "superseded" && <><SkipForward className="h-3.5 w-3.5" /> Superseded by a newer deployment</>}
          {status === "cancelled" && <><Ban className="h-3.5 w-3.5" /> Cancelled</>}
        </div>
      )}
      <ol className="no-scrollbar flex items-center overflow-x-auto" aria-label="Deployment progress">
        {stages.map((st, i) => (
          <li key={st.key} className="flex min-w-0 flex-1 items-center last:flex-none" aria-current={st.state === "active" ? "step" : undefined}>
            <div className="flex shrink-0 items-center gap-2">
              <span className={cx("flex h-6 w-6 items-center justify-center rounded-full border",
                st.state === "done" && "border-ok/50 bg-ok/10 text-ok",
                st.state === "active" && "border-accent/60 bg-accent/10 text-accent-text",
                st.state === "failed" && "border-danger/60 bg-danger/15 text-danger",
                st.state === "cancelled" && "border-line-strong bg-surface text-muted",
                (st.state === "pending" || st.state === "skipped") && "border-line bg-surface text-subtle")}>
                {st.state === "done" ? <Check className="h-3.5 w-3.5" /> : st.state === "active" ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : st.state === "failed" ? <X className="h-3.5 w-3.5" /> : st.state === "cancelled" ? <Ban className="h-3 w-3" />
                  : st.state === "skipped" ? <SkipForward className="h-3 w-3" /> : <Circle className="h-2.5 w-2.5" />}
              </span>
              <span className={cx("whitespace-nowrap text-xs", st.state !== "active" && st.state !== "failed" && "sr-only sm:not-sr-only", st.state === "failed" ? "font-medium text-danger" : st.state === "active" ? "font-medium text-fg" : st.state === "done" ? "text-fg" : "text-subtle", st.state === "skipped" && "line-through")}>{st.label}</span>
            </div>
            {i < stages.length - 1 && <span className={cx("mx-1.5 h-px min-w-[12px] flex-1 sm:mx-2 sm:min-w-[16px]", st.state === "done" || st.state === "skipped" ? "bg-ok/50" : "bg-line")} />}
          </li>
        ))}
      </ol>
    </div>
  );
}

export type LogSection = { title: string; lines: { seq: number; at: string; stream: string; line: string }[]; details: { seq: number; at: string; stream: string; line: string }[] };

const NOISE = [/^#\d+ (sha256:|DONE\b|CACHED\b|resolve |transferring |extracting |naming to |writing image|exporting (layers|manifest|config|attestation))/,
  /^#\d+ \[internal\]/, /^\s*[0-9a-f]{12}: (Pull|Download|Verif|Waiting|Extract|Already)/, /^ ---> /, /^Removing intermediate container/, /^\s*$/, /^\[debug\]/i, /^DEBUG\b/];

/** Groups Docker build output into sections by "#N [stage]" (BuildKit) or "Step x/y" (classic). Noisy lines go to details. */
export function groupBuildLog(lines: LogSection["lines"]): LogSection[] {
  const sections: LogSection[] = [];
  const byStep = new Map<string, LogSection>();
  let current: LogSection | null = null;
  const push = (title: string) => { const s: LogSection = { title, lines: [], details: [] }; sections.push(s); return s; };
  for (const l of lines) {
    const bk = /^#(\d+) \[([^\]]+)\](.*)$/.exec(l.line);
    const classic = /^Step (\d+\/\d+) : (.*)$/.exec(l.line);
    const num = /^#(\d+) /.exec(l.line)?.[1];
    if (bk && !byStep.has(bk[1]!)) {
      const s = push(`[${bk[2]}]${bk[3]}`.trim());
      byStep.set(bk[1]!, s); current = s; continue;
    }
    if (classic) { current = push(`Step ${classic[1]}: ${classic[2]}`); continue; }
    const target: LogSection = (num && byStep.get(num)) || current || sections[0] || push("Output");
    if (!current && !sections.includes(target)) current = target;
    (NOISE.some((r) => r.test(l.line)) ? target.details : target.lines).push(l);
  }
  return sections;
}
