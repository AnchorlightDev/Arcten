"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RefreshCw, Square } from "lucide-react";
import { fmtBytes } from "@/components/charts";
import { ServerCard } from "@/components/server-card";
import { SoftwareLogo } from "@/components/software-logo";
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
  playersOnline: number | null;
  playersMax: number | null;
  arctenServerId: string | null;
  /** A newer build of its software is out. */
  updateAvailable: boolean;
  /** The build it runs and the newest build of its version, once Arcten has worked them out. */
  softwareBuild: number | null;
  latestBuild: number | null;
};

class PowerRefused extends Error {}

type PowerAction = "start" | "stop" | "restart";

const PROVIDER_NAMES: Record<string, string> = { shockbyte: "Shockbyte" };
export const providerName = (type: string) => PROVIDER_NAMES[type] ?? type;
export const externalDetail = (s: ExternalServer) => [providerName(s.providerType), s.location].filter(Boolean).join(" · ");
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

/** Shown beside a server's software when a newer build is out. Its page has the details and the update button. */
export function ExternalUpdateBadge({ server: s }: { server: ExternalServer }) {
  return s.updateAvailable ? <Badge tone="accent" className="ml-1.5 align-middle">Update available</Badge> : null;
}

/** The server's own page in Arcten, with its console. It sits with the other game servers, under Minecraft. */
export const externalHref = (s: ExternalServer) => `/minecraft/external/${s.id}`;

/** Whether this is a proxy that players join to reach other servers. */
export const isExternalProxy = (s: ExternalServer) => /velocity|bungee|waterfall/i.test(s.software ?? "");

/** For example "3 / 100", or null when the server isn't running or didn't say. */
export const externalPlayers = (s: ExternalServer) =>
  s.status === "online" && s.playersOnline != null ? `${s.playersOnline}${s.playersMax != null ? ` / ${s.playersMax}` : ""}` : null;

/** Discovered servers, for one connection or (without an ID) the whole organisation. */
export function useExternalServers(connectionId?: string | null, enabled = true) {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["provider-servers", org.id, connectionId ?? "all"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers" as any, {
      params: { path: { orgId: org.id }, query: connectionId ? { connectionId } : {} },
    })) as Promise<ExternalServer[]>,
    enabled,
    refetchInterval: 30_000,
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
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
      qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
    },
  });
  const send = (server: ExternalServer, action: PowerAction) => {
    if (action !== "start" && !confirm(`${action === "stop" ? "Stop" : "Restart"} ${server.name}? Anyone playing on it is disconnected.`)) return;
    mutation.mutate({ server, action });
  };
  return { mutation, send };
}
type Power = ReturnType<typeof useExternalPower>;

export function ExternalPowerButtons({ server: s, power, fill }: { server: ExternalServer; power: Power; /** Share the full width, for phones. */ fill?: boolean }) {
  const busy = (action: PowerAction) => power.mutation.isPending && power.mutation.variables?.server.id === s.id && power.mutation.variables.action === action;
  return (
    <div className={fill ? "flex gap-2 [&>button]:min-h-11 [&>button]:flex-1" : "flex items-center justify-end gap-1"}>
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

export const powerProblem = (m: Power["mutation"]) =>
  // A refusal carries the provider's own explanation; errorMessage() only knows Arcten's errors.
  m.error instanceof PowerRefused ? m.error.message : errorMessage(m.error);

/** An external server on a phone. The result of a power action shows here, next to the button that was pressed. */
export function ExternalServerCard({ server: s, power, canPower }: { server: ExternalServer; power: Power; canPower: boolean }) {
  const m = power.mutation;
  const mine = m.variables?.server.id === s.id;
  return (
    <ServerCard logo={<SoftwareLogo software={s.software} />} name={s.name} href={externalHref(s)} detail={externalDetail(s)} status={<ExternalStatusBadge status={s.status} />}
      facts={[
        ["Players", externalPlayers(s)],
        ["Software", s.software && <>{s.software} {s.version ?? ""}<ExternalUpdateBadge server={s} /></>],
        ["Address", externalAddress(s) && <span className="font-mono">{externalAddress(s)}</span>],
        ["Memory", s.allocatedMemoryMb && fmtBytes(s.allocatedMemoryMb * 1024 * 1024)],
      ]}>
      {/* Above the card's link, which covers the whole card. */}
      {canPower && <div className="relative mt-3"><ExternalPowerButtons server={s} power={power} fill /></div>}
      {mine && m.isError && <div className="mt-2"><ErrorBanner message={powerProblem(m)} /></div>}
      {mine && m.isSuccess && <p role="status" className="mt-2 text-xs text-muted">{providerName(s.providerType)} accepted the {m.variables.action} request.</p>}
    </ServerCard>
  );
}

/** Result of the last power action, and why a status can be unknown. */
export function ExternalServerNotes({ servers, power }: { servers: ExternalServer[] | undefined; power: Power }) {
  const { mutation: m } = power;
  return (
    <>
      {m.isError && <div className="hidden p-4 pb-0 md:block"><ErrorBanner message={powerProblem(m)} /></div>}
      {m.isSuccess && (
        <p role="status" className="hidden px-4 pt-3 text-xs text-muted md:block">{providerName(m.variables.server.providerType)} accepted the {m.variables.action} request for {m.variables.server.name}.</p>
      )}
      {servers?.some((s) => s.status === "unknown") && (
        <p className="px-4 py-3 text-xs text-subtle">Arcten couldn&apos;t get a recent status for the servers marked unknown. Start, stop and restart may still work.</p>
      )}
    </>
  );
}
