import { AlertTriangle, CircleDot, CircleOff, CirclePause, Loader2, XCircle } from "lucide-react";
import { Badge } from "./ui";

export type McStatus = "provisioning" | "starting" | "running" | "stopping" | "stopped" | "crashed" | "failed" | "node_offline" | "unknown";

const MC: Record<McStatus, { tone: "ok" | "danger" | "warn" | "neutral" | "accent"; label: string; Icon: typeof CircleDot; spin?: boolean }> = {
  provisioning: { tone: "accent", label: "Setting up", Icon: Loader2, spin: true },
  starting: { tone: "accent", label: "Starting", Icon: Loader2, spin: true },
  running: { tone: "ok", label: "Running", Icon: CircleDot },
  stopping: { tone: "accent", label: "Stopping", Icon: Loader2, spin: true },
  stopped: { tone: "neutral", label: "Stopped", Icon: CirclePause },
  crashed: { tone: "danger", label: "Crashed", Icon: XCircle },
  failed: { tone: "danger", label: "Failed", Icon: XCircle },
  node_offline: { tone: "warn", label: "Node offline", Icon: CircleOff },
  unknown: { tone: "warn", label: "Unknown", Icon: AlertTriangle },
};

export const MC_BUSY: McStatus[] = ["provisioning", "starting", "stopping"];

export function McStatusBadge({ status }: { status: McStatus }) {
  const { tone, label, Icon, spin } = MC[status] ?? MC.unknown;
  return (
    <Badge tone={tone}>
      <Icon className={`h-3 w-3 ${spin ? "animate-spin" : ""}`} aria-hidden />
      {label}
    </Badge>
  );
}
