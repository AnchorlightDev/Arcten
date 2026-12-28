"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RefreshCw, Square } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { fmtBytes } from "@/components/charts";
import { ServerCard } from "@/components/server-card";
import { SoftwareLogo } from "@/components/software-logo";
import { Badge, Button, cx, ErrorBanner, Modal } from "@/components/ui";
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
  /** The next restart Arcten has planned, or null. */
  nextRestart: { at: string; kind: "countdown" | "updates" | "daily" } | null;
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
export function ExternalUpdateBadge({ server: s }: { server: Pick<ExternalServer, "updateAvailable"> }) {
  return s.updateAvailable ? <Badge tone="accent" className="ml-1.5 align-middle">Update available</Badge> : null;
}

/** The server's own page in Arcten, with its console. It sits with the other game servers, under Minecraft. */
export const externalHref = (s: ExternalServer) => `/minecraft/external/${s.id}`;

/** The server whose page this is. The page's layout only shows its tabs once the server is there, so in a tab it is only undefined for a moment, when the server goes away. */
export function useThisExternalServer(): ExternalServer | undefined {
  const { bindingId } = useParams<{ bindingId: string }>();
  return useExternalServers().data?.find((s) => s.id === bindingId);
}

/** Whether this is a proxy that players join to reach other servers. */
export const isExternalProxy = (s: ExternalServer) => /velocity|bungee|waterfall/i.test(s.software ?? "");

/** For example "3 / 100", or null when the server isn't running or didn't say. */
export const externalPlayers = (s: ExternalServer) =>
  s.status === "online" && s.playersOnline != null ? `${s.playersOnline}${s.playersMax != null ? ` / ${s.playersMax}` : ""}` : null;

const RESTART_KINDS = { countdown: "counting down", updates: "loads plugin updates", daily: "daily" } as const;

/** When the server next restarts and why, or that nothing is planned. The time is in the reader's own time zone. */
export function ExternalNextRestart({ server: s }: { server: Pick<ExternalServer, "nextRestart"> }) {
  const r = s.nextRestart;
  if (!r) return <span className="text-subtle">None planned</span>;
  const at = new Date(r.at), now = new Date();
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = at.toDateString() === now.toDateString();
  return (
    <span className="inline-flex items-start gap-1.5" title={at.toLocaleString()}>
      <RefreshCw className="mt-0.5 h-3 w-3 shrink-0 text-subtle" aria-hidden />
      <span>
        <span className="sr-only">Next restart: </span>
        {r.kind === "countdown" && at <= now ? "Restarting now"
          : <><time dateTime={r.at}>{today ? time : `${at.toLocaleDateString(undefined, { weekday: "short" })} ${time}`}</time> <span className="text-subtle">{RESTART_KINDS[r.kind]}</span></>}
      </span>
    </span>
  );
}

/** A server's page, for lists that hold both Arcten's own servers and those at a hosting provider. */
export const serverHref = (s: { bindingId: string; own: boolean }) => (s.own ? `/minecraft/${s.bindingId}` : `/minecraft/external/${s.bindingId}`);

/** Software updates and the next restart of every server, Arcten's own and those at a hosting provider. */
export function useUpkeep() {
  const { org } = useOrg();
  return useQuery({
    queryKey: ["provider-upkeep", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/upkeep", { params: { path: { orgId: org.id } } })),
    refetchInterval: 30_000,
  });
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
  const send = (server: ExternalServer, action: PowerAction) => mutation.mutate({ server, action });
  return { mutation, send };
}
type Power = ReturnType<typeof useExternalPower>;

const POWER_LABELS: Record<PowerAction, string> = { start: "Start", stop: "Stop", restart: "Restart" };

/** What a power action does to the people on the server, shown before it is sent. */
function powerEffect(s: ExternalServer, action: PowerAction): string {
  if (action === "start") return `${providerName(s.providerType)} starts the server. It can take a few minutes before players can join.`;
  const online = s.status === "online" ? s.playersOnline : null;
  const who = online === 0 ? "Nobody is playing on it right now." : online ? `${online} ${online === 1 ? "player is" : "players are"} on it and will be disconnected.` : "Anyone playing on it is disconnected.";
  return `${who} ${action === "stop" ? "It stays off until someone starts it again." : "It restarts straight away, without a warning in the game. To warn players first, use Restarts on the server's page."}`;
}

export function ExternalPowerButtons({ server: s, power, compact }: {
  server: ExternalServer; power: Power;
  /** Icons only: "touch" for phones, "narrow" until the screen is wide enough for the words. */
  compact?: "touch" | "narrow";
}) {
  // Every action is confirmed in a dialog. The action stays set while the dialog closes, so its text doesn't change.
  const [asked, setAsked] = useState<PowerAction>("restart");
  const [open, setOpen] = useState(false);
  const ask = (action: PowerAction) => { setAsked(action); setOpen(true); };
  const word = (action: PowerAction) => (compact === "touch" ? null : <span className={compact ? "hidden min-[1400px]:inline" : undefined}>{POWER_LABELS[action]}</span>);
  const busy = (action: PowerAction) => power.mutation.isPending && power.mutation.variables?.server.id === s.id && power.mutation.variables.action === action;
  return (
    <div className={cx("flex items-center justify-end", compact === "touch" ? "gap-2 [&>button]:h-11 [&>button]:w-11 [&>button]:px-0" : "gap-1")}>
      {["offline", "crashed", "unknown"].includes(s.status) && (
        <Button size="sm" icon={<Play className="h-3.5 w-3.5" />} aria-label={`Start ${s.name}`} title="Start" loading={busy("start")} onClick={() => ask("start")}>{word("start")}</Button>
      )}
      {["online", "unknown"].includes(s.status) && (
        <Button size="sm" icon={<Square className="h-3.5 w-3.5" />} aria-label={`Stop ${s.name}`} title="Stop" loading={busy("stop")} onClick={() => ask("stop")}>{word("stop")}</Button>
      )}
      <Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} aria-label={`Restart ${s.name}`} title="Restart" loading={busy("restart")} onClick={() => ask("restart")}>{word("restart")}</Button>
      <Modal open={open} onOpenChange={setOpen} title={`${POWER_LABELS[asked]} ${s.name}?`}
        footer={<>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant={asked === "start" ? "primary" : "danger"} onClick={() => { setOpen(false); power.send(s, asked); }}>{POWER_LABELS[asked]}</Button>
        </>}>
        <p className="text-sm text-muted">{powerEffect(s, asked)}</p>
        {s.status === "unknown" && <p className="mt-2 text-sm text-muted">Arcten can&apos;t tell whether this server is running right now.</p>}
      </Modal>
    </div>
  );
}

