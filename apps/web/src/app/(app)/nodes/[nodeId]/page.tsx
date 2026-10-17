"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Hammer, KeyRound, LogOut, Play, RotateCw, ShieldOff, Square, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { OutcomeIcon } from "@/components/activity";
import { CapacityBar, fmtBytes, fmtCpu, fmtPct, fmtRate, TimeChart } from "@/components/charts";
import { NodeStatusBadge, ROLE_LABEL } from "@/components/node-status";
import { Badge, Button, cx, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";

type OpKind = "runtime.info" | "container.start" | "container.stop" | "container.restart" | "agent.rotate-certificate";

const OP_LABEL: Record<string, string> = {
  "runtime.info": "Runtime check",
  "container.start": "Start container",
  "container.stop": "Stop container",
  "container.restart": "Restart container",
  "agent.rotate-certificate": "Rotate certificate",
};

export default function NodePage() {
  const { nodeId } = useParams<{ nodeId: string }>();
  const qc = useQueryClient();
  const router = useRouter();
  const [minutes, setMinutes] = useState(60);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [removing, setRemoving] = useState(false);

  const q = useQuery({
    queryKey: ["node", nodeId],
    queryFn: () => unwrap(api.GET("/api/v1/nodes/{nodeId}", { params: { path: { nodeId } } })),
    refetchInterval: 3000,
  });
  const metrics = useQuery({
    queryKey: ["node-metrics", nodeId, minutes],
    queryFn: () => unwrap(api.GET("/api/v1/nodes/{nodeId}/metrics", { params: { path: { nodeId }, query: { minutes } } })),
    // Agents heartbeat every ~10s; poll a bit faster so a new sample shows promptly.
    refetchInterval: 5000,
  });
  const ops = useQuery({
    queryKey: ["node-ops", nodeId],
    queryFn: () => unwrap(api.GET("/api/v1/nodes/{nodeId}/operations", { params: { path: { nodeId }, query: { limit: 15 } } })),
    refetchInterval: (query) => (query.state.data?.items.some((o) => o.status === "queued" || o.status === "dispatched") ? 1000 : 5000),
  });

  if (q.error instanceof ArctenApiError && (q.error.status === 404 || q.error.status === 403)) {
    return (
      <div className="card px-6 py-14 text-center">
        <h1 className="text-sm font-semibold">{q.error.status === 404 ? "Node not found" : "Platform administrators only"}</h1>
        <Link href="/nodes" className="mt-4 inline-block text-sm text-accent-text hover:underline">Back to nodes</Link>
      </div>
    );
  }
  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  const n = q.data;
  const f = n?.facts ?? {};
  const m = n?.metrics ?? {};
  const busyOps = new Set((ops.data?.items ?? []).filter((o) => o.status === "queued" || o.status === "dispatched").map((o) => `${o.kind}:${(o.params as { containerId?: string }).containerId ?? ""}`));

  async function runOp(kind: OpKind, params: Record<string, unknown> = {}) {
    setActionError(null);
    try {
      await unwrap(api.POST("/api/v1/nodes/{nodeId}/operations", {
        params: { path: { nodeId } },
        body: { kind, params, idempotencyKey: crypto.randomUUID() } as never,
      }));
      qc.invalidateQueries({ queryKey: ["node-ops", nodeId] });
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }

  async function patch(body: { maintenance?: boolean; draining?: boolean; ingressFenced?: boolean }) {
    if (!n) return;
    setActionError(null);
    try {
      await unwrap(api.PATCH("/api/v1/nodes/{nodeId}", { params: { path: { nodeId } }, body: { resourceVersion: n.resourceVersion, ...body } }));
      qc.invalidateQueries({ queryKey: ["node", nodeId] });
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }

  const pts = metrics.data?.points ?? [];
  const online = n?.status !== "offline" && n?.status !== "pending";

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/nodes" className="hover:text-fg">Nodes</Link>
        <ChevronRight className="h-3 w-3" />
        <span className="font-mono text-muted">{n?.name ?? "…"}</span>
      </nav>

      {!n ? (
        <Skeleton className="h-20" />
      ) : (
        <div className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="font-mono text-xl font-semibold tracking-tight">{n.name}</h1>
              <NodeStatusBadge status={n.status} />
              {n.roles.map((r) => <Badge key={r}>{ROLE_LABEL[r]}</Badge>)}
              {n.labels.map((l) => <Badge key={l} tone="accent">{l}</Badge>)}
            </div>
            <p className="mt-1.5 text-sm text-muted">
              {f.hostname ?? "—"} · {f.os ?? "Unknown OS"} · agent {n.agentVersion ?? "—"} ·{" "}
              {n.status === "online" && n.lastHeartbeatAt ? `heartbeat ${timeAgo(n.lastHeartbeatAt)}` : n.disconnectedAt ? `last seen ${timeAgo(n.disconnectedAt)}` : "never connected"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {n.maintenance ? (
              <Button icon={<Hammer className="h-3.5 w-3.5" />} onClick={() => patch({ maintenance: false })}>Exit maintenance</Button>
            ) : (
              <>
                <Button icon={<Hammer className="h-3.5 w-3.5" />} onClick={() => patch({ maintenance: true })}>Maintenance</Button>
                <Button icon={<LogOut className="h-3.5 w-3.5" />} onClick={() => patch({ draining: true })} title="Stop new placements and move stateless workloads off">Drain</Button>
              </>
            )}
            <Button icon={<KeyRound className="h-3.5 w-3.5" />} disabled={!online} onClick={() => runOp("agent.rotate-certificate")}>Rotate certificate</Button>
            <Button variant="danger" icon={<ShieldOff className="h-3.5 w-3.5" />} onClick={() => setRevoking(true)}>Revoke</Button>
            <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setRemoving(true)}>Remove</Button>
          </div>
        </div>
      )}

      {actionError && <div className="mb-4"><ErrorBanner message={actionError} /></div>}
      {n?.status === "offline" && (
        <div className="mb-4 rounded-md border border-warn/30 bg-warn/[.07] px-3 py-2.5 text-[13px]">
          The agent isn't connected. Values below are the last ones it reported. Containers on this node aren't affected and keep running; operations queue until it reconnects.
        </div>
      )}
      {n?.draining && (
        <div className="mb-4 rounded-md border border-line bg-bg/50 px-3 py-2.5 text-[13px] text-muted">
          Draining: no new workloads will be placed here. Existing workloads keep running; move them manually or configure recovery before taking this node offline.
        </div>
      )}

      {/* Capacity */}
      <section className="grid gap-3 lg:grid-cols-3" aria-label="Capacity">
        <div className="card space-y-3.5 p-4 lg:col-span-1">
          <h2 className="text-[13px] font-semibold">Capacity</h2>
          {n ? (
            <>
              <CapacityBar label="CPU in use" used={m.cpuPercent != null && f.cpuCores ? (m.cpuPercent / 100) * f.cpuCores * 1000 : null} reserved={n.reserved.cpuMillis} total={f.cpuCores ? f.cpuCores * 1000 : null} format={fmtCpu} />
              <CapacityBar label="Memory in use" used={m.memoryUsedBytes ?? null} reserved={n.reserved.memoryBytes} total={f.memoryTotalBytes ?? null} format={fmtBytes} />
              <CapacityBar label="Disk in use" used={f.diskTotalBytes != null && m.diskFreeBytes != null ? f.diskTotalBytes - m.diskFreeBytes : null} reserved={n.reserved.diskBytes} total={f.diskTotalBytes ?? null} format={fmtBytes} />
              <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-line pt-3 text-xs">
                <dt className="text-muted">Allocatable CPU</dt><dd className="text-right tabular-nums">{n.allocatable ? fmtCpu(n.allocatable.cpuMillis) : "—"}</dd>
                <dt className="text-muted">Allocatable memory</dt><dd className="text-right tabular-nums">{n.allocatable ? fmtBytes(n.allocatable.memoryBytes) : "—"}</dd>
                <dt className="text-muted">Reserved by workloads</dt><dd className="text-right tabular-nums">{fmtCpu(n.reserved.cpuMillis)} · {fmtBytes(n.reserved.memoryBytes)}</dd>
                <dt className="text-muted">System reserve</dt><dd className="text-right tabular-nums">{fmtCpu(n.systemReserved.cpuMillis)} · {fmtBytes(n.systemReserved.memoryBytes)}</dd>
                <dt className="text-muted">Overcommit</dt><dd className="text-right tabular-nums">{n.overcommit.cpu === 1 && n.overcommit.memory === 1 ? "Off" : `CPU ×${n.overcommit.cpu}, memory ×${n.overcommit.memory}`}</dd>
              </dl>
              <p className="text-2xs text-subtle">Allocatable = total − system reserve − workload reservations. The scheduler never places beyond it.</p>
            </>
          ) : <Skeleton className="h-40" />}
        </div>

        <div className="lg:col-span-2">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="text-[13px] font-semibold">Activity</h2>
              {online && (
                <span className="inline-flex items-center gap-1.5 text-2xs text-subtle" title={metrics.isFetching ? "Updating…" : "Live — refreshes automatically"}>
                  <span className="relative flex h-1.5 w-1.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-ok/60" />
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-ok" />
                  </span>
                  Live
                </span>
              )}
            </div>
            <div className="flex gap-0.5 rounded border border-line bg-surface p-0.5" role="group" aria-label="Time range">
              {[[15, "15m"], [60, "1h"], [360, "6h"], [1440, "24h"]].map(([v, l]) => (
                <button key={v} onClick={() => setMinutes(v as number)} aria-pressed={minutes === v}
                  className={cx("h-6 rounded px-2 text-2xs", minutes === v ? "bg-raised font-medium text-fg" : "text-muted hover:text-fg")}>{l}</button>
              ))}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <TimeChart title="CPU" points={pts.map((p) => ({ t: p.t, v: p.cpu }))} format={fmtPct} max={100} live={online} />
            <TimeChart title="Memory used" points={pts.map((p) => ({ t: p.t, v: p.memoryUsed }))} format={fmtBytes} max={f.memoryTotalBytes} live={online} />
            <TimeChart title="Network in" points={pts.map((p) => ({ t: p.t, v: p.rxBps }))} format={fmtRate} live={online} />
            <TimeChart title="Network out" points={pts.map((p) => ({ t: p.t, v: p.txBps }))} format={fmtRate} live={online} />
          </div>
        </div>
      </section>

      {/* Containers */}
      <section className="mt-6" aria-labelledby="containers">
        <div className="mb-2 flex items-baseline justify-between">
          <h2 id="containers" className="text-[13px] font-semibold">Containers</h2>
          <span className="text-xs text-subtle">Arcten only operates containers labelled <code className="font-mono">arcten.managed=true</code></span>
        </div>
        <div className="card overflow-x-auto">
          {!n ? <div className="p-4"><Skeleton className="h-16" /></div> : n.containerList.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted">{n.metrics?.runtimeAvailable === false ? "Docker isn't reachable on this node." : "No containers on this node."}</p>
          ) : (
            <table className="w-full min-w-[640px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr><th className="px-4 py-2.5 font-medium">Name</th><th className="px-4 py-2.5 font-medium">Image</th><th className="px-4 py-2.5 font-medium">State</th><th className="px-4 py-2.5 font-medium">Managed</th><th className="px-4 py-2.5 text-right font-medium">Actions</th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {n.containerList.map((c) => {
                  const id = c.id.slice(0, 12);
                  const pending = ["start", "stop", "restart"].some((k) => busyOps.has(`container.${k}:${id}`));
                  return (
                    <tr key={c.id}>
                      <td className="px-4 py-2.5"><div className="font-medium">{c.name}</div><div className="font-mono text-2xs text-subtle">{id}</div></td>
                      <td className="px-4 py-2.5 font-mono text-xs text-muted">{c.image}</td>
                      <td className="px-4 py-2.5"><Badge tone={c.state === "running" ? "ok" : c.state === "exited" ? "neutral" : "warn"}>{c.state}</Badge><div className="mt-0.5 text-2xs text-subtle">{c.status}</div></td>
                      <td className="px-4 py-2.5 text-xs">{c.managed ? <span className="text-fg">Yes</span> : <span className="text-subtle">No: read-only</span>}</td>
                      <td className="px-4 py-2.5">
                        {c.managed && online && (
                          <div className="flex justify-end gap-1">
                            {c.state !== "running" ? (
                              <Button size="sm" icon={<Play className="h-3 w-3" />} disabled={pending} onClick={() => runOp("container.start", { containerId: id })}>Start</Button>
                            ) : (
                              <>
                                <Button size="sm" icon={<RotateCw className="h-3 w-3" />} disabled={pending} onClick={() => runOp("container.restart", { containerId: id, timeoutSeconds: 30 })}>Restart</Button>
                                <Button size="sm" icon={<Square className="h-3 w-3" />} disabled={pending} onClick={() => runOp("container.stop", { containerId: id, timeoutSeconds: 30 })}>Stop</Button>
                              </>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        {/* Operations */}
        <section className="lg:col-span-3" aria-labelledby="ops">
          <div className="mb-2 flex items-center justify-between">
            <h2 id="ops" className="text-[13px] font-semibold">Operations</h2>
            <Button size="sm" variant="ghost" disabled={!online} onClick={() => runOp("runtime.info")}>Run runtime check</Button>
          </div>
          <div className="card divide-y divide-line">
            {!ops.data ? <div className="p-4"><Skeleton className="h-10" /></div> : ops.data.items.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted">No operations yet.</p>
            ) : ops.data.items.map((o) => (
              <div key={o.id} className="flex items-start gap-3 px-4 py-2.5 text-[13px]">
                <span className="mt-0.5">
                  {o.status === "succeeded" ? <OutcomeIcon outcome="success" /> : o.status === "failed" || o.status === "timed_out" ? <OutcomeIcon outcome="failure" /> : <RotateCw className="h-3.5 w-3.5 animate-spin text-subtle" aria-label="In progress" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div>
                    <span className="font-medium">{OP_LABEL[o.kind] ?? o.kind}</span>
                    {(o.params as { containerId?: string }).containerId && <span className="ml-1.5 font-mono text-xs text-subtle">{(o.params as { containerId: string }).containerId}</span>}
                  </div>
                  {o.error && <div className="mt-0.5 text-xs text-danger">{o.error}</div>}
                  {o.kind === "runtime.info" && o.status === "succeeded" && o.result != null && (
                    <div className="mt-0.5 text-xs text-muted">
                      Docker {(o.result as { serverVersion?: string }).serverVersion} · {(o.result as { running?: number }).running} running · cgroup v{(o.result as { cgroupVersion?: string }).cgroupVersion} · {(o.result as { storageDriver?: string }).storageDriver}
                    </div>
                  )}
                </div>
                <div className="shrink-0 text-right text-xs text-subtle">
                  <div className="capitalize">{o.status.replace("_", " ")}</div>
                  <div>{o.requestedBy ?? "system"} · {timeAgo(o.createdAt)}</div>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Facts + certificates */}
        <aside className="space-y-6 lg:col-span-2">
          <section aria-labelledby="facts">
            <h2 id="facts" className="mb-2 text-[13px] font-semibold">System</h2>
            <dl className="card divide-y divide-line text-[13px]">
              {([
                ["CPU", f.cpuModel ? `${f.cpuCores} × ${f.cpuModel}` : null],
                ["Memory", f.memoryTotalBytes ? fmtBytes(f.memoryTotalBytes) : null],
                ["Disk", f.diskTotalBytes ? `${fmtBytes(f.diskTotalBytes)} on ${f.diskPath}` : null],
                ["Writable-layer quota", f.storageQuotaSupported === true ? "Enforced" : f.storageQuotaSupported === false ? <span className="text-danger">Unavailable · {f.storageQuotaReason || "unsupported storage configuration"}</span> : null],
                ["Persistent-volume quota", f.persistentVolumeQuotaSupported === true ? "XFS project quotas available" : f.persistentVolumeQuotaSupported === false ? <span className="text-danger">Unavailable · {f.persistentVolumeQuotaReason || "unsupported filesystem configuration"}</span> : null],
                ["Database-volume quota", f.databaseVolumeQuotaSupported === true ? "XFS project quotas available" : f.databaseVolumeQuotaSupported === false ? <span className="text-danger">Unavailable · {f.databaseVolumeQuotaReason || "Docker data root must use XFS project quotas"}</span> : null],
                ["Kernel", f.kernel ? `${f.kernel} (${f.arch})` : null],
                ["Docker", f.dockerVersion || (f.runtimeError ? <span className="text-danger">Unavailable</span> : null)],
                ["Buildx", f.buildxAvailable === true ? f.buildxVersion : <span className="text-danger">Unavailable · Git builds cannot run here</span>],
                ["Internal IP", f.internalIps?.join(", ") || null],
                ["Public IP", n?.publicIp ?? "Not set"],
                ["Uptime", m.uptimeSeconds ? `${Math.floor(m.uptimeSeconds / 86400)}d ${Math.floor((m.uptimeSeconds % 86400) / 3600)}h` : null],
                ["Load (1m)", m.load1 != null ? m.load1.toFixed(2) : null],
              ] as [string, ReactNode][]).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 px-4 py-2">
                  <dt className="shrink-0 text-muted">{k}</dt>
                  <dd className="text-right">{v ?? <span className="text-subtle">—</span>}</dd>
                </div>
              ))}
            </dl>
          </section>
          {n && <UpdatesCard node={n} />}
          {n && <section className="card p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div><h2 className="text-[13px] font-semibold">Shared ingress fence</h2><p className="mt-1 max-w-xl text-xs text-muted">{n.ingressFenced ? `This node is attested for ingress source ${n.ingressFencedSourceIp ?? "unknown"}.` : "Failover stays disabled until this node's firewall blocks direct web traffic."}</p></div>
              <Button size="sm" variant={n.ingressFenced ? "secondary" : "primary"} onClick={() => void patch({ ingressFenced: !n.ingressFenced })}>{n.ingressFenced ? "Clear attestation" : "Attest firewall rule"}</Button>
            </div>
            <p className="mt-2 text-2xs text-subtle">Before attesting, restrict inbound TCP 80 and 443 on this node to the configured Arcten ingress source IP{n.ingressFencedSourceIp ? ` (${n.ingressFencedSourceIp})` : ""}. Keep agent gateway traffic unaffected. This is your firewall assertion; Arcten cannot verify provider rules. The attestation is invalidated if that IP changes.</p>
          </section>}
          <section aria-labelledby="certs">
            <h2 id="certs" className="mb-2 text-[13px] font-semibold">Certificates</h2>
            <div className="card divide-y divide-line">
              {(n?.certificates ?? []).map((c, i) => (
                <div key={c.serial} className="px-4 py-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-mono">{c.serial.slice(0, 16)}…</span>
                    {c.revokedAt ? <Badge tone="danger">Revoked</Badge> : new Date(c.notAfter) < new Date() ? <Badge>Expired</Badge> : i === 0 ? <Badge tone="ok">Current</Badge> : <Badge>Superseded</Badge>}
                    <span className="ml-auto capitalize text-subtle">{c.issuedReason}</span>
                  </div>
                  <div className="mt-1 text-subtle">
                    Valid until {new Date(c.notAfter).toLocaleDateString("en-AU", { dateStyle: "medium" })}
                    {c.revokedAt && ` · revoked ${timeAgo(c.revokedAt)}: ${c.revokeReason}`}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-2xs text-subtle">Mutual TLS identities from Arcten's internal CA. Agents rotate automatically at two-thirds of a certificate's lifetime.</p>
          </section>
        </aside>
      </div>

      {n && (
        <>
          <RevokeModal open={revoking} onOpenChange={setRevoking} nodeId={nodeId} name={n.name} onDone={() => qc.invalidateQueries({ queryKey: ["node", nodeId] })} />
          <RemoveModal open={removing} onOpenChange={setRemoving} nodeId={nodeId} name={n.name} onDone={() => { qc.invalidateQueries({ queryKey: ["nodes"] }); router.replace("/nodes"); }} />
        </>
      )}
    </>
  );
}

function UpdatesCard({ node: n }: { node: { id: string; name: string; agentVersion: string | null; resourceVersion: number; updates: { channel: "stable" | "beta"; hold: boolean; supported: boolean; available: string | null; lastRollback: { from: string; to: string; reason: string; at: string } | null } } }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const releases = useQuery({ queryKey: ["agent-releases"], queryFn: () => unwrap(api.GET("/api/v1/agent-releases")) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["node", n.id] });
  async function set(body: { updateChannel?: "stable" | "beta"; updateHold?: boolean }) {
    setBusy("set"); setError(null);
    try { await unwrap(api.PATCH("/api/v1/nodes/{nodeId}", { params: { path: { nodeId: n.id } }, body: { resourceVersion: n.resourceVersion, ...body } })); refresh(); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  async function updateNow() {
    const rel = releases.data?.items.find((r) => r.version === n.updates.available);
    if (!rel) return;
    setBusy("update"); setError(null);
    try {
      await unwrap(api.POST("/api/v1/agent-releases/{releaseId}/rollouts", { params: { path: { releaseId: rel.id } }, body: { nodeIds: [n.id] } }));
      setNote(`Updating to ${rel.version}. The node restarts its agent; workloads keep running.`);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  return (
    <section aria-labelledby="upd">
      <h2 id="upd" className="mb-2 text-[13px] font-semibold">Agent updates</h2>
      <div className="card space-y-3 p-4 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted">Version</span>
          <span className="font-mono text-xs">{n.agentVersion ?? "—"}{n.updates.available && <Badge tone="accent" className="ml-2">{n.updates.available} available</Badge>}</span>
        </div>
        {!n.updates.supported && <p className="rounded border border-warn/30 bg-warn/[.07] px-2.5 py-2 text-xs">This agent can&apos;t update itself yet. Re-run the installer on the node once to switch it to the self-updating launcher.</p>}
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="upd-channel" className="text-muted">Channel</label>
          <select id="upd-channel" className="input h-8 w-auto text-xs" value={n.updates.channel} disabled={busy === "set"} onChange={(e) => set({ updateChannel: e.target.value as "stable" | "beta" })}>
            <option value="stable">Stable</option><option value="beta">Beta (gets stable too)</option>
          </select>
        </div>
        <label className="flex items-start gap-2 text-xs text-muted">
          <input type="checkbox" className="mt-0.5" checked={n.updates.hold} disabled={busy === "set"} onChange={(e) => set({ updateHold: e.target.checked })} />
          <span>Hold at the current version. Automatic rollouts skip this node.</span>
        </label>
        {n.updates.lastRollback && (
          <p className="rounded border border-danger/30 bg-danger/[.07] px-2.5 py-2 text-xs">
            Rolled back from {n.updates.lastRollback.from} to {n.updates.lastRollback.to} {timeAgo(n.updates.lastRollback.at)}: {n.updates.lastRollback.reason}
          </p>
        )}
        {error && <ErrorBanner message={error} />}
        {note && <p className="text-xs text-ok" role="status">{note}</p>}
        {n.updates.available && n.updates.supported && (
          <Button size="sm" variant="primary" loading={busy === "update"} onClick={updateNow}>Update this node now</Button>
        )}
      </div>
    </section>
  );
}

function RevokeModal({ open, onOpenChange, nodeId, name, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; nodeId: string; name: string; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={`Revoke ${name}'s credentials?`}
      description="The agent is disconnected immediately and can't reconnect until the node is re-enrolled with a new token. Running containers are not touched."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" loading={busy} disabled={reason.trim().length < 3}
        onClick={async () => {
          setBusy(true); setError(null);
          try {
            await unwrap(api.POST("/api/v1/nodes/{nodeId}/revoke", { params: { path: { nodeId } }, body: { reason } }));
            onOpenChange(false); onDone();
          } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
        }}>Revoke credentials</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <Field label="Reason (recorded in the audit log)" htmlFor="rv-reason">
        <input id="rv-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. host decommissioned" />
      </Field>
    </Modal>
  );
}

function RemoveModal({ open, onOpenChange, nodeId, name, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; nodeId: string; name: string; onDone: () => void }) {
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={`Remove ${name}?`}
      description="Revokes its credentials, cancels queued operations and removes it from Arcten. Refused while workloads are placed on it. Containers already on the machine are left running."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" loading={busy} disabled={confirm !== name}
        onClick={async () => {
          setBusy(true); setError(null);
          try {
            await unwrap(api.DELETE("/api/v1/nodes/{nodeId}", { params: { path: { nodeId } }, body: { confirmName: confirm } }));
            onOpenChange(false); onDone();
          } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
        }}>Remove node</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <Field label={`Type ${name} to confirm`} htmlFor="rm-confirm">
        <input id="rm-confirm" className="input font-mono" autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </Field>
    </Modal>
  );
}
