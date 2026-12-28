"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { externalAddress, externalDetail, externalHref, externalPlayers, ExternalPowerButtons, ExternalStatusBadge, ExternalStatusProblem, powerProblem, providerName, useExternalPower, useExternalServers, useThisExternalServer } from "@/components/external-servers";
import { ServerTabs } from "@/components/server-tabs";
import { SoftwareLogo } from "@/components/software-logo";
import { EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useOrg } from "@/lib/org";

/**
 * One server at a hosting provider such as Shockbyte: its status and power buttons, with its console, files,
 * players, plugins, and restarts and updates in tabs.
 * The server runs at the provider, so everything here is passed on to them.
 */
export default function ExternalServerLayout({ children }: { children: ReactNode }) {
  const { can } = useOrg();
  const servers = useExternalServers();
  const power = useExternalPower();
  const s = useThisExternalServer();

  const back = <Link href="/minecraft" className="mb-3 inline-flex items-center gap-1 text-xs text-accent-text hover:underline"><ArrowLeft className="h-3 w-3" /> Minecraft</Link>;

  // A check that fails while the page is open doesn't take the page away.
  if (servers.isError && !servers.data) return <>{back}<ErrorBanner message={errorMessage(servers.error)} onRetry={() => void servers.refetch()} /></>;
  if (!servers.data) return <>{back}<Skeleton className="h-64" /></>;
  if (!s) {
    return <>{back}<div className="card"><EmptyState icon={<ArrowLeft className="h-5 w-5" />} title="Server not found"
      body="It may have been removed at the provider, or its connection was deleted." /></div></>;
  }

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
          {s.nextRestart?.kind === "countdown" && <Link href={`${externalHref(s)}/upkeep`} className="text-warn hover:underline">
            {new Date(s.nextRestart.at) <= new Date() ? "Restarting now" : <>Restarts at <time dateTime={s.nextRestart.at}>{new Date(s.nextRestart.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time></>}
          </Link>}
        </span>}
        actions={can("providers.manage") && <ExternalPowerButtons server={s} power={power} />} />
      {s.status === "unknown" && <div className="mb-4"><ExternalStatusProblem servers={[s]} /></div>}
      {m.isError && <div className="mb-4"><ErrorBanner message={powerProblem(m)} /></div>}
      {m.isSuccess && <p role="status" className="mb-4 text-xs text-muted">{providerName(s.providerType)} accepted the {m.variables.action} request.</p>}
      <ServerTabs base={externalHref(s)} tabs={[
        { path: "", label: "Console" },
        { path: "/files", label: "Files" },
        { path: "/players", label: "Players" },
        { path: "/plugins", label: "Plugins" },
        { path: "/upkeep", label: "Restarts and updates", notice: s.updateAvailable ? "Update available" : null },
      ]} />
      {children}
    </>
  );
}
