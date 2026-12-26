"use client";

import { useQuery } from "@tanstack/react-query";
import { cx } from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** An hour of the day in UTC, shown in this browser's time zone, for example "14:00". */
function localTime(utcHour: number) {
  const d = new Date();
  d.setUTCHours(((utcHour % 24) + 24) % 24, 0, 0, 0);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

/**
 * When a server at a hosting provider is busy and quiet: average players for each hour of the day.
 * Arcten records a player count about every five minutes, so this fills in over the first few days.
 */
export function ExternalPlayerActivity({ bindingId }: { bindingId: string }) {
  const { org } = useOrg();
  const activity = useQuery({
    queryKey: ["provider-server-activity", org.id, bindingId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/activity", {
      params: { path: { orgId: org.id, bindingId }, query: {} },
    })),
    refetchInterval: 5 * 60_000,
  });
  const a = activity.data;
  if (!a) return null;

  const byHour = new Map(a.hours.map((h) => [h.hour, h]));
  const top = Math.max(1, ...a.hours.map((h) => h.average));
  const quiet = a.quietestHour === null ? null : byHour.get(a.quietestHour)!;

  return (
    <section className="card mt-4 p-4" aria-labelledby="activity-title">
      <h2 id="activity-title" className="text-sm font-semibold">Player activity</h2>
      <p className="mt-1 text-xs text-muted">
        {quiet
          ? <>Quietest between <strong className="text-fg">{localTime(quiet.hour)} and {localTime(quiet.hour + 1)}</strong>, with {quiet.average} players on average over the last {a.days} days.</>
          : a.since
            ? <>Arcten has recorded player counts since {new Date(a.since).toLocaleDateString()}. It needs three days of them before it names a quiet time.</>
            : <>No player counts yet. Arcten records one about every five minutes while the server is online.</>}
      </p>
      {a.hours.length > 0 && (
        <>
          <ol className="mt-3 flex h-20 items-end gap-0.5" aria-label="Average players for each hour of the day">
            {Array.from({ length: 24 }, (_, i) => {
              // Start the chart at local midnight, whatever the time zone.
              const hour = (i + Math.round(new Date().getTimezoneOffset() / 60) + 24) % 24;
              const h = byHour.get(hour);
              const label = `${localTime(hour)}: ${h ? `${h.average} players on average, ${h.peak} at most` : "no counts yet"}`;
              return (
                <li key={hour} title={label} aria-label={label} className="flex h-full flex-1 items-end">
                  <div className={cx("w-full rounded-sm", hour === a.quietestHour ? "bg-ok-dot" : h ? "bg-accent/60" : "bg-line")}
                    style={{ height: h ? `${Math.max(4, (h.average / top) * 100)}%` : "2px" }} />
                </li>
              );
            })}
          </ol>
          <div className="mt-1 flex justify-between text-2xs text-subtle" aria-hidden>
            <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
          </div>
          <p className="mt-2 text-2xs text-subtle">Times are in your time zone. Hover over a bar for its numbers.</p>
        </>
      )}
    </section>
  );
}
