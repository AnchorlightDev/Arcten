"use client";

import { useRef, type KeyboardEvent } from "react";

export const RANGES = [
  { value: "15m", label: "15m", minutes: 15, title: "Last 15 minutes" },
  { value: "1h", label: "1h", minutes: 60, title: "Last hour" },
  { value: "6h", label: "6h", minutes: 360, title: "Last 6 hours" },
  { value: "24h", label: "24h", minutes: 1440, title: "Last 24 hours" },
  { value: "7d", label: "7d", minutes: 10080, title: "Last 7 days" },
] as const;

export type RangeValue = (typeof RANGES)[number]["value"];
export const rangeMinutes = (v: RangeValue) => RANGES.find((r) => r.value === v)!.minutes;

/** Segmented control; behaves as a radio group (one tab stop, arrow keys move and select). */
export function RangePicker({ value, onChange, options = RANGES.map((r) => r.value), label = "Time range" }: {
  value: RangeValue; onChange: (v: RangeValue) => void; options?: readonly RangeValue[]; label?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const items = RANGES.filter((r) => options.includes(r.value));
  const idx = Math.max(0, items.findIndex((r) => r.value === value));
  const onKey = (e: KeyboardEvent) => {
    let next = idx;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else return;
    e.preventDefault();
    onChange(items[next]!.value);
    refs.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKey} className="inline-flex rounded-md border border-line bg-surface p-0.5">
      {items.map((r, i) => {
        const on = r.value === value;
        return (
          <button key={r.value} ref={(el) => { refs.current[i] = el; }} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} title={r.title}
            onClick={() => onChange(r.value)}
            className={`min-w-[2.5rem] rounded px-2.5 py-1 text-xs font-medium tabular-nums transition-colors ${on ? "bg-raised text-fg shadow-sm" : "text-muted hover:text-fg"}`}>
            {r.label}
          </button>
        );
      })}
    </div>
  );
}
