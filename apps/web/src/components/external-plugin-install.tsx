"use client";

import { useQueries, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FileUp, Upload, XCircle } from "lucide-react";
import Link from "next/link";
import { useRef, useState, type DragEvent } from "react";
import { jarNameProblem, jarsToReplace, pluginFolder } from "@arcten/core/plugin-jars";
import { fmtBytes } from "./charts";
import { sendFile } from "./external-files";
import { externalHref, ExternalStatusBadge, useExternalServers, type ExternalServer } from "./external-servers";
import { SoftwareLogo } from "./software-logo";
import { Button, ErrorBanner, Skeleton } from "./ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const MAX_FILE_BYTES = 256 * 1024 * 1024;
/** How long players can be warned before the restart that loads the plugin. */
const DELAYS = [1, 2, 5, 10, 15, 30];

/** How one server's install is going. */
type Progress =
  | { step: "waiting" }
  | { step: "uploading"; fraction: number }
  | { step: "removing" }
  | { step: "restarting" }
  /** `warning` is something that went wrong after the upload, which the person has to sort out. */
  | { step: "done"; note: string; warning?: string }
  | { step: "failed"; error: string };

const isRunning = (s: ExternalServer) => s.status !== "offline" && s.status !== "crashed" && s.status !== "unknown";

/**
 * Puts one plugin jar on several servers at a hosting provider in one go, replacing the older version
 * of the plugin on each. A new version's file name usually differs from the old one's, so Arcten reads
 * each server's plugins folder, works out which jar is the same plugin, and removes it after the new
 * one is up. A server only loads a plugin when it starts, so a restart with a warning can follow.
 *
 * Everything here goes through the same file and restart requests as a server's own pages, so each
 * upload, removal and restart is recorded in the audit log per server.
 */
