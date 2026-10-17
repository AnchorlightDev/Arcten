"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Download, Package, Search, Trash2, Upload } from "lucide-react";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

export default function PluginsPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const { org } = useOrg();
  const qc = useQueryClient();
  const path = { orgId: org.id, serverId };
  const access = useResourceAccess("minecraft_server", serverId);
  const manage = access.has("mc.plugins.manage");
  const key = ["mc-plugins", org.id, serverId];
  const installed = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins", { params: { path } })) });
  const [rowError, setRowError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const search = useQuery({
    queryKey: ["mc-plugin-search", org.id, serverId, query],
    enabled: query.length > 1 && installed.data?.supported !== false,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/plugins/search", { params: { path, query: { q: query } } })),
  });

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
    return <EmptyState icon={<Package className="h-5 w-5" />} title="No plugin support" body="This server software doesn't load plugins or mods. Paper, Purpur, Fabric, Forge and NeoForge do." />;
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
          <h2 className="mb-2 flex items-center gap-2 text-[13px] font-semibold"><Search className="h-4 w-4 text-muted" /> Find {dirLabel} on Modrinth</h2>
          <form onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }} className="flex gap-2">
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${dirLabel} (e.g. EssentialsX, WorldEdit)…`} />
            <Button type="submit" variant="primary">Search</Button>
            <Button type="button" variant="ghost" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileRef.current?.click()}>Upload jar</Button>
            <input ref={fileRef} type="file" accept=".jar" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
          </form>
          {query.length > 1 && (
            <div className="mt-3">
              {search.isError ? <ErrorBanner message={errorMessage(search.error)} />
                : !search.data ? <Skeleton className="h-10" />
                : search.data.hits.length === 0 ? <p className="text-sm text-muted">No results for “{query}”.</p>
                : <ul className="divide-y divide-line">
                    {search.data.hits.map((h) => (
                      <li key={h.projectId} className="flex items-center gap-3 py-2.5">
                        {h.iconUrl ? <img src={h.iconUrl} alt="" className="h-8 w-8 shrink-0 rounded" /> : <span className="grid h-8 w-8 shrink-0 place-items-center rounded bg-raised text-subtle"><Package className="h-4 w-4" /></span>}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-[13px] font-medium">{h.title}<Badge>{h.projectType}</Badge></div>
                          <div className="truncate text-xs text-subtle">{h.description}</div>
                        </div>
                        <span className="hidden text-2xs text-subtle sm:block">{h.downloads.toLocaleString()} downloads</span>
                        <Button size="sm" icon={<Download className="h-3.5 w-3.5" />} loading={install.isPending && install.variables === h.projectId} onClick={() => install.mutate(h.projectId)}>Install</Button>
                      </li>
                    ))}
                  </ul>}
            </div>
          )}
        </section>
      )}

      <section>
        <h2 className="mb-2 text-[13px] font-semibold">Installed {dirLabel}</h2>
        {!installed.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
          : installed.data.plugins.length === 0 ? <EmptyState icon={<Package className="h-5 w-5" />} title={`No ${dirLabel} installed`} body={`Search Modrinth above or upload a .jar. Files land in the server's ${dirLabel}/ folder.`} />
          : <div className="card divide-y divide-line">
              {installed.data.plugins.map((p) => (
                <div key={p.name} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
                  <Package className="h-4 w-4 shrink-0 text-subtle" />
                  <span className="min-w-0 flex-1 truncate font-mono">{p.name}</span>
                  <span className="text-2xs text-subtle">{(p.size / 1024).toFixed(0)} KiB</span>
                  {manage && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => remove(p.name)}>Remove</Button>}
                </div>
              ))}
            </div>}
      </section>
    </div>
  );
}
