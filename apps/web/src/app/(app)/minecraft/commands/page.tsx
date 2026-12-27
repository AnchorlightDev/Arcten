"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Pencil, Play, Plus, Trash2 } from "lucide-react";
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
type Body = { name: string; commands: string[]; cron: string; timeZone: string; servers: string[]; onlyWithPlayers: boolean; enabled: boolean };
interface Choice { bindingId: string; name: string }

const bodyOf = (s: Schedule): Body => ({ name: s.name, commands: s.commands, cron: s.cron, timeZone: s.timeZone, servers: s.servers.map((b) => b.bindingId), onlyWithPlayers: s.onlyWithPlayers, enabled: s.enabled });

/** Commands and announcements that are sent to servers at set times. Arcten's worker sends them. */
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
      <PageHeader title="Scheduled commands" description="Send announcements and console commands to your Minecraft servers at set times." actions={add} />
      <MinecraftTabs />
      {save.isError && !editing && <div className="mb-3"><ErrorBanner message={errorMessage(save.error)} /></div>}
      {list.isError ? <ErrorBanner message={errorMessage(list.error)} onRetry={() => void list.refetch()} />
        : !list.data ? <Skeleton className="h-48" />
        : list.data.length === 0 ? (
          <div className="card"><EmptyState icon={<Clock className="h-5 w-5" />} title="Nothing scheduled yet"
            body={choices.length ? "For example, remind players of your Discord every hour, or clear dropped items every 30 minutes." : "You need permission to send console commands to a server to schedule any."} action={add} /></div>
        ) : (
          <ul className="card divide-y divide-line">
            {list.data.map((s) => (
              <li key={s.id} className="px-4 py-3.5">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2"><h2 className="break-words text-sm font-semibold">{s.name}</h2>{!s.enabled && <Badge>Off</Badge>}</div>
                    <p className="mt-0.5 text-xs text-muted">
                      {describeCron(s.cron)}{fromCron(s.cron).kind !== "minutes" && ` (${s.timeZone.replace(/_/g, " ")})`}{s.onlyWithPlayers && ", only while players are on"}.
                      {s.nextRunAt && ` Next: ${new Date(s.nextRunAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}.`}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ id: s.id, body: { ...bodyOf(s), enabled: !s.enabled } })}>{s.enabled ? "Turn off" : "Turn on"}</Button>
                    <Button size="sm" variant="ghost" icon={<Play className="h-3.5 w-3.5" />} onClick={() => { run.reset(); setRunning(s); }}>Run now</Button>
                    <Button size="sm" variant="ghost" aria-label={`Edit ${s.name}`} icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => open(s)} />
                    <Button size="sm" variant="ghost" aria-label={`Delete ${s.name}`} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => { remove.reset(); setDeleting(s); }} />
                  </div>
                </div>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-sunken px-3 py-2 font-mono text-xs">{s.commands.join("\n")}</pre>
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  {s.servers.map((b) => (
                    <li key={b.bindingId}>
                      <Link href={serverHref(b)} className="font-medium text-fg hover:text-accent-text">{b.name}</Link>{" "}
                      {!b.lastRun ? "not run yet" : <>
                        <span className={b.lastRun.status === "failed" ? "text-danger" : ""}>{b.lastRun.status === "done" ? "sent" : b.lastRun.status}</span> {timeAgo(b.lastRun.at)}{b.lastRun.detail && `: ${b.lastRun.detail}`}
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
      <Modal open={!!running} onOpenChange={(o) => !o && setRunning(null)} title="Send these commands now?"
        description={running && `They go to ${running.servers.map((b) => b.name).join(", ")} within a few seconds, whoever is online.`}
        footer={<><Button variant="ghost" onClick={() => setRunning(null)}>Cancel</Button><Button variant="primary" loading={run.isPending} onClick={() => run.mutate(running!.id)}>Send now</Button></>}>
        <pre className="whitespace-pre-wrap break-words font-mono text-xs">{running?.commands.join("\n")}</pre>
        {run.isError && <div className="mt-3"><ErrorBanner message={errorMessage(run.error)} /></div>}
      </Modal>
      <Modal open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} title={`Delete ${deleting?.name ?? ""}?`}
        footer={<><Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(deleting!.id)}>Delete</Button></>}>
        <p className="text-sm text-muted">Its commands won&apos;t be sent any more. To pause it instead, turn it off.</p>
        {remove.isError && <div className="mt-3"><ErrorBanner message={errorMessage(remove.error)} /></div>}
      </Modal>
    </>
  );
}

