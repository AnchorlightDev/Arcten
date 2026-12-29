"use client";

import { DEFAULT_RESTART_MINUTES } from "@arcten/core/provider-restarts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle, CheckCircle2, ExternalLink, Link2, LoaderCircle, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { serverHref } from "@/components/external-servers";
import { PluginIcon } from "@/components/plugin-icon";
import { Button, ErrorBanner, Modal, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const SITES = { modrinth: "Modrinth", hangar: "Hangar", spigot: "SpigotMC", github: "GitHub", pgm: "PGM Downloads" } as const;
const DELAYS = [1, 2, 5, 10, 15, 30];

/**
 * The official pages of common plugins whose files the sites often don't recognise, by the name in the jar.
 * They only fill in the link form: a person still confirms that it is the right plugin.
 */
const KNOWN_PAGES: Record<string, string> = {
  bungeeguard: "https://www.spigotmc.org/resources/79601/",
  essentials: "https://github.com/EssentialsX/Essentials",
  essentialschat: "https://github.com/EssentialsX/Essentials",
  essentialsspawn: "https://github.com/EssentialsX/Essentials",
  citizens: "https://www.spigotmc.org/resources/13811/",
  coreprotect: "https://modrinth.com/plugin/coreprotect",
  griefdefender: "https://www.spigotmc.org/resources/68900/",
  luckperms: "https://modrinth.com/plugin/luckperms",
  nuvotifier: "https://www.spigotmc.org/resources/13449/",
  pgm: "https://dl.pgm.fyi/download/pgm",
  plotsquared: "https://www.spigotmc.org/resources/77506/",
  protocollib: "https://www.spigotmc.org/resources/1997/",
  vault: "https://www.spigotmc.org/resources/34315/",
  votifierplus: "https://www.spigotmc.org/resources/74040/",
};

type ServerPlugins = NonNullable<Awaited<ReturnType<typeof getPlugins>>>;
type Plugin = ServerPlugins["plugins"][number];
type Quiet = ServerPlugins["quietTime"];
type Update = NonNullable<ServerPlugins["update"]>;
export type Restart = "none" | "now" | "quiet";

const getPlugins = (orgId: string, bindingId: string) =>
  unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins", { params: { path: { orgId, bindingId } } }));

/** Everything that shows plugins, updates or restarts is out of date once an update is approved. */
function useRefresh() {
  const { org } = useOrg();
  const qc = useQueryClient();
  return () => {
    for (const key of ["provider-server-plugins", "provider-plugin-updates", "provider-server-restart", "provider-companions"]) void qc.invalidateQueries({ queryKey: [key, org.id] });
  };
}

/** "3 plugins", "1 datapack" or "2 plugins and 1 datapack". */
function counted(items: readonly { kind: Plugin["kind"] }[]): string {
  const packs = items.filter((p) => p.kind === "datapack").length, plugins = items.length - packs;
  const some = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  return packs === 0 ? some(plugins, "plugin") : plugins === 0 ? some(packs, "datapack") : `${some(plugins, "plugin")} and ${some(packs, "datapack")}`;
}
/** A datapack that may have been changed by hand. It isn't ticked until someone does so. */
const unsure = (p: Plugin) => p.kind === "datapack" && !p.version;
/** Has signs of malware, and nobody marked it as safe. */
const flagged = (p: Plugin) => !!p.scan && !p.scan.trusted && (p.scan.result === "malware" || p.scan.result === "suspicious");
const PackTag = () => <span className="rounded border border-line px-1.5 text-[11px] text-muted">Datapack</span>;

const clock = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const quietLabel = (q: NonNullable<Quiet>) => `${clock(q.at)}, when about ${q.averagePlayers} player${q.averagePlayers === 1 ? " is" : "s are"} on`;

/** When the server restarts to load the new versions, and how long players are warned for. */
export function RestartChoice({ id, value, onChange, delay, onDelay, quiet, disabled }: {
  id: string; value: Restart; onChange: (v: Restart) => void; delay: number; onDelay: (m: number) => void;
  /** What the quiet time option says, or null when Arcten doesn't know it yet. */
  quiet: string | null; disabled: boolean;
}) {
  return (
    <>
      <div>
        <label className="label" htmlFor={`${id}-restart`}>Restart to load them</label>
        <select id={`${id}-restart`} className="input w-auto max-w-full" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as Restart)}>
          {quiet && <option value="quiet">{quiet}</option>}
          <option value="now">Now, after a warning</option>
          <option value="none">Don&apos;t restart, wait for the next one</option>
        </select>
      </div>
      {value !== "none" && (
        <div>
          <label className="label" htmlFor={`${id}-delay`}>Warn players for</label>
          <select id={`${id}-delay`} className="input w-auto" value={delay} disabled={disabled} onChange={(e) => onDelay(Number(e.target.value))}>
            {DELAYS.map((m) => <option key={m} value={m}>{m} minute{m === 1 ? "" : "s"}</option>)}
          </select>
        </div>
      )}
    </>
  );
}

