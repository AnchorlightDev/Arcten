"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, ChevronRight, KeyRound, Plus, RefreshCw, Stethoscope, Trash2, Unlink, XCircle } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { MC_BUSY, McStatusBadge } from "@/components/mc-status";
import { NetworkTopology } from "@/components/network-topology";
import { Badge, Button, cx, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useResourceAccess } from "@/lib/resource-access";
import { useOrg } from "@/lib/org";

type Check = { id: string; target: string; label: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };

export default function NetworkPage() {
  const { networkId } = useParams<{ networkId: string }>();
  const { org } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const params = { path: { orgId: org.id, networkId } };
  const q = useQuery({
    queryKey: ["mc-network", networkId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}", { params })),
    refetchInterval: (x) => (x.state.data && [x.state.data.proxy, ...x.state.data.backends].some((m) => m && MC_BUSY.includes(m.status)) ? 1500 : 5000),
  });
  const access = useResourceAccess("minecraft_network", networkId);
  const reload = () => qc.invalidateQueries({ queryKey: ["mc-network", networkId] });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<{ checks: Check[]; checkedAt: string } | null>(null);
  const [order, setOrder] = useState<string[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<null | "rotate" | "delete" | { detach: string; name: string }>(null);
  const [slug, setSlug] = useState("");
  const [motd, setMotd] = useState<string | null>(null);

  const n = q.data;
  useEffect(() => { if (n && order === null) setOrder(n.tryOrder); }, [n, order]);
  useEffect(() => { if (n?.proxy && motd === null) setMotd(n.proxy.properties.motd ?? ""); }, [n, motd]);

  if (q.error instanceof ArctenApiError && q.error.status === 404) {
    return <div className="card px-6 py-14 text-center"><h1 className="text-sm font-semibold">Network not found</h1><Link href="/networks" className="mt-4 inline-block text-sm text-accent-text hover:underline">Back to networks</Link></div>;
  }
  if (q.isError) return <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  if (!n) return <Skeleton className="h-96" />;

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError(null);
    try { await fn(); await reload(); return true; } catch (e) { setError(errorMessage(e)); return false; } finally { setBusy(null); }
  }
  const diagnose = () => act("diagnose", async () => setChecks(await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}/diagnose", { params }))));
  const orderChanged = order && JSON.stringify(order) !== JSON.stringify(n.tryOrder);
  const move = (i: number, d: -1 | 1) => { const o = [...(order ?? [])]; [o[i], o[i + d]] = [o[i + d]!, o[i]!]; setOrder(o); };
  const manage = access.has("network.manage");
  const failing = checks?.checks.filter((c) => c.status !== "ok") ?? [];

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/networks" className="hover:text-fg">Minecraft Networks</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">{n.name}</span>
      </nav>
      <div className="mb-5 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5"><h1 className="text-xl font-semibold tracking-tight">{n.name}</h1>{n.proxy && <McStatusBadge status={n.proxy.status} />}</div>
          <div className="mt-1.5 text-sm text-muted">{n.projectName} · on <span className="font-mono text-xs">{n.node.name}</span>{n.playersOnline != null && <> · {n.playersOnline} player{n.playersOnline === 1 ? "" : "s"} online</>}</div>
        </div>
        <div className="flex flex-wrap gap-2">
          {manage && <Button icon={<Stethoscope className="h-3.5 w-3.5" />} loading={busy === "diagnose"} onClick={diagnose}>Check connections</Button>}
          {manage && <Button icon={<RefreshCw className="h-3.5 w-3.5" />} loading={busy === "apply"} onClick={() => act("apply", () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}/apply", { params })))}>Apply to all servers</Button>}
        </div>
      </div>
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <section className="card p-5" aria-labelledby="topo"><h2 id="topo" className="sr-only">Topology</h2>
            <NetworkTopology address={n.address} proxy={n.proxy} backends={n.backends} tryOrder={n.tryOrder} />
          </section>

          <section className="card" aria-labelledby="diag">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <h2 id="diag" className="text-[13px] font-semibold">Connection checks</h2>
              {checks && <span className="text-xs text-subtle">Checked {timeAgo(checks.checkedAt)} on {n.node.name}</span>}
            </div>
            {!checks ? (
              <p className="px-4 py-6 text-center text-[13px] text-muted">Run the checks to verify the proxy can reach every backend, forwarding is set up the same everywhere, backends are private, and players can reach the public port.</p>
            ) : (
              <>
                <div className={cx("flex items-center gap-2 px-4 py-2.5 text-[13px]", failing.some((c) => c.status === "fail") ? "bg-danger/[.06]" : failing.length ? "bg-warn/[.06]" : "bg-ok/[.06]")} role="status">
                  {failing.length ? <AlertTriangle className="h-4 w-4 text-warn" /> : <CheckCircle2 className="h-4 w-4 text-ok" />}
                  {failing.length ? `${failing.length} of ${checks.checks.length} checks need attention.` : `All ${checks.checks.length} checks passed.`}
                </div>
                <ul className="divide-y divide-line">
                  {[...checks.checks].sort((a, b) => (a.status === "ok" ? 1 : 0) - (b.status === "ok" ? 1 : 0)).map((c, i) => (
                    <li key={i} className="flex gap-3 px-4 py-2.5 text-[13px]">
                      {c.status === "ok" ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-label="Passed" /> : c.status === "warn" ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-label="Warning" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-label="Failed" />}
                      <div className="min-w-0"><div>{c.label}</div><div className="text-xs text-muted">{c.detail}</div>{c.fix && c.status !== "ok" && <div className="mt-0.5 text-xs text-accent-text">{c.fix}</div>}</div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </div>

        <aside className="space-y-6">
          <section className="card" aria-labelledby="order">
            <h2 id="order" className="border-b border-line px-4 py-3 text-[13px] font-semibold">Join order</h2>
            <ol className="space-y-1 p-3">
              {(order ?? []).map((o, i) => (
                <li key={o} className="flex items-center gap-2 rounded border border-line px-2.5 py-1.5 text-[13px]">
                  <span className="w-5 text-xs text-subtle">{i + 1}.</span><span className="flex-1 font-mono">{o}</span>
                  {manage && <>
                    <button type="button" aria-label={`Move ${o} up`} disabled={i === 0} onClick={() => move(i, -1)} className="grid h-6 w-6 place-items-center rounded hover:bg-raised disabled:opacity-30"><ArrowUp className="h-3.5 w-3.5" /></button>
                    <button type="button" aria-label={`Move ${o} down`} disabled={i === (order?.length ?? 0) - 1} onClick={() => move(i, 1)} className="grid h-6 w-6 place-items-center rounded hover:bg-raised disabled:opacity-30"><ArrowDown className="h-3.5 w-3.5" /></button>
                  </>}
                </li>
              ))}
              {n.backends.filter((b) => !(order ?? []).includes(b.network?.backendName ?? "")).map((b) => (
                <li key={b.id} className="flex items-center gap-2 px-2.5 py-1 text-xs text-subtle">
                  <span className="flex-1 font-mono">{b.network?.backendName}</span>
                  {manage && <button type="button" className="text-accent-text hover:underline" onClick={() => setOrder([...(order ?? []), b.network!.backendName!])}>Add to order</button>}
                </li>
              ))}
            </ol>
            {orderChanged && (
              <div className="flex justify-end gap-2 border-t border-line px-3 py-2">
                <Button size="sm" variant="ghost" onClick={() => setOrder(n.tryOrder)}>Undo</Button>
                <Button size="sm" variant="primary" loading={busy === "order"} onClick={() => act("order", () => unwrap(api.PATCH("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}", { params, body: { resourceVersion: n.resourceVersion, tryOrder: order! } })).then(() => setOrder(null)))}>Save order</Button>
              </div>
            )}
            <p className="border-t border-line px-4 py-2 text-2xs text-subtle">Saved changes reload the proxy in place. Connected players stay connected.</p>
          </section>

          <section className="card" aria-labelledby="bk">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <h2 id="bk" className="text-[13px] font-semibold">Backends</h2>
              {manage && <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding(true)}>Add</Button>}
            </div>
            <ul className="divide-y divide-line">
              {n.backends.map((b) => (
                <li key={b.id} className="flex items-center gap-2 px-4 py-2.5 text-[13px]">
                  <Link href={`/minecraft/${b.id}`} className="min-w-0 flex-1 hover:text-accent-text"><span className="font-mono">{b.network?.backendName}</span><span className="block truncate text-2xs text-subtle">{b.name} · {b.node?.name ?? "unplaced"}</span></Link>
                  {b.restartRequired && <Badge tone="warn">Apply</Badge>}
                  {manage && <button type="button" aria-label={`Detach ${b.network?.backendName}`} title="Detach (becomes a standalone server)" onClick={() => setConfirm({ detach: b.id, name: b.network?.backendName ?? b.name })} className="grid h-7 w-7 place-items-center rounded text-subtle hover:bg-raised hover:text-fg"><Unlink className="h-3.5 w-3.5" /></button>}
                </li>
              ))}
            </ul>
          </section>

          {manage && n.proxy && (
            <section className="card" aria-labelledby="set">
              <h2 id="set" className="border-b border-line px-4 py-3 text-[13px] font-semibold">Settings</h2>
              <div className="space-y-3 p-4">
                <Field label="Message of the day" htmlFor="nw-motd"><input id="nw-motd" className="input" value={motd ?? ""} onChange={(e) => setMotd(e.target.value)} /></Field>
                <div className="flex justify-end"><Button size="sm" variant="primary" loading={busy === "motd"} disabled={motd === (n.proxy.properties.motd ?? "")} onClick={() => act("motd", () => unwrap(api.PATCH("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}", { params, body: { resourceVersion: n.resourceVersion, motd: motd ?? "" } })))}>Save</Button></div>
                <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-xs">
                  <span className="text-muted"><KeyRound className="mr-1 inline h-3.5 w-3.5" />Forwarding secret last changed {timeAgo(n.secretRotatedAt)}</span>
                  <Button size="sm" onClick={() => setConfirm("rotate")}>Rotate</Button>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-xs">
                  <span className="text-muted">Delete the network and all its servers</span>
                  <Button size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => { setSlug(""); setConfirm("delete"); }}>Delete</Button>
                </div>
              </div>
            </section>
          )}
        </aside>
      </div>

      <AddBackend open={adding} onOpenChange={setAdding} networkId={n.id} proxyNodeId={n.node.id} onDone={() => { setAdding(false); void reload(); setOrder(null); }} />

      <Modal open={confirm === "rotate"} onOpenChange={(o) => !o && setConfirm(null)} title="Rotate the forwarding secret?" description="Arcten generates a new secret and restarts every server in the network (backends first, then the proxy) so they all use it. Players are disconnected briefly."
        footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button><Button variant="danger" loading={busy === "rotate"} onClick={async () => { if (await act("rotate", () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}/rotate-secret", { params, body: { confirm: true } })))) setConfirm(null); }}>Rotate and restart</Button></>}>
        <p className="text-[13px] text-muted">Rotate if you think the secret leaked, for example if a backend&apos;s files were shared.</p>
      </Modal>
      <Modal open={typeof confirm === "object" && confirm !== null} onOpenChange={(o) => !o && setConfirm(null)} title={`Detach ${typeof confirm === "object" && confirm ? confirm.name : ""}?`}
        description="It leaves the network and becomes a standalone server: it gets its own public port, online-mode turns back on, and the proxy stops sending players to it. It restarts if it's running."
        footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button><Button variant="primary" loading={busy === "detach"} onClick={async () => { if (typeof confirm === "object" && confirm && (await act("detach", () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}/backends/{serverId}", { params: { path: { ...params.path, serverId: confirm.detach } } }))))) { setConfirm(null); setOrder(null); } }}>Detach</Button></>}>
        <span />
      </Modal>
      <Modal open={confirm === "delete"} onOpenChange={(o) => !o && setConfirm(null)} title={`Delete ${n.name}?`} description="Deletes the proxy and every backend, including their worlds, files and backups. This can't be undone."
        footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button><Button variant="danger" loading={busy === "delete"} disabled={slug !== n.slug} onClick={async () => { if (await act("delete", () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}", { params, body: { confirmSlug: slug } })))) { await qc.invalidateQueries({ queryKey: ["mc-networks", org.id] }); router.push("/networks"); } }}>Delete forever</Button></>}>
        <Field label={`Type ${n.slug} to confirm`} htmlFor="nw-del"><input id="nw-del" className="input font-mono text-xs" value={slug} onChange={(e) => setSlug(e.target.value)} autoComplete="off" /></Field>
      </Modal>
    </>
  );
}

function AddBackend({ open, onOpenChange, networkId, proxyNodeId, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; networkId: string; proxyNodeId: string; onDone: () => void }) {
  const { org } = useOrg();
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [name, setName] = useState("");
  const [backendNodeId, setBackendNodeId] = useState("");
  const [version, setVersion] = useState("");
  const [mem, setMem] = useState("2");
  const [serverId, setServerId] = useState("");
  const [eula, setEula] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const servers = useQuery({ queryKey: ["mc-servers", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers", { params: { path: { orgId: org.id }, query: {} } })), enabled: open });
  const nodes = useQuery({ queryKey: ["minecraft-network-nodes", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/network-nodes", { params: { path: { orgId: org.id } } })), enabled: open });
  const paper = useQuery({ queryKey: ["mc-versions", org.id, "paper"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/versions", { params: { path: { orgId: org.id }, query: { software: "paper" } } })), enabled: open, retry: false });
  useEffect(() => { if (paper.data?.latest && !version) setVersion(paper.data.latest); }, [paper.data?.latest, version]);
  const proxyNode = nodes.data?.items.find((node) => node.id === proxyNodeId);
  const candidates = (servers.data?.items ?? []).filter((s) => {
    if (s.network || s.kind !== "server" || !s.node?.connected || !s.node.id || s.software === "vanilla") return false;
    if (s.node.id === proxyNodeId) return true;
    const backendNode = nodes.data?.items.find((node) => node.id === s.node!.id);
    return !!proxyNode?.wireguardRouting && !!backendNode?.wireguardRouting;
  });
  async function add() {
    setBusy(true); setError(null);
    try {
      const body = mode === "existing" ? { serverId, backendName: name } : { backendName: name, ...(backendNodeId ? { nodeId: backendNodeId } : {}), software: "paper" as const, version, memoryBytes: Math.round(Number(mem) * 1024) * 1024 * 1024, cpuMillis: 1000, acceptEula: true as const };
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/networks/{networkId}/backends", { params: { path: { orgId: org.id, networkId } }, body: body as never }));
      setName(""); setServerId(""); setBackendNodeId(""); setEula(false);
      onDone();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  const valid = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) && (mode === "existing" ? !!serverId : !!version && eula);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Add a backend"
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={busy} disabled={!valid} onClick={add}>Add backend</Button></>}>
      <div className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Backend source">
          {([["new", "New Paper server"], ["existing", "Existing server"]] as const).map(([v, l]) => (
            <button key={v} type="button" role="radio" aria-checked={mode === v} onClick={() => setMode(v)} className={cx("rounded border px-3 py-2 text-[13px]", mode === v ? "border-accent bg-accent/[.07]" : "border-line-strong text-muted")}>{l}</button>
          ))}
        </div>
        <Field label="Backend name" htmlFor="ab-name" hint="What players type in /server, e.g. minigames"><input id="ab-name" className="input font-mono text-xs" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} /></Field>
        {mode === "new" ? <>
          <Field label="Run on node" htmlFor="ab-node" hint="Remote nodes require active WireGuard workload routing on both nodes.">
            <select id="ab-node" className="input" value={backendNodeId} onChange={(event) => setBackendNodeId(event.target.value)}>
              <option value="">Same as proxy ({proxyNode?.name ?? "proxy node"})</option>
              {nodes.data?.items.map((node) => {
                const remote = node.id !== proxyNodeId;
                const allowed = node.connected && (!remote || (!!proxyNode?.wireguardRouting && node.wireguardRouting));
                return <option key={node.id} value={node.id} disabled={!allowed}>{node.name}{!node.connected ? " · offline" : remote && !allowed ? " · WireGuard required" : ""}</option>;
              })}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Paper version" htmlFor="ab-ver">
              {paper.data ? <select id="ab-ver" className="input" value={version} onChange={(e) => setVersion(e.target.value)}>{paper.data.versions.map((v) => <option key={v.id}>{v.id}</option>)}</select>
                : <input id="ab-ver" className="input font-mono text-xs" value={version} onChange={(e) => setVersion(e.target.value)} />}
            </Field>
            <Field label="Memory (GiB)" htmlFor="ab-mem"><input id="ab-mem" className="input" value={mem} onChange={(e) => setMem(e.target.value)} /></Field>
          </div>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={eula} onChange={(e) => setEula(e.target.checked)} /> I accept the Minecraft EULA for this server</label>
        </> : (
          <Field label="Server" htmlFor="ab-srv" hint="Standalone Paper/Purpur servers on this node or a WireGuard-connected node. It loses its public port and restarts.">
            <select id="ab-srv" className="input" value={serverId} onChange={(e) => setServerId(e.target.value)}>
              <option value="">{candidates.length ? "Choose…" : "No eligible servers on a reachable node"}</option>
              {candidates.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.softwareName} {s.version} · {s.node?.name})</option>)}
            </select>
          </Field>
        )}
      </div>
    </Modal>
  );
}
