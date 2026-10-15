import { Network } from "lucide-react";
import { ComingSoon } from "@/components/coming-soon";

export const metadata = { title: "Minecraft Networks" };

export default function Page() {
  return (
    <ComingSoon
      title="Minecraft Networks"
      milestone="Milestone 4"
      icon={<Network className="h-5 w-5" />}
      summary="Group a Velocity proxy and its backend servers into one network with secure forwarding and private connectivity."
      planned={["Network creation wizard", "Topology view", "Modern forwarding secrets", "Backends private by default", "Sequenced restarts", "Connection diagnostics"]}
    />
  );
}