export function ExternalPluginInstall() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const servers = useExternalServers();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** The jar to replace on a server, where someone chose one. "" is "nothing". */
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [restart, setRestart] = useState<number | null>(null);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [busy, setBusy] = useState(false);

  const all = servers.data ?? [];
  const targets = all.filter((s) => selected.has(s.id));
  const filesUrl = (s: ExternalServer) => `/api/v1/organizations/${org.id}/providers/servers/${s.id}/files`;

  // Each ticked server's plugins folder, read once a jar is chosen.
  const folders = useQueries({
    queries: targets.map((s) => ({
      queryKey: ["provider-files", s.id, pluginFolder(s.software)],
      queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files", {
        params: { path: { orgId: org.id, bindingId: s.id }, query: { path: pluginFolder(s.software) } },
      })),
      enabled: !!file,
      retry: false,
      staleTime: 30_000,
    })),
  });
  const folderOf = (s: ExternalServer) => folders[targets.findIndex((t) => t.id === s.id)];
  /** Until every folder is read, Arcten can't tell which jar to replace, and both versions would stay. */
  const reading = !!file && folders.some((f) => f.isFetching);
  const jarsOn = (s: ExternalServer) => (folderOf(s)?.data ?? []).filter((e) => !e.isDirectory && /\.jar$/i.test(e.name)).map((e) => e.name);
  /** The jar that will be replaced on a server: what someone chose, or the one that is plainly the same plugin. */
  function replaces(s: ExternalServer): string {
    if (!file) return "";
    if (chosen[s.id] !== undefined) return chosen[s.id]!;
    const matches = jarsToReplace(file.name, jarsOn(s));
    return matches[0] === file.name || matches.length === 1 ? matches[0]! : "";
  }

  function pick(f: File | undefined) {
    if (!f) return;
    const problem = jarNameProblem(f.name) ?? (f.size > MAX_FILE_BYTES ? "Files up to 256 MB can be uploaded here." : f.size === 0 ? "That file is empty." : null);
    setFileError(problem);
    setFile(problem ? null : f);
    setChosen({});
    setProgress({});
  }
  function drop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    if (!busy) pick(e.dataTransfer.files[0]);
  }
  function toggle(id: string) {
    setSelected((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function install() {
    if (!file) return;
    setBusy(true);
    const set = (id: string, p: Progress) => setProgress((old) => ({ ...old, [id]: p }));
    // What to replace is settled before anything changes, so the list can't shift under a running install.
    const plan = targets.map((s) => ({ server: s, folder: pluginFolder(s.software), old: replaces(s) }));
    setProgress(Object.fromEntries(plan.map((p) => [p.server.id, { step: "waiting" } as Progress])));
    // One server at a time: the provider's service only does a few things at once, and a clear order is easier to follow.
    for (const { server: s, folder, old } of plan) {
      const path = { orgId: org.id, bindingId: s.id };
      try {
        set(s.id, { step: "uploading", fraction: 0 });
        await sendFile(`${filesUrl(s)}/upload?${new URLSearchParams({ path: `${folder}/${file.name}` })}`, file, (fraction) => set(s.id, { step: "uploading", fraction }));
      } catch (e) {
        set(s.id, { step: "failed", error: errorMessage(e) });
        continue;
      }
      let note = old === file.name ? `Uploaded over ${old}.` : old ? `Uploaded, and removed ${old}.` : "Uploaded as a new plugin.";
      let warning: string | undefined;
      // The old jar goes only once the new one is up, so a failed upload never leaves a server without the plugin.
      if (old && old !== file.name) {
        set(s.id, { step: "removing" });
        try {
          await unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/files", { params: { path, query: { path: `${folder}/${old}` } } }));
        } catch (e) {
          note = "Uploaded.";
          warning = `The old jar ${old} couldn't be removed (${errorMessage(e)}). Remove it in the server's files before it restarts, or both versions load.`;
        }
      }
      if (restart !== null && !warning) {
        if (!isRunning(s)) {
          note += " The server isn't running, so the plugin loads when it next starts.";
        } else {
          set(s.id, { step: "restarting" });
          try {
            await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart", { params: { path }, body: { delayMinutes: restart, reason: "plugin update" } }));
            note += ` Restarting in ${restart} minute${restart === 1 ? "" : "s"}.`;
          } catch (e) {
            warning = `The restart wasn't started (${errorMessage(e)}). The plugin loads when the server next restarts.`;
          }
        }
      }
      set(s.id, { step: "done", note, warning });
      void qc.invalidateQueries({ queryKey: ["provider-files", s.id] });
      void qc.invalidateQueries({ queryKey: ["provider-server-restart", org.id, s.id] });
    }
    setChosen({});
    setBusy(false);
  }

  if (servers.isError) return <ErrorBanner message={errorMessage(servers.error)} onRetry={() => void servers.refetch()} />;
  if (!servers.data) return <Skeleton className="h-64" />;
  if (all.length === 0) {
    return <div className="card p-4 text-sm text-muted">There are no servers at a hosting provider yet. <Link href="/providers" className="text-accent-text hover:underline">Connect a provider</Link> first.</div>;
  }

  const finished = !busy && targets.length > 0 && targets.every((s) => progress[s.id]?.step === "done" || progress[s.id]?.step === "failed");
  return (
    <>
      <section className="card p-4" aria-labelledby="plugin-file-title">
        <h2 id="plugin-file-title" className="text-sm font-semibold">1. The plugin</h2>
        <div onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}
          className={`mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-5 ${over ? "border-accent bg-accent-soft/40" : "border-line"}`}>
          <div className="flex min-w-0 items-center gap-3">
            <FileUp className="h-5 w-5 shrink-0 text-subtle" aria-hidden />
            {file ? (
              <div className="min-w-0">
                <div className="truncate font-mono text-[13px]">{file.name}</div>
                <div className="text-xs text-muted">{fmtBytes(file.size)}</div>
              </div>
            ) : <p className="text-sm text-muted">Drop a plugin&apos;s .jar file here, or choose one.</p>}
          </div>
          <Button icon={<Upload className="h-4 w-4" />} disabled={busy} onClick={() => input.current?.click()}>{file ? "Choose another" : "Choose a jar"}</Button>
          <input ref={input} type="file" accept=".jar" className="hidden" aria-label="Plugin jar" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
        {fileError && <p className="mt-2 text-xs text-danger">{fileError}</p>}
      </section>

      <section className="card mt-4" aria-labelledby="plugin-servers-title">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <h2 id="plugin-servers-title" className="text-sm font-semibold">2. The servers</h2>
          <button type="button" className="text-xs text-accent-text hover:underline disabled:opacity-50" disabled={busy}
            onClick={() => setSelected(selected.size === all.length ? new Set() : new Set(all.map((s) => s.id)))}>
            {selected.size === all.length ? "Untick all" : "Tick all"}
          </button>
        </div>
        <ul className="divide-y divide-line">
          {all.map((s) => {
            const ticked = selected.has(s.id);
            const folder = folderOf(s);
            const jars = jarsOn(s);
            const matches = file ? jarsToReplace(file.name, jars) : [];
            const p = progress[s.id];
            return (
              <li key={s.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <label className="flex min-w-0 flex-1 items-center gap-2.5 text-sm">
                    <input type="checkbox" checked={ticked} disabled={busy} onChange={() => toggle(s.id)} />
                    <SoftwareLogo software={s.software} className="h-5 w-5" />
                    <span className="truncate font-medium">{s.name}</span>
                    <ExternalStatusBadge status={s.status} />
                    <span className="hidden truncate text-xs text-subtle sm:inline">{s.software} {s.version}</span>
                  </label>
                  {ticked && file && !p && (folder?.isLoading ? (
                    <span className="text-xs text-subtle">Reading {pluginFolder(s.software)}</span>
                  ) : (
                    <label className="flex items-center gap-2 text-xs text-muted">
                      Replaces
                      <select className="input w-auto max-w-[16rem] py-1 text-xs" value={replaces(s)} disabled={busy} onChange={(e) => setChosen((old) => ({ ...old, [s.id]: e.target.value }))}>
                        <option value="">Nothing: add as a new plugin</option>
                        {[...matches, ...jars.filter((j) => !matches.includes(j))].map((j) => <option key={j} value={j}>{j}{j === file.name ? " (same name)" : ""}</option>)}
                      </select>
                    </label>
                  ))}
                </div>
                {ticked && file && !p && folder?.isError && (
                  <p className="mt-1.5 text-xs text-danger">Couldn&apos;t read {pluginFolder(s.software)} on this server ({errorMessage(folder.error)}). The jar can still be uploaded, but nothing is replaced.</p>
                )}
                {ticked && file && !p && chosen[s.id] === undefined && matches.length > 1 && matches[0] !== file.name && (
                  <p className="mt-1.5 text-xs text-warn">Several jars here look like this plugin. Choose which one it replaces, and remove the others in <Link className="underline" href={`${externalHref(s)}/files`}>Files</Link>.</p>
                )}
                {p && <InstallProgress progress={p} />}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="card mt-4 p-4" aria-labelledby="plugin-go-title">
        <h2 id="plugin-go-title" className="text-sm font-semibold">3. Install</h2>
        <p className="mt-1 text-xs text-muted">A server loads a plugin when it starts, so the new version takes effect at each server&apos;s next restart.</p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <div>
            <label className="label" htmlFor="plugin-restart">Afterwards</label>
            <select id="plugin-restart" className="input w-auto" disabled={busy} value={restart ?? ""} onChange={(e) => setRestart(e.target.value ? Number(e.target.value) : null)}>
              <option value="">Don&apos;t restart</option>
              {DELAYS.map((m) => <option key={m} value={m}>Restart after a {m} minute warning</option>)}
            </select>
          </div>
          <Button variant="primary" icon={<Upload className="h-4 w-4" />} loading={busy} disabled={!file || targets.length === 0 || reading} onClick={() => void install()}>
            {targets.length > 1 ? `Install on ${targets.length} servers` : "Install"}
          </Button>
        </div>
        {!file && <p className="mt-2 text-xs text-subtle">Choose a jar first.</p>}
        {!busy && targets.length > 0 && reading && <p role="status" className="mt-2 text-xs text-subtle">Reading the plugins on each server.</p>}
        {file && targets.length === 0 && <p className="mt-2 text-xs text-subtle">Tick the servers to put it on.</p>}
        {finished && <p role="status" className="mt-3 text-xs text-muted">Finished. Each server&apos;s result is shown beside it above.</p>}
      </section>
    </>
  );
}

function InstallProgress({ progress: p }: { progress: Progress }) {
  if (p.step === "failed") return <p className="mt-1.5 flex items-start gap-1.5 text-xs text-danger"><XCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden /> Not uploaded: {p.error}</p>;
  if (p.step === "done") {
    return (
      <div className="mt-1.5 text-xs">
        <p className="flex items-start gap-1.5 text-muted"><CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-ok" aria-hidden /> {p.note}</p>
        {p.warning && <p className="mt-1 text-danger">{p.warning}</p>}
      </div>
    );
  }
  const label = p.step === "waiting" ? "Waiting for its turn" : p.step === "removing" ? "Removing the old jar" : p.step === "restarting" ? "Starting the restart countdown"
    // The bytes reach Arcten first and the provider second, so "100%" still has the second half to go.
    : p.fraction >= 1 ? "Sending to the provider" : `Uploading ${Math.round(p.fraction * 100)}%`;
  return <p role="status" className="mt-1.5 animate-pulse text-xs text-muted">{label}</p>;
}
