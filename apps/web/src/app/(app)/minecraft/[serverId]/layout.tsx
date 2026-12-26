"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Globe, Play, RotateCw, Skull, Square } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { MC_BUSY, McStatusBadge } from "@/components/mc-status";
import { SoftwareLogo } from "@/components/software-logo";
import { Button, cx, ErrorBanner, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { McCtx } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const TABS = [
  ["", "Overview", ["service.view"]],
  ["/console", "Console", ["service.logs.view"]],
  ["/files", "Files", ["files.view"]],
  ["/players", "Players", ["mc.players.manage", "mc.allowlist.manage"]],
  ["/plugins", "Plugins", ["mc.plugins.manage"]],
  ["/upkeep", "Restarts and updates", ["service.view"]],
  ["/sftp", "SFTP", ["sftp.access"]],
  ["/ports", "Network", ["ports.allocate"]],
  ["/backups", "Backups", ["service.view", "backups.manage", "backups.restore"]],
  ["/settings", "Settings", ["service.settings.edit"]],
] as const;

export default function MinecraftServerLayout({ children }: { children: ReactNode }) {
  const { serverId } = useParams<{ serverId: string }>();
  const { org } = useOrg();
  const pathname = usePathname();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reach, setReach] = useState<{ state: "testing" } | { state: "done"; reachable: boolean | null; text: string } | null>(null);
  async function testReach() {
    setReach({ state: "testing" });
    try {
      const r = await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/port-reachability", { params: { path: { orgId: org.id, serverId } } }));
      const text = r.reachable === null ? `Couldn't tell: ${r.error ?? "the probe service didn't answer"}`
        : r.reachable ? `Port ${r.port} is reachable from the internet${r.ip ? ` at ${r.ip}` : ""}.`
        : `Port ${r.port} isn't reachable from the internet${r.ip ? ` at ${r.ip}` : ""}${r.running ? "" : " (the server isn't running, so the check used a temporary listener; a host firewall such as ufw may block that even if Docker would get through)"}. Check the provider's firewall or router port forwarding.`;
      setReach({ state: "done", reachable: r.reachable, text });
    } catch (e) {
      setReach({ state: "done", reachable: null, text: errorMessage(e) });
    }
  }
  const q = useQuery({
    queryKey: ["mc-server", org.id, serverId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}", { params: { path: { orgId: org.id, serverId } } })),
    refetchInterval: (query) => (query.state.data && MC_BUSY.includes(query.state.data.status) ? 1500 : 5000),
  });
  const access = useResourceAccess("minecraft_server", serverId);
  const refresh = () => qc.invalidateQueries({ queryKey: ["mc-server", org.id, serverId] });

  if (q.error instanceof ArctenApiError && q.error.status === 404) {
    return (
      <div className="card px-6 py-14 text-center">
        <h1 className="text-sm font-semibold">Server not found</h1>
        <Link href="/minecraft" className="mt-4 inline-block text-sm text-accent-text hover:underline">Back to Minecraft servers</Link>
      </div>
    );
  }
  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const s = q.data;
  const base = `/minecraft/${serverId}`;

  async function action(a: "start" | "stop" | "restart" | "kill") {
    setBusy(a); setActionError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/actions/{action}", { params: { path: { orgId: org.id, serverId, action: a } } }));
      setConfirmKill(false);
      refresh();
    } catch (err) { setActionError(errorMessage(err)); } finally { setBusy(null); }
  }
  async function copy() {
    if (!s?.address) return;
    await navigator.clipboard.writeText(s.address).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  const running = s && ["running", "starting", "crashed"].includes(s.status);
  const transitioning = s && ["provisioning", "stopping"].includes(s.status);

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/minecraft" className="hover:text-fg">Minecraft Servers</Link>
        <ChevronRight className="h-3 w-3" />
        {s && <><Link href={`/projects/${s.projectId}`} className="hover:text-fg">{s.projectName}</Link><ChevronRight className="h-3 w-3" /></>}
        <span className="text-muted">{s?.name ?? "…"}</span>
      </nav>

      {!s ? <Skeleton className="h-16" /> : (
        <div className="mb-5 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <SoftwareLogo software={s.softwareName} className="h-8 w-8" />
              <h1 className="text-xl font-semibold tracking-tight">{s.name}</h1>
              <McStatusBadge status={s.status} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
              <span>{s.softwareName} <span className="font-mono text-xs">{s.version}{s.build ? ` #${s.build}` : ""}</span></span>
              {s.address && (
                <button type="button" onClick={copy} className="inline-flex items-center gap-1.5 rounded border border-line px-1.5 py-0.5 font-mono text-xs hover:border-subtle hover:text-fg" title="Copy server address">
                  {s.address} {copied ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3" />}
                  <span className="sr-only">{copied ? "Copied" : "Copy address"}</span>
                </button>
              )}
              {s.address && !(s.network && s.kind === "server") && (
                <button type="button" onClick={() => void testReach()} disabled={reach?.state === "testing"} title="Test whether players can reach this port from the internet"
                  className={cx("inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs hover:text-fg",
                    reach?.state === "done" && reach.reachable === true ? "border-ok/40 text-ok" : reach?.state === "done" && reach.reachable === false ? "border-danger/40 text-danger" : "border-line hover:border-subtle")}>
                  <Globe className="h-3 w-3" /> {reach?.state === "testing" ? "Testing…" : reach?.state === "done" ? (reach.reachable === true ? "Reachable" : reach.reachable === false ? "Not reachable" : "Unknown") : "Test reachability"}
                </button>
              )}
              {s.network && (
                <Link href={`/networks/${s.network.id}`} className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-0.5 text-xs hover:border-subtle hover:text-fg">
                  {s.kind === "proxy" ? "Proxy for" : <>Backend <span className="font-mono">{s.network.backendName}</span> in</>} {s.network.name}
                </Link>
              )}
              {s.network && s.kind === "server" && <span className="text-xs text-subtle">Private: players join through the proxy</span>}
              {s.node && <span className="font-mono text-xs">on {s.node.name}</span>}
            </div>
            {reach?.state === "done" && <p className={cx("mt-1 break-words text-xs", reach.reachable === true ? "text-ok" : reach.reachable === false ? "text-danger" : "text-muted")}>{reach.text}</p>}
          </div>
          {(access.has("service.start") || access.has("service.stop") || access.has("service.restart")) && (
            <div className="flex flex-wrap gap-2">
              {running ? (
                <>
                  {access.has("service.restart") && <Button icon={<RotateCw className="h-3.5 w-3.5" />} loading={busy === "restart"} disabled={!!transitioning} onClick={() => action("restart")}>Restart</Button>}
                  {access.has("service.stop") && <><Button icon={<Square className="h-3.5 w-3.5" />} loading={busy === "stop"} disabled={!!transitioning} onClick={() => action("stop")}>Stop</Button><Button variant="ghost" icon={<Skull className="h-3.5 w-3.5" />} onClick={() => setConfirmKill(true)} title="Kill without saving">Kill</Button></>}
                </>
              ) : access.has("service.start") ? (
                <Button variant="primary" icon={<Play className="h-3.5 w-3.5" />} loading={busy === "start"} disabled={!!transitioning || s.status === "node_offline"} onClick={() => action("start")}>
                  {s.restartRequired ? "Apply settings and start" : "Start"}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      )}

      {actionError && <div className="mb-4"><ErrorBanner message={actionError} /></div>}

      <div className="mb-6 flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line" role="tablist">
        {TABS.filter(([, , permissions]) => permissions.some((permission) => access.has(permission))).map(([suffix, label]) => {
          const href = base + suffix;
          const active = suffix === "" ? pathname === base : pathname.startsWith(href);
          return (
            <Link key={label} href={href} role="tab" aria-selected={active}
              className={cx("-mb-px shrink-0 border-b-2 pb-2.5 text-[13px] transition-colors", active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
              {label}
            </Link>
          );
        })}
      </div>

      {s ? <McCtx.Provider value={{ server: s, refresh }}>{children}</McCtx.Provider> : <Skeleton className="h-64" />}

      <Modal open={confirmKill} onOpenChange={setConfirmKill} title="Kill the server process?"
        description="Stops it immediately without saving. Players lose anything since the last autosave. Use Stop for a normal shutdown."
        footer={<><Button variant="ghost" onClick={() => setConfirmKill(false)}>Cancel</Button><Button variant="danger" loading={busy === "kill"} onClick={() => action("kill")}>Kill</Button></>}>
        <p className="text-[13px] text-muted">Only use this if the server is stuck and won&apos;t respond to Stop.</p>
      </Modal>
    </>
  );
}
