"use client";

import { useId, useMemo, useRef, useState } from "react";

export interface Point {
  t: string;
  v: number | null;
}

/**
 * Single-series time chart: 2px line, faint area, recessive grid, one y-axis,
 * crosshair + tooltip on hover/touch. Gaps (null) render as breaks, never as zero.
 */
export function TimeChart({
  title,
  points,
  format,
  max,
  height = 112,
  live = false,
}: {
  title: string;
  points: Point[];
  format: (v: number) => string;
  max?: number;
  height?: number;
  /** When true, a pulsing dot marks the latest sample to show the chart is updating. */
  live?: boolean;
}) {
  const gradId = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 600;
  const H = height;
  const padT = 8, padB = 18;

  const { path, area, yMax, xs, head } = useMemo(() => {
    const vals = points.map((p) => p.v).filter((v): v is number => v != null);
    const top = max ?? niceMax(Math.max(1, ...vals));
    const n = points.length;
    const x = (i: number) => (n <= 1 ? W : (i / (n - 1)) * W);
    const y = (v: number) => padT + (1 - v / top) * (H - padT - padB);
    let d = "", a = "", open = false, startX = 0;
    points.forEach((p, i) => {
      if (p.v == null) {
        if (open) a += `L${x(i - 1)},${H - padB}L${startX},${H - padB}Z`;
        open = false;
        return;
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

  const hp = hover != null ? points[hover] : null;
  const latest = [...points].reverse().find((p) => p.v != null);

  return (
    <figure className="card p-4">
      <figcaption className="flex items-baseline justify-between">
        <span className="text-xs text-muted">{title}</span>
        <span className="text-sm font-semibold tabular-nums">{latest?.v != null ? format(latest.v) : "—"}</span>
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
            className="h-auto w-full touch-none overflow-visible"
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
          </svg>
          {live && head && (
            <span
              className="pointer-events-none absolute z-10 block h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-surface"
              style={{ left: `${(head.x / W) * 100}%`, top: head.y }}
              aria-hidden
            >
              <span className="absolute -inset-1 animate-ping rounded-full bg-accent/50" />
            </span>
          )}
          <div className="pointer-events-none absolute right-0 top-0 text-[10px] tabular-nums text-subtle">{format(yMax)}</div>
          <div className="mt-0.5 flex justify-between text-[10px] text-subtle">
            <span>{fmtTime(points[0]!.t)}</span>
            <span>{fmtTime(points[points.length - 1]!.t)}</span>
          </div>
          {hp && (
            <div
              className="pointer-events-none absolute -top-1 z-10 -translate-x-1/2 -translate-y-full rounded border border-line-strong bg-surface px-2 py-1 text-[11px] shadow-lg"
              style={{ left: `${(xs[hover!]! / W) * 100}%` }}
            >
              <div className="font-semibold tabular-nums">{hp.v != null ? format(hp.v) : "No data"}</div>
              <div className="text-subtle">{fmtTime(hp.t)}</div>
            </div>
          )}
        </div>
      )}
    </figure>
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
        <div className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-500 ease-out ${tone}`} style={{ width: pct(used ?? 0) }} />
        {reserved > 0 && <div className="absolute inset-y-0 left-0 rounded-full border border-fg/40 transition-[width] duration-500 ease-out" style={{ width: pct(reserved) }} />}
      </div>
    </div>
  );
}

function niceMax(v: number) {
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * exp) return m * exp;
  return 10 * exp;
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" });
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
