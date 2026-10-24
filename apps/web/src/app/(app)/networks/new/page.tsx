"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, ChevronRight, ExternalLink, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, cx, ErrorBanner, Field, PageHeader } from "@/components/ui";
import { JarPicker } from "@/components/jar-picker";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

type Backend = { backendName: string; nodeId: string; software: "paper" | "purpur" | "custom" | "upload"; version: string; memGiB: string; cpu: string; customUrl: string; customSha: string; jarId: string };
const STEPS = ["Network", "Proxy", "Backends", "Review"] as const;
const blank = (name: string, version: string): Backend => ({ backendName: name, nodeId: "", software: "paper", version, memGiB: "2", cpu: "1", customUrl: "", customSha: "", jarId: "" });

export default function NewNetworkPage() {
  const { org, can } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const [step, setStep] = useState(0);
  const projects = useQuery({ queryKey: ["projects", org.id, "all"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id }, query: { limit: 100, offset: 0, sort: "name" } } })) });
  const velocity = useQuery({ queryKey: ["mc-versions", org.id, "velocity"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/versions", { params: { path: { orgId: org.id }, query: { software: "velocity" } } })), retry: false });
  const paper = useQuery({ queryKey: ["mc-versions", org.id, "paper"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/versions", { params: { path: { orgId: org.id }, query: { software: "paper" } } })), retry: false });
  const nodes = useQuery({ queryKey: ["minecraft-network-nodes", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/network-nodes", { params: { path: { orgId: org.id } } })) });

  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [proxyNodeId, setProxyNodeId] = useState("");
  const [motd, setMotd] = useState("");
  const [maxPlayers, setMaxPlayers] = useState("500");
  const [proxyVersion, setProxyVersion] = useState("");
  const [proxySource, setProxySource] = useState<"papermc" | "upload" | "url">("papermc");
  const proxyCustom = proxySource === "url";
  const [proxyJarId, setProxyJarId] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  const [proxySha, setProxySha] = useState("");
  const [proxyMem, setProxyMem] = useState("1");
  const [proxyCpu, setProxyCpu] = useState("0.5");
  const [port, setPort] = useState("");
  const [autoPort, setAutoPort] = useState(true);
  const [backends, setBackends] = useState<Backend[]>([blank("lobby", ""), blank("survival", "")]);
  const [order, setOrder] = useState<string[]>(["lobby", "survival"]);
  const [eula, setEula] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (velocity.data?.latest && !proxyVersion) setProxyVersion(velocity.data.latest); }, [velocity.data?.latest, proxyVersion]);
  useEffect(() => { if (paper.data?.latest) setBackends((bs) => bs.map((b) => (b.version ? b : { ...b, version: paper.data!.latest! }))); }, [paper.data?.latest]);
  // Keep the try order in step with backend names.
  useEffect(() => {
    const names = backends.map((b) => b.backendName).filter(Boolean);
    setOrder((o) => [...o.filter((x) => names.includes(x)), ...names.filter((x) => !o.includes(x))]);
  }, [backends]);
  // Velocity unreachable from the control plane: fall back to a custom jar.
  useEffect(() => { if (velocity.isError) setProxySource((s) => (s === "papermc" ? "upload" : s)); }, [velocity.isError]);

  const pid = projectId || projects.data?.items[0]?.id || "__ungrouped__";
  const projectAccess = useResourceAccess("project", pid === "__ungrouped__" ? "" : pid);
  const mayCreateNetwork = projectAccess.has("network.manage");
  async function resolveProjectId(): Promise<string> {
    if (pid && pid !== "__ungrouped__") return pid;
    return (await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/ensure-ungrouped", { params: { path: { orgId: org.id } } }))).id;
  }
  const nameOk = (s: string) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s);
  const stepValid = [
    !!name.trim() && !!pid,
    proxySource === "upload" ? !!proxyJarId : proxyCustom ? !!proxyUrl && /^[0-9a-fA-F]{64}$/.test(proxySha) && !!proxyVersion : !!proxyVersion,
    backends.length > 0 && backends.every((b) => nameOk(b.backendName) && (b.software === "upload" ? !!b.jarId : !!b.version && (b.software !== "custom" || (b.customUrl && /^[0-9a-fA-F]{64}$/.test(b.customSha))))) && new Set(backends.map((b) => b.backendName)).size === backends.length,
    eula,
  ];
  const upd = (i: number, p: Partial<Backend>) => setBackends(backends.map((b, j) => (j === i ? { ...b, ...p } : b)));
  const move = (i: number, d: -1 | 1) => { const o = [...order]; [o[i], o[i + d]] = [o[i + d]!, o[i]!]; setOrder(o); };

  async function create() {
    setBusy(true); setError(null);
    try {
      const projectId = await resolveProjectId();
      const n = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/{projectId}/minecraft/networks", {
        params: { path: { orgId: org.id, projectId } },
        body: {
          name: name.trim(),
          ...(proxyNodeId ? { nodeId: proxyNodeId } : {}),
          proxy: {
            ...(proxySource === "upload" ? { jarId: proxyJarId } : { version: proxyVersion.trim() }), memoryBytes: Math.round(Number(proxyMem) * 1024) * 1024 * 1024, cpuMillis: Math.round(Number(proxyCpu) * 1000),
            ...(!autoPort && port.trim() ? { port: Number(port) } : {}), motd: motd.trim() || name.trim(), maxPlayers: Number(maxPlayers) || 500,
            ...(proxyCustom ? { customJar: { url: proxyUrl.trim(), sha256: proxySha.trim().toLowerCase() } } : {}),
          },
          backends: backends.map((b) => ({
            backendName: b.backendName, software: b.software === "upload" ? "custom" : b.software,
            ...(b.nodeId ? { nodeId: b.nodeId } : {}),
            ...(b.software === "upload" ? { jarId: b.jarId } : { version: b.version.trim() }),
            memoryBytes: Math.round(Number(b.memGiB) * 1024) * 1024 * 1024, cpuMillis: Math.round(Number(b.cpu) * 1000),
            ...(b.software === "custom" ? { customJar: { url: b.customUrl.trim(), sha256: b.customSha.trim().toLowerCase() } } : {}),
          })),
          tryOrder: order,
          acceptEula: true,
        } as never,
      }));
      await qc.invalidateQueries({ queryKey: ["mc-networks", org.id] });
      router.push(`/networks/${n.id}`);
    } catch (e) {
      setError(e instanceof ArctenApiError && e.body.code === "validation_failed" ? Object.entries(e.fieldErrors()).map(([k, v]) => `${k}: ${v}`).join("; ") || errorMessage(e) : errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/networks" className="hover:text-fg">Minecraft Networks</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">New</span>
      </nav>
      <PageHeader title="New network" description="A Velocity proxy and the servers behind it. Arcten generates the forwarding secret, keeps backends off the internet, and wires everything together." />
      <ol className="mb-5 flex flex-wrap gap-2" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button type="button" onClick={() => i < step && setStep(i)} aria-current={i === step ? "step" : undefined} disabled={i > step}
              className={cx("inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs", i === step ? "border-accent bg-accent/[.08] text-fg" : i < step ? "border-line text-muted hover:text-fg" : "border-line text-subtle")}>
              <span className={cx("grid h-4 w-4 place-items-center rounded-full text-[10px]", i < step ? "bg-ok text-bg" : "bg-raised")}>{i < step ? <Check className="h-3 w-3" /> : i + 1}</span>{s}
            </button>
          </li>
        ))}
      </ol>
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      <div className="card max-w-3xl space-y-4 p-5">
        {step === 0 && <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Network name" htmlFor="n-name"><input id="n-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="CFC Network" autoFocus /></Field>
            <Field label="Project" htmlFor="n-project">
              <select id="n-project" className="input" value={pid} onChange={(e) => setProjectId(e.target.value)}><option value="__ungrouped__">Ungrouped (no project)</option>{projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            </Field>
          </div>
          <Field label="Proxy node" htmlFor="n-node" hint="Choose a node to anchor the public Velocity proxy. Leave automatic to let Arcten place it.">
            <select id="n-node" className="input" value={proxyNodeId} onChange={(event) => setProxyNodeId(event.target.value)}><option value="">Choose automatically</option>{nodes.data?.items.map((node) => <option key={node.id} value={node.id} disabled={!node.connected}>{node.name}{node.connected ? "" : " · offline"}</option>)}</select>
          </Field>
          <p className="text-xs text-muted">Backends can share the proxy node or run on other nodes. Cross-node backends require active WireGuard workload routing on both nodes; their game port binds only to the private overlay address.</p>
        </>}

        {step === 1 && <>
          {velocity.isError && proxySource !== "papermc" && <div className="rounded border border-warn/30 bg-warn/[.07] px-3 py-2 text-xs">Couldn&apos;t reach PaperMC to list Velocity versions ({errorMessage(velocity.error)}). Use an uploaded jar or your own URL instead.</div>}
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Proxy jar source">
            {([["papermc", "Velocity from PaperMC"], ["upload", "Uploaded jar"], ["url", "Jar URL"]] as const).map(([v, l]) => (
              <button key={v} type="button" role="radio" aria-checked={proxySource === v} disabled={v === "papermc" && velocity.isError} onClick={() => setProxySource(v)}
                className={cx("rounded border px-3 py-2 text-[13px] disabled:opacity-40", proxySource === v ? "border-accent bg-accent/[.07]" : "border-line-strong text-muted hover:border-subtle")}>{l}</button>
            ))}
          </div>
          {proxySource === "upload" ? (
            <JarPicker kind="proxy" id="p-jar" label="Proxy jar" value={proxyJarId} onChange={setProxyJarId} />
          ) : proxyCustom ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Proxy jar URL" htmlFor="p-url"><input id="p-url" className="input font-mono text-xs" value={proxyUrl} onChange={(e) => setProxyUrl(e.target.value)} placeholder="https://…/velocity.jar" /></Field>
              <Field label="Proxy jar SHA-256" htmlFor="p-sha"><input id="p-sha" className="input font-mono text-xs" value={proxySha} onChange={(e) => setProxySha(e.target.value)} /></Field>
              <Field label="Velocity version" htmlFor="p-cver"><input id="p-cver" className="input font-mono text-xs" value={proxyVersion} onChange={(e) => setProxyVersion(e.target.value)} placeholder="3.4.0" /></Field>
            </div>
          ) : (
            <Field label="Velocity version" htmlFor="p-ver" hint="Velocity publishes rolling builds; Arcten picks the newest one and checks its checksum.">
              <select id="p-ver" className="input" value={proxyVersion} onChange={(e) => setProxyVersion(e.target.value)} disabled={!velocity.data}>
                {velocity.data?.versions.map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
              </select>
            </Field>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Message of the day" htmlFor="p-motd"><input id="p-motd" className="input" value={motd} onChange={(e) => setMotd(e.target.value)} placeholder={name || "An Arcten network"} /></Field>
            <Field label="Max players shown" htmlFor="p-max"><input id="p-max" className="input" inputMode="numeric" value={maxPlayers} onChange={(e) => setMaxPlayers(e.target.value)} /></Field>
            <Field label="Public port" htmlFor="p-port" hint={autoPort ? "Picks a port Arcten hasn't allocated and nothing on the node is using." : undefined}>
              <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={autoPort} onChange={(e) => setAutoPort(e.target.checked)} /> Choose automatically</label>
              {!autoPort && <input id="p-port" className="input mt-1" inputMode="numeric" required value={port} onChange={(e) => setPort(e.target.value)} placeholder="25577" />}
            </Field>
          </div>
          <div className="grid max-w-sm grid-cols-2 gap-3">
            <Field label="Proxy memory (GiB)" htmlFor="p-mem"><input id="p-mem" className="input" inputMode="decimal" value={proxyMem} onChange={(e) => setProxyMem(e.target.value)} /></Field>
            <Field label="Proxy CPU (vCPU)" htmlFor="p-cpu"><input id="p-cpu" className="input" inputMode="decimal" value={proxyCpu} onChange={(e) => setProxyCpu(e.target.value)} /></Field>
          </div>
        </>}

        {step === 2 && <>
          <p className="text-xs text-muted">Each backend gets a short name players see in <code className="font-mono">/server</code>. Backends run Paper or Purpur (Vanilla can&apos;t do Velocity&apos;s forwarding).</p>
          {backends.map((b, i) => (
            <fieldset key={i} className="space-y-3 rounded border border-line p-3">
              <legend className="sr-only">Backend {i + 1}</legend>
                <div className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_1fr_auto]">
                <Field label="Name" htmlFor={`b-name-${i}`} error={b.backendName && !nameOk(b.backendName) ? "Lowercase letters, numbers, - and _" : undefined}>
                  <input id={`b-name-${i}`} className="input font-mono text-xs" value={b.backendName} onChange={(e) => upd(i, { backendName: e.target.value.toLowerCase() })} />
                </Field>
                <Field label="Software" htmlFor={`b-sw-${i}`}>
                  <select id={`b-sw-${i}`} className="input" value={b.software} onChange={(e) => upd(i, { software: e.target.value as Backend["software"] })}>
                    <option value="paper">Paper</option><option value="purpur">Purpur</option><option value="upload">Uploaded JAR</option><option value="custom">Jar URL</option>
                  </select>
                </Field>
                {b.software === "upload" ? <div className="sm:col-span-1" /> : <Field label="Version" htmlFor={`b-ver-${i}`}>
                  {b.software === "paper" && paper.data ? (
                    <select id={`b-ver-${i}`} className="input" value={b.version} onChange={(e) => upd(i, { version: e.target.value })}>{paper.data.versions.map((v) => <option key={v.id}>{v.id}</option>)}</select>
                  ) : <input id={`b-ver-${i}`} className="input font-mono text-xs" value={b.version} onChange={(e) => upd(i, { version: e.target.value })} placeholder="1.21.4" />}
                </Field>}
                <Field label="Run on node" htmlFor={`b-node-${i}`} hint="Same as proxy by default.">
                  <select id={`b-node-${i}`} className="input" value={b.nodeId} onChange={(event) => upd(i, { nodeId: event.target.value })}>
                    <option value="">Same as proxy</option>
                    {nodes.data?.items.map((node) => {
                      const needsOverlay = !proxyNodeId || node.id !== proxyNodeId;
                      const proxy = nodes.data?.items.find((candidate) => candidate.id === proxyNodeId);
                      const overlayReady = !!proxyNodeId && node.wireguardRouting && !!proxy?.wireguardRouting;
                      return <option key={node.id} value={node.id} disabled={!node.connected || (needsOverlay && !overlayReady)}>{node.name}{!node.connected ? " · offline" : needsOverlay && !overlayReady ? " · select proxy and enable WireGuard" : ""}</option>;
                    })}
                  </select>
                </Field>
                <div className="flex items-end"><button type="button" aria-label={`Remove ${b.backendName || "backend"}`} disabled={backends.length === 1} onClick={() => setBackends(backends.filter((_, j) => j !== i))} className="grid h-9 w-9 place-items-center rounded text-subtle hover:bg-raised hover:text-danger disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" /></button></div>
              </div>
              {b.software === "upload" && <JarPicker kind="server" id={`b-jar-${i}`} value={b.jarId} onChange={(jarId) => upd(i, { jarId })} />}
              {b.software === "custom" && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Jar URL" htmlFor={`b-url-${i}`}><input id={`b-url-${i}`} className="input font-mono text-xs" value={b.customUrl} onChange={(e) => upd(i, { customUrl: e.target.value })} /></Field>
                  <Field label="SHA-256" htmlFor={`b-sha-${i}`}><input id={`b-sha-${i}`} className="input font-mono text-xs" value={b.customSha} onChange={(e) => upd(i, { customSha: e.target.value })} /></Field>
                </div>
              )}
              <div className="grid max-w-sm gap-3 grid-cols-2">
                <Field label="Memory (GiB)" htmlFor={`b-mem-${i}`}><input id={`b-mem-${i}`} className="input" inputMode="decimal" value={b.memGiB} onChange={(e) => upd(i, { memGiB: e.target.value })} /></Field>
                <Field label="CPU (vCPU)" htmlFor={`b-cpu-${i}`}><input id={`b-cpu-${i}`} className="input" inputMode="decimal" value={b.cpu} onChange={(e) => upd(i, { cpu: e.target.value })} /></Field>
              </div>
            </fieldset>
          ))}
          <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} disabled={backends.length >= 12} onClick={() => setBackends([...backends, blank("", paper.data?.latest ?? "")])}>Add backend</Button>
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted">Join order</div>
            <p className="mb-2 text-xs text-subtle">Players join the first server; if it&apos;s down or full, Velocity tries the next.</p>
            <ol className="space-y-1">
              {order.map((o, i) => (
                <li key={o} className="flex items-center gap-2 rounded border border-line px-2.5 py-1.5 text-[13px]">
                  <span className="w-5 text-xs text-subtle">{i + 1}.</span><span className="flex-1 font-mono">{o}</span>
                  <button type="button" aria-label={`Move ${o} up`} disabled={i === 0} onClick={() => move(i, -1)} className="grid h-6 w-6 place-items-center rounded hover:bg-raised disabled:opacity-30"><ArrowUp className="h-3.5 w-3.5" /></button>
                  <button type="button" aria-label={`Move ${o} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)} className="grid h-6 w-6 place-items-center rounded hover:bg-raised disabled:opacity-30"><ArrowDown className="h-3.5 w-3.5" /></button>
                </li>
              ))}
            </ol>
          </div>
        </>}

        {step === 3 && <>
          <dl className="divide-y divide-line rounded border border-line text-[13px]">
            {[
              ["Network", name],
              ["Proxy", `${proxySource === "upload" ? "Uploaded jar" : proxyCustom ? "Jar URL" : "Velocity"} ${proxySource === "upload" ? "" : proxyVersion} · ${proxyMem} GiB · ${proxyCpu} vCPU · port ${!autoPort && port ? port : "auto"}`],
              ["Backends", backends.map((b) => `${b.backendName} (${b.software === "upload" ? "uploaded jar" : `${b.software} ${b.version}`}, ${b.memGiB} GiB)`).join(", ")],
              ["Join order", order.join(" → ")],
              ["Security", "Modern forwarding with a generated secret; backends private, online-mode off behind the proxy"],
            ].map(([k, v]) => <div key={k} className="flex gap-4 px-3 py-2"><dt className="w-28 shrink-0 text-muted">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}
          </dl>
          <label className="flex items-start gap-2 rounded border border-line bg-bg/50 px-3 py-3 text-[13px]">
            <input type="checkbox" className="mt-0.5" checked={eula} onChange={(e) => setEula(e.target.checked)} />
            <span>I accept the <a href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-accent-text hover:underline">Minecraft EULA<ExternalLink className="h-3 w-3" /></a> for these servers.</span>
          </label>
        </>}

        <div className="flex justify-between border-t border-line pt-4">
          <Button variant="ghost" onClick={() => (step ? setStep(step - 1) : router.push("/networks"))}>{step ? "Back" : "Cancel"}</Button>
          {step < 3
            ? <Button variant="primary" disabled={!stepValid[step]} onClick={() => setStep(step + 1)}>Next</Button>
            : <Button variant="primary" loading={busy} disabled={!stepValid[3] || !mayCreateNetwork} title={!mayCreateNetwork ? "A project or network administrator grant is required." : undefined} onClick={create}>Create network</Button>}
        </div>
      </div>
    </>
  );
}
