"use client";

import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";

export interface Point {
  t: string;
  v: number | null;
}

/**
 * Single-series time chart: 2px line, faint area, recessive grid, one y-axis,
 * crosshair + tooltip on hover/touch/keyboard (focus, then arrow keys / Home / End).
 * No animation. Gaps (null values, or a time jump much larger than the usual
 * sample interval) render as breaks, never as zero or an interpolated line.
 */
export function TimeChart({
  title,
  points,
  format,
  max,
  height = 112,
  live = false,
  current,
}: {
  title: string;
  points: Point[];
  format: (v: number) => string;
  max?: number;
  height?: number;
  /** When true, a pulsing dot marks the latest sample to show the chart is updating. */
  live?: boolean;
  /** The value right now, when the chart's last point is an average over a longer time. */
  current?: number;
}) {
  const gradId = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 600;
  const H = height;
  const padT = 8, padB = 18;

  const { path, area, yMax, xs, head } = useMemo(() => {
    const vals = points.map((p) => p.v).filter((v): v is number => v != null);
    const times = points.map((p) => Date.parse(p.t));
    const steps = times.slice(1).map((t, i) => t - times[i]!).filter((d) => d > 0).sort((a, b) => a - b);
    const typical = steps.length ? steps[Math.floor(steps.length / 2)]! : 0;
    const gapBefore = (i: number) => i > 0 && typical > 0 && times[i]! - times[i - 1]! > typical * 2.5;
    const top = max ?? niceMax(Math.max(1, ...vals));
    const n = points.length;
    const x = (i: number) => (n <= 1 ? W : (i / (n - 1)) * W);
    const y = (v: number) => padT + (1 - v / top) * (H - padT - padB);
    let d = "", a = "", open = false, startX = 0;
    points.forEach((p, i) => {
      if (p.v == null || (open && gapBefore(i))) {
        if (open) a += `L${x(i - 1)},${H - padB}L${startX},${H - padB}Z`;
        open = false;
        if (p.v == null) return;
      }
      if (!open) {
        d += `M${x(i)},${y(p.v)}`;
        a += `M${x(i)},${H - padB}L${x(i)},${y(p.v)}`;
        startX = x(i);
        open = true;
      } else {
        d += `L${x(i)},${y(p.v)}`;
        a += `L${x(i)},${y(p.v)}`;
      }
    });
    if (open) a += `L${x(n - 1)},${H - padB}L${startX},${H - padB}Z`;
    let head: { x: number; y: number } | null = null;
    for (let i = points.length - 1; i >= 0; i--) {
      const v = points[i]!.v;
      if (v != null) { head = { x: x(i), y: y(v) }; break; }
    }
    return { path: d, area: a, yMax: top, xs: points.map((_, i) => x(i)), head };
  }, [points, max, H]);

  const onMove = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || points.length === 0) return;
    const rel = ((clientX - r.left) / r.width) * W;
    let best = 0;
    xs.forEach((x, i) => {
      if (Math.abs(x - rel) < Math.abs(xs[best]! - rel)) best = i;
    });
    setHover(best);
  };

  const onKey = (e: KeyboardEvent) => {
    if (points.length === 0) return;
    const last = points.length - 1;
    const cur = hover ?? last;
    const step = e.shiftKey ? 10 : 1;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = Math.max(0, cur - step);
    else if (e.key === "ArrowRight") next = Math.min(last, cur + step);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else if (e.key === "Escape") { setHover(null); return; }
    if (next == null) return;
    e.preventDefault();
    setHover(next);
  };

  const hp = hover != null ? points[hover] : null;
  const span = points.length > 1 ? Date.parse(points[points.length - 1]!.t) - Date.parse(points[0]!.t) : 0;
  const long = span > 20 * 3600_000;
  const latest = [...points].reverse().find((p) => p.v != null);

  return (
    <figure className="card p-4">
      <figcaption className="flex items-baseline justify-between">
        <span className="text-xs text-muted">{title}</span>
        <span className="text-sm font-semibold tabular-nums">{current != null ? format(current) : latest?.v != null ? format(latest.v) : "—"}</span>
      </figcaption>
      {points.length < 2 ? (
        <div className="grid place-items-center text-xs text-subtle" style={{ height: H }}>
          Collecting samples…
        </div>
      ) : (
        <div className="relative mt-2">
          <svg
            ref={ref}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className="h-auto w-full touch-none overflow-visible rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            tabIndex={0}
            onKeyDown={onKey}
            onFocus={() => setHover((h) => h ?? points.length - 1)}
            onBlur={() => setHover(null)}
            style={{ height: H }}
            role="img"
            aria-label={`${title}: latest ${latest?.v != null ? format(latest.v) : "unknown"}, maximum on scale ${format(yMax)}`}
            onMouseMove={(e) => onMove(e.clientX)}
            onMouseLeave={() => setHover(null)}
            onTouchMove={(e) => e.touches[0] && onMove(e.touches[0].clientX)}
            onTouchEnd={() => setHover(null)}
          >
            <defs>
              <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="rgb(var(--accent))" stopOpacity="0.22" />
                <stop offset="1" stopColor="rgb(var(--accent))" stopOpacity="0" />
              </linearGradient>
            </defs>
            {[0, 0.5, 1].map((f) => (
              <line key={f} x1={0} x2={W} y1={padT + f * (H - padT - padB)} y2={padT + f * (H - padT - padB)}
                stroke="rgb(var(--line))" strokeWidth={1} vectorEffect="non-scaling-stroke" strokeDasharray={f === 1 ? undefined : "3 4"} />
            ))}
            <path d={area} fill={`url(#${gradId})`} />
            <path d={path} fill="none" stroke="rgb(var(--accent))" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
            {hover != null && (
              <line x1={xs[hover]} x2={xs[hover]} y1={padT} y2={H - padB} stroke="rgb(var(--subtle))" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            )}
            {hp?.v != null && (
              <line x1={0} x2={W} y1={padT + (1 - hp.v / yMax) * (H - padT - padB)} y2={padT + (1 - hp.v / yMax) * (H - padT - padB)}
                stroke="rgb(var(--subtle))" strokeWidth={1} strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
            )}
          </svg>
          {live && head && (
            <span
              className="pointer-events-none absolute z-10 block h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-surface"
              style={{ left: `${(head.x / W) * 100}%`, top: head.y }}
              aria-hidden
            >
            </span>
          )}
          <div className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-subtle">{format(yMax)}</div>
          <div className="mt-0.5 flex justify-between text-[10px] text-subtle">
            <span>{fmtTime(points[0]!.t, long)}</span>
            <span>{fmtTime(points[points.length - 1]!.t, long)}</span>
          </div>
          {hp && (
            <div
              role="status" aria-live="polite"
              className="pointer-events-none absolute -top-1 z-10 whitespace-nowrap -translate-x-1/2 -translate-y-full rounded border border-line-strong bg-surface px-2 py-1 text-[11px] shadow-lg"
              style={{ left: `${(xs[hover!]! / W) * 100}%` }}
            >
              <div className="font-semibold tabular-nums">{hp.v != null ? format(hp.v) : "No data"}</div>
              <div className="text-subtle">{fmtTime(hp.t, long, true)}</div>
            </div>
          )}
        </div>
      )}
    </figure>
  );
}