export const powerProblem = (m: Power["mutation"]) =>
  // A refusal carries the provider's own explanation; errorMessage() only knows Arcten's errors.
  m.error instanceof PowerRefused ? m.error.message : errorMessage(m.error);

/** What a server's card says about it on a phone, in as few lines as it takes. */
export function ServerSummary({ software, memoryBytes, players, address, upkeep }: {
  software: string | null; memoryBytes: number | null; players: string | null; address: string | null; upkeep?: Pick<ExternalServer, "nextRestart" | "updateAvailable">;
}) {
  return (
    <>
      <div>{[players && `${players} players`, software, memoryBytes && fmtBytes(memoryBytes)].filter(Boolean).join(" · ")}{upkeep && <ExternalUpdateBadge server={upkeep} />}</div>
      {address && <div className="font-mono">{address}</div>}
      {upkeep?.nextRestart && <div><ExternalNextRestart server={upkeep} /></div>}
    </>
  );
}

/** An external server on a phone. The result of a power action shows here, next to the button that was pressed. */
export function ExternalServerCard({ server: s, power, canPower }: { server: ExternalServer; power: Power; canPower: boolean }) {
  const m = power.mutation;
  const mine = m.variables?.server.id === s.id;
  return (
    <ServerCard logo={<SoftwareLogo software={s.software} />} name={s.name} href={externalHref(s)} detail={externalDetail(s)} status={<ExternalStatusBadge status={s.status} />}
      summary={<ServerSummary software={s.software && `${s.software} ${s.version ?? ""}`} memoryBytes={s.allocatedMemoryMb && s.allocatedMemoryMb * 1024 * 1024} players={externalPlayers(s)} address={externalAddress(s)} upkeep={s} />}
      actions={canPower && <ExternalPowerButtons server={s} power={power} compact="touch" />}>
      {mine && m.isError && <div className="mt-2"><ErrorBanner message={powerProblem(m)} /></div>}
      {mine && m.isSuccess && <p role="status" className="mt-2 text-xs text-muted">{providerName(s.providerType)} accepted the {m.variables.action} request.</p>}
    </ServerCard>
  );
}

/** Why servers have no status, when that is so: the reason their connection's last check failed, if there is one. */
export function ExternalStatusProblem({ servers }: { servers: ExternalServer[] | undefined }) {
  const { org } = useOrg();
  const unknown = servers?.filter((s) => s.status === "unknown") ?? [];
  const connections = useQuery({
    queryKey: ["provider-connections", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/connections", { params: { path: { orgId: org.id } } })),
    enabled: unknown.length > 0,
    refetchInterval: 30_000,
  });
  if (!unknown.length) return null;
  const mine = connections.data?.filter((c) => unknown.some((s) => s.connectionId === c.id)) ?? [];
  const reasons = [...new Set(mine.map((c) => (c.status === "authentication_required" ? "The sign-in at the provider has ended. Sign in again under Providers." : c.lastSyncError)).filter(Boolean))];
  if (!reasons.length) return <p className="text-xs text-subtle">Arcten couldn&apos;t get a recent status for the servers marked unknown. Start, stop and restart may still work.</p>;
  return (
    <div className="space-y-2">
      <ErrorBanner message={`No current server status. ${reasons.join(" ")}`} />
      <p className="text-xs text-subtle">Until this is fixed, the console, restarts, updates and power buttons may not work either. <Link href="/providers" className="text-accent-text hover:underline">Open Providers</Link></p>
    </div>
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
        <div className="px-4 py-3"><ExternalStatusProblem servers={servers} /></div>
      )}
    </>
  );
}
