"use client";

import { useParams } from "next/navigation";
import { useCallback } from "react";
import { providerName, useThisExternalServer } from "@/components/external-servers";
import { ConsoleRefused, ServerConsole } from "@/components/server-console";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** The console of a server at a hosting provider. */
export default function ExternalServerConsolePage() {
  const { bindingId } = useParams<{ bindingId: string }>();
  const { org, can } = useOrg();
  const s = useThisExternalServer();

  const load = useCallback((after: number | undefined) => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/console/history", {
    params: { path: { orgId: org.id, bindingId }, query: after === undefined ? {} : { after } },
  })), [org.id, bindingId]);

  const send = useCallback(async (command: string) => {
    const result = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/console/send", {
      params: { path: { orgId: org.id, bindingId } }, body: { command },
    }));
    if (!result.success) throw new ConsoleRefused(result.error ?? "The provider didn't accept the command.");
  }, [org.id, bindingId]);

  if (!s) return null;
  const provider = providerName(s.providerType);
  return (
    <ServerConsole load={load} send={send} canSend={can("providers.manage")} live={["online", "starting", "unknown"].includes(s.status)}
      pollMs={3000} maxCommandLength={500}
      emptyText={`No console output. ${provider} only keeps output while the server is running.`}
      note={<>Read from {provider} every few seconds, so new lines take a moment to show. Commands are recorded in the audit log.</>} />
  );
}
