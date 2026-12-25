"use client";

import { Globe, Lock, Users } from "lucide-react";
import Link from "next/link";
import { McStatusBadge, type McStatus } from "./mc-status";
import { SoftwareLogo } from "./software-logo";
import { cx } from "./ui";

interface Member {
  id: string; name: string; status: McStatus; softwareName: string; version: string;
  playersOnline: number | null; playersMax: number | null; network: { backendName: string | null } | null;
}

/**
 * Proxy on top, backends below, connectors showing the private links. Solid connector = backend running,
 * dashed = not. Numbers are the try order (where players land first, then fall back).
 */
export function NetworkTopology({ address, proxy, backends, tryOrder }: { address: string | null; proxy: Member | null; backends: Member[]; tryOrder: string[] }) {
  const n = Math.max(1, backends.length);
  return (
    <div className="space-y-0" role="group" aria-label="Network topology">
      <div className="flex justify-center">
        <div className="inline-flex items-center gap-2 rounded-full border border-line bg-bg/60 px-3 py-1 text-xs text-muted">
          <Globe className="h-3.5 w-3.5" aria-hidden />
          Players connect to <span className="font-mono text-fg">{address ?? "—"}</span>
        </div>
      </div>
      <div className="mx-auto h-5 w-px bg-line-strong" aria-hidden />
      <div className="flex justify-center">{proxy ? <Box m={proxy} label="Proxy" /> : <div className="rounded border border-dashed border-line px-4 py-3 text-xs text-muted">No proxy</div>}</div>

      {/* Connectors (desktop): one line from the proxy to each backend. */}
      <svg className="hidden h-12 w-full sm:block" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden>
        {backends.map((b, i) => {
          const x = ((i + 0.5) / n) * 100;
          const up = b.status === "running";
          return <line key={b.id} x1="50" y1="0" x2={x} y2="40" className={up ? "stroke-ok" : "stroke-subtle"} strokeWidth="1.5" strokeDasharray={up ? undefined : "4 4"} vectorEffect="non-scaling-stroke" />;
        })}
      </svg>
      <div className="mx-auto h-5 w-px bg-line-strong sm:hidden" aria-hidden />

      <div className="grid gap-3 sm:auto-cols-fr sm:grid-flow-col">
        {backends.map((b) => {
          const pos = tryOrder.indexOf(b.network?.backendName ?? "");
          return <Box key={b.id} m={b} label={pos >= 0 ? `Try #${pos + 1}` : "Not in try list"} privateNet />;
        })}
      </div>
      <p className="mt-3 flex items-center justify-center gap-1.5 text-2xs text-subtle"><Lock className="h-3 w-3" aria-hidden />Backends have no public port. Only the proxy can reach them, over a private network on the node.</p>
    </div>
  );
}

function Box({ m, label, privateNet }: { m: Member; label: string; privateNet?: boolean }) {
  return (
    <Link href={`/minecraft/${m.id}`} className={cx("card block min-w-0 px-3 py-2.5 transition-colors hover:border-line-strong", !privateNet && "min-w-[240px]")}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium uppercase tracking-wide text-subtle">{label}</span>
        <McStatusBadge status={m.status} />
      </div>
      <div className="mt-1 truncate text-[13px] font-medium">{privateNet ? <span className="font-mono">{m.network?.backendName}</span> : m.name}</div>
      <div className="mt-0.5 flex items-center justify-between gap-2 text-2xs text-subtle">
        <span className="flex min-w-0 items-center gap-1.5"><SoftwareLogo software={m.softwareName} className="h-4 w-4" /><span className="truncate">{m.softwareName} {m.version}</span></span>
        {m.status === "running" && m.playersOnline != null && <span className="inline-flex shrink-0 items-center gap-1"><Users className="h-3 w-3" aria-hidden />{m.playersOnline}/{m.playersMax}</span>}
      </div>
    </Link>
  );
}
