"use client";

import { DEFAULT_RESTART_MINUTES } from "@arcten/core/provider-restarts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, RefreshCw, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const DELAYS = [1, 2, 5, 10, 15, 30];

/** What players see during a countdown, for each kind of server. */
const WARNING_NOTES = {
  plugin: "The Arcten plugin shows players a boss bar that counts every second, and chat messages.",
  bossbar: "Players see a boss bar and chat messages counting down.",
  chat: "Players see chat messages counting down. Bedrock Edition has no boss bar command.",
  alert: "Players on every server behind this proxy see alert messages counting down.",
  none: "This kind of server has no console command that reaches players, so they get no warning in game. On Velocity, the Arcten plugin adds one.",
} as const;

/** An hour of the day in UTC as a range in this browser's time zone, for example "04:00 to 05:00". */
function localHourRange(utcHour: number) {
  const at = (hour: number) => {
    const d = new Date();
    d.setUTCHours(hour % 24, 0, 0, 0);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  };
  return `${at(utcHour)} to ${at(utcHour + 1)}`;
}

/** "4:05" for a countdown, "now" once it has run out. */
function clock(seconds: number) {
  if (seconds <= 0) return "now";
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

/** Seconds until a time, counted down once a second. */
function useSecondsUntil(iso: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!iso) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [iso]);
  return iso ? Math.max(0, Math.round((new Date(iso).getTime() - now) / 1000)) : 0;
}

/**
 * Restarts for a server, one of Arcten's own or at a hosting provider: a countdown that warns players first, and a daily
 * restart at the server's quietest hour. Arcten's worker sends the warnings and does the restart,
 * so a countdown keeps going when this page is closed.
 */
