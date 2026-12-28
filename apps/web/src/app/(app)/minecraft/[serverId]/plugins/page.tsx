"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ArrowUpCircle, Download, ExternalLink, Package, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";
import { ExternalPlugins } from "@/components/external-plugins";
import { PluginIcon } from "@/components/plugin-icon";
import { Badge, Button, EmptyState, ErrorBanner, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function PluginsPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const { org, can } = useOrg();
  // Plugins are looked after the same way as on servers at a hosting provider. Mods have their own list below.
  const shared = ["paper", "purpur", "velocity"].includes(useMcServer().server.software);
  const qc = useQueryClient();
  const path = { orgId: org.id, serverId };
  const access = useResourceAccess("minecraft_server", serverId);
  const everywhere = useResourceAccess("organization", org.id);
  const manage = access.has("mc.plugins.manage");
  const key = ["mc-plugins", org.id, serverId];
  const installed = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins", { params: { path } })) });
  const [rowError, setRowError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key }).then(() => qc.invalidateQueries({ queryKey: ["provider-server-plugins", org.id, serverId] }));

  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<"modrinth" | "spigot">("modrinth");
  const search = useQuery({
    queryKey: ["mc-plugin-search", org.id, serverId, query],
    enabled: source === "modrinth" && query.length > 1 && installed.data?.supported !== false,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/search", { params: { path, query: { q: query } } })),
  });
  const spigot = useQuery({
    queryKey: ["mc-plugin-spigot", org.id, serverId, query],
    enabled: source === "spigot" && query.length > 1 && !!installed.data?.spigotSupported,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/spigot/search", { params: { path, query: { q: query } } })),
  });

  const installSpigot = useMutation({
    mutationFn: (resourceId: number) => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/install-spigot", { params: { path }, body: { resourceId } })),
    onSuccess: (r) => { setNotice(`Installed ${r.filename} (${r.version}). Restart the server to load it.`); setRowError(null); refresh(); },
    onError: (e) => { setRowError(errorMessage(e)); setNotice(null); },
  });

  const checkUpdates = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/check-updates", { params: { path } })),
    onSuccess: (r) => {
      setNotice(r.updates ? `${r.updates} update${r.updates === 1 ? "" : "s"} available.` : `Checked ${r.checked} file${r.checked === 1 ? "" : "s"}: everything Arcten recognises is up to date.`);
      setRowError(r.errors.length ? r.errors.join(" · ") : null); refresh();
    },
    onError: (e) => { setRowError(errorMessage(e)); setNotice(null); },
  });

  const updateOne = useMutation({
    mutationFn: (filename: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/{filename}/update", { params: { path: { ...path, filename } } })),
    onSuccess: (r) => { setNotice(`Updated to ${r.version} (${r.filename}). It loads on the next restart.`); setRowError(null); refresh(); },
    onError: (e) => { setRowError(errorMessage(e)); setNotice(null); },
  });

  async function setAuto(filename: string, enabled: boolean) {
    setRowError(null);
    try { await unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/{filename}/auto-update", { params: { path: { ...path, filename } }, body: { enabled } })); }
    catch (e) { setRowError(errorMessage(e)); }
    refresh();
  }
  async function setDefaultAuto(enabled: boolean, applyToAll: boolean) {
    setRowError(null);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/auto-update", { params: { path }, body: { enabled, applyToAll } }));
      if (applyToAll) setNotice(enabled ? "Automatic updates turned on for every recognised plugin." : "Automatic updates turned off for every plugin.");
    } catch (e) { setRowError(errorMessage(e)); }
    refresh();
  }

  const install = useMutation({
    mutationFn: async (projectId: string) => {
      const vers = await unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/modrinth/{projectId}/versions", { params: { path: { ...path, projectId } } }));
      const v = vers.versions.find((x) => x.hasFile);
      if (!v) throw new Error("No compatible version with a downloadable file.");
      return unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/install", { params: { path }, body: { versionId: v.id } }));
    },
    onSuccess: (r) => { setNotice(`Installed ${r.filename}. Restart the server to load it.`); setRowError(null); refresh(); },
    onError: (e) => { setRowError(errorMessage(e)); setNotice(null); },
  });

  const installSpark = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/install-spark", { params: { path } })),
    onSuccess: (result) => { setNotice(`Installed Spark ${result.version} as ${result.filename}. Start the server to enable tick profiling and MSPT metrics.`); setRowError(null); refresh(); },
    onError: (e) => { setRowError(errorMessage(e)); setNotice(null); },
  });

  async function remove(name: string) {
    setRowError(null); setNotice(null);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/{filename}", { params: { path: { ...path, filename: name } } })); setNotice(`Removed ${name}. Restart to apply.`); }
    catch (e) { setRowError(errorMessage(e)); }
    refresh();
  }

  async function upload(file: File) {
    setRowError(null); setNotice(null);
    try {
      const base64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res((r.result as string).split(",")[1] ?? ""); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/upload", { params: { path }, body: { filename: file.name, base64 } }));
      setNotice(`Uploaded ${file.name}. Restart to load it.`); refresh();
    } catch (e) { setRowError(errorMessage(e)); }
  }

  const dirLabel = installed.data?.dir === "mods" ? "mods" : "plugins";

  if (installed.data && !installed.data.supported) {
    return <EmptyState icon={<Package className="h-5 w-5" />} title="No plugin support" body="This server software doesn't load plugins or mods. Paper, Purpur, Velocity, Fabric, Forge and NeoForge do." />;
  }

  return (
    <div className="space-y-6">
      {notice && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-[13px]">{notice}</div>}
      {rowError && <ErrorBanner message={rowError} />}

      {manage && (
        <section className="card p-4">
          {installed.data?.sparkInstallAvailable && !installed.data.sparkInstalled && <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-line bg-raised/40 p-3">
            <Activity className="h-4 w-4 shrink-0 text-accent-text" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium">Add Spark performance reporting</p>
              <p className="mt-0.5 text-xs text-muted">Installs the latest stable version matching this server. The server must be stopped; Arcten verifies the download checksum.</p>
            </div>
            <Button size="sm" variant="primary" disabled={!installed.data.serverStopped} loading={installSpark.isPending} onClick={() => installSpark.mutate()}>
              {installed.data.serverStopped ? "Install Spark" : "Stop server to install"}
            </Button>
          </div>}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold"><Search className="h-4 w-4 text-muted" /> Find {dirLabel}</h2>
            {installed.data?.spigotSupported && (
              <div className="flex rounded border border-line p-0.5" role="group" aria-label="Plugin source">
                {([["modrinth", "Modrinth"], ["spigot", "SpigotMC"]] as const).map(([v, label]) => (
                  <button key={v} type="button" aria-pressed={source === v} onClick={() => setSource(v)}
                    className={`rounded px-2.5 py-1 text-xs ${source === v ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}>{label}</button>
                ))}
              </div>
            )}
          </div>
          <form onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }} className="flex flex-wrap gap-2">
            <input className="input min-w-0 flex-1 basis-48" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${source === "spigot" ? "SpigotMC" : "Modrinth"} (e.g. EssentialsX, WorldEdit)…`} />
            <Button type="submit" variant="primary">Search</Button>
            <Button type="button" variant="ghost" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileRef.current?.click()}>Upload jar</Button>
            <input ref={fileRef} type="file" accept=".jar" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
          </form>
          {query.length > 1 && source === "modrinth" && (
            <div className="mt-3">
              {search.isError ? <ErrorBanner message={errorMessage(search.error)} />
                : !search.data ? <Skeleton className="h-10" />
                : search.data.hits.length === 0 ? <p className="text-sm text-muted">No results for “{query}”.</p>
                : <ul className="divide-y divide-line">
                    {search.data.hits.map((h) => (
                      <li key={h.projectId} className="flex items-center gap-3 py-2.5">
                        <PluginIcon url={h.iconUrl} />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] font-medium"><span className="min-w-0 break-words">{h.title}</span><Badge>{h.projectType}</Badge></div>
                          <div className="truncate text-xs text-subtle">{h.description}</div>
                        </div>
                        <span className="hidden text-2xs text-subtle sm:block">{h.downloads.toLocaleString()} downloads</span>
                        <Button size="sm" icon={<Download className="h-3.5 w-3.5" />} loading={install.isPending && install.variables === h.projectId} onClick={() => install.mutate(h.projectId)}>Install</Button>
                      </li>
                    ))}
                  </ul>}
            </div>
          )}
          {query.length > 1 && source === "spigot" && (
            <div className="mt-3">
              {spigot.isError ? <ErrorBanner message={errorMessage(spigot.error)} />
                : !spigot.data ? <Skeleton className="h-10" />
                : spigot.data.hits.length === 0 ? <p className="text-sm text-muted">No results for “{query}”.</p>
                : <ul className="divide-y divide-line">
                    {spigot.data.hits.map((h) => (
                      <li key={h.resourceId} className="flex items-center gap-3 py-2.5">
                        <PluginIcon url={h.iconUrl} />
                        <div className="min-w-0 flex-1">
                          <div className="break-words text-[13px] font-medium">{h.title}</div>
                          <div className="truncate text-xs text-subtle">{h.reason ?? h.description}</div>
                        </div>
                        <span className="hidden text-2xs text-subtle sm:block">{h.downloads.toLocaleString()} downloads</span>
                        {h.installable
                          ? <Button size="sm" icon={<Download className="h-3.5 w-3.5" />} loading={installSpigot.isPending && installSpigot.variables === h.resourceId} onClick={() => installSpigot.mutate(h.resourceId)}>Install</Button>
                          : <a href={h.pageUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 text-xs text-accent-text hover:underline">SpigotMC <ExternalLink className="h-3 w-3" /></a>}
                      </li>
                    ))}
                  </ul>}
              <p className="mt-2 text-2xs text-subtle">Free SpigotMC plugins with a hosted jar install directly. Arcten downloads and hashes the jar first, and the node refuses it unless it matches.</p>
            </div>
          )}
        </section>
      )}

      {shared ? (
        <ExternalPlugins bindingId={serverId} canManage={manage} canLink={can("providers.manage") || everywhere.has("mc.plugins.manage")}
          onRemove={(file) => { if (confirm(`Remove ${file}? The server keeps running it until it restarts.`)) void remove(file); }} />
      ) : <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[13px] font-semibold">Installed {dirLabel}</h2>
          {manage && installed.data && installed.data.plugins.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {installed.data.checkedAt && <span className="text-2xs text-subtle">Checked {timeAgo(installed.data.checkedAt)}</span>}
              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={checkUpdates.isPending} onClick={() => checkUpdates.mutate()}>Check for updates</Button>
            </div>
          )}
        </div>
        {manage && installed.data && installed.data.plugins.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line px-3 py-2 text-xs">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={installed.data.autoUpdateDefault} onChange={(e) => void setDefaultAuto(e.target.checked, false)} />
              Update newly installed {dirLabel} automatically
            </label>
            <span className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => void setDefaultAuto(true, true)}>Turn on for all</Button>
              <Button size="sm" variant="ghost" onClick={() => void setDefaultAuto(false, true)}>Off for all</Button>
            </span>
            <span className="w-full text-2xs text-subtle">Arcten checks every 6 hours. Updates install beside the running copy and load on the next restart.</span>
          </div>
        )}
        {!installed.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
          : installed.data.plugins.length === 0 ? <EmptyState icon={<Package className="h-5 w-5" />} title={`No ${dirLabel} installed`} body={`Search above or upload a .jar. Files land in the server's ${dirLabel}/ folder.`} />
          : <div className="card divide-y divide-line">
              {installed.data.plugins.map((p) => (
                <div key={p.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 text-[13px]">
                  <PluginIcon url={p.iconUrl} className="h-7 w-7" />
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      {p.title
                        ? <a href={p.pageUrl ?? undefined} target="_blank" rel="noreferrer" className="font-medium hover:underline">{p.title}</a>
                        : <span className="break-all font-mono">{p.name}</span>}
                      {p.version && <span className="text-xs text-subtle">{p.version}</span>}
                      {p.source && <Badge>{p.source === "spigot" ? "SpigotMC" : "Modrinth"}</Badge>}
                      {p.updateAvailable && <Badge tone="accent">Update: {p.latestVersion}</Badge>}
                      {p.restartToApply && <Badge tone="warn">Restart to apply</Badge>}
                    </div>
                    <div className="truncate text-2xs text-subtle">{p.title ? `${p.name} · ` : ""}{(p.size / 1024).toFixed(0)} KiB{!p.source ? " · not recognised, so updates aren't tracked" : ""}</div>
                    {p.lastError && <div className="text-2xs text-danger">{p.lastError}</div>}
                  </div>
                  {manage && (
                    <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                      {p.source && (
                        <label className="flex items-center gap-1.5 text-xs text-muted" title="Install new versions automatically when Arcten finds them">
                          <input type="checkbox" checked={p.autoUpdate} onChange={(e) => void setAuto(p.name, e.target.checked)} /> Auto
                        </label>
                      )}
                      {p.updateAvailable && <Button size="sm" variant="primary" icon={<ArrowUpCircle className="h-3.5 w-3.5" />} loading={updateOne.isPending && updateOne.variables === p.name} onClick={() => updateOne.mutate(p.name)}>Update</Button>}
                      <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(p.name)}>Remove</Button>
                    </div>
                  )}
                </div>
              ))}
            </div>}
      </section>}
    </div>
  );
}