/**
 * A small trend line for a table row. Pass the same max to every row so their heights can be compared.
 * Point at it to read a value; the row should show the current one as text.
 */
export function TrendLine({ label, times, values, max, format }: { label: string; times: string[]; values: (number | null)[]; max: number; format: (v: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 200, H = 28;
  const x = (i: number) => (values.length <= 1 ? W : (i / (values.length - 1)) * W);
  const y = (v: number) => H - 1 - (v / (max || 1)) * (H - 3);
  // A lone sample between gaps still gets a dot: a round cap on a line of no length.
  const d = values.map((v, i) => (v == null ? "" : `${i > 0 && values[i - 1] != null ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}${values[i - 1] == null && values[i + 1] == null ? "h0" : ""}`)).join("");
  const v = hover != null ? values[hover] : null;
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-7 w-full overflow-visible" role="img" aria-label={label}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.min(values.length - 1, Math.max(0, Math.round(((e.clientX - r.left) / r.width) * (values.length - 1))))); }}>
        <rect width={W} height={H} fill="transparent" />
        <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} stroke="rgb(var(--line))" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        <path d={d} fill="none" stroke="rgb(var(--accent))" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} stroke="rgb(var(--subtle))" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
      </svg>
      {hover != null && times[hover] && (
        <div className="pointer-events-none absolute bottom-full z-10 mb-1 -translate-x-1/2 whitespace-nowrap rounded border border-line-strong bg-surface px-2 py-1 text-[11px] shadow-lg" style={{ left: `${(x(hover) / W) * 100}%` }}>
          <span className="font-semibold tabular-nums">{v != null ? format(v) : "No data"}</span> <span className="text-subtle">{fmtTime(times[hover]!, true)}</span>
        </div>
      )}
    </div>
  );
}

