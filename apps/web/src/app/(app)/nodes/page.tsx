"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCircle2, Copy, Loader2, Plus, Server, ShieldAlert, Wand2, X, ArrowUpCircle, Network } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { CapacityBar, fmtBytes, fmtCpu, fmtPct } from "@/components/charts";
import { NodeStatusBadge, ROLE_LABEL } from "@/components/node-status";
import { Badge, Button, cx, EmptyState, ErrorBanner, Field, Modal, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const ROLES = ["general", "web", "minecraft", "proxy", "database", "build"] as const;
type Role = (typeof ROLES)[number];

export default function NodesPage() {
  const { user } = useOrg();
  const platform = user.platformRole !== "none";
  const [adding, setAdding] = useState(false);
  const [wireguardBusy, setWireguardBusy] = useState(false);
  const [wireguardError, setWireguardError] = useState<string | null>(null);
  const [wireguardBatch, setWireguardBatch] = useState<string | null>(null);

  const nodes = useQuery({
    queryKey: ["nodes"],
    queryFn: () => unwrap(api.GET("/api/v1/nodes")),
    enabled: platform,
    refetchInterval: 5000,
  });
  const pending = useQuery({
    queryKey: ["enrollments"],
    queryFn: () => unwrap(api.GET("/api/v1/nodes/enrollment-tokens")),
    enabled: platform,
    refetchInterval: 10_000,
  });

  if (!platform) {
    return (
      <>
        <PageHeader title="Nodes" />
        <div className="card">
          <EmptyState icon={<ShieldAlert className="h-5 w-5" />} title="Platform administrators only" body="Nodes are shared infrastructure. Ask a Platform Administrator if you need access." />
        </div>
      </>
    );
  }

  const items = nodes.data?.items ?? [];
  const online = items.filter((n) => n.status === "online").length;
  const wireguardNodes = items.filter((n) => n.facts?.wireguardEnabled).length;

  async function reconcileWireGuard() {
    if (!window.confirm("Queue a full WireGuard mesh configuration for every opted-in node? Confirm UDP 51820 is allowed between the nodes first.")) return;
    setWireguardBusy(true);
    setWireguardError(null);
    setWireguardBatch(null);
    try {
      const result = await unwrap(api.POST("/api/v1/nodes/wireguard/reconcile"));
      setWireguardBatch(`${result.items.length} node updates queued · batch ${result.batchId}`);
    } catch (error) {
      setWireguardError(errorMessage(error));
    } finally {
      setWireguardBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Nodes"
        description={nodes.data ? `${items.length} node${items.length === 1 ? "" : "s"} · ${online} online` : "Machines that run your workloads."}
        actions={<div className="flex gap-2">
          {wireguardNodes > 0 && <Button loading={wireguardBusy} icon={<Network className="h-4 w-4" />} onClick={() => void reconcileWireGuard()}>Reconcile WireGuard ({wireguardNodes})</Button>}
          <Link href="/nodes/updates"><Button icon={<ArrowUpCircle className="h-4 w-4" />}>Agent updates{items.some((n) => n.updates.available) ? ` (${items.filter((n) => n.updates.available).length})` : ""}</Button></Link>
          <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setAdding(true)}>Add node</Button>
        </div>}
      />
      {wireguardError && <div className="mb-4"><ErrorBanner message={wireguardError} /></div>}
      {wireguardBatch && <p className="mb-4 text-xs text-subtle">{wireguardBatch}. The overlay provides node-to-node tunnels only; it does not route workloads.</p>}
      {nodes.isError && <div className="mb-4"><ErrorBanner message={errorMessage(nodes.error)} onRetry={() => nodes.refetch()} /></div>}

      {!nodes.data ? (
        <div className="grid gap-3 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-48" />)}</div>
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Server className="h-5 w-5" />}
            title="No nodes yet"
            body="Install the Arcten Agent on a Linux machine with Docker to start hosting workloads on it."
            action={<Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setAdding(true)}>Add your first node</Button>}
          />
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {items.map((n) => {
            const f = n.facts ?? {};
            const m = n.metrics ?? {};
            const stale = n.status !== "online";
            return (
              <Link key={n.id} href={`/nodes/${n.id}`} className="card group block p-4 transition-colors hover:border-line-strong">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[13px] font-semibold group-hover:text-accent-text">{n.name}</span>
                      <NodeStatusBadge status={n.status} />
                    </div>
                    <div className="mt-1 truncate text-xs text-subtle">
                      {f.os ?? "Unknown OS"}{f.cpuCores ? ` · ${f.cpuCores} cores` : ""}{f.memoryTotalBytes ? ` · ${fmtBytes(f.memoryTotalBytes)}` : ""}
                    </div>
                  </div>
                  <div className="flex flex-wrap justify-end gap-1">
                    {n.roles.map((r) => <Badge key={r}>{ROLE_LABEL[r]}</Badge>)}
                  </div>
                </div>
                <div className={cx("mt-4 space-y-3", stale && "opacity-60")}>
                  <CapacityBar label="CPU" used={m.cpuPercent != null && f.cpuCores ? (m.cpuPercent / 100) * f.cpuCores * 1000 : null} reserved={n.reserved.cpuMillis} total={f.cpuCores ? f.cpuCores * 1000 : null} format={fmtCpu} />
                  <CapacityBar label="Memory" used={m.memoryUsedBytes ?? null} reserved={n.reserved.memoryBytes} total={f.memoryTotalBytes ?? null} format={fmtBytes} />
                  <CapacityBar label="Disk" used={f.diskTotalBytes != null && m.diskFreeBytes != null ? f.diskTotalBytes - m.diskFreeBytes : null} reserved={n.reserved.diskBytes} total={f.diskTotalBytes ?? null} format={fmtBytes} />
                </div>
                <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-3 text-xs text-subtle">
                  <span>{n.containers.running} running · {n.containers.managed} managed</span>
                  <span className="font-mono">agent {n.agentVersion ?? "—"}</span>
                  {f.wireguardEnabled && <span className="font-mono">WireGuard {n.wireguardAddress ?? "address pending"} · {f.wireguardAvailable ? "ready" : "unavailable"}</span>}
                  {f.wireguardRoutingEnabled && <span className="font-mono">Workload routes · {f.wireguardRoutingConfigured ? "ready" : "not ready"}</span>}
                  {n.updates.available && !n.updates.hold && <Badge tone="accent">Update to {n.updates.available}</Badge>}
                  {n.updates.hold && <Badge>Version held</Badge>}
                  {m.cpuPercent != null && <span>CPU {fmtPct(m.cpuPercent)}</span>}
                  <span className="ml-auto">
                    {n.status === "online" && n.lastHeartbeatAt ? `Heartbeat ${timeAgo(n.lastHeartbeatAt)}` : n.disconnectedAt ? `Last seen ${timeAgo(n.disconnectedAt)}` : "Never connected"}
                  </span>
                </div>
                {stale && n.status !== "pending" && (
                  <p className="mt-2 text-2xs text-subtle">Showing last reported values. Workloads keep running while the agent is unreachable.</p>
                )}
              </Link>
            );
          })}
        </div>
      )}

      {pending.data && pending.data.items.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-[13px] font-semibold">Waiting to enroll</h2>
          <div className="card divide-y divide-line">
            {pending.data.items.map((p) => (
              <PendingRow key={p.id} id={p.id} name={p.name} expiresAt={p.expiresAt} />
            ))}
          </div>
        </section>
      )}

      {items.length > 0 && <PlacementCheck />}

      <AddNode open={adding} onOpenChange={setAdding} />
    </>
  );
}

