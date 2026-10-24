"use client";

import { useQuery } from "@tanstack/react-query";
import { Activity, AlertTriangle, Shield, XCircle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { fmtBytes, fmtCpu, fmtPct, fmtRate, TimeChart } from "@/components/charts";
import { Button, cx, ErrorBanner, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const WINDOWS = [[60, "1 h"], [360, "6 h"], [1440, "24 h"]] as const;

export default function MinecraftOverview() {
  const { server: s } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);
  const [minutes, setMinutes] = useState<number>(60);
  const [profileStarting, setProfileStarting] = useState(false);
  const [profileStarted, setProfileStarted] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [firewallBusy, setFirewallBusy] = useState(false);
  const [firewallError, setFirewallError] = useState<string | null>(null);
  const metrics = useQuery({
    queryKey: ["mc-metrics", s.id, minutes],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/metrics", { params: { path: { orgId: org.id, serverId: s.id }, query: { minutes } } })),
    refetchInterval: 10_000,
  });
  const diagnostics = useQuery({
    queryKey: ["mc-diagnostics", s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/diagnostics", { params: { path: { orgId: org.id, serverId: s.id } } })),
    enabled: access.has("service.logs.view") && ["failed", "crashed", "unknown"].includes(s.status),
  });
  const spectrumFirewall = useQuery({
    queryKey: ["mc-spectrum-firewall", org.id, s.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/cloudflare-firewall", { params: { path: { orgId: org.id, serverId: s.id } } })),
    enabled: access.has("service.view"),
    refetchInterval: 30_000,
  });
  const pts = metrics.data?.points ?? [];
  const dataUsage = metrics.data?.dataUsage;
  const usagePoints = dataUsage?.points ?? [];
  const latestUsage = usagePoints.at(-1);
  const latestTick = [...pts].reverse().find((point) => point.tps1m != null || point.tps5m != null || point.tps15m != null || point.msptMean != null || point.msptMin != null || point.msptMedian != null || point.msptP95 != null || point.msptMax != null);

  async function startSparkProfile() {
    setProfileStarting(true);
    setProfileError(null);
    setProfileStarted(false);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/console", {
        params: { path: { orgId: org.id, serverId: s.id } },
        body: { command: "spark profiler start --timeout 60" },
      }));
      setProfileStarted(true);
    } catch (err) {
      setProfileError(errorMessage(err));
    } finally {
      setProfileStarting(false);
    }
  }

  async function setSpectrumFirewall(enabled: boolean) {
    const message = enabled
      ? `Enable origin filtering for this ${s.edition === "bedrock" ? "Bedrock UDP" : "Java TCP"} game port? Configure a Cloudflare Spectrum application to this origin first and confirm your account supports this protocol. Direct connections that bypass Spectrum will be blocked.`
      : "Disable origin filtering? This will allow direct connections to the game port again.";
    if (!window.confirm(message)) return;
    setFirewallBusy(true);
    setFirewallError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/cloudflare-firewall", {
        params: { path: { orgId: org.id, serverId: s.id } },
        body: enabled ? { enabled: true, confirmSpectrumConfigured: true } : { enabled: false, confirmDirectExposure: true },
      }));
      await spectrumFirewall.refetch();
    } catch (err) {
      setFirewallError(errorMessage(err));
    } finally {
      setFirewallBusy(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {s.lastError && ["failed", "crashed", "unknown"].includes(s.status) && (
          <div className="flex items-start gap-2.5 rounded-md border border-danger/30 bg-danger/[.07] px-3 py-2.5 text-[13px]" role="alert">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" /><span>{s.lastError}</span>
          </div>
        )}
        {diagnostics.data && ["failed", "crashed", "unknown"].includes(s.status) && (
          <section className="card space-y-3 px-4 py-3" aria-labelledby="mc-diagnostics-title">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warn" />
              <h2 id="mc-diagnostics-title" className="text-[13px] font-semibold">Crash diagnostics</h2>
              <span className="text-xs text-muted">Advisory findings from recent console output</span>
            </div>
            {diagnostics.data.findings.map((finding) => (
              <article key={finding.code} className="rounded-md border border-line bg-raised/40 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[13px] font-medium">{finding.title}</h3>
                  <span className="rounded border border-line px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted">{finding.confidence} confidence</span>
                </div>
                <p className="mt-1 text-xs text-muted">{finding.explanation}</p>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-xs">
                  {finding.actions.map((action) => <li key={action}>{action}</li>)}
                </ul>
              </article>
            ))}
          </section>
        )}
        {s.restartRequired && (
          <div className="flex items-start gap-2.5 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
            <span>Settings changed since the server last started. They apply the next time you start or restart it.</span>
          </div>
        )}

        {s.edition !== "bedrock" && ["paper", "purpur", "fabric", "forge", "neoforge", "custom"].includes(s.software) && access.has("service.console") && (
          <section className="card flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <Activity className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
              <div>
                <h2 className="text-[13px] font-semibold">Spark performance profile</h2>
                <p className="mt-0.5 text-xs text-muted">Capture a 60-second CPU profile to identify what is slowing ticks. Spark must be installed and enabled; it uploads the report to spark.lucko.me.</p>
                {profileStarted && <p className="mt-1 text-xs text-ok">Profile started. Open the console to follow progress and view the Spark report link when it finishes.</p>}
                {profileError && <div className="mt-2"><ErrorBanner message={profileError} /></div>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {profileStarted && <Link href={`/minecraft/${s.id}/console`} className="text-xs text-accent-text hover:underline">Open console</Link>}
              <Button icon={<Activity className="h-3.5 w-3.5" />} loading={profileStarting} disabled={s.status !== "running"} onClick={() => void startSparkProfile()}>
                Capture profile
              </Button>
            </div>
          </section>
        )}

        <section className="card grid grid-cols-2 divide-line sm:grid-cols-4 sm:divide-x">
          {[
            ["Players", s.status === "running" && s.playersOnline != null ? `${s.playersOnline} / ${s.playersMax}` : "—"],
            ["Version", s.reportedVersion ?? s.version],
            ["Up since", s.status === "running" && s.startedAt ? timeAgo(s.startedAt) : "—"],
            [s.edition === "bedrock" ? "Edition" : "Java", s.edition === "bedrock" ? "Bedrock" : String(s.javaVersion ?? "—")],
          ].map(([k, v]) => (
            <div key={k} className="px-4 py-3">
              <div className="text-xs text-muted">{k}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{v}</div>
            </div>
          ))}
        </section>

        {latestTick && (
          <section className="card px-4 py-3" aria-label="Latest tick performance">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[13px] font-semibold">Latest tick performance</h2>
              <span className="text-2xs text-subtle">Tick sample {timeAgo(latestTick.tickAt ?? latestTick.at)}</span>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
              {[
                ["TPS · 1m", latestTick.tps1m, (value: number) => value.toFixed(1)],
                ["TPS · 5m", latestTick.tps5m, (value: number) => value.toFixed(1)],
                ["TPS · 15m", latestTick.tps15m, (value: number) => value.toFixed(1)],
                ["Mean MSPT · /mspt", latestTick.msptMean, (value: number) => `${value.toFixed(1)} ms`],
                ["Min MSPT", latestTick.msptMin, (value: number) => `${value.toFixed(1)} ms`],
                ["Median MSPT", latestTick.msptMedian, (value: number) => `${value.toFixed(1)} ms`],
                ["P95 MSPT", latestTick.msptP95, (value: number) => `${value.toFixed(1)} ms`],
                ["Max MSPT", latestTick.msptMax, (value: number) => `${value.toFixed(1)} ms`],
              ].filter((item): item is [string, number, (value: number) => string] => item[1] != null).map(([label, value, format]) => (
                <div key={label}>
                  <div className="text-xs text-muted">{label}</div>
                  <div className="mt-0.5 text-lg font-semibold tabular-nums">{format(value)}</div>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="card">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-[13px] font-semibold">Activity</h2>
            <div className="flex gap-1" role="group" aria-label="Time window">
              {WINDOWS.map(([m, l]) => (
                <button key={m} type="button" aria-pressed={minutes === m} onClick={() => setMinutes(m)}
                  className={cx("rounded px-2 py-0.5 text-xs", minutes === m ? "bg-raised text-fg" : "text-muted hover:text-fg")}>{l}</button>
              ))}
            </div>
          </div>
          {pts.length < 2 ? (
            <p className="px-4 py-8 text-center text-[13px] text-muted">
              {s.status === "running" ? "Collecting samples. The node reports every 10 seconds." : "No samples in this window. Charts fill in while the server runs."}
            </p>
          ) : (
            <div className="grid gap-4 p-4">
              <TimeChart title="Players online" points={pts.map((p) => ({ t: p.at, v: p.players }))} format={(v) => String(Math.round(v))} />
              <TimeChart title="CPU (% of one core)" points={pts.map((p) => ({ t: p.at, v: p.cpuPercent }))} format={fmtPct} />
              <TimeChart title="Memory" points={pts.map((p) => ({ t: p.at, v: p.memoryUsedBytes }))} format={fmtBytes} max={s.memoryBytes} />
              {pts.some((p) => p.networkRxBytesPerSecond != null) && <TimeChart title="Network received" points={pts.map((p) => ({ t: p.at, v: p.networkRxBytesPerSecond }))} format={fmtRate} />}
              {pts.some((p) => p.networkTxBytesPerSecond != null) && <TimeChart title="Network sent" points={pts.map((p) => ({ t: p.at, v: p.networkTxBytesPerSecond }))} format={fmtRate} />}
              {pts.some((p) => p.tps1m != null) && <TimeChart title="TPS (1 minute)" points={pts.filter((p) => p.tps1m != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.tps1m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.tps5m != null) && <TimeChart title="TPS (5 minutes)" points={pts.filter((p) => p.tps5m != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.tps5m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.tps15m != null) && <TimeChart title="TPS (15 minutes)" points={pts.filter((p) => p.tps15m != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.tps15m! }))} format={(v) => v.toFixed(1)} max={20} />}
              {pts.some((p) => p.msptMean != null) && <TimeChart title="Mean MSPT (last 100 ticks)" points={pts.filter((p) => p.msptMean != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.msptMean! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptMin != null) && <TimeChart title="MSPT minimum (last 100 ticks)" points={pts.filter((p) => p.msptMin != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.msptMin! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptMedian != null) && <TimeChart title="MSPT median (last 100 ticks)" points={pts.filter((p) => p.msptMedian != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.msptMedian! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptP95 != null) && <TimeChart title="MSPT (95th percentile, last 100 ticks)" points={pts.filter((p) => p.msptP95 != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.msptP95! }))} format={(v) => `${v.toFixed(1)} ms`} />}
              {pts.some((p) => p.msptMax != null) && <TimeChart title="MSPT maximum (last 100 ticks)" points={pts.filter((p) => p.msptMax != null).map((p) => ({ t: p.tickAt ?? p.at, v: p.msptMax! }))} format={(v) => `${v.toFixed(1)} ms`} />}
            </div>
          )}
          <p className="border-t border-line px-4 py-2 text-2xs text-subtle">On Paper and Purpur, Arcten's ArctenMetrics plugin reports TPS (1, 5 and 15 minutes) and tick duration (mean, minimum, median, p95 and maximum over the last 100 ticks) without using the console. It's installed when the server starts. Fabric, Forge and custom jars report through Spark's console commands when Spark is installed.</p>
        </section>
      </div>

      <aside>
        <h2 className="mb-2 text-[13px] font-semibold">Configuration</h2>
        <dl className="card divide-y divide-line text-[13px]">
          {[
            ["Software", `${s.softwareName} ${s.version}${s.build ? ` #${s.build}` : ""}`],
            ["Memory", fmtBytes(s.memoryBytes)],
            ["Disk reservation", fmtBytes(s.diskBytes)],
            ["CPU", fmtCpu(s.cpuMillis)],
            ["Port", `${s.port ?? "—"}${s.edition === "bedrock" ? " / UDP" : ""}`],
            ...(s.edition === "bedrock" ? [] : [["JVM flags", s.jvmPreset === "aikar" ? "Aikar's" : "Defaults"] as [string, string]]),
            ["Node", s.node ? `${s.node.name}${s.node.connected ? "" : " (offline)"}` : "—"],
            ["EULA accepted", new Date(s.eulaAcceptedAt).toLocaleDateString("en-AU", { dateStyle: "medium" })],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 px-4 py-2"><dt className="text-muted">{k}</dt><dd className="text-right font-mono text-xs">{v}</dd></div>
          ))}
        </dl>
        {["java", "bedrock"].includes(s.edition) && s.kind === "server" && !s.network && s.port != null && access.has("protection.manage") && (
          <section className="card mt-4 px-4 py-3" aria-label="Cloudflare Spectrum origin protection">
            <div className="flex items-start gap-2.5">
              <Shield className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[13px] font-semibold">Cloudflare Spectrum</h2>
                  <span className="text-2xs text-muted">{spectrumFirewall.data?.state?.replaceAll("_", " ") ?? (spectrumFirewall.isLoading ? "Loading…" : "Unknown")}</span>
                </div>
                <p className="mt-1 text-xs text-muted">Restricts this {s.edition === "bedrock" ? "Bedrock UDP" : "Java TCP"} game port to Cloudflare&apos;s published IPv4 ranges. Configure Spectrum separately in Cloudflare first; UDP availability depends on your Spectrum plan. Arcten does not verify that Spectrum is routing this origin.</p>
                {firewallError && <div className="mt-2"><ErrorBanner message={firewallError} /></div>}
                <div className="mt-3 flex justify-end">
                  {spectrumFirewall.data?.enabled
                    ? <Button size="sm" variant="danger" loading={firewallBusy} disabled={!s.node?.connected} onClick={() => void setSpectrumFirewall(false)}>Allow direct origin access</Button>
                    : <Button size="sm" icon={<Shield className="h-3.5 w-3.5" />} loading={firewallBusy} disabled={!s.node?.connected} onClick={() => void setSpectrumFirewall(true)}>Enable origin filtering</Button>}
                </div>
              </div>
            </div>
          </section>
        )}
        <section className="card mt-4 px-4 py-3" aria-label="Persistent world storage usage">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-[13px] font-semibold">World storage</h2>
              {latestUsage ? <p className="mt-0.5 text-2xs text-subtle">Sampled {timeAgo(latestUsage.at)}</p> : <p className="mt-0.5 text-2xs text-subtle">Waiting for an XFS quota sample</p>}
            </div>
            <span className="text-xs text-muted">Hard limit</span>
          </div>
          {latestUsage ? (
            <div className="mt-3 space-y-3">
              <div>
                <div className="flex justify-between gap-2 text-xs"><span className="text-muted">Bytes</span><span className="tabular-nums">{fmtBytes(latestUsage.usedBytes)} / {fmtBytes(dataUsage!.byteLimit)}</span></div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-raised"><div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, latestUsage.usedBytes / dataUsage!.byteLimit * 100)}%` }} /></div>
              </div>
              <div>
                <div className="flex justify-between gap-2 text-xs"><span className="text-muted">Files and folders</span><span className="tabular-nums">{latestUsage.inodeCount.toLocaleString()} / {dataUsage!.inodeLimit.toLocaleString()}</span></div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-raised"><div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, latestUsage.inodeCount / dataUsage!.inodeLimit * 100)}%` }} /></div>
              </div>
              {usagePoints.length > 1 && <div className="space-y-3 pt-1">
                <TimeChart title="World data used" points={usagePoints.map((p) => ({ t: p.at, v: p.usedBytes }))} format={fmtBytes} max={dataUsage!.byteLimit} />
                <TimeChart title="World files and folders" points={usagePoints.map((p) => ({ t: p.at, v: p.inodeCount }))} format={(value) => Math.round(value).toLocaleString()} max={dataUsage!.inodeLimit} />
              </div>}
            </div>
          ) : (
            <p className="mt-3 text-xs text-muted">Usage appears once the node reports a persistent XFS quota sample. The displayed reservation is {fmtBytes(s.diskBytes)}.</p>
          )}
        </section>
      </aside>
    </div>
  );
}
