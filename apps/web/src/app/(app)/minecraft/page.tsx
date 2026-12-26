"use client";

import { useQuery } from "@tanstack/react-query";
import { Pickaxe, Plus, Puzzle, Users } from "lucide-react";
import Link from "next/link";
import { externalAddress, externalDetail, externalHref, externalPlayers, ExternalNextRestart, ExternalPowerButtons, ExternalServerCard, ExternalServerNotes, ExternalStatusBadge, ExternalUpdateBadge, useExternalPower, useExternalServers, useUpkeep } from "@/components/external-servers";
import { ExternalCompanionSetup } from "@/components/external-companion";
import { ExternalPluginUpdates } from "@/components/external-plugins";
import { SoftwareLogo } from "@/components/software-logo";
import { ExternalSoftwareUpdates } from "@/components/external-software";
import { MC_BUSY, McStatusBadge } from "@/components/mc-status";
import { fmtBytes } from "@/components/charts";
import { MinecraftTabs } from "@/components/minecraft-tabs";
import { ServerCard } from "@/components/server-card";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

/** Project, node and network, shown under the server's name. */
function serverDetail(s: { projectName: string; kind: string; node: { name: string } | null; network: { name: string; backendName: string | null } | null }) {
  const network = s.network && `${s.kind === "proxy" ? "proxy" : s.network.backendName} in ${s.network.name}`;
  return [s.projectName, s.node?.name ?? "unplaced", network].filter(Boolean).join(" · ");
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
    <div className="flex flex-wrap gap-2">
      {/* For servers at a hosting provider: one jar onto several of them, replacing the old version. */}
      {canPower && <Link href="/minecraft/plugins"><Button icon={<Puzzle className="h-4 w-4" />}>Install a plugin</Button></Link>}
      <Link href="/minecraft/jars"><Button>Jar library</Button></Link>{create}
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
                facts={[
                  ["Software", <span key="s">{s.softwareName} {s.version}{upkeep.has(s.id) && <ExternalUpdateBadge server={upkeep.get(s.id)!} />}</span>],
                  ["Address", <span key="a" className="font-mono">{s.address ?? (s.network ? "via proxy" : `port ${s.port}`)}</span>],
                  ["Memory", fmtBytes(s.memoryBytes)],
                  ["Players", s.status === "running" && s.playersOnline != null && `${s.playersOnline} / ${s.playersMax}`],
                  ["Restart", upkeep.has(s.id) && <ExternalNextRestart key="r" server={upkeep.get(s.id)!} />],
                ]} />
            ))}
            {external.map((s) => <ExternalServerCard key={s.id} server={s} power={power} canPower={canPower} />)}
          </ul>
          <div className="hidden overflow-x-auto md:block">
          <table className="w-full min-w-[760px] text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr>
                <th className="px-4 py-2.5 font-medium">Server</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Players</th>
                <th className="px-4 py-2.5 font-medium">Software</th>
                <th className="px-4 py-2.5 font-medium">Address</th>
                <th className="px-4 py-2.5 text-right font-medium">Memory</th>
                {canPower && <th className="px-4 py-2.5 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.data.items.map((s) => (
                <tr key={s.id} className="group relative hover:bg-raised/40">
                  <td className="px-4 py-3">
                    <Link href={`/minecraft/${s.id}`} className="flex items-center gap-2.5 after:absolute after:inset-0">
                      <SoftwareLogo software={s.softwareName} />
                      <div>
                        <div className="font-medium group-hover:text-accent-text">{s.name}</div>
                        <div className="text-2xs text-subtle">{serverDetail(s)}</div>
                        {upkeep.get(s.id)?.nextRestart && <div className="mt-0.5 text-2xs text-muted"><ExternalNextRestart server={upkeep.get(s.id)!} /></div>}
                      </div>
                    </Link>
                  </td>
                  <td className="px-4 py-3"><McStatusBadge status={s.status} />{s.restartRequired && <Badge tone="warn" className="ml-1.5">Restart to apply</Badge>}</td>
                  <td className="px-4 py-3 text-xs">
                    {s.status === "running" && s.playersOnline != null
                      ? <span className="inline-flex items-center gap-1"><Users className="h-3 w-3 text-subtle" />{s.playersOnline} / {s.playersMax}</span>
                      : <span className="text-subtle">—</span>}
                  </td>
                  <td className="px-4 py-3 text-xs">{s.softwareName} <span className="font-mono text-subtle">{s.version}{s.build ? ` #${s.build}` : ""}</span>{upkeep.has(s.id) && <ExternalUpdateBadge server={upkeep.get(s.id)!} />}</td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">{s.address ?? (s.network ? "via proxy" : `port ${s.port}`)}</td>
                  <td className="px-4 py-3 text-right font-mono text-xs text-muted">{fmtBytes(s.memoryBytes)}</td>
                  {canPower && <td />}
                </tr>
              ))}
              {external.map((s) => (
                <tr key={s.id} className="group hover:bg-raised/40">
                  <td className="whitespace-nowrap px-4 py-3">
                    <Link href={externalHref(s)} className="flex items-center gap-2.5">
                      <SoftwareLogo software={s.software} />
                      <div>
                        <div className="font-medium group-hover:text-accent-text">{s.name}</div>
                        <div className="text-2xs text-subtle">{externalDetail(s)}</div>
                        {s.nextRestart && <div className="mt-0.5 text-2xs text-muted"><ExternalNextRestart server={s} /></div>}
                      </div>
                    </Link>
                  </td>
                  <td className="px-4 py-3"><ExternalStatusBadge status={s.status} /></td>
                  <td className="px-4 py-3 text-xs">
                    {externalPlayers(s)
                      ? <span className="inline-flex items-center gap-1 whitespace-nowrap"><Users className="h-3 w-3 text-subtle" />{externalPlayers(s)}</span>
                      : <span className="text-subtle">-</span>}
                  </td>
                  <td className="px-4 py-3 text-xs">{s.software ?? "-"} <span className="font-mono text-subtle">{s.version}</span><ExternalUpdateBadge server={s} /></td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">{externalAddress(s) ?? "-"}</td>
                  <td className="px-4 py-3 whitespace-nowrap text-right font-mono text-xs text-muted">{s.allocatedMemoryMb ? fmtBytes(s.allocatedMemoryMb * 1024 * 1024) : "-"}</td>
                  {canPower && <td className="px-4 py-3"><ExternalPowerButtons server={s} power={power} /></td>}
                </tr>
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
