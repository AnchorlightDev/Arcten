"use client";

import { useQuery } from "@tanstack/react-query";
import { Pickaxe, Plus, Puzzle, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { externalAddress, externalDetail, externalHref, externalPlayers, ExternalNextRestart, ExternalPowerButtons, ExternalServerCard, ExternalServerNotes, ExternalStatusBadge, ExternalUpdateBadge, ServerSummary, useExternalPower, useExternalServers, useUpkeep, type ExternalServer } from "@/components/external-servers";
import { ExternalCompanionSetup } from "@/components/external-companion";
import { ExternalPluginUpdates } from "@/components/external-plugins";
import { SoftwareLogo } from "@/components/software-logo";
import { ExternalSoftwareUpdates } from "@/components/external-software";
import { MC_BUSY, McStatusBadge } from "@/components/mc-status";
import { fmtBytes } from "@/components/charts";
import { MinecraftTabs } from "@/components/minecraft-tabs";
import { ServerCard } from "@/components/server-card";
import { Badge, Button, cx, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

/** Project, node and network, shown under the server's name. */
function serverDetail(s: { projectName: string; kind: string; node: { name: string } | null; network: { name: string; backendName: string | null } | null }) {
  const network = s.network && `${s.kind === "proxy" ? "proxy" : s.network.backendName} in ${s.network.name}`;
  return [s.projectName, s.node?.name ?? "unplaced", network].filter(Boolean).join(" · ");
}

const ownPlayers = (s: { status: string; playersOnline: number | null; playersMax: number | null }) => (s.status === "running" && s.playersOnline != null ? `${s.playersOnline} / ${s.playersMax ?? "?"}` : null);
const ownAddress = (s: { address: string | null; network: unknown; port: number | null }) => s.address ?? (s.network ? "via proxy" : `port ${s.port}`);

/** One server in the table, whether it runs on a node or at a hosting provider. */
function ServerRow({ logo, name, href, detail, status, players, software, version, memoryBytes, address, upkeep, actions }: {
  logo: ReactNode; name: string; href: string; detail: string; status: ReactNode; players: string | null; software: string | null; version: string | null;
  memoryBytes: number | null; address: string | null; upkeep?: Pick<ExternalServer, "nextRestart" | "updateAvailable">;
  /** undefined when the table has no buttons at all, null when only this server has none. */
  actions?: ReactNode;
}) {
  const restart = upkeep?.nextRestart && <ExternalNextRestart server={upkeep} />;
  return (
    <tr className="group hover:bg-raised/40">
      <td className="py-3 pl-4 pr-3">
        <Link href={href} className="flex items-center gap-2.5">
          {logo}
          <div className="min-w-0 lg:min-w-[8.5rem]">
            <div className="font-medium group-hover:text-accent-text">{name}</div>
            <div className="text-2xs text-subtle">{detail}</div>
          </div>
        </Link>
      </td>
      <td className="px-2 py-3 xl:px-3">
        <div className="flex flex-wrap gap-1">{status}</div>
        {players && <div className="mt-1 inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted" title="Players online"><Users className="h-3 w-3 text-subtle" aria-hidden /><span className="sr-only">Players: </span>{players}</div>}
      </td>
      <td className="px-2 py-3 xl:px-3 text-xs">
        <div>{software ?? "-"} <span className="font-mono text-muted">{version}</span></div>
        {memoryBytes ? <div className="mt-0.5 whitespace-nowrap text-subtle" title="Memory"><span className="sr-only">Memory: </span>{fmtBytes(memoryBytes)}</div> : null}
        {upkeep?.updateAvailable && <div className="-ml-1.5 mt-1"><ExternalUpdateBadge server={upkeep} /></div>}
      </td>
      <td className="px-2 py-3 xl:px-3 text-xs text-muted">
        <div className="whitespace-nowrap font-mono">{address ?? "-"}</div>
        {restart && <div className="mt-0.5 whitespace-nowrap xl:hidden">{restart}</div>}
      </td>
      <td className="hidden whitespace-nowrap px-3 py-3 text-xs text-muted xl:table-cell">{restart || <span className="text-subtle">None planned</span>}</td>
      {actions !== undefined && <td className="py-3 pl-3 pr-4">{actions}</td>}
    </tr>
  );
}

export default function MinecraftServersPage() {
  const { org, can } = useOrg();
  const list = useQuery({
    queryKey: ["mc-servers", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers", { params: { path: { orgId: org.id }, query: {} } })),
    refetchInterval: (q) => (q.state.data?.items.some((s) => MC_BUSY.includes(s.status)) ? 2000 : 10_000),
  });
  // Servers found through a connected hosting provider. They run there, so they have no Arcten pages of their own.
  const showExternal = can("providers.view");
  const found = useExternalServers(null, showExternal);
  const external = found.data?.filter((s) => s.gameType.includes("minecraft") && !s.arctenServerId) ?? [];
  // What they may do on every one of Arcten's own servers. Someone with access to a single server uses its own page.
  const everywhere = useResourceAccess("organization", org.id);
  const upkeep = new Map(useUpkeep().data?.map((s) => [s.bindingId, s]));
  const power = useExternalPower();
  const canPower = can("providers.manage") && external.length > 0;
  const create = can("service.deploy") && <Link href="/minecraft/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New server</Button></Link>;
  const actions = (
    <div className="grid w-full grid-cols-2 gap-2 max-sm:[&_button]:w-full sm:flex sm:w-auto sm:flex-wrap sm:justify-end md:flex-nowrap">
      {/* For servers at a hosting provider: one jar onto several of them, replacing the old version. */}
      {canPower && <Link href="/minecraft/plugins"><Button icon={<Puzzle className="h-4 w-4" />}>Install a plugin</Button></Link>}
      <Link href="/minecraft/jars"><Button>Jar library</Button></Link>{create && <span className={cx("contents", canPower && "max-sm:[&>a]:col-span-2")}>{create}</span>}
    </div>
  );

  return (
    <>
      <PageHeader title="Minecraft" description="Servers on your nodes, with console, files and backups, plus servers from connected hosting providers." actions={actions} />
      <MinecraftTabs />
      {list.isError && <div className="mb-3"><ErrorBanner message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>}
      {found.isError && <div className="mb-3"><ErrorBanner message={`Couldn't load servers from your hosting providers. ${errorMessage(found.error)}`} onRetry={() => found.refetch()} /></div>}
      <ExternalSoftwareUpdates canManage={can("providers.manage") || everywhere.has("service.deploy")} />
      <ExternalCompanionSetup canManage={can("providers.manage") || everywhere.has("mc.plugins.manage")} />
      <ExternalPluginUpdates canManage={can("providers.manage") || everywhere.has("mc.plugins.manage")} />
      <div className="card">
        <ExternalServerNotes servers={external} power={power} />
        {!list.data || (showExternal && found.isLoading) ? (
          <div className="space-y-px">{[0, 1, 2].map((i) => <div key={i} className="px-4 py-4"><Skeleton className="h-5" /></div>)}</div>
        ) : list.data.items.length === 0 && external.length === 0 ? (
          <EmptyState icon={<Pickaxe className="h-5 w-5" />} title="No Minecraft servers yet"
            body="Create a Paper server and Arcten downloads and verifies the jar, picks the right Java, and starts it on a node." action={create} />
        ) : (
          <>
          <ul className="divide-y divide-line border-t border-line first:border-t-0 md:hidden">
            {list.data.items.map((s) => (
              <ServerCard key={s.id} logo={<SoftwareLogo software={s.softwareName} />} name={s.name} href={`/minecraft/${s.id}`} detail={serverDetail(s)}
                status={<><McStatusBadge status={s.status} />{s.restartRequired && <Badge tone="warn">Restart to apply</Badge>}</>}
                summary={<ServerSummary software={`${s.softwareName} ${s.version}`} memoryBytes={s.memoryBytes} players={ownPlayers(s)} address={ownAddress(s)} upkeep={upkeep.get(s.id)} />} />
            ))}
            {external.map((s) => <ExternalServerCard key={s.id} server={s} power={power} canPower={canPower} />)}
          </ul>
          {/* Two lines to a row, so everything fits beside the sidebar on a narrow window. */}
          <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr>
                <th className="py-2.5 pl-4 pr-3 font-medium">Server</th>
                <th className="px-2 py-2.5 xl:px-3 font-medium">Status</th>
                <th className="px-2 py-2.5 xl:px-3 font-medium">Software</th>
                <th className="px-2 py-2.5 xl:px-3 font-medium">Address<span className="xl:hidden"> and next restart</span></th>
                <th className="hidden px-3 py-2.5 font-medium xl:table-cell">Next restart</th>
                {canPower && <th className="py-2.5 pl-3 pr-4 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.data.items.map((s) => (
                <ServerRow key={s.id} logo={<SoftwareLogo software={s.softwareName} />} name={s.name} href={`/minecraft/${s.id}`} detail={serverDetail(s)}
                  status={<><McStatusBadge status={s.status} />{s.restartRequired && <Badge tone="warn">Restart to apply</Badge>}</>} players={ownPlayers(s)}
                  software={s.softwareName} version={`${s.version}${s.build ? ` #${s.build}` : ""}`} memoryBytes={s.memoryBytes} address={ownAddress(s)} upkeep={upkeep.get(s.id)}
                  actions={canPower ? null : undefined} />
              ))}
              {external.map((s) => (
                <ServerRow key={s.id} logo={<SoftwareLogo software={s.software} />} name={s.name} href={externalHref(s)} detail={externalDetail(s)}
                  status={<ExternalStatusBadge status={s.status} />} players={externalPlayers(s)}
                  software={s.software} version={s.version} memoryBytes={s.allocatedMemoryMb && s.allocatedMemoryMb * 1024 * 1024} address={externalAddress(s)} upkeep={s}
                  actions={canPower ? <ExternalPowerButtons server={s} power={power} compact="narrow" /> : undefined} />
              ))}
            </tbody>
          </table>
          </div>
          </>
        )}
      </div>
    </>
  );
}
