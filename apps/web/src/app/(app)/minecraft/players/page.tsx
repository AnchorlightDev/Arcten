"use client";

import { MinecraftTabs } from "@/components/minecraft-tabs";
import { PlayerManager } from "@/components/player-manager";
import { useUpkeep } from "@/components/external-servers";
import { ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

/** Players on every Minecraft server at once, Arcten's own and those at a hosting provider. */
export default function PlayersPage() {
  const { org, can } = useOrg();
  const servers = useUpkeep();
  // What they may do on every own server. The API still answers for each server by itself.
  const everywhere = useResourceAccess("organization", org.id);
  const provider = can("providers.operate"), players = everywhere.has("mc.players.manage"), allowlist = everywhere.has("mc.allowlist.manage");
  // Proxies and Bedrock servers have no lists Arcten can use.
  const usable = servers.data?.filter((s) => (s.own ? players || allowlist : provider) && !/velocity|bungee|waterfall|bedrock/i.test(s.software ?? "")) ?? [];
  return (
    <>
      <PageHeader title="Players" description="Kick, ban, allowlist or make operators on all your Java servers at once. Kicks and bans go through your proxy when it runs LiteBans." />
      <MinecraftTabs />
      {servers.isError ? <ErrorBanner message={errorMessage(servers.error)} onRetry={() => void servers.refetch()} />
        : !servers.data || everywhere.query.isLoading ? <Skeleton className="h-48" />
        : usable.length === 0 ? <div className="card p-4 text-sm text-muted">There are no Java servers here whose players you can manage. With access to a single server, use its own Players page.</div>
        : <PlayerManager servers={usable} canPlayers={provider || players} canAllowlist={provider || allowlist} />}
    </>
  );
}
