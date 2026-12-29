"use client";

import { DEFAULT_RESTART_MINUTES } from "@arcten/core/provider-restarts";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Pencil, Play, Plus, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { serverHref, useUpkeep } from "@/components/external-servers";
import { MinecraftTabs } from "@/components/minecraft-tabs";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { DAYS, describeCron, fromCron, HOUR_STEPS, MINUTE_STEPS, toCron, type When } from "@/lib/command-times";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const load = (orgId: string) => unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/command-schedules", { params: { path: { orgId } } }));
type Schedule = Awaited<ReturnType<typeof load>>[number];
type PluginChange = Schedule["plugins"][number];
type Body = { name: string; commands: string[]; plugins: PluginChange[]; restartMinutes: number | null; cron: string | null; runAt: string | null; timeZone: string; servers: string[]; onlyWithPlayers: boolean; enabled: boolean };
interface Choice { bindingId: string; name: string }

const bodyOf = (s: Schedule): Body => ({ name: s.name, commands: s.commands, plugins: s.plugins, restartMinutes: s.restartMinutes, cron: s.cron, runAt: s.runAt, timeZone: s.timeZone, servers: s.servers.map((b) => b.bindingId), onlyWithPlayers: s.onlyWithPlayers, enabled: s.enabled });

const moment = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const minutes = (n: number) => `${n} minute${n === 1 ? "" : "s"}`;
/** It was to run once, and has. */
const finished = (s: Schedule) => s.enabled && !!s.runAt && !s.nextRunAt;

