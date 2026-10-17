import { CircleDashed, CircleDot, CircleOff, Hammer, LogOut } from "lucide-react";
import { StatusPill } from "./status-pill";

export type NodeStatus = "pending" | "online" | "offline" | "maintenance" | "draining";

const MAP: Record<NodeStatus, { tone: "ok" | "danger" | "warn" | "neutral"; label: string; Icon: typeof CircleDot }> = {
  online: { tone: "ok", label: "Online", Icon: CircleDot },
  offline: { tone: "danger", label: "Offline", Icon: CircleOff },
  maintenance: { tone: "warn", label: "Maintenance", Icon: Hammer },
  draining: { tone: "warn", label: "Draining", Icon: LogOut },
  pending: { tone: "neutral", label: "Awaiting agent", Icon: CircleDashed },
};

/** Status always pairs colour with a word (brand status chip). */
export function NodeStatusBadge({ status }: { status: NodeStatus }) {
  const { tone, label, Icon } = MAP[status];
  return (
    <StatusPill tone={tone} label={label} icon={Icon} />
  );
}

export const ROLE_LABEL: Record<string, string> = {
  general: "General",
  web: "Web",
  minecraft: "Minecraft",
  proxy: "Proxy",
  database: "Database",
  build: "Build",
};
