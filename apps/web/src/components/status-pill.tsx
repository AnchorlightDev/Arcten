"use client";

import type { LucideIcon } from "lucide-react";
import { useEffect, useRef } from "react";

export type StatusTone = "ok" | "warn" | "danger" | "accent" | "neutral";

const TONES: Record<StatusTone, string> = {
  neutral: "bg-raised text-muted border-line-strong",
  accent: "bg-accent/10 text-accent border-accent/25",
  ok: "bg-ok/10 text-ok border-ok/25",
  warn: "bg-warn/10 text-warn border-warn/25",
  danger: "bg-danger/10 text-danger border-danger/25",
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
    <span ref={ref} title={title} className={`inline-flex h-5 items-center gap-1 whitespace-nowrap rounded border px-1.5 text-2xs font-medium ${TONES[tone]} ${className}`}>
      <Icon className={`h-3 w-3 shrink-0 ${spin ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden />
      {label}
    </span>
  );
}
