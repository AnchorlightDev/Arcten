"use client";

import { useCallback } from "react";
import { ServerConsole } from "@/components/server-console";
import { api, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

/** The console of a Minecraft server on one of Arcten's own nodes. */
export default function MinecraftConsole() {
  const { server: s } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);

  const load = useCallback((after: number | undefined) => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/console", {
    params: { path: { orgId: org.id, serverId: s.id }, query: after === undefined ? { limit: 500 } : { after, limit: 1000 } },
  })), [org.id, s.id]);

  const send = useCallback(async (command: string) => {
    await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/console", { params: { path: { orgId: org.id, serverId: s.id } }, body: { command } }));
  }, [org.id, s.id]);

  return (
    <ServerConsole load={load} send={send} canSend={access.has("service.console")} live={s.status === "running" || s.status === "starting"}
      note={<>Streamed from {s.node?.name ?? "the node"}. The last 5,000 lines are kept. Commands are recorded in the audit log.</>} />
  );
}
