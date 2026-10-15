import { Gauge } from "lucide-react";
import { ComingSoon } from "@/components/coming-soon";

export const metadata = { title: "Monitoring" };

export default function Page() {
  return (
    <ComingSoon
      title="Monitoring"
      milestone="Milestone 5"
      icon={<Gauge className="h-5 w-5" />}
      summary="Node, container and Minecraft metrics with configurable alerts."
      planned={["Prometheus-compatible metrics", "TPS/MSPT where reliably available", "Alerts to email and Discord", "Bounded log retention"]}
    />
  );
}
