"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { SoftwareLogo } from "@/components/software-logo";
import { Button, cx, ErrorBanner, Field, PageHeader } from "@/components/ui";
import { JarPicker } from "@/components/jar-picker";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Software = "paper" | "purpur" | "vanilla" | "fabric" | "forge" | "neoforge" | "custom" | "upload";

function Section({ n, title, desc, children }: { n: number; title: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-4 border-b border-line py-6 last:border-0 md:grid-cols-[220px_1fr]">
      <div>
        <div className="flex items-center gap-2 text-[13px] font-semibold"><span className="grid h-5 w-5 place-items-center rounded-full bg-raised text-2xs text-muted">{n}</span>{title}</div>
        {desc && <p className="mt-1 text-xs text-muted">{desc}</p>}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

export default function NewMinecraftServerPage() {
  const { org } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ["projects", org.id, "all"], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id }, query: { limit: 100, offset: 0, sort: "name" } } })) });
  const software = useQuery({ queryKey: ["mc-software", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/software", { params: { path: { orgId: org.id } } })) });
  const bedrock = useQuery({ queryKey: ["mc-bedrock-cat", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/bedrock/catalogue", { params: { path: { orgId: org.id } } })), refetchInterval: (query) => query.state.data?.versions.length ? false : 30_000 });

  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [edition, setEdition] = useState<"java" | "bedrock">("java");
  const [sw, setSw] = useState<Software>("paper");
  const [version, setVersion] = useState("");
  const [bedVersion, setBedVersion] = useState("");
  const [bedCustom, setBedCustom] = useState(false);
  const [customUrl, setCustomUrl] = useState("");
  const [customSha, setCustomSha] = useState("");
  const [jarId, setJarId] = useState("");
  const [memGiB, setMemGiB] = useState("4");
  const [diskGiB, setDiskGiB] = useState("10");
  const [cpu, setCpu] = useState("2");
  const [port, setPort] = useState("");
  const [autoPort, setAutoPort] = useState(true);
  const chosenPort = !autoPort && port.trim() ? { port: Number(port) } : {};
  const [motd, setMotd] = useState("");
  const [maxPlayers, setMaxPlayers] = useState("20");
  const [difficulty, setDifficulty] = useState("normal");
  const [gamemode, setGamemode] = useState("survival");
  const [onlineMode, setOnlineMode] = useState(true);
  const [eula, setEula] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const versions = useQuery({
    queryKey: ["mc-versions", org.id, sw],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/versions", { params: { path: { orgId: org.id }, query: { software: sw as "paper" } } })),
    enabled: sw !== "custom" && sw !== "upload",
    retry: false,
  });
  useEffect(() => {
    if (sw === "custom" || sw === "upload") setVersion("");
    else if (versions.data?.latest) setVersion(versions.data.latest);
  }, [sw, versions.data?.latest]);

  const pid = projectId || projects.data?.items[0]?.id || "__ungrouped__";
  const java = versions.data?.versions.find((v) => v.id === version)?.java;

  // Resolves the chosen project, creating the org's "Ungrouped" project on demand.
  async function resolveProjectId(): Promise<string> {
    if (pid && pid !== "__ungrouped__") return pid;
    return (await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/ensure-ungrouped", { params: { path: { orgId: org.id } } }))).id;
  }
  const bedVersions = bedrock.data?.versions ?? [];
  const useBedCustom = bedCustom || bedVersions.length === 0;
  useEffect(() => { if (edition === "bedrock" && !bedCustom && bedVersions[0]) setBedVersion(bedVersions[0]); }, [edition, bedCustom, bedVersions]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setErrors({});
    const memoryBytes = Math.round(Number(memGiB) * 1024) * 1024 * 1024;
    const cpuMillis = Math.round(Number(cpu) * 1000);
    try {
      const projectId = await resolveProjectId();
      let s: { id: string };
      if (edition === "bedrock") {
        const properties: Record<string, string> = { "server-name": motd.trim() || name, "max-players": maxPlayers, difficulty, gamemode };
        s = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/{projectId}/minecraft/bedrock", {
          params: { path: { orgId: org.id, projectId } },
          body: {
            name,
            ...(useBedCustom ? { customDownload: { url: customUrl.trim(), sha256: customSha.trim().toLowerCase() } } : { version: bedVersion }),
            memoryBytes, cpuMillis, diskBytes: Math.round(Number(diskGiB) * 1024 ** 3), ...chosenPort, properties, acceptEula: eula as true,
          } as never,
        }));
      } else {
        const properties: Record<string, string> = { "max-players": maxPlayers, difficulty, gamemode, "online-mode": String(onlineMode) };
        if (motd.trim()) properties.motd = motd.trim();
        s = await unwrap(api.POST("/api/v1/organizations/{orgId}/projects/{projectId}/minecraft/servers", {
          params: { path: { orgId: org.id, projectId } },
          body: {
            name, software: sw === "upload" ? "custom" : sw,
            ...(sw === "upload" ? { jarId } : { version: version.trim() }),
            ...(sw === "custom" ? { customJar: { url: customUrl.trim(), sha256: customSha.trim().toLowerCase() } } : {}),
            memoryBytes, cpuMillis, diskBytes: Math.round(Number(diskGiB) * 1024 ** 3), ...chosenPort, properties, acceptEula: eula as true,
          } as never,
        }));
      }
      await qc.invalidateQueries({ queryKey: ["mc-servers", org.id] });
      router.push(`/minecraft/${s.id}/console`);
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
      setBusy(false);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }
  const fe = (k: string) => errors[k] ?? Object.entries(errors).find(([f]) => f.startsWith(k + "."))?.[1];

  return (
    <>
      <nav className="mb-4 flex items-center gap-1 text-xs text-subtle" aria-label="Breadcrumb">
        <Link href="/minecraft" className="hover:text-fg">Minecraft Servers</Link><ChevronRight className="h-3 w-3" /><span className="text-muted">New</span>
      </nav>
      <PageHeader title="New Minecraft server" description="Arcten verifies the selected server artifact, installs it on the node, selects a compatible Java runtime and starts it." />
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      <form onSubmit={submit} className="card px-5" noValidate>
        <Section n={1} title="Basics">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="m-name" error={fe("name")}>
              <input id="m-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Survival" autoFocus />
            </Field>
            <Field label="Project" htmlFor="m-project">
              <select id="m-project" className="input" value={pid} onChange={(e) => setProjectId(e.target.value)}>
                <option value="__ungrouped__">Ungrouped (no project)</option>
                {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
          </div>
          <fieldset>
            <legend className="label">Edition</legend>
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Minecraft edition">
              {([["java", "Java Edition", "Paper, Purpur, Vanilla or a custom jar. Plugins and mods."], ["bedrock", "Bedrock Edition", "Native Bedrock Dedicated Server over UDP. For phones, consoles and Windows."]] as const).map(([v, t, d]) => (
                <button type="button" key={v} role="radio" aria-checked={edition === v} onClick={() => setEdition(v)}
                  className={cx("rounded border px-3 py-2.5 text-left", edition === v ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                  <div className="text-[13px] font-medium">{t}</div>
                  <div className="mt-0.5 text-xs text-muted">{d}</div>
                </button>
              ))}
            </div>
          </fieldset>
        </Section>

        {edition === "bedrock" ? (
        <Section n={2} title="Bedrock server" desc="Arcten keeps the latest official Linux server release in the install catalogue. Use a verified custom download if the official release is unavailable.">
          {bedrock.isLoading || (bedrock.isFetching && bedVersions.length === 0)
            ? <p className="text-xs text-muted" role="status">Checking the official Bedrock install catalogue…</p>
            : bedVersions.length === 0 && <p className="text-xs text-warn">No official release is catalogued yet. The worker will retry automatically; you can use a custom URL and SHA-256 meanwhile.</p>}
          {bedrock.data?.refresh.state === "unavailable" && <p className="text-xs text-warn" role="status">The automatic catalogue refresh failed{bedrock.data.refresh.checkedAt ? ` at ${new Date(bedrock.data.refresh.checkedAt).toLocaleString()}` : ""}: {bedrock.data.refresh.error ?? "Unknown error"}. {bedVersions.length ? "Previously catalogued releases remain available." : "Use a custom URL and SHA-256 or try again later."}</p>}
          <div className="flex gap-2" role="radiogroup" aria-label="Bedrock source">
            {([["catalogue", "Catalogue"], ["custom", "Custom download"]] as const).map(([v, t]) => (
              <button type="button" key={v} role="radio" aria-checked={useBedCustom === (v === "custom")} disabled={v === "catalogue" && bedVersions.length === 0}
                onClick={() => setBedCustom(v === "custom")}
                className={cx("rounded border px-3 py-1.5 text-[13px] disabled:opacity-50", useBedCustom === (v === "custom") ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                {t}
              </button>
            ))}
          </div>
          {useBedCustom ? (
            <div className="space-y-4">
              <Field label="Download URL (.zip)" htmlFor="b-url" error={fe("customDownload.url") ?? fe("customDownload")} hint="https:// only. The node downloads it directly.">
                <input id="b-url" className="input font-mono text-xs" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} placeholder="https://.../bedrock-server-1.21.0.zip" />
              </Field>
              <Field label="SHA-256" htmlFor="b-sha" error={fe("customDownload.sha256")} hint="The download is refused if it doesn't match.">
                <input id="b-sha" className="input font-mono text-xs" value={customSha} onChange={(e) => setCustomSha(e.target.value)} placeholder="64 hex characters" />
              </Field>
            </div>
          ) : (
            <Field label="Version" htmlFor="b-ver" error={fe("version")}>
              <select id="b-ver" className="input" value={bedVersion} onChange={(e) => setBedVersion(e.target.value)}>
                {bedVersions.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </Field>
          )}
        </Section>
        ) : (
        <Section n={2} title="Software" desc="Jars come from the official project and are checked against the published checksum before they run.">
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Server software">
            {[...(software.data?.items ?? []).filter((s) => s.id !== "velocity"), ...(software.data ? [{ id: "upload", name: "Uploaded JAR", description: "A jar from your organisation's jar library. Upload one here." }] : [])].map((s) => (
              <button type="button" key={s.id} role="radio" aria-checked={sw === s.id} onClick={() => setSw(s.id as Software)}
                className={cx("rounded border px-3 py-2.5 text-left", sw === s.id ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle")}>
                <div className="flex items-start gap-2.5">
                  <SoftwareLogo software={s.name} />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">{s.name}</div>
                    <div className="mt-0.5 text-xs text-muted">{s.description}</div>
                  </div>
                </div>
              </button>
            ))}
          </div>
          {sw === "upload" ? (
            <JarPicker kind="server" id="m-jar" value={jarId} onChange={setJarId} />
          ) : sw === "custom" ? (
            <div className="space-y-4">
              <Field label="Jar URL" htmlFor="m-url" error={fe("customJar.url") ?? fe("customJar")} hint="https:// only. The node downloads it directly.">
                <input id="m-url" className="input font-mono text-xs" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} placeholder="https://example.com/server.jar" />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="SHA-256" htmlFor="m-sha" error={fe("customJar.sha256")} hint="The jar is refused if it doesn't match.">
                  <input id="m-sha" className="input font-mono text-xs" value={customSha} onChange={(e) => setCustomSha(e.target.value)} placeholder="64 hex characters" />
                </Field>
                <Field label="Minecraft version" htmlFor="m-cver" error={fe("version")} hint="Used to choose the Java version.">
                  <input id="m-cver" className="input font-mono text-xs" value={version} onChange={(e) => setVersion(e.target.value)} placeholder="1.21.4" />
                </Field>
              </div>
            </div>
          ) : (
            <Field label="Version" htmlFor="m-version" error={fe("version") ?? (versions.isError ? errorMessage(versions.error) : undefined)}
              hint={java ? `Runs on Java ${java}.` : undefined}>
              <select id="m-version" className="input" value={version} onChange={(e) => setVersion(e.target.value)} disabled={!versions.data}>
                {!versions.data && <option value="">{versions.isLoading ? "Loading versions…" : "Unavailable"}</option>}
                {versions.data?.versions.map((v) => <option key={v.id} value={v.id}>{v.id}{v.id === versions.data?.latest ? " (latest)" : ""}</option>)}
              </select>
            </Field>
          )}
        </Section>
        )}

        <Section n={3} title="Resources" desc="Reserved on the node. The Java heap is set from the memory limit, leaving headroom for the JVM itself.">
          <div className="grid gap-4 sm:grid-cols-4">
            <Field label="Memory (GiB)" htmlFor="m-mem" error={fe("memoryBytes")}><input id="m-mem" className="input" inputMode="decimal" value={memGiB} onChange={(e) => setMemGiB(e.target.value)} /></Field>
            <Field label="Disk reservation (GiB)" htmlFor="m-disk" error={fe("diskBytes")} hint="Reserved on the node and enforced as a hard limit for world data. Requires XFS project quotas."><input id="m-disk" className="input" inputMode="decimal" value={diskGiB} onChange={(e) => setDiskGiB(e.target.value)} /></Field>
            <Field label="CPU (vCPU)" htmlFor="m-cpu" error={fe("cpuMillis")}><input id="m-cpu" className="input" inputMode="decimal" value={cpu} onChange={(e) => setCpu(e.target.value)} /></Field>
            <Field label="Port" htmlFor="m-port" error={fe("port")} hint={autoPort ? "Picks a port Arcten hasn't allocated and nothing on the node is using." : "Checked against the node before the server is created."}>
              <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={autoPort} onChange={(e) => setAutoPort(e.target.checked)} /> Choose automatically</label>
              {!autoPort && <input id="m-port" className="input mt-1" inputMode="numeric" required value={port} onChange={(e) => setPort(e.target.value)} placeholder="25565" />}
            </Field>
          </div>
        </Section>

        <Section n={4} title="Game settings" desc="Written to server.properties. You can change these, and anything else, later.">
          <Field label="Message of the day" htmlFor="m-motd"><input id="m-motd" className="input" value={motd} onChange={(e) => setMotd(e.target.value)} placeholder="A Minecraft Server" /></Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Max players" htmlFor="m-max"><input id="m-max" className="input" inputMode="numeric" value={maxPlayers} onChange={(e) => setMaxPlayers(e.target.value)} /></Field>
            <Field label="Difficulty" htmlFor="m-diff">
              <select id="m-diff" className="input" value={difficulty} onChange={(e) => setDifficulty(e.target.value)}>
                {["peaceful", "easy", "normal", "hard"].map((d) => <option key={d}>{d}</option>)}
              </select>
            </Field>
            <Field label="Game mode" htmlFor="m-gm">
              <select id="m-gm" className="input" value={gamemode} onChange={(e) => setGamemode(e.target.value)}>
                {["survival", "creative", "adventure", "spectator"].map((d) => <option key={d}>{d}</option>)}
              </select>
            </Field>
          </div>
          {edition === "java" && <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={onlineMode} onChange={(e) => setOnlineMode(e.target.checked)} /> Online mode (verify players with Mojang). Turn off only behind a proxy such as Velocity.</label>}
        </Section>

        <Section n={5} title="EULA">
          <label className="flex items-start gap-2 rounded border border-line bg-bg/50 px-3 py-3 text-[13px]">
            <input type="checkbox" className="mt-0.5" checked={eula} onChange={(e) => setEula(e.target.checked)} aria-describedby="eula-help" />
            <span>
              I accept the <a href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-accent-text hover:underline">Minecraft EULA<ExternalLink className="h-3 w-3" /></a> on behalf of this server.
              <span id="eula-help" className="mt-0.5 block text-xs text-muted">Recorded with your name and the time in the audit log.</span>
            </span>
          </label>
          {fe("acceptEula") && <p className="text-xs text-danger">{fe("acceptEula")}</p>}
        </Section>

        <div className="flex justify-end gap-2 border-t border-line py-4">
          <Link href="/minecraft"><Button variant="ghost" type="button">Cancel</Button></Link>
          <Button variant="primary" type="submit" loading={busy} disabled={!pid || !name || !eula || (edition === "bedrock" ? (useBedCustom ? !(customUrl && customSha) : !bedVersion) : sw === "upload" ? !jarId : !version)}>Create and start</Button>
        </div>
      </form>
    </>
  );
}