function Source({ plugin: p }: { plugin: Plugin }) {
  if (!p.source) return null;
  const name = SITES[p.source.site];
  return p.source.url
    ? <a href={p.source.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent-text hover:underline">{name} <ExternalLink className="h-3 w-3" aria-hidden /></a>
    : <span>{name}</span>;
}

/**
 * The plugins and datapacks on a server and the updates there are for them on the sites in SITES. Nothing is
 * installed until someone ticks it and presses the button, or has set the plugin to update automatically. A plugin Arcten can't place,
 * because no site knows its file, can be linked to its page by hand.
 */
export function ExternalPlugins({ bindingId, canManage, canLink = canManage, onRemove }: {
  bindingId: string; canManage: boolean;
  /** Linking a plugin to its page counts for every server, so it can need more than managing this one. */
  canLink?: boolean;
  onRemove?: (file: string) => void;
}) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const refresh = useRefresh();
  const path = { orgId: org.id, bindingId };
  const key = ["provider-server-plugins", org.id, bindingId];
  const state = useQuery({
    queryKey: key,
    queryFn: () => getPlugins(org.id, bindingId),
    refetchInterval: (q) => (q.state.data?.checking || ["queued", "installing"].includes(q.state.data?.update?.status ?? "") ? 3000 : 60_000),
  });
  const show = (data: ServerPlugins) => qc.setQueryData(key, data);
  /** What someone ticked or unticked themselves. */
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const ticked = (p: Plugin) => flipped.has(p.file) === unsure(p);
  const [linking, setLinking] = useState<string | null>(null);
  const [restart, setRestart] = useState<Restart | null>(null);
  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);

  const check = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/check", { params: { path } })), onSuccess: show,
  });
  const unlink = useMutation({
    mutationFn: (file: string) => unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/link", { params: { path, query: { file } } })), onSuccess: show,
  });
  const auto = useMutation({
    mutationFn: (body: { file?: string; enabled: boolean }) => unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/auto-update", { params: { path }, body })), onSuccess: show,
  });
  const cancel = useMutation({
    mutationFn: () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/update", { params: { path } })), onSuccess: show,
  });
  const update = useMutation({
    mutationFn: async (v: { plugins: Plugin[]; restart: Restart }) => {
      const { results } = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/plugins/update", {
        params: { path: { orgId: org.id } },
        body: { servers: [{ bindingId, plugins: v.plugins.map((p) => ({ file: p.file, versionId: p.latestVersionId! })) }], restart: v.restart, delayMinutes: delay },
      }));
      if (!results[0]?.started) throw new Error(results[0]?.error ?? "The update wasn't started.");
    },
    onSettled: refresh,
  });

  const trust = useMutation({
    mutationFn: (body: { file: string; trusted: boolean }) => unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/trust", { params: { path }, body })),
    onSuccess: (data) => { show(data); setTrusting(null); },
  });
  const [trusting, setTrusting] = useState<Plugin | null>(null);

  const [undoing, setUndoing] = useState<Plugin | null>(null);
  const undo = useMutation({
    mutationFn: (v: { file: string; restart: "none" | "now" }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/undo", { params: { path }, body: { files: [v.file], restart: v.restart, delayMinutes: delay } })),
    onSuccess: (data) => { show(data); setUndoing(null); },
    onSettled: refresh,
  });

  // The Restarts card learns of the countdown as soon as an install finishes.
  const status = state.data?.update?.status;
  const before = useRef(status);
  useEffect(() => {
    if (before.current && before.current !== status) refresh();
    before.current = status;
  });

  const s = state.data;
  if (state.isError) return <div className="mt-4"><ErrorBanner message={errorMessage(state.error)} onRetry={() => void state.refetch()} /></div>;
  if (!s || !s.supported) return null;

  const u = s.update;
  const busy = u !== null && ["queued", "installing", "waiting"].includes(u.status);
  const updates = s.plugins.filter((p) => p.updateAvailable);
  const ready = updates.filter((p) => p.installable && p.latestVersionId);
  const chosen = ready.filter(ticked);
  const when: Restart = restart === "quiet" && !s.quietTime ? "none" : restart ?? (s.quietTime ? "quiet" : "none");
  const toggle = (file: string) => setFlipped((old) => {
    const next = new Set(old);
    if (!next.delete(file)) next.add(file);
    return next;
  });
  const infected = s.plugins.filter((p) => flagged(p) && p.scan?.result === "malware"), doubtful = s.plugins.filter((p) => flagged(p) && p.scan?.result === "suspicious");
  const failure = (trusting ? null : trust.error) ?? check.error ?? unlink.error ?? auto.error ?? cancel.error ?? update.error;

  return (
    <section className="card mt-4" aria-labelledby="plugins-title">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 id="plugins-title" className="text-sm font-semibold">{s.plugins.some((p) => p.kind === "datapack") ? "Plugins and datapacks" : "Plugins"}</h2>
          <p className="mt-0.5 text-xs text-muted">
            {!s.checkedAt ? "Reading this server's plugins. The first time takes up to a minute."
              : `${counted(s.plugins)}, ${updates.length ? `${updates.length} with an update` : "no updates found"}.${s.plugins.length > 0 && s.plugins.every((p) => p.scan?.result === "clean") ? " No known malware found." : ""}`}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-subtle">
          {s.checking ? <span role="status">Checking now</span> : s.checkedAt && <span>Checked {timeAgo(s.checkedAt)}</span>}
          {canManage && <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={check.isPending || s.checking} onClick={() => check.mutate()}>Check now</Button>}
        </div>
      </div>

      {(infected.length > 0 || doubtful.length > 0) && (
        <div role="alert" className={`flex gap-2.5 border-b border-line px-4 py-3 text-sm ${infected.length ? "bg-danger-soft" : "bg-warn-soft"}`}>
          <ShieldAlert className={`mt-0.5 h-4 w-4 shrink-0 ${infected.length ? "text-danger" : "text-warn"}`} aria-hidden />
          <div className="min-w-0">
            <p className="font-medium">{infected.length ? `Malware found in ${infected.map((p) => p.name ?? p.file).join(", ")}` : `Possible malware in ${doubtful.map((p) => p.name ?? p.file).join(", ")}`}</p>
            <p className="mt-0.5 text-xs text-muted">
              {infected.length
                ? "Stop the server and delete the file. Some kinds copy themselves into every other plugin, so replace those with fresh downloads, and change passwords and keys stored on this server."
                : "This is a sign, not proof: some harmless plugins do the same things. Check that it came from its official page, and mark it as safe if it did."}
            </p>
          </div>
        </div>
      )}

      {u && <LastUpdate update={u} canManage={canManage} cancelling={cancel.isPending} onCancel={() => cancel.mutate()} />}

      {s.plugins.length > 0 && (
        <ul className="divide-y divide-line">
          {[...infected, ...doubtful, ...updates.filter((p) => !flagged(p)), ...s.plugins.filter((p) => !p.updateAvailable && !flagged(p))].map((p) => (
            <li key={p.file} className="px-4 py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <label className="flex w-full min-w-0 items-center gap-2.5 sm:w-auto sm:flex-1" title={p.file}>
                  {canManage && !busy && ready.includes(p) && <input type="checkbox" checked={ticked(p)} disabled={update.isPending} onChange={() => toggle(p.file)} aria-label={`Update ${p.name}`} />}
                  <PluginIcon url={p.source?.iconUrl ?? null} className="h-6 w-6" />
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
                    <span className="break-words font-medium">{p.name ?? p.file}</span>
                    {p.kind === "datapack" && <PackTag />}
                    <span className={`break-all font-mono text-xs ${p.updateAvailable ? "text-accent-text" : "text-muted"}`}>{p.version ?? (p.updateAvailable && p.kind === "datapack" ? "unknown version" : null)}{p.updateAvailable && ` to ${p.latestVersion}`}</span>
                  </span>
                </label>
                <span className="flex items-center gap-3 text-xs text-muted">
                  <Source plugin={p} />
                  {canLink && p.name && p.source?.matchedBy === "link" && <button type="button" className="hover:text-fg hover:underline" disabled={unlink.isPending} onClick={() => unlink.mutate(p.file)}>Unlink</button>}
                  {/^Arcten-\d/.test(p.file) && <span>Kept up to date by Arcten</span>}
                  {canLink && p.name && (!p.source || p.source.matchedBy === "website" || p.source.matchedBy === "account") && !/^Arcten-\d/.test(p.file) && linking !== p.file && (
                    <button type="button" className="inline-flex items-center gap-1 hover:text-fg hover:underline" onClick={() => setLinking(p.file)}><Link2 className="h-3 w-3" aria-hidden /> {p.source ? "Change" : "Link to its page"}</button>
                  )}
                  {canManage && p.source && !/^Arcten-\d/.test(p.file) && (
                    <label className="flex items-center gap-1.5" title="Install new versions when Arcten finds them. They load at the next restart.">
                      <input type="checkbox" checked={p.autoUpdate} disabled={auto.isPending} onChange={(e) => auto.mutate({ file: p.file, enabled: e.target.checked })} aria-label={`Update ${p.name ?? p.file} automatically`} /> Auto
                    </label>
                  )}
                  {canManage && p.previous && <button type="button" className={p.previous.problem ? "font-medium text-danger hover:underline" : "hover:text-fg hover:underline"} disabled={busy && u?.status !== "waiting"} onClick={() => { undo.reset(); setUndoing(p); }}>Undo update</button>}
                  {canManage && onRemove && p.kind === "plugin" && !/^Arcten-\d/.test(p.file) && <button type="button" className="hover:text-fg hover:underline" disabled={busy} onClick={() => onRemove(p.file)}>Remove</button>}
                </span>
              </div>
              {flagged(p) && (
                <div className={`mt-1 text-xs ${p.scan!.result === "malware" ? "text-danger" : "text-warn"}`}>
                  <ul>{p.scan!.signs.map((sign) => <li key={sign}>{sign}</li>)}</ul>
                  {canLink && <button type="button" className="mt-1 text-muted hover:text-fg hover:underline" onClick={() => { trust.reset(); setTrusting(p); }}>Mark as safe</button>}
                </div>
              )}
              {p.scan?.trusted && (
                <p className="mt-1 text-xs text-muted">Marked as safe, although it has signs of malware. {canLink && <button type="button" className="hover:text-fg hover:underline" disabled={trust.isPending} onClick={() => trust.mutate({ file: p.file, trusted: false })}>Take that back</button>}</p>
              )}
              {p.scan?.result === "unread" && <p className="mt-1 text-xs text-muted">Arcten couldn&apos;t open every part of this file, so it wasn&apos;t fully checked for malware.</p>}
              {linking === p.file && <LinkForm bindingId={bindingId} plugin={p} onDone={(data) => { if (data) show(data); setLinking(null); }} />}
              {(p.updateAvailable || (p.kind === "datapack" && p.source && !p.latestVersion)) && p.note && <p className="mt-1 text-xs text-muted">{p.note}</p>}
              {!p.updateAvailable && p.kind === "plugin" && p.source && (!p.latestVersion || p.source.site === "pgm") && p.note && <p className="mt-1 text-xs text-muted">{p.note}</p>}
              {p.previous?.problem && <p className="mt-1 text-xs text-danger">{p.previous.problem} You can go back to {p.previous.version ?? "the version before"}.</p>}
              {p.error && <p className="mt-1 text-xs text-danger">{p.error}</p>}
            </li>
          ))}
        </ul>
      )}

      {s.disabled.length > 0 && (
        <p className="border-t border-line px-4 py-3 text-xs text-muted">
          Turned off by a schedule: {s.disabled.map((d) => `${d.name} (${timeAgo(d.disabledAt)})`).join(", ")}. A <Link href="/minecraft/commands" className="text-accent-text hover:underline">schedule</Link> can turn {s.disabled.length === 1 ? "it" : "them"} on again.
        </p>
      )}

      {canManage && !busy && ready.length > 0 && (
        <div className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3">
          <RestartChoice id="plugins" value={when} onChange={setRestart} delay={delay} onDelay={setDelay} disabled={update.isPending} quiet={s.quietTime && `At its quiet time: ${quietLabel(s.quietTime)}`} />
          <Button variant="primary" icon={<ArrowUpCircle className="h-4 w-4" />} loading={update.isPending} disabled={chosen.length === 0} onClick={() => update.mutate({ plugins: chosen, restart: when })}>
            Update {counted(chosen)}
          </Button>
          <p className="w-full text-xs text-subtle">
            A new version can change a plugin&apos;s settings or data, so read its page first for a big step.
            {chosen.some((p) => p.kind === "datapack") && " A datapack can change the world itself, which undoing the update doesn\u0027t reverse, so back up the world first."}
            {!s.quietTime && " Arcten can suggest a quiet time once it has three days of player counts for this server."}
          </p>
        </div>
      )}
      {canManage && s.plugins.length > 0 && (
        <label className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-line px-4 py-3 text-xs">
          <input type="checkbox" checked={s.autoUpdateDefault} disabled={auto.isPending} onChange={(e) => auto.mutate({ enabled: e.target.checked })} />
          Update every plugin automatically
          <span className="w-full text-subtle">Also plugins added later, but not datapacks. New versions load at the next restart, so a daily restart keeps the server current. You can turn single plugins on or off above.</span>
        </label>
      )}
      {s.error && <p className="border-t border-line px-4 py-3 text-xs text-danger">{s.error}</p>}
      {failure && <div className="px-4 pb-3 pt-1"><ErrorBanner message={errorMessage(failure)} /></div>}
      {trusting && (
        <Modal open onOpenChange={(o) => !o && setTrusting(null)} title={`Mark ${trusting.name ?? trusting.file} as safe?`}
          description="Arcten stops warning about this exact file on all your servers. Another version of it is looked at afresh."
          footer={<><Button variant="ghost" onClick={() => setTrusting(null)}>Cancel</Button><Button variant="danger" loading={trust.isPending} onClick={() => trust.mutate({ file: trusting.file, trusted: true })}>Mark as safe</Button></>}>
          <ul className="space-y-1 text-sm">{trusting.scan?.signs.map((sign) => <li key={sign}>{sign}</li>)}</ul>
          {trusting.scan?.result === "malware" && <p className="mt-3 text-sm text-danger">This matches a known kind of malware. Only go on if you are certain that it is a mistake.</p>}
          {trust.isError && <div className="mt-3"><ErrorBanner message={errorMessage(trust.error)} /></div>}
        </Modal>
      )}
      {undoing?.previous && <UndoDialog plugin={undoing} previous={undoing.previous} delay={delay} onDelay={setDelay} busy={undo.isPending} error={undo.isError ? errorMessage(undo.error) : null}
        onClose={() => setUndoing(null)} onUndo={(when) => undo.mutate({ file: undoing.file, restart: when })} />}
    </section>
  );
}