export function ExternalRestarts({ bindingId, serverName, running, canManage, canSchedule = canManage }: {
  bindingId: string;
  serverName: string;
  /** Whether the server is running. A stopped server can't be restarted with a countdown. */
  running: boolean;
  canManage: boolean;
  /** Whether they may set the daily restart. */
  canSchedule?: boolean;
}) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const path = { orgId: org.id, bindingId };
  const key = ["provider-server-restart", org.id, bindingId];
  const state = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart", { params: { path } })),
    // A countdown changes by the second; otherwise this only changes when someone edits it.
    refetchInterval: (q) => (q.state.data?.open ? 3000 : 30_000),
  });
  const done = (data: NonNullable<typeof state.data>) => {
    qc.setQueryData(key, data);
    void qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
    void qc.invalidateQueries({ queryKey: ["provider-upkeep", org.id] });
  };

  const [delay, setDelay] = useState<number>(DEFAULT_RESTART_MINUTES);
  const [reason, setReason] = useState("");
  const start = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart", { params: { path }, body: { delayMinutes: delay, reason } })),
    onSuccess: (data) => { done(data); setReason(""); },
  });
  const cancel = useMutation({
    mutationFn: () => unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart", { params: { path } })),
    onSuccess: done,
  });

  const s = state.data;
  const left = useSecondsUntil(s?.open?.restartAt ?? null);
  if (state.isError) return <div className="mt-4"><ErrorBanner message={errorMessage(state.error)} onRetry={() => void state.refetch()} /></div>;
  if (!s) return null;
  const { open, last } = s;
  // A countdown can end in a software update (started from the Software card), which restarts the server too.
  const what = open?.update ? "update" : "restart";

  function submit(e: FormEvent) {
    e.preventDefault();
    start.mutate();
  }

  return (
    <section className="card mt-4 p-4" aria-labelledby="restarts-title">
      <h2 id="restarts-title" className="text-sm font-semibold">Restarts</h2>
      <p className="mt-1 text-xs text-muted">{WARNING_NOTES[s.warnings]}</p>

      {open ? (
        <div role="status" className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn-dot/40 bg-warn-soft px-3 py-2.5">
          <div className="min-w-0 text-sm">
            <div className="font-medium">
              {open.status === "cancelling" ? `Cancelling the ${what}` : open.status === "restarting" || left <= 0 ? (open.update ? "Updating now" : "Restarting now")
                : <>{open.update ? "Updating" : "Restarting"} in <span className="font-mono">{clock(left)}</span></>}
            </div>
            <div className="text-xs text-muted">
              {open.source === "daily" ? "Daily restart" : `Started by ${open.requestedBy ?? "someone who has since left"}`}
              {open.source === "manual" && open.reason && <>: {open.reason}</>}
            </div>
            {open.warningError && <div className="mt-1 text-xs text-danger">The last warning didn&apos;t reach the server ({open.warningError}). The {what} still goes ahead.</div>}
          </div>
          {canManage && open.status === "pending" && (
            <Button size="sm" icon={<X className="h-3.5 w-3.5" />} loading={cancel.isPending} onClick={() => cancel.mutate()}>Cancel {what}</Button>
          )}
        </div>
      ) : canManage && (
        <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2">
          <div>
            <label className="label" htmlFor="restart-delay">Restart in</label>
            <select id="restart-delay" className="input w-auto" value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {DELAYS.map((m) => <option key={m} value={m}>{m} minute{m === 1 ? "" : "s"}</option>)}
            </select>
          </div>
          <div className="min-w-[12rem] flex-1">
            <label className="label" htmlFor="restart-reason">Reason shown to players (optional)</label>
            <input id="restart-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={80} placeholder="For example: plugin updates" autoComplete="off" />
          </div>
          <Button type="submit" variant="primary" icon={<RefreshCw className="h-4 w-4" />} loading={start.isPending} disabled={!running}
            title={running ? undefined : `${serverName} isn't running`}>Start countdown</Button>
        </form>
      )}
      {!open && !running && canManage && <p className="mt-2 text-xs text-subtle">The server isn&apos;t running, so there is nobody to warn. Use Start above.</p>}
      {start.isError && <div className="mt-3"><ErrorBanner message={errorMessage(start.error)} /></div>}
      {cancel.isError && <div className="mt-3"><ErrorBanner message={errorMessage(cancel.error)} /></div>}
      {!open && last && (
        <p className="mt-3 text-xs text-muted">
          Last {last.source === "daily" ? "daily restart" : last.update ? "update" : "restart"}: {last.status === "done" ? (last.update ? "applied" : "restarted") : last.status}
          {last.finishedAt && <> on {new Date(last.finishedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</>}.
          {last.error && <span className="text-danger"> {last.error}</span>}
          {last.retryAt && (new Date(last.retryAt).getTime() > Date.now()
            ? ` Arcten tries again at ${new Date(last.retryAt).toLocaleTimeString([], { timeStyle: "short" })}, and warns players first.`
            : " Arcten tries again as soon as the server is online and can be reached.")}
        </p>
      )}

      <DailyRestart key={JSON.stringify(s.schedule)} schedule={s.schedule} path={path} canManage={canSchedule} onSaved={done} />
    </section>
  );
}

type RestartState = Awaited<ReturnType<typeof loadRestartState>>;
type Schedule = RestartState["schedule"];
// Only used for its return type: the shape of the restart route's answer.
const loadRestartState = (path: { orgId: string; bindingId: string }) =>
  unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart", { params: { path } }));

function DailyRestart({ schedule, path, canManage, onSaved }: {
  schedule: Schedule;
  path: { orgId: string; bindingId: string };
  canManage: boolean;
  onSaved: (data: RestartState) => void;
}) {
  const [enabled, setEnabled] = useState(schedule.enabled);
  const [useQuietest, setUseQuietest] = useState(schedule.useQuietest);
  const [time, setTime] = useState(schedule.time);
  const [countdown, setCountdown] = useState(schedule.countdownMinutes);
  // A schedule that was never switched on has no time zone of its own yet: use this browser's.
  const timeZone = schedule.enabled ? schedule.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const changed = enabled !== schedule.enabled || useQuietest !== schedule.useQuietest || time !== schedule.time || countdown !== schedule.countdownMinutes;

  const save = useMutation({
    mutationFn: () => unwrap(api.PUT("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/restart/schedule", {
      params: { path }, body: { enabled, useQuietest, time, timeZone, countdownMinutes: countdown },
    })),
    onSuccess: onSaved,
  });

  return (
    <fieldset className="mt-4 border-t border-line pt-4" disabled={!canManage}>
      <legend className="sr-only">Daily restart</legend>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="accent-accent" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Restart every day
      </label>
      {enabled && (
        <div className="mt-3 space-y-3 pl-6 text-sm">
          <label className="flex items-start gap-2">
            <input type="radio" name="restart-when" className="mt-1 accent-accent" checked={useQuietest} onChange={() => setUseQuietest(true)} />
            <span>
              At the quietest hour
              <span className="block text-xs text-muted">
                {schedule.quietestHour !== null
                  ? <>Currently {localHourRange(schedule.quietestHour)}, from the last 14 days of player counts. It moves as your players&apos; habits do.</>
                  : <>Arcten needs three days of player counts to find it. Until then it uses the time below.</>}
              </span>
            </span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="restart-when" className="accent-accent" checked={!useQuietest} onChange={() => setUseQuietest(false)} />
            At a fixed time
          </label>
          {(!useQuietest || schedule.quietestHour === null) && (
            <div className="flex flex-wrap items-center gap-2 pl-6">
              <input type="time" aria-label="Restart time" className="input w-auto" value={time} required onChange={(e) => setTime(e.target.value)} />
              <span className="text-xs text-muted">{timeZone.replace(/_/g, " ")} time</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="daily-countdown">Warn players</label>
            <select id="daily-countdown" className="input w-auto" value={countdown} onChange={(e) => setCountdown(Number(e.target.value))}>
              {DELAYS.map((m) => <option key={m} value={m}>{m} minute{m === 1 ? "" : "s"}</option>)}
            </select>
            <span>before</span>
          </div>
        </div>
      )}
      {schedule.enabled && schedule.next && !changed && (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-muted">
          <Clock className="h-3.5 w-3.5" aria-hidden /> Next daily restart: {new Date(schedule.next).toLocaleString([], { weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}. A stopped server is left stopped.
        </p>
      )}
      {canManage && changed && (
        <div className="mt-3"><Button size="sm" variant="primary" loading={save.isPending} disabled={enabled && !time} onClick={() => save.mutate()}>Save daily restart</Button></div>
      )}
      {save.isError && <div className="mt-3"><ErrorBanner message={errorMessage(save.error)} /></div>}
    </fieldset>
  );
}
