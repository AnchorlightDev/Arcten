"use client";

import { ExternalCompanion } from "@/components/external-companion";
import { ExternalLag } from "@/components/external-lag";
import { ExternalPlayerActivity } from "@/components/external-player-activity";
import { ExternalRestarts } from "@/components/external-restarts";
import { ExternalSoftware } from "@/components/external-software";
import { useMcServer } from "@/lib/minecraft-context";
import { useResourceAccess } from "@/lib/resource-access";

/** Restarts, software updates and lag of one of Arcten's own servers. The same cards as for a server at a hosting provider. */
export default function UpkeepPage() {
  const { server: s } = useMcServer();
  const access = useResourceAccess("minecraft_server", s.id);
  const running = ["running", "starting"].includes(s.status);
  return (
    <div className="-mt-4 flow-root">
      <ExternalRestarts bindingId={s.id} serverName={s.name} running={running} canManage={access.has("service.restart")} canSchedule={access.has("service.settings.edit")} />
      <ExternalSoftware bindingId={s.id} provider={null} running={running} canManage={access.has("service.deploy")} />
      <ExternalCompanion bindingId={s.id} canManage={access.has("mc.plugins.manage")} />
      <ExternalLag bindingId={s.id} canManage={access.has("mc.plugins.manage")} />
      <ExternalPlayerActivity bindingId={s.id} />
    </div>
  );
}
