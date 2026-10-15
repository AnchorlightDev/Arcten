import { AlertTriangle, CheckCircle2, CircleDashed, CircleDot, CircleOff, CirclePause, Loader2, XCircle, Ban } from "lucide-react";
import { Badge } from "./ui";

export type ServiceStatus = "deploying" | "running" | "stopped" | "failed" | "unknown" | "never_deployed" | "node_offline";

const SVC: Record<ServiceStatus, { tone: "ok" | "danger" | "warn" | "neutral" | "accent"; label: string; Icon: typeof CircleDot; spin?: boolean }> = {
  running: { tone: "ok", label: "Running", Icon: CircleDot },
  deploying: { tone: "accent", label: "Deploying", Icon: Loader2, spin: true },
  stopped: { tone: "neutral", label: "Stopped", Icon: CirclePause },
  failed: { tone: "danger", label: "Failed", Icon: XCircle },
  unknown: { tone: "warn", label: "Unknown", Icon: AlertTriangle },
  never_deployed: { tone: "neutral", label: "Not deployed", Icon: CircleDashed },
  node_offline: { tone: "warn", label: "Node offline", Icon: CircleOff },
};

export function ServiceStatusBadge({ status }: { status: ServiceStatus }) {
  const { tone, label, Icon, spin } = SVC[status];
  return (
    <Badge tone={tone}>
      <Icon className={`h-3 w-3 ${spin ? "animate-spin" : ""}`} aria-hidden />
      {label}
    </Badge>
  );
}

const DEP: Record<string, { tone: "ok" | "danger" | "warn" | "neutral" | "accent"; label: string; Icon: typeof CircleDot; spin?: boolean }> = {
  queued: { tone: "neutral", label: "Queued", Icon: CircleDashed },
  building: { tone: "accent", label: "Building", Icon: Loader2, spin: true },
  deploying: { tone: "accent", label: "Deploying", Icon: Loader2, spin: true },
  succeeded: { tone: "ok", label: "Live", Icon: CheckCircle2 },
  failed: { tone: "danger", label: "Failed", Icon: XCircle },
  cancelled: { tone: "neutral", label: "Cancelled", Icon: Ban },
  superseded: { tone: "neutral", label: "Superseded", Icon: Ban },
};

export function DeploymentStatusBadge({ status, live = true }: { status: string; live?: boolean }) {
  const d = DEP[status] ?? DEP.queued!;
  const label = status === "succeeded" && !live ? "Succeeded" : d.label;
  return (
    <Badge tone={d.tone}>
      <d.Icon className={`h-3 w-3 ${d.spin ? "animate-spin" : ""}`} aria-hidden />
      {label}
    </Badge>
  );
}

export const TRIGGER_LABEL: Record<string, string> = {
  manual: "Manual deploy",
  push: "Git push",
  redeploy: "Redeploy",
  rollback: "Rollback",
  config: "Config change",
};

export const shortSha = (s: string | null | undefined) => (s ? s.slice(0, 7) : "—");
export const shortDigest = (s: string) => s.replace(/^sha256:/, "").slice(0, 12);