/** What a schedule does, in the order it does it. */
function Steps({ schedule: s }: { schedule: Schedule }) {
  return (
    <>
      {s.commands.length > 0 && <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-sunken px-3 py-2 font-mono text-xs">{s.commands.join("\n")}</pre>}
      {(s.plugins.length > 0 || s.restartMinutes !== null) && (
        <ul className="mt-2 space-y-0.5 text-sm">
          {s.plugins.map((p) => <li key={p.name} className="break-words">Turn {p.enabled ? "on" : "off"} {p.name}</li>)}
          {s.restartMinutes !== null && <li>Restart after a {minutes(s.restartMinutes).replace(/s$/, "")} warning</li>}
        </ul>
      )}
    </>
  );
}

/** What is done on servers at set times: commands, plugins turned on or off, and restarts. Arcten's worker does it. */
export default function ScheduledCommandsPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const key = ["command-schedules", org.id];
  const list = useQuery({ queryKey: key, queryFn: () => load(org.id), refetchInterval: 15_000 });
  const everywhere = useResourceAccess("organization", org.id);
  const upkeep = useUpkeep();
  const choices: Choice[] = upkeep.data?.filter((s) => (s.own ? everywhere.has("service.console") : can("providers.operate"))) ?? [];
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const [running, setRunning] = useState<Schedule | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  const save = useMutation({
    mutationFn: ({ id, body }: { id: string | null; body: Body }) => (id
      ? unwrap(api.PUT("/api/v1/organizations/{orgId}/minecraft/command-schedules/{scheduleId}", { params: { path: { orgId: org.id, scheduleId: id } }, body }))
      : unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/command-schedules", { params: { path: { orgId: org.id } }, body }))),
    onSuccess: () => { setEditing(null); void refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/organizations/{orgId}/minecraft/command-schedules/{scheduleId}", { params: { path: { orgId: org.id, scheduleId: id } } })),
    onSuccess: () => { setDeleting(null); void refresh(); },
  });
  const run = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/command-schedules/{scheduleId}/run", { params: { path: { orgId: org.id, scheduleId: id } } })),
    // The worker sends them within a few seconds.
    onSuccess: () => { setRunning(null); setTimeout(() => void refresh(), 7000); },
  });
  const open = (s: Schedule | "new") => { save.reset(); setEditing(s); };
  const add = choices.length > 0 && <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => open("new")}>New schedule</Button>;

  return (
    <>
      <PageHeader title="Schedules" description="Send commands, turn plugins on or off and restart your Minecraft servers at set times." actions={add} />
      <MinecraftTabs />
      {save.isError && !editing && <div className="mb-3"><ErrorBanner message={errorMessage(save.error)} /></div>}
      {list.isError ? <ErrorBanner message={errorMessage(list.error)} onRetry={() => void list.refetch()} />
        : !list.data ? <Skeleton className="h-48" />
        : list.data.length === 0 ? (
          <div className="card"><EmptyState icon={<Clock className="h-5 w-5" />} title="Nothing scheduled yet"
            body={choices.length ? "For example, remind players of your Discord every hour, or turn an event's plugin off and restart when the event ends." : "You need permission to send console commands to a server to schedule anything."} action={add} /></div>
        ) : (
          <ul className="card divide-y divide-line">
            {list.data.map((s) => (
              <li key={s.id} className="px-4 py-3.5">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2"><h2 className="break-words text-sm font-semibold">{s.name}</h2>{!s.enabled ? <Badge>Off</Badge> : finished(s) && <Badge>Finished</Badge>}</div>
                    <p className="mt-0.5 text-xs text-muted">
                      {s.runAt ? `Once, ${moment(s.runAt)}` : s.cron && <>{describeCron(s.cron)}{fromCron(s.cron).kind !== "minutes" && ` (${s.timeZone.replace(/_/g, " ")})`}</>}
                      {s.onlyWithPlayers && s.commands.length > 0 && (s.plugins.length || s.restartMinutes !== null ? ", commands only while players are on" : ", only while players are on")}.
                      {s.cron && s.nextRunAt && ` Next: ${new Date(s.nextRunAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}.`}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {!finished(s) && <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ id: s.id, body: { ...bodyOf(s), enabled: !s.enabled } })}>{s.enabled ? "Turn off" : "Turn on"}</Button>}
                    <Button size="sm" variant="ghost" icon={<Play className="h-3.5 w-3.5" />} onClick={() => { run.reset(); setRunning(s); }}>Run now</Button>
                    <Button size="sm" variant="ghost" aria-label={`Edit ${s.name}`} icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => open(s)} />
                    <Button size="sm" variant="ghost" aria-label={`Delete ${s.name}`} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => { remove.reset(); setDeleting(s); }} />
                  </div>
                </div>
                <Steps schedule={s} />
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  {s.servers.map((b) => (
                    <li key={b.bindingId}>
                      <Link href={serverHref(b)} className="font-medium text-fg hover:text-accent-text">{b.name}</Link>{" "}
                      {!b.lastRun ? "not run yet" : <>
                        <span className={b.lastRun.status === "failed" ? "text-danger" : ""}>{b.lastRun.status !== "done" ? b.lastRun.status : s.plugins.length || s.restartMinutes !== null ? "done" : "sent"}</span> {timeAgo(b.lastRun.at)}{b.lastRun.detail && `: ${b.lastRun.detail}`}
                      </>}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}

      {editing && <Editor schedule={editing === "new" ? null : editing} choices={choices} saving={save.isPending} error={save.isError ? errorMessage(save.error) : null}
        onClose={() => setEditing(null)} onSave={(body) => save.mutate({ id: editing === "new" ? null : editing.id, body })} />}
      <Modal open={!!running} onOpenChange={(o) => !o && setRunning(null)} title={`Run ${running?.name ?? ""} now?`}
        description={running && `It starts on ${running.servers.map((b) => b.name).join(", ")} within a few seconds, whoever is online.`}
        footer={<><Button variant="ghost" onClick={() => setRunning(null)}>Cancel</Button><Button variant="primary" loading={run.isPending} onClick={() => run.mutate(running!.id)}>Run now</Button></>}>
        {running && <Steps schedule={running} />}
        {run.isError && <div className="mt-3"><ErrorBanner message={errorMessage(run.error)} /></div>}
      </Modal>
      <Modal open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} title={`Delete ${deleting?.name ?? ""}?`}
        footer={<><Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(deleting!.id)}>Delete</Button></>}>
        <p className="text-sm text-muted">It won&apos;t run any more. Plugins it turned off stay off. To pause it instead, turn it off.</p>
        {remove.isError && <div className="mt-3"><ErrorBanner message={errorMessage(remove.error)} /></div>}
      </Modal>
    </>
  );
}

const KINDS = [["minutes", "Every few minutes"], ["hours", "Every few hours"], ["daily", "Every day"], ["weekly", "On certain days"], ["custom", "Custom (cron)"]] as const;
const START: Record<When["kind"], When> = {
  minutes: { kind: "minutes", every: 30 }, hours: { kind: "hours", every: 1 }, daily: { kind: "daily", time: "18:00" }, weekly: { kind: "weekly", time: "18:00", days: [5] }, custom: { kind: "custom", cron: "0 18 * * 5" },
};

const DELAYS = [1, 2, 5, 10, 15, 30];
/** A moment as a date and time box wants it, in this browser's time zone. */
const forInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** The plugins of the servers a schedule is for, by name, and which servers have each. */
function usePluginNames(servers: string[]) {
  const { org } = useOrg();
  const results = useQueries({
    queries: servers.map((bindingId) => ({
      queryKey: ["provider-server-plugins", org.id, bindingId],
      queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/plugins", { params: { path: { orgId: org.id, bindingId } } })),
    })),
  });
  const found = new Map<string, { name: string; on: Set<string> }>();
  results.forEach((r, i) => {
    for (const name of [...(r.data?.plugins ?? []).filter((p) => p.kind === "plugin"), ...(r.data?.disabled ?? [])].map((p) => p.name)) {
      // Arcten looks after these two itself.
      if (!name || /^(arcten|spark)$/i.test(name)) continue;
      const known = found.get(name.toLowerCase()) ?? { name, on: new Set<string>() };
      known.on.add(servers[i]!);
      found.set(name.toLowerCase(), known);
    }
  });
  return { plugins: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)), loaded: results.every((r) => r.isSuccess), failed: results.some((r) => r.isError) };
}

