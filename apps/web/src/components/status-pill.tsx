"use client";

import type { LucideIcon } from "lucide-react";
import { useEffect, useRef } from "react";

export type StatusTone = "ok" | "warn" | "danger" | "accent" | "neutral";

const TONES: Record<StatusTone, string> = {
  neutral: "bg-sunken text-muted border-line [--dot:var(--subtle)]",
  accent: "bg-accent-soft text-accent-soft-fg border-accent/20 [--dot:var(--accent)]",
  ok: "bg-ok-soft text-ok border-ok-dot/25 [--dot:var(--ok-dot)]",
  warn: "bg-warn-soft text-warn border-warn-dot/30 [--dot:var(--warn-dot)]",
  danger: "bg-danger-soft text-danger border-danger-dot/25 [--dot:var(--danger-dot)]",
};

/**
 * Status always carries a word and an icon as well as colour. When the status
 * changes after first render the pill gives a short "pop" so the change is
 * noticed; skipped entirely under prefers-reduced-motion.
 */
export function StatusPill({ tone, label, icon: Icon, spin = false, title, className = "" }: {
  tone: StatusTone; label: string; icon: LucideIcon; spin?: boolean; title?: string; className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef(label);
  useEffect(() => {
    if (prev.current === label) return;
    prev.current = label;
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    el.animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.12)", filter: "brightness(1.25)" }, { transform: "scale(1)" }],
      { duration: 320, easing: "cubic-bezier(.3,1.5,.6,1)" },
    );
  }, [label]);
  return (
    <span ref={ref} title={title} className={`inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-2xs font-semibold ${TONES[tone]} ${className}`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[rgb(var(--dot))]" aria-hidden />
      <Icon className={`h-3 w-3 shrink-0 ${spin ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden />
      {label}
    </span>
  );
}
