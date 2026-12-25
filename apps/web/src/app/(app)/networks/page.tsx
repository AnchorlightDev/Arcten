"use client";

import { useQuery } from "@tanstack/react-query";
import { Network, Plus, Users } from "lucide-react";
import Link from "next/link";
import { ExternalServerCard, isExternalProxy, useExternalPower, useExternalServers } from "@/components/external-servers";
import { MC_BUSY, McStatusBadge } from "@/components/mc-status";
import { MinecraftTabs } from "@/components/minecraft-tabs";
import { Button, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function NetworksPage() {
  const { org, can } = useOrg();
  const showExternal = can("providers.view");
  const found = useExternalServers(null, showExternal);
  const proxies = found.data?.filter(isExternalProxy) ?? [];
  const power = useExternalPower();
  const list = useQuery({
    queryKey: ["mc-networks", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/networks", { params: { path: { orgId: org.id } } })),
    refetchInterval: (q) => (q.state.data?.items.some((n) => [n.proxy, ...n.backends].some((m) => m && MC_BUSY.includes(m.status))) ? 2000 : 10_000),
  });
  const create = <Link href="/networks/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New network</Button></Link>;
  return (
    <>
      <PageHeader title="Minecraft" description="A Velocity proxy in front of your servers: one address for players, private backends, secure forwarding." actions={create} />
      <MinecraftTabs />
      {list.isError && <div className="mb-3"><ErrorBanner message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>}
      {found.isError && <div className="mb-3"><ErrorBanner message={`Couldn't load proxies from your hosting providers. ${errorMessage(found.error)}`} onRetry={() => found.refetch()} /></div>}
      {!list.data || (showExternal && found.isLoading) ? <Skeleton className="h-40" /> : list.data.items.length === 0 && proxies.length === 0 ? (
        <div className="card"><EmptyState icon={<Network className="h-5 w-5" />} title="No networks yet" body="Create a network to put a Velocity proxy in front of a lobby and game servers. Arcten generates the forwarding secret and keeps the backends private." action={create} /></div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {list.data.items.map((n) => (
            <Link key={n.id} href={`/networks/${n.id}`} className="card block p-4 transition-colors hover:border-line-strong">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium">{n.name}</div>
                  <div className="mt-0.5 text-xs text-subtle">{n.projectName} · {n.node.name} · <span className="font-mono">{n.address ?? "—"}</span></div>
                </div>
                {n.proxy && <McStatusBadge status={n.proxy.status} />}
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {n.backends.map((b) => (
                  <span key={b.id} className="inline-flex items-center gap-1.5 rounded border border-line px-2 py-0.5 font-mono text-2xs">
                    <span className={`h-1.5 w-1.5 rounded-full ${b.status === "running" ? "bg-ok" : b.status === "crashed" || b.status === "failed" ? "bg-danger" : "bg-subtle"}`} aria-hidden />
                    {b.network?.backendName}<span className="sr-only"> {b.status}</span>
                  </span>
                ))}
              </div>
              <div className="mt-3 flex items-center gap-1 border-t border-line pt-2.5 text-xs text-subtle"><Users className="h-3 w-3" aria-hidden />{n.playersOnline != null ? `${n.playersOnline} online` : "Proxy not running"}</div>
            </Link>
          ))}
          {proxies.map((s) => <ul key={s.id} className="card self-start"><ExternalServerCard server={s} power={power} canPower={can("providers.manage")} /></ul>)}
        </div>
      )}
    </>
  );
}