/** Capacity bar: used (solid) and reserved (outlined) against total; labels carry the meaning. */
export function CapacityBar({ label, used, reserved, total, format }: { label: string; used: number | null; reserved: number; total: number | null; format: (v: number) => string }) {
  if (total == null || total <= 0) {
    return (
      <div>
        <div className="flex justify-between text-xs"><span className="text-muted">{label}</span><span className="text-subtle">Not reported</span></div>
        <div className="mt-1.5 h-1.5 rounded-full bg-raised" />
      </div>
    );
  }
  const pct = (v: number) => `${Math.min(100, Math.max(0, (v / total) * 100))}%`;
  const ratio = used != null ? used / total : 0;
  const tone = ratio > 0.9 ? "bg-danger" : ratio > 0.75 ? "bg-warn" : "bg-accent";
  return (
    <div>
      <div className="flex justify-between gap-2 text-xs">
        <span className="text-muted">{label}</span>
        <span className="tabular-nums">
          {used != null ? format(used) : "—"} <span className="text-subtle">/ {format(total)}</span>
        </span>
      </div>
      <div className="relative mt-1.5 h-1.5 overflow-hidden rounded-full bg-raised" role="meter" aria-valuemin={0} aria-valuemax={total} aria-valuenow={used ?? 0} aria-label={`${label} used`}>
        <div className={`absolute inset-y-0 left-0 rounded-full ${tone}`} style={{ width: pct(used ?? 0) }} />
        {reserved > 0 && <div className="absolute inset-y-0 left-0 rounded-full border border-fg/40" style={{ width: pct(reserved) }} />}
      </div>
    </div>
  );
}

function niceMax(v: number) {
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * exp) return m * exp;
  return 10 * exp;
}

function fmtTime(iso: string, withDate = false, seconds = false) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", ...(seconds && !withDate ? { second: "2-digit" } : {}) });
  return withDate ? `${d.toLocaleDateString("en-AU", { day: "numeric", month: "short" })} ${time}` : time;
}

/**
 * Turns a cumulative byte/packet counter into per-second rates. A counter that goes
 * backwards (host reboot, agent restart) or a missing neighbour yields null so the
 * chart shows a gap instead of a huge negative or false spike.
 */
export function counterToRate(points: Point[]): Point[] {
  return points.map((p, i) => {
    const prev = points[i - 1];
    if (!prev || p.v == null || prev.v == null) return { t: p.t, v: null };
    const secs = (Date.parse(p.t) - Date.parse(prev.t)) / 1000;
    if (secs <= 0 || p.v < prev.v) return { t: p.t, v: null };
    return { t: p.t, v: (p.v - prev.v) / secs };
  });
}

export const fmtBytes = (b: number) => {
  if (b < 1024) return `${b.toFixed(0)} B`;
  const u = ["KiB", "MiB", "GiB", "TiB"];
  let i = -1;
  do {
    b /= 1024;
    i++;
  } while (b >= 1024 && i < u.length - 1);
  return `${b.toFixed(b < 10 ? 1 : 0)} ${u[i]}`;
};
export const fmtRate = (b: number) => `${fmtBytes(b)}/s`;
export const fmtPct = (v: number) => `${v.toFixed(v < 10 ? 1 : 0)}%`;
export const fmtCpu = (m: number) => `${(m / 1000).toFixed(m % 1000 ? 1 : 0)} vCPU`;
