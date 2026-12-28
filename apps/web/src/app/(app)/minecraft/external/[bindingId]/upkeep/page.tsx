"use client";

import { ExternalLag } from "@/components/external-lag";
import { ExternalRestarts } from "@/components/external-restarts";
import { providerName, useThisExternalServer } from "@/components/external-servers";
import { ExternalSoftware } from "@/components/external-software";
import { useOrg } from "@/lib/org";

/** Restarts, software updates and lag of a server at a hosting provider. */
export default function ExternalServerUpkeepPage() {
  const { can } = useOrg();
  const s = useThisExternalServer();
  if (!s) return null;
  const running = s.status !== "offline" && s.status !== "crashed", canManage = can("providers.manage");
  return (
    <div className="-mt-4 flow-root">
      <ExternalRestarts bindingId={s.id} serverName={s.name} running={running} canManage={canManage} />
      <ExternalSoftware bindingId={s.id} provider={providerName(s.providerType)} running={running} canManage={canManage} />
      <ExternalLag bindingId={s.id} canManage={canManage} />
    </div>
  );
}
