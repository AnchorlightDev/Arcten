import { AlertOctagon, AlertTriangle, CheckCircle2, Info, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

export type Severity = "critical" | "warning" | "info";
export type HealthState = Severity | "ok" | "loading";

export const SEVERITY_META: Record<Severity, { label: string; Icon: LucideIcon; text: string; bg: string; border: string }> = {
  critical: { label: "Critical", Icon: AlertOctagon, text: "text-danger", bg: "bg-danger/[.10]", border: "border-danger/30" },
  warning: { label: "Warning", Icon: AlertTriangle, text: "text-warn", bg: "bg-warn/[.10]", border: "border-warn/30" },
  info: { label: "Notice", Icon: Info, text: "text-accent-text", bg: "bg-accent/[.05]", border: "border-accent/25" },
};

/** One-line verdict for the whole workspace: either "all healthy" or the single most important problem. */
export function HealthBand({ state, title, detail, href, action }: { state: HealthState; title: string; detail?: ReactNode; href?: string; action?: ReactNode }) {
  const meta = state === "ok" || state === "loading"
    ? { Icon: CheckCircle2, text: state === "ok" ? "text-ok" : "text-subtle", bg: state === "ok" ? "bg-ok/[.08]" : "", border: state === "ok" ? "border-ok/30" : "border-line" }
    : SEVERITY_META[state];
  const body = (
    <div className={`theme-hero relative isolate flex items-center gap-3.5 overflow-hidden rounded-xl border bg-hero px-4 py-3.5 shadow-2 sm:px-5 ${meta.border}`} role="status" aria-live="polite">
      <span aria-hidden className={`pointer-events-none absolute inset-0 -z-10 ${meta.bg}`} />
      <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full bg-hero-hover ${meta.text}`}><meta.Icon className="h-5 w-5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className={`text-[15px] font-semibold ${state === "loading" ? "text-muted" : ""}`}>{title}</p>
        {detail && <p className="mt-0.5 text-xs text-muted">{detail}</p>}
      </div>
      {action}
    </div>
  );
  return href ? <Link href={href} className="block rounded-xl">{body}</Link> : body;
}
