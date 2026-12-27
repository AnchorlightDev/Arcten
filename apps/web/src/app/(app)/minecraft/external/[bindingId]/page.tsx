"use client";

import { ArrowLeft, FolderOpen } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import { externalAddress, externalDetail, externalHref, externalPlayers, isExternalProxy, ExternalPowerButtons, ExternalStatusBadge, ExternalStatusProblem, powerProblem, providerName, useExternalPower, useExternalServers } from "@/components/external-servers";
import { ExternalPlayerActivity } from "@/components/external-player-activity";
import { ExternalRestarts } from "@/components/external-restarts";
import { ExternalCompanion } from "@/components/external-companion";
import { ExternalLag } from "@/components/external-lag";
import { PlayerManager } from "@/components/player-manager";
import { ExternalPlugins } from "@/components/external-plugins";
import { SoftwareLogo } from "@/components/software-logo";
import { ExternalSoftware } from "@/components/external-software";
import { ConsoleRefused, ServerConsole } from "@/components/server-console";
import { EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/**
 * One server at a hosting provider such as Shockbyte: its status, power buttons, console, software updates and restarts,
 * with a link to its files.
 * The server runs at the provider, so everything here is passed on to them.
 */
export default function ExternalServerPage() {
  const { bindingId } = useParams<{ bindingId: string }>();
  const { org, can } = useOrg();
  const servers = useExternalServers();
  const power = useExternalPower();
  const s = servers.data?.find((server) => server.id === bindingId);

  const load = useCallback((after: number | undefined) => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/console/history", {
    params: { path: { orgId: org.id, bindingId }, query: after === undefined ? {} : { after } },
  })), [org.id, bindingId]);

  const send = useCallback(async (command: string) => {
    const result = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/console/send", {
      params: { path: { orgId: org.id, bindingId } }, body: { command },
    }));
    if (!result.success) throw new ConsoleRefused(result.error ?? "The provider didn't accept the command.");
  }, [org.id, bindingId]);

  const back = <Link href="/minecraft" className="mb-3 inline-flex items-center gap-1 text-xs text-accent-text hover:underline"><ArrowLeft className="h-3 w-3" /> Minecraft</Link>;

  if (servers.isError) return <>{back}<ErrorBanner message={errorMessage(servers.error)} onRetry={() => void servers.refetch()} /></>;
  if (!servers.data) return <>{back}<Skeleton className="h-64" /></>;
  if (!s) {
    return <>{back}<div className="card"><EmptyState icon={<ArrowLeft className="h-5 w-5" />} title="Server not found"
      body="It may have been removed at the provider, or its connection was deleted." /></div></>;
  }

  const provider = providerName(s.providerType);
  const m = power.mutation;
  const facts: [string, string | null][] = [
    ["Players", externalPlayers(s)],
    ["Software", s.software ? `${s.software} ${s.version ?? ""}`.trim() : null],
    ["Address", externalAddress(s)],
  ];

  return (
    <>
      {back}
      <PageHeader title={s.name} logo={<SoftwareLogo software={s.software} className="h-8 w-8" />}
        description={<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <ExternalStatusBadge status={s.status} />
          <span>{externalDetail(s)}</span>
          {facts.filter(([, value]) => value).map(([label, value]) => <span key={label}>{label}: <span className={label === "Address" ? "font-mono" : undefined}>{value}</span></span>)}
        </span>}
        actions={<div className="flex flex-wrap items-center gap-2">
          <Link href={`${externalHref(s)}/files`} className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border border-line-strong bg-surface px-2.5 font-display text-xs font-semibold text-fg shadow-1 transition-colors duration-100 hover:border-accent/60 hover:bg-accent-soft/40 hover:text-accent-text"><FolderOpen className="h-3.5 w-3.5" /> Files</Link>
          {can("providers.manage") && <ExternalPowerButtons server={s} power={power} />}
        </div>} />
      {s.status === "unknown" && <div className="mb-4"><ExternalStatusProblem servers={[s]} /></div>}
      {m.isError && <div className="mb-4"><ErrorBanner message={powerProblem(m)} /></div>}
      {m.isSuccess && <p role="status" className="mb-4 text-xs text-muted">{provider} accepted the {m.variables.action} request.</p>}
      <ServerConsole load={load} send={send} canSend={can("providers.manage")} live={["online", "starting", "unknown"].includes(s.status)}
        pollMs={3000} maxCommandLength={500}
        emptyText={`No console output. ${provider} only keeps output while the server is running.`}
        note={<>Read from {provider} every few seconds, so new lines take a moment to show. Commands are recorded in the audit log.</>} />
      <ExternalSoftware bindingId={s.id} provider={provider} running={s.status !== "offline" && s.status !== "crashed"} canManage={can("providers.manage")} />
      <ExternalCompanion bindingId={s.id} canManage={can("providers.manage")} />
      <ExternalLag bindingId={s.id} canManage={can("providers.manage")} />
      <ExternalPlugins bindingId={s.id} canManage={can("providers.manage")} />
      <ExternalRestarts bindingId={s.id} serverName={s.name} running={s.status !== "offline" && s.status !== "crashed"} canManage={can("providers.manage")} />
      {can("providers.operate") && !isExternalProxy(s) && (
        <section className="mt-6">
          <h2 className="mb-3 text-sm font-semibold">Players</h2>
          <PlayerManager servers={[{ bindingId: s.id, name: s.name }]} canPlayers canAllowlist />
        </section>
      )}
      <ExternalPlayerActivity bindingId={s.id} />
    </>
  );
}