function PendingRow({ id, name, expiresAt }: { id: string; name: string; expiresAt: string }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <Loader2 className="h-4 w-4 animate-spin text-subtle" aria-hidden />
      <span className="font-mono text-[13px]">{name}</span>
      <span className="text-xs text-subtle">token expires {new Date(expiresAt).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" })}</span>
      <Button size="sm" variant="ghost" className="ml-auto" loading={busy} icon={<X className="h-3.5 w-3.5" />}
        onClick={async () => {
          setBusy(true);
          await unwrap(api.DELETE("/api/v1/nodes/enrollment-tokens/{id}", { params: { path: { id } } })).catch(() => {});
          qc.invalidateQueries({ queryKey: ["enrollments"] });
        }}>
        Cancel
      </Button>
    </div>
  );
}

function CopyBlock({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="label">{label}</div>
      <div className="relative">
        <pre tabIndex={0} className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded border border-line-strong bg-bg p-3 pr-20 font-mono text-[11px] leading-relaxed text-fg">{value}</pre>
        <Button size="sm" className="absolute right-2 top-2" icon={copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
          onClick={() => navigator.clipboard?.writeText(value).then(() => setCopied(true), () => {})}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

function AddNode({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [roles, setRoles] = useState<Role[]>(["general"]);
  const [labels, setLabels] = useState("");
  const [publicIp, setPublicIp] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ installCommand: string; manualCommand: string; expiresAt: string; name: string } | null>(null);

  useEffect(() => {
    if (open) { setName(""); setRoles(["general"]); setLabels(""); setPublicIp(""); setErrors({}); setError(null); setIssued(null); }
  }, [open]);

  // Once a token exists, watch for the node to come online.
  const watch = useQuery({
    queryKey: ["nodes"],
    queryFn: () => unwrap(api.GET("/api/v1/nodes")),
    enabled: !!issued,
    refetchInterval: 2000,
  });
  const joined = issued && watch.data?.items.find((n) => n.name === issued.name);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null);
    try {
      const r = await unwrap(api.POST("/api/v1/nodes/enrollment-tokens", {
        body: {
          name,
          roles,
          labels: labels.split(",").map((s) => s.trim()).filter(Boolean),
          publicIp: publicIp.trim() || null,
        },
      }));
      setIssued({ ...r, name });
      qc.invalidateQueries({ queryKey: ["enrollments"] });
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else if (err instanceof ArctenApiError && err.body.code === "name_taken") setErrors({ name: err.message });
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={issued ? `Install the agent on ${issued.name}` : "Add a node"}
      description={issued ? "Run this on the machine as root. The token works once and expires in an hour." : "Requires a Linux host with Docker and Node.js 22+."}
      footer={issued ? <Button variant={joined ? "primary" : "secondary"} onClick={() => onOpenChange(false)}>{joined ? "Done" : "Close"}</Button> :
        <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="add-node" loading={busy}>Generate install command</Button></>}
    >
      {issued ? (
        <div className="space-y-4">
          <CopyBlock label="Install and enroll (systemd)" value={issued.installCommand} />
          <details className="text-xs text-muted">
            <summary className="cursor-pointer select-none">Already have the agent installed?</summary>
            <div className="mt-2"><CopyBlock label="Enroll only" value={issued.manualCommand} /></div>
          </details>
          <div className={cx("flex items-center gap-2.5 rounded border px-3 py-2.5 text-[13px]", joined ? "border-ok/30 bg-ok/[.07]" : "border-line bg-bg/50")} role="status" aria-live="polite">
            {joined ? (
              <><CheckCircle2 className="h-4 w-4 text-ok" /> <span><span className="font-medium">{issued.name}</span> {joined.status === "online" ? "is online." : "enrolled; waiting for its first heartbeat…"}</span></>
            ) : (
              <><Loader2 className="h-4 w-4 animate-spin text-subtle" /> <span className="text-muted">Waiting for the node to enroll…</span></>
            )}
          </div>
        </div>
      ) : (
        <form id="add-node" onSubmit={submit} className="space-y-4" noValidate>
          {error && <ErrorBanner message={error} />}
          <Field label="Node name" htmlFor="n-name" error={errors.name} hint="Lowercase letters, numbers and hyphens, e.g. orange-03">
            <input id="n-name" className="input font-mono" autoFocus value={name} onChange={(e) => setName(e.target.value.toLowerCase())} aria-invalid={!!errors.name} />
          </Field>
          <fieldset>
            <legend className="label">Roles <span className="font-normal text-subtle">(placement preferences)</span></legend>
            <div className="flex flex-wrap gap-1.5">
              {ROLES.map((r) => {
                const on = roles.includes(r);
                return (
                  <button type="button" key={r} aria-pressed={on} onClick={() => setRoles(on ? roles.filter((x) => x !== r) : [...roles, r])}
                    className={cx("h-7 rounded border px-2.5 text-xs transition-colors", on ? "border-accent bg-accent/10 text-fg" : "border-line-strong text-muted hover:border-subtle")}>
                    {ROLE_LABEL[r]}
                  </button>
                );
              })}
            </div>
          </fieldset>
          <Field label="Labels" htmlFor="n-labels" error={errors.labels} hint="Optional, comma-separated: ssd, region-orange">
            <input id="n-labels" className="input" value={labels} onChange={(e) => setLabels(e.target.value)} />
          </Field>
          <Field label="Public IP" htmlFor="n-ip" error={errors.publicIp} hint="Leave blank to detect it automatically from where the agent connects. Set it only to override (e.g. a separate public address).">
            <input id="n-ip" className="input font-mono" value={publicIp} onChange={(e) => setPublicIp(e.target.value)} placeholder="Auto-detected" />
          </Field>
        </form>
      )}
    </Modal>
  );
}

function PlacementCheck() {
  const [cpu, setCpu] = useState("2");
  const [mem, setMem] = useState("4");
  const [port, setPort] = useState("25565");
  const [role, setRole] = useState<Role | "">("minecraft");
  const [result, setResult] = useState<Awaited<ReturnType<typeof run>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function run() {
    return unwrap(api.POST("/api/v1/scheduler/explain", {
      body: {
        cpuMillis: Math.round(Number(cpu) * 1000),
        memoryBytes: Math.round(Number(mem) * 1024 ** 3),
        ports: port ? [{ port: Number(port), protocol: "tcp" as const }] : [],
        preferredRoles: role ? [role] : [],
      },
    }));
  }

  return (
    <section className="card mt-8" aria-labelledby="placement">
      <div className="border-b border-line px-4 py-3">
        <h2 id="placement" className="flex items-center gap-2 text-[13px] font-semibold"><Wand2 className="h-4 w-4 text-subtle" /> Placement check</h2>
        <p className="mt-0.5 text-xs text-muted">Ask the scheduler where a workload would go, and why. Nothing is deployed.</p>
      </div>
      <form className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-5" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setError(null);
        try { setResult(await run()); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
      }}>
        <Field label="CPU (vCPU)" htmlFor="pc-cpu"><input id="pc-cpu" className="input" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} /></Field>
        <Field label="Memory (GiB)" htmlFor="pc-mem"><input id="pc-mem" className="input" inputMode="decimal" value={mem} onChange={(e) => setMem(e.target.value)} /></Field>
        <Field label="TCP port" htmlFor="pc-port"><input id="pc-port" className="input" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} /></Field>
        <Field label="Preferred role" htmlFor="pc-role">
          <select id="pc-role" className="input" value={role} onChange={(e) => setRole(e.target.value as Role | "")}>
            <option value="">Any</option>
            {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
          </select>
        </Field>
        <div className="col-span-2 flex items-end sm:col-span-1"><Button type="submit" className="w-full" loading={busy}>Check</Button></div>
      </form>
      {error && <div className="px-4 pb-4"><ErrorBanner message={error} /></div>}
      {result && (
        <div className="border-t border-line">
          <div className={cx("flex items-center gap-2 px-4 py-2.5 text-[13px]", result.chosen ? "text-fg" : "text-danger")}>
            {result.chosen ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <X className="h-4 w-4" />}
            {result.chosen ? <>Would place on <span className="font-mono font-semibold">{result.chosen.nodeName}</span></> : "No node can host this workload."}
          </div>
          <ul className="divide-y divide-line border-t border-line">
            {result.candidates.map((c) => (
              <li key={c.nodeId} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2.5 text-xs">
                <span className="w-28 font-mono font-medium">{c.nodeName}</span>
                {c.eligible ? (
                  <span className="text-muted">Eligible · score {c.score}{c.freeAfter && ` · leaves ${fmtBytes(c.freeAfter.memoryBytes)} and ${fmtCpu(c.freeAfter.cpuMillis)}`}</span>
                ) : (
                  <span className="text-muted">{c.reasons.join(" · ")}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