function UndoDialog({ plugin: p, previous, delay, onDelay, busy, error, onClose, onUndo }: {
  plugin: Plugin; previous: NonNullable<Plugin["previous"]>; delay: number; onDelay: (m: number) => void; busy: boolean; error: string | null; onClose: () => void; onUndo: (restart: "none" | "now") => void;
}) {
  const [when, setWhen] = useState<Restart>("now");
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`Go back to ${p.name} ${previous.version ?? "as it was"}?`}
      description={`It was updated to ${p.version ?? "the version there now"} ${timeAgo(previous.replacedAt)}.`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => onUndo(when === "now" ? "now" : "none")}>Undo update</Button></>}>
      <div className="flex flex-wrap gap-3"><RestartChoice id="undo" value={when} onChange={setWhen} delay={delay} onDelay={onDelay} quiet={null} disabled={busy} /></div>
      <p className="mt-3 text-sm text-muted">{p.kind === "datapack" ? "Only the datapack goes back. What the newer version changed in the world stays changed." : "Only the jar goes back. If the newer version changed the plugin\u0027s settings or data, the old one may not be able to read them."} Arcten won&apos;t install this same version by itself again.</p>
      {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
    </Modal>
  );
}

/** What happened to the updates approved last. */
function LastUpdate({ update: u, canManage, cancelling, onCancel }: { update: Update; canManage: boolean; cancelling: boolean; onCancel: () => void }) {
  const open = ["queued", "installing", "waiting"].includes(u.status);
  // A finished update is news for a day. After that the audit log has it.
  if (!open && Date.now() - new Date(u.requestedAt).getTime() > 24 * 3600_000) return null;
  const undone = u.items.every((i) => i.undo);
  // Nothing was there before: the Arcten plugin or spark, put on for the first time.
  const title = undone ? {
    queued: "The old version is about to be put back.", installing: "Putting the old version back now.", waiting: "The old version is back.",
    done: u.restart === "none" ? "The old version is back and loads when the server next restarts." : "The old version is back.",
    failed: "The old version wasn't put back.", cancelled: "Going back was cancelled.",
  }[u.status] : u.items.every((i) => !i.from) ? {
    queued: "The install is about to start.", installing: "Installing now.",
    waiting: `Installed. The server restarts ${u.restartAt ? clock(u.restartAt) : "at its quiet time"} to load it.`,
    done: u.restart === "none" ? "Installed. It loads when the server next restarts." : "Installed.",
    failed: "The install failed.", cancelled: "The install was cancelled.",
  }[u.status] : {
    queued: "The updates are about to start.", installing: "Installing the updates now.",
    waiting: `The new versions are in place. The server restarts ${u.restartAt ? clock(u.restartAt) : "at its quiet time"} to load them.`,
    done: u.restart === "none" ? "The new versions are in place and load when the server next restarts." : "The updates were installed.",
    failed: "The updates weren't installed.", cancelled: "The updates were cancelled.",
  }[u.status];
  return (
    <div role="status" className={`border-b border-line px-4 py-3 text-sm ${open ? "bg-warn-soft" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{title}</span>
        {canManage && (u.status === "queued" || u.status === "waiting") && <Button size="sm" loading={cancelling} onClick={onCancel}>{u.status === "waiting" ? "Cancel the restart" : "Cancel"}</Button>}
      </div>
      {u.note && <p className="mt-1 text-xs text-muted">{u.note}</p>}
      <UpdateItems update={u} className="mt-2" />
    </div>
  );
}

/** Each plugin in an approved update: installed, failed and why, being installed now, or still to come. They are installed in this order. */
function UpdateItems({ update: u, className = "" }: { update: Update; className?: string }) {
  const current = u.status === "installing" ? u.items.findIndex((i) => i.status === "waiting") : -1;
  return (
    <ul className={`space-y-1 text-xs ${className}`}>
      {u.items.map((i, n) => (
        <li key={i.file} className="flex items-start gap-1.5">
          {i.status === "done" ? <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-ok" aria-hidden />
            : i.status === "failed" ? <XCircle className="mt-px h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
            : n === current ? <LoaderCircle className="mt-px h-3.5 w-3.5 shrink-0 animate-spin text-muted motion-reduce:animate-none" aria-hidden />
            : <span className="w-3.5 shrink-0" />}
          <span className="min-w-0 break-words">
            {i.title ?? i.name} {i.from ? `${i.from} ${i.undo ? "back to" : "to"} ${i.to}` : i.to}
            {i.status === "failed" ? <span className="text-danger">: {i.error}</span>
              : i.status === "done" ? <span className="text-muted">: {i.undo ? "put back" : "installed"}</span>
              : u.status === "installing" && <span className="text-muted">: {n === current ? "installing now" : "next in line"}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** How far an approved update is, in a few words. Null when there is nothing left to say about it. */
function progressText(u: Update): string | null {
  const total = u.items.length, done = u.items.filter((i) => i.status === "done").length, failed = u.items.filter((i) => i.status === "failed").length;
  const installed = failed ? `${done} of ${total} installed` : "Installed";
  switch (u.status) {
    case "queued": return "Waiting its turn";
    case "installing": return `Installing ${Math.min(done + failed + 1, total)} of ${total}`;
    case "waiting": return `${installed}, restarts ${u.restartAt ? clock(u.restartAt) : "at its quiet time"}`;
    case "failed": return "Not installed";
    case "done": return u.note ? installed : `${installed}, ${u.restart === "none" ? "loads at the next restart" : "restart started"}`;
    case "cancelled": return null;
  }
}

function LinkForm({ bindingId, plugin, onDone }: { bindingId: string; plugin: Plugin; onDone: (data: ServerPlugins | null) => void }) {
  const { org } = useOrg();
  const pack = plugin.kind === "datapack", known = pack ? undefined : KNOWN_PAGES[plugin.name?.toLowerCase() ?? ""];
  const [url, setUrl] = useState(known ?? "");
  const link = useMutation({
    mutationFn: () => unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins/link", { params: { path: { orgId: org.id, bindingId } }, body: { file: plugin.file, url } })),
    onSuccess: onDone,
  });
  return (
    <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); link.mutate(); }}>
      <div className="min-w-0 flex-1 basis-64">
        <label className="label" htmlFor="plugin-page">{plugin.name}&apos;s page on Modrinth{!pack && ", Hangar or SpigotMC, its GitHub repository, or its download on dl.pgm.fyi"}</label>
        <input id="plugin-page" className="input" autoFocus required maxLength={500} placeholder={`https://modrinth.com/${plugin.kind}/...`} value={url} onChange={(e) => setUrl(e.target.value)} />
      </div>
      <Button type="submit" variant="primary" loading={link.isPending} disabled={!url.trim()}>Link</Button>
      <Button type="button" variant="ghost" onClick={() => onDone(null)}>Close</Button>
      {pack ? <p className="w-full text-xs text-subtle">Counts for {plugin.file} on all your servers. Check that it is the right datapack: Arcten can&apos;t tell from the file.</p>
      : <p className="w-full text-xs text-subtle">{known && "This is its usual page. "}Counts for {plugin.name} on all your servers. A file is only installed if it says it is {plugin.name}. On GitHub, Arcten installs the jar attached to the newest release. A private repository needs its account connected under <Link href="/settings/integrations" className="text-accent-text hover:underline">Integrations</Link>.</p>}
      {link.isError && <p className="w-full text-xs text-danger">{errorMessage(link.error)}</p>}
    </form>
  );
}

/** Plugin updates across every server, approved together. Shows nothing when there are none. */
export function ExternalPluginUpdates({ canManage }: { canManage: boolean }) {
  const { org } = useOrg();
  const refresh = useRefresh();
  const list = useQuery({
    queryKey: ["provider-plugin-updates", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/plugins/updates", { params: { path: { orgId: org.id } } })),
    refetchInterval: (q) => (q.state.data?.some((s) => s.busy) ? 5000 : 60_000),
  });
  /** What someone ticked or unticked themselves, as "server/file". */
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [restart, setRestart] = useState<Restart | null>(null);
  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const update = useMutation({
    mutationFn: (v: { servers: { bindingId: string; plugins: { file: string; versionId: string }[] }[]; restart: Restart }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/plugins/update", { params: { path: { orgId: org.id } }, body: { ...v, delayMinutes: delay } })),
    onSettled: refresh,
  });

  const servers = list.data ?? [];
  if (servers.length === 0) return null;
  const withUpdates = servers.filter((s) => s.plugins.length > 0).length;
  const canInstall = servers.some((s) => !s.busy && s.plugins.some((p) => p.installable));
  const id = (bindingId: string, file: string) => `${bindingId}/${file}`;
  const ticked = (bindingId: string, p: Plugin) => flipped.has(id(bindingId, p.file)) === unsure(p);
  const chosen = servers.filter((s) => !s.busy)
    .map((s) => ({ bindingId: s.bindingId, quiet: s.quietTime, plugins: s.plugins.filter((p) => p.installable && p.latestVersionId && ticked(s.bindingId, p)).map((p) => ({ file: p.file, versionId: p.latestVersionId! })) }))
    .filter((s) => s.plugins.length > 0);
  const count = chosen.reduce((n, s) => n + s.plugins.length, 0);
  // Only offered when it can be kept for every ticked server.
  const quiet = chosen.length > 0 && chosen.every((s) => s.quiet);
  const when: Restart = restart === "quiet" && !quiet ? "none" : restart ?? (quiet ? "quiet" : "none");
  const results = new Map((update.data?.results ?? []).map((r) => [r.bindingId, r]));
  const toggle = (bindingId: string, plugins: Plugin[], on: boolean) => setFlipped((old) => {
    const next = new Set(old);
    for (const p of plugins) if (on === unsure(p)) next.add(id(bindingId, p.file)); else next.delete(id(bindingId, p.file));
    return next;
  });

  return (
    <section className="card mb-4" aria-labelledby="plugin-updates-title">
      <div className="border-b border-line px-4 py-3">
        <h2 id="plugin-updates-title" className="text-sm font-medium">{servers.some((s) => s.plugins.some((p) => p.kind === "datapack")) ? "Plugin and datapack updates" : "Plugin updates"}</h2>
        <p className="mt-0.5 text-xs text-muted">{withUpdates > 0 ? `Newer versions for ${withUpdates === 1 ? "one server" : `${withUpdates} servers`}. Nothing is installed until you approve it here, except what is set to update automatically.` : "The updates you approved."}</p>
      </div>
      <ul className="divide-y divide-line">
        {servers.map((s) => {
          const installable = s.plugins.filter((p) => p.installable);
          const error = results.get(s.bindingId)?.error;
          // How a finished update went is news for an hour, and why a plugin failed for a day. The server's page and the audit log keep both.
          const age = s.update ? Date.now() - new Date(s.update.requestedAt).getTime() : 0;
          const u = s.busy || age < 24 * 3600_000 ? s.update : null;
          const progress = u && (s.busy || age < 3600_000 || s.plugins.length === 0) ? progressText(u) : null;
          // Plugins in the update are listed with how they went. Once it is over, one that failed is back among the updates, with the reason.
          const plugins = s.busy && u ? s.plugins.filter((p) => !u.items.some((i) => i.file === p.file)) : s.plugins;
          const failure = (file: string) => (s.busy ? null : u?.items.find((i) => i.file === file && i.status === "failed")?.error);
          return (
            <li key={s.bindingId} className="gap-x-4 px-4 py-2.5 text-sm sm:grid sm:grid-cols-[7rem_minmax(0,1fr)]">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 self-start">
                {canManage && !s.busy && installable.length > 0 && <input type="checkbox" checked={installable.every((p) => ticked(s.bindingId, p))} disabled={update.isPending} onChange={(e) => toggle(s.bindingId, installable, e.target.checked)} aria-label={`Every update on ${s.name}`} />}
                <Link href={serverHref(s)} className="truncate font-medium hover:text-accent-text">{s.name}</Link>
                {progress && <span role="status" className="text-xs text-muted">{progress}</span>}
              </div>
              <div className="mt-1.5 min-w-0 space-y-1.5 sm:mt-0.5">
              {u && (s.busy || plugins.length === 0) && <UpdateItems update={u} />}
              {progress && u?.note && <p className="text-xs text-muted">{u.note}</p>}
              {plugins.length > 0 && <ul className="space-y-1.5 text-xs">
                {plugins.map((p) => {
                  return (
                    <li key={p.file} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <label className="flex min-w-0 items-center gap-2">
                        {canManage && !s.busy && p.installable && <input type="checkbox" checked={ticked(s.bindingId, p)} disabled={update.isPending} onChange={(e) => toggle(s.bindingId, [p], e.target.checked)} aria-label={`${p.name} on ${s.name}`} />}
                        <PluginIcon url={p.source?.iconUrl ?? null} className="h-5 w-5" />
                        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                          <span className="break-words">{p.name}</span>
                          {p.kind === "datapack" && <PackTag />}
                          <span className="break-all font-mono text-muted">{p.version ?? "unknown version"} to {p.latestVersion}</span>
                        </span>
                      </label>
                      <Source plugin={p} />
                      {s.busy && <span className="text-muted">Not in this update</span>}
                      {(!p.installable || p.kind === "datapack") && p.note && <span className="w-full text-muted">{p.note}</span>}
                      {failure(p.file) && <span className="w-full text-danger">Last try failed: {failure(p.file)}</span>}
                    </li>
                  );
                })}
              </ul>}
              {error && <p className="text-xs text-danger">{error}</p>}
              </div>
            </li>
          );
        })}
      </ul>
      {canManage && canInstall && (
        <div className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3">
          <RestartChoice id="plugin-updates" value={when} onChange={setRestart} delay={delay} onDelay={setDelay} disabled={update.isPending} quiet={quiet ? "At each server's quiet time" : null} />
          <Button variant="primary" icon={<ArrowUpCircle className="h-4 w-4" />} loading={update.isPending} disabled={count === 0}
            onClick={() => update.mutate({ servers: chosen.map(({ bindingId, plugins }) => ({ bindingId, plugins })), restart: when })}>
            {count === 1 ? "Install 1 update" : `Install ${count} updates`}{chosen.length > 1 && ` on ${chosen.length} servers`}
          </Button>
        </div>
      )}
      {update.isError && <div className="px-4 pb-3"><ErrorBanner message={errorMessage(update.error)} /></div>}
    </section>
  );
}