function PluginChanges({ value, onChange, servers }: { value: PluginChange[]; onChange: (v: PluginChange[]) => void; servers: Choice[] }) {
  const { plugins, loaded, failed } = usePluginNames(servers.map((s) => s.bindingId));
  const left = plugins.filter((p) => !value.some((v) => v.name.toLowerCase() === p.name.toLowerCase()));
  return (
    <fieldset>
      <legend className="label">Plugins</legend>
      {value.length > 0 && (
        <ul className="mb-2 space-y-2">
          {value.map((v) => {
            const on = plugins.find((p) => p.name.toLowerCase() === v.name.toLowerCase())?.on;
            const missing = loaded ? servers.filter((s) => !on?.has(s.bindingId)) : [];
            return (
              <li key={v.name} className="text-sm">
                <div className="flex items-center gap-2">
                  <select aria-label={`What to do with ${v.name}`} className="input w-auto" value={v.enabled ? "on" : "off"} onChange={(e) => onChange(value.map((x) => (x === v ? { ...x, enabled: e.target.value === "on" } : x)))}>
                    <option value="off">Turn off</option><option value="on">Turn on</option>
                  </select>
                  <span className="min-w-0 break-words font-medium">{v.name}</span>
                  <Button size="sm" variant="ghost" aria-label={`Leave ${v.name} as it is`} icon={<X className="h-3.5 w-3.5" />} onClick={() => onChange(value.filter((x) => x !== v))} />
                </div>
                {missing.length > 0 && <p className="mt-1 text-xs text-danger">Not found on {missing.map((s) => s.name).join(", ")}, so the schedule would fail there.</p>}
              </li>
            );
          })}
        </ul>
      )}
      <select aria-label="Add a plugin" className="input w-auto max-w-full" value="" disabled={!left.length || value.length >= 20} onChange={(e) => onChange([...value, { name: e.target.value, enabled: false }])}>
        <option value="">{!servers.length ? "Choose a server first" : left.length ? "Add a plugin" : loaded ? "No more plugins found" : failed ? "The plugins couldn't be loaded" : "Loading plugins"}</option>
        {left.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
      </select>
      <p className="mt-1 text-xs text-muted">A plugin that is off keeps its settings and data. Changes take effect when the server restarts. Plugins that need one you turn off stop working too.</p>
    </fieldset>
  );
}

function Editor({ schedule, choices, saving, error, onClose, onSave }: {
  schedule: Schedule | null; choices: Choice[]; saving: boolean; error: string | null; onClose: () => void; onSave: (body: Body) => void;
}) {
  const [name, setName] = useState(schedule?.name ?? "");
  const [text, setText] = useState(schedule?.commands.join("\n") ?? "say ");
  const [when, setWhen] = useState<When>(schedule?.cron ? fromCron(schedule.cron) : START.hours);
  /** The moment to run at, for a schedule that runs once. */
  const [once, setOnce] = useState<string | null>(schedule?.runAt ? forInput(new Date(schedule.runAt)) : null);
  const [plugins, setPlugins] = useState<PluginChange[]>(schedule?.plugins ?? []);
  const [restart, setRestart] = useState<number | null>(schedule?.restartMinutes ?? null);
  const [servers, setServers] = useState<Set<string>>(new Set(schedule?.servers.map((s) => s.bindingId) ?? (choices.length === 1 ? [choices[0]!.bindingId] : [])));
  const [onlyWithPlayers, setOnly] = useState(schedule?.onlyWithPlayers ?? true);
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone, timeZone = once === null ? schedule?.timeZone ?? here : here;
  // "say" alone is what the box starts with.
  const commands = text.split("\n").map((c) => c.trim()).filter((c) => c && c !== "say");
  // A server that is already in the schedule stays offered, also when it isn't in the list any more.
  const offered = [...choices, ...(schedule?.servers.filter((s) => !choices.some((c) => c.bindingId === s.bindingId)) ?? [])];
  const chosen = offered.filter((s) => servers.has(s.bindingId));
  const past = once !== null && (schedule?.enabled ?? true) && new Date(once).getTime() <= Date.now();
  const ready = name.trim() && (commands.length > 0 || plugins.length > 0 || restart !== null) && commands.length <= 10 && servers.size > 0
    && (once !== null ? once && !past : (when.kind !== "weekly" || when.days.length > 0) && (when.kind !== "custom" || when.cron.trim()));

  function submit(e: FormEvent) {
    e.preventDefault();
    if (ready) onSave({ name: name.trim(), commands, plugins, restartMinutes: restart, cron: once === null ? toCron(when) : null, runAt: once === null ? null : new Date(once).toISOString(), timeZone, servers: [...servers], onlyWithPlayers, enabled: schedule?.enabled ?? true });
  }
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={schedule ? "Edit schedule" : "New schedule"} size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="schedule-form" loading={saving} disabled={!ready}>Save</Button></>}>
      <form id="schedule-form" className="space-y-4" onSubmit={submit}>
        <Field label="Name" htmlFor="schedule-name"><input id="schedule-name" className="input" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="End of the event" /></Field>
        <fieldset>
          <legend className="label">Servers</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            {offered.map((s) => (
              <label key={s.bindingId} className="flex items-center gap-2">
                <input type="checkbox" className="accent-accent" checked={servers.has(s.bindingId)} onChange={(e) => setServers((old) => {
                  const next = new Set(old);
                  if (e.target.checked) next.add(s.bindingId); else next.delete(s.bindingId);
                  return next;
                })} /> {s.name}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Commands" htmlFor="schedule-commands" error={commands.length > 10 ? "Ten commands is the most." : undefined}
          hint="Optional. One per line, up to ten, sent in this order. Start a line with say to post a message in chat. A Velocity proxy has no say command.">
          <textarea id="schedule-commands" className="input min-h-20 font-mono text-xs" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        <PluginChanges value={plugins} onChange={setPlugins} servers={chosen} />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" className="accent-accent" checked={restart !== null} onChange={(e) => setRestart(e.target.checked ? DEFAULT_RESTART_MINUTES : null)} /> Restart at the end</label>
          {restart !== null && (
            <select aria-label="How long players are warned" className="input w-auto" value={restart} onChange={(e) => setRestart(Number(e.target.value))}>
              {[...new Set([...DELAYS, restart])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>Warn players for {minutes(n)}</option>)}
            </select>
          )}
          {restart === null && plugins.length > 0 && <span className="text-xs text-muted">Without a restart, the plugin changes wait for the next one.</span>}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="label" htmlFor="schedule-kind">When</label>
            <select id="schedule-kind" className="input w-auto" value={once === null ? when.kind : "once"} onChange={(e) => {
              if (e.target.value === "once") { setOnce(forInput(new Date(Date.now() + 3600_000))); return; }
              setOnce(null); setWhen(START[e.target.value as When["kind"]]);
            }}>
              <option value="once">Once</option>
              {KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          {once !== null && <input type="datetime-local" aria-label="Date and time" className="input w-auto" required value={once} onChange={(e) => setOnce(e.target.value)} />}
          {once === null && (when.kind === "minutes" || when.kind === "hours") && (
            <select aria-label="How often" className="input w-auto" value={when.every} onChange={(e) => setWhen({ ...when, every: Number(e.target.value) })}>
              {(when.kind === "minutes" ? MINUTE_STEPS : HOUR_STEPS).map((n) => <option key={n} value={n}>Every {n === 1 ? "hour" : `${n} ${when.kind}`}</option>)}
            </select>
          )}
          {once === null && (when.kind === "daily" || when.kind === "weekly") && <input type="time" aria-label="Time" className="input w-auto" required value={when.time} onChange={(e) => setWhen({ ...when, time: e.target.value || "00:00" })} />}
          {once === null && when.kind === "custom" && <input aria-label="Cron expression" className="input w-44 font-mono" required maxLength={120} value={when.cron} onChange={(e) => setWhen({ kind: "custom", cron: e.target.value })} />}
        </div>
        {once === null && when.kind === "weekly" && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {DAYS.map(([n, label]) => (
              <label key={n} className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-accent" checked={when.days.includes(n)} onChange={(e) => setWhen({ ...when, days: e.target.checked ? [...when.days, n] : when.days.filter((d) => d !== n) })} /> {label}
              </label>
            ))}
          </div>
        )}
        {past && once && <p className="text-xs text-danger">Choose a time that is still to come.</p>}
        {(once !== null || when.kind !== "minutes") && <p className="text-xs text-muted">In {timeZone.replace(/_/g, " ")} time.{once === null && when.kind === "custom" && " Five fields: minute, hour, day of the month, month, day of the week."}</p>}
        {commands.length > 0 && <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-accent" checked={onlyWithPlayers} onChange={(e) => setOnly(e.target.checked)} /> Don&apos;t send the commands while nobody is on</label>}
        {error && <ErrorBanner message={error} />}
      </form>
    </Modal>
  );
}
