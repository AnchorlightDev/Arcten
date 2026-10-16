import { cx } from "./ui";

/**
 * Arcten mark: a compact angular A monogram used across the panel.
 */
export function ArctenMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cx("h-6 w-6", className)} aria-hidden>
      <rect width="32" height="32" rx="7" className="fill-raised stroke-line-strong" strokeWidth="1" />
      <path d="M8 24 16 8l8 16M11 18h10" fill="none" className="stroke-accent" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Branded loading indicator: the Arcten mark steady at the centre with an
 * accent arc sweeping around it. Honours prefers-reduced-motion via the global
 * rule that slows animations to a stop.
 */
export function BrandSpinner({ className }: { className?: string }) {
  return (
    <span className={cx("relative inline-grid h-10 w-10 place-items-center", className)} role="status" aria-label="Loading">
      <svg viewBox="0 0 48 48" className="absolute inset-0 h-full w-full animate-spin [animation-duration:0.85s] [animation-timing-function:cubic-bezier(0.5,0.15,0.5,0.85)]" aria-hidden>
        <circle cx="24" cy="24" r="20" fill="none" className="stroke-line-strong" strokeWidth="3" opacity="0.4" />
        <path d="M24 4 a20 20 0 0 1 17.3 10" fill="none" className="stroke-accent" strokeWidth="3" strokeLinecap="round" />
      </svg>
      <ArctenMark className="h-[55%] w-[55%] animate-pulse [animation-duration:1.8s]" />
    </span>
  );
}

export function Wordmark({ withBy = false }: { withBy?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <ArctenMark />
      <div className="leading-none">
        <div className="text-[15px] font-semibold tracking-tight">Arcten</div>
        {withBy && <div className="mt-1 text-2xs text-subtle">Infrastructure control plane</div>}
      </div>
    </div>
  );
}