const KINDS = [["minutes", "Every few minutes"], ["hours", "Every few hours"], ["daily", "Every day"], ["weekly", "On certain days"], ["custom", "Custom (cron)"]] as const;
const START: Record<When["kind"], When> = {
  minutes: { kind: "minutes", every: 30 }, hours: { kind: "hours", every: 1 }, daily: { kind: "daily", time: "18:00" }, weekly: { kind: "weekly", time: "18:00", days: [5] }, custom: { kind: "custom", cron: "0 18 * * 5" },
};

function Editor({ schedule, choices, saving, error, onClose, onSave }: {
  schedule: Schedule | null; choices: Choice[]; saving: boolean; error: string | null; onClose: () => void; onSave: (body: Body) => void;
}) {
  const [name, setName] = useState(schedule?.name ?? "");
  const [text, setText] = useState(schedule?.commands.join("\n") ?? "say ");
  const [when, setWhen] = useState<When>(schedule ? fromCron(schedule.cron) : START.hours);
  const [servers, setServers] = useState<Set<string>>(new Set(schedule?.servers.map((s) => s.bindingId) ?? (choices.length === 1 ? [choices[0]!.bindingId] : [])));
  const [onlyWithPlayers, setOnly] = useState(schedule?.onlyWithPlayers ?? true);
  const timeZone = schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  // "say" alone is what the box starts with.
  const commands = text.split("\n").map((c) => c.trim()).filter((c) => c && c !== "say");
  // A server that is already in the schedule stays offered, also when it isn't in the list any more.
  const offered = [...choices, ...(schedule?.servers.filter((s) => !choices.some((c) => c.bindingId === s.bindingId)) ?? [])];
  const ready = name.trim() && commands.length > 0 && commands.length <= 10 && servers.size > 0 && (when.kind !== "weekly" || when.days.length > 0) && (when.kind !== "custom" || when.cron.trim());

  function submit(e: FormEvent) {
    e.preventDefault();
    if (ready) onSave({ name: name.trim(), commands, cron: toCron(when), timeZone, servers: [...servers], onlyWithPlayers, enabled: schedule?.enabled ?? true });
  }
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={schedule ? "Edit schedule" : "New schedule"} size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="schedule-form" loading={saving} disabled={!ready}>Save</Button></>}>
      <form id="schedule-form" className="space-y-4" onSubmit={submit}>
        <Field label="Name" htmlFor="schedule-name"><input id="schedule-name" className="input" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Discord reminder" /></Field>
        <Field label="Commands" htmlFor="schedule-commands" error={commands.length > 10 ? "Ten commands is the most." : undefined}
          hint="One per line, up to ten, sent in this order. Start a line with say to post a message in chat. A Velocity proxy has no say command.">
          <textarea id="schedule-commands" className="input min-h-24 font-mono text-xs" required spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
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
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="label" htmlFor="schedule-kind">When</label>
            <select id="schedule-kind" className="input w-auto" value={when.kind} onChange={(e) => setWhen(START[e.target.value as When["kind"]])}>
              {KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          {(when.kind === "minutes" || when.kind === "hours") && (
            <select aria-label="How often" className="input w-auto" value={when.every} onChange={(e) => setWhen({ ...when, every: Number(e.target.value) })}>
              {(when.kind === "minutes" ? MINUTE_STEPS : HOUR_STEPS).map((n) => <option key={n} value={n}>Every {n === 1 ? "hour" : `${n} ${when.kind}`}</option>)}
            </select>
          )}
          {(when.kind === "daily" || when.kind === "weekly") && <input type="time" aria-label="Time" className="input w-auto" required value={when.time} onChange={(e) => setWhen({ ...when, time: e.target.value || "00:00" })} />}
          {when.kind === "custom" && <input aria-label="Cron expression" className="input w-44 font-mono" required maxLength={120} value={when.cron} onChange={(e) => setWhen({ kind: "custom", cron: e.target.value })} />}
        </div>
        {when.kind === "weekly" && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {DAYS.map(([n, label]) => (
              <label key={n} className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-accent" checked={when.days.includes(n)} onChange={(e) => setWhen({ ...when, days: e.target.checked ? [...when.days, n] : when.days.filter((d) => d !== n) })} /> {label}
              </label>
            ))}
          </div>
        )}
        {when.kind !== "minutes" && <p className="text-xs text-muted">In {timeZone.replace(/_/g, " ")} time.{when.kind === "custom" && " Five fields: minute, hour, day of the month, month, day of the week."}</p>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-accent" checked={onlyWithPlayers} onChange={(e) => setOnly(e.target.checked)} /> Skip a server while nobody is on it</label>
        {error && <ErrorBanner message={error} />}
      </form>
    </Modal>
  );
}
