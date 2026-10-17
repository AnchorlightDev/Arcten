"use client";

import { useEffect, useState } from "react";
import { cx } from "@/components/ui";

type Point = { at: string; cpuPercent: number; memoryUsedBytes: number; healthCheckOk: boolean | null };
const WINDOW_MS = 2 * 60_000;
const POLL_MS = 2000;

function fmtBytes(n: number) {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GiB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(0)} MiB`;
  return `${(n / 1024).toFixed(0)} KiB`;
}

/** Polls GET …/services/:id/metrics every 2s while the tab is visible; shows the last 2 minutes. */
export function useLiveUsage(orgId: string, serviceId: string, enabled = true) {
  const [points, setPoints] = useState<Point[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ctrl: AbortController | null = null;
    let alive = true;
    const tick = async () => {
      if (document.hidden) return; // resumed by visibilitychange
      ctrl = new AbortController();
      try {
        const r = await fetch(`/api/v1/organizations/${orgId}/services/${serviceId}/metrics?minutes=5`, { credentials: "include", signal: ctrl.signal });
        if (!r.ok) throw new Error(r.status === 403 ? "You don't have access to metrics." : `Metrics unavailable (${r.status})`);
        const body = (await r.json()) as { points: Point[] };
        const cutoff = Date.now() - WINDOW_MS;
        if (alive) { setPoints(body.points.filter((p) => Date.parse(p.at) >= cutoff)); setError(null); }
      } catch (e) {
        if (alive && (e as Error).name !== "AbortError") setError((e as Error).message);
      }
      if (alive && !document.hidden) timer = setTimeout(tick, POLL_MS);
    };
    const onVis = () => { if (timer) clearTimeout(timer); timer = null; if (!document.hidden) void tick(); else ctrl?.abort(); };
    document.addEventListener("visibilitychange", onVis);
    void tick();
    return () => { alive = false; document.removeEventListener("visibilitychange", onVis); if (timer) clearTimeout(timer); ctrl?.abort(); };
  }, [orgId, serviceId, enabled]);
  return { points, error };
}

function Sparkline({ values, times, format, max, tone }: { values: number[]; times: string[]; format: (v: number) => string; max?: number; tone: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 240, H = 44;
  if (values.length < 2) return <div className="flex h-11 items-center text-2xs text-subtle">Collecting samples…</div>;
  const hi = Math.max(max ?? 0, ...values) || 1;
  const x = (i: number) => (i / (values.length - 1)) * W;
  const y = (v: number) => H - 2 - (v / hi) * (H - 4);
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={cx("h-11 w-full", tone)} role="img" aria-label={`Latest ${format(values[values.length - 1]!)}`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.round(((e.clientX - r.left) / r.width) * (values.length - 1))); }}>
        <path d={`${d}L${W},${H}L0,${H}Z`} fill="currentColor" opacity={0.12} />
        <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} stroke="currentColor" opacity={0.5} vectorEffect="non-scaling-stroke" />}
      </svg>
      {hover != null && values[hover] != null && (
        <div className="pointer-events-none absolute -top-6 rounded border border-line bg-surface px-1.5 py-0.5 text-2xs text-fg shadow"
          style={{ left: `clamp(0px, calc(${(hover / (values.length - 1)) * 100}% - 40px), calc(100% - 90px))` }}>
          {format(values[hover]!)} · {times[hover]!.slice(11, 19)}
        </div>
      )}
    </div>
  );
}

export function LiveUsage({ orgId, serviceId, memoryLimitBytes, className }: { orgId: string; serviceId: string; memoryLimitBytes?: number | null; className?: string }) {
  const { points, error } = useLiveUsage(orgId, serviceId);
  const last = points[points.length - 1];
  const times = points.map((p) => p.at);
  return (
    <div className={cx("card p-4", className)}>
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-medium">Live usage</h3>
        <span className="text-2xs text-subtle">Last 2 minutes</span>
      </div>
      {error ? <p className="text-xs text-danger">{error}</p> : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <div className="mb-1 flex items-baseline justify-between text-xs"><span className="text-muted">CPU</span><span className="font-mono">{last ? `${last.cpuPercent.toFixed(1)}%` : "—"}</span></div>
            <Sparkline values={points.map((p) => p.cpuPercent)} times={times} format={(v) => `${v.toFixed(1)}%`} max={100} tone="text-accent-text" />
          </div>
          <div>
            <div className="mb-1 flex items-baseline justify-between text-xs"><span className="text-muted">Memory</span>
              <span className="font-mono">{last ? fmtBytes(last.memoryUsedBytes) : "—"}{memoryLimitBytes ? <span className="text-subtle"> / {fmtBytes(memoryLimitBytes)}</span> : null}</span></div>
            <Sparkline values={points.map((p) => p.memoryUsedBytes)} times={times} format={fmtBytes} max={memoryLimitBytes ?? undefined} tone="text-ok" />
          </div>
        </div>
      )}
      <p className="mt-2 text-2xs text-subtle">Network rate isn’t reported by node agents yet.</p>
    </div>
  );
}
