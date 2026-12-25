"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RefreshCw, Square } from "lucide-react";
import { Badge, Button, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** A server at another hosting company. Its controls go to that provider, not to an Arcten node. */
export type ExternalServer = {
  id: string;
  connectionId: string;
  providerType: string;
  externalId: string;
  name: string;
  gameType: string;
  edition: string;
  software: string | null;
  version: string | null;
  status: string;
  address: string | null;
  port: number | null;
  location: string | null;
  allocatedMemoryMb: number | null;
  arctenServerId: string | null;
};

class PowerRefused extends Error {}

type PowerAction = "start" | "stop" | "restart";

const PROVIDER_NAMES: Record<string, string> = { shockbyte: "Shockbyte" };
export const providerName = (type: string) => PROVIDER_NAMES[type] ?? type;
export const externalAddress = (s: ExternalServer) => (s.address ? (s.port ? `${s.address}:${s.port}` : s.address) : null);

const STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  online: "ok",
  starting: "warn",
  stopping: "warn",
  restarting: "warn",
  offline: "neutral",
  crashed: "danger",
  unknown: "neutral",
};

export function ExternalStatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] ?? "neutral"}>{status}</Badge>;
}

/** Discovered servers, for one connection or (without an ID) the whole organisation. */
export function useExternalServers(connectionId?: string | null, enabled = true) {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["provider-servers", org.id, connectionId ?? "all"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers" as any, {
      params: { path: { orgId: org.id }, query: connectionId ? { connectionId } : {} },
    })) as Promise<ExternalServer[]>,
    enabled,
  });
}

export function useExternalPower() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: async ({ server, action }: { server: ExternalServer; action: PowerAction }) => {
      const r = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/power" as any, {
        params: { path: { orgId: org.id, bindingId: server.id } },
        body: { action },
      })) as { success: boolean; error: string | null };
      if (!r.success) throw new PowerRefused(r.error ?? `Could not ${action} the server.`);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["provider-servers", org.id] }),
  });
  const send = (server: ExternalServer, action: PowerAction) => {
    if (action !== "start" && !confirm(`${action === "stop" ? "Stop" : "Restart"} ${server.name}? Anyone playing on it is disconnected.`)) return;
    mutation.mutate({ server, action });
  };
  return { mutation, send };
}
type Power = ReturnType<typeof useExternalPower>;

export function ExternalPowerButtons({ server: s, power }: { server: ExternalServer; power: Power }) {
  const busy = (action: PowerAction) => power.mutation.isPending && power.mutation.variables?.server.id === s.id && power.mutation.variables.action === action;
  return (
    <div className="flex items-center justify-end gap-1">
      {["offline", "crashed", "unknown"].includes(s.status) && (
        <Button size="sm" icon={<Play className="h-3.5 w-3.5" />} aria-label={`Start ${s.name}`} loading={busy("start")} onClick={() => power.send(s, "start")}>Start</Button>
      )}
      {["online", "unknown"].includes(s.status) && (
        <Button size="sm" icon={<Square className="h-3.5 w-3.5" />} aria-label={`Stop ${s.name}`} loading={busy("stop")} onClick={() => power.send(s, "stop")}>Stop</Button>
      )}
      <Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} aria-label={`Restart ${s.name}`} loading={busy("restart")} onClick={() => power.send(s, "restart")}>Restart</Button>
    </div>
  );
}

/** Result of the last power action, and why a status can be unknown. */
export function ExternalServerNotes({ servers, power }: { servers: ExternalServer[] | undefined; power: Power }) {
  const { mutation: m } = power;
  // A refusal carries the provider's own explanation; errorMessage() only knows Arcten's errors.
  const problem = m.error instanceof PowerRefused ? m.error.message : errorMessage(m.error);
  return (
    <>
      {m.isError && <div className="p-4 pb-0"><ErrorBanner message={problem} /></div>}
      {m.isSuccess && (
        <p role="status" className="px-4 pt-3 text-xs text-muted">{providerName(m.variables.server.providerType)} accepted the {m.variables.action} request for {m.variables.server.name}.</p>
      )}
      {servers?.some((s) => s.status === "unknown") && (
        <p className="px-4 py-3 text-xs text-subtle">Shockbyte doesn&apos;t tell Arcten whether a server is running, so its servers show as unknown. Start, stop and restart still work.</p>
      )}
    </>
  );
}
