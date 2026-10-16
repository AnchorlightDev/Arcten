import { cx } from "./ui";

/**
 * Interim Lodestar mark (a four-point guiding star). Replace with official
 * Anchorlight brand assets when supplied — this is not a final logo.
 */
export function LodestarMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cx("h-6 w-6", className)} aria-hidden>
      <rect width="32" height="32" rx="7" className="fill-raised stroke-line-strong" strokeWidth="1" />
      <path d="M16 5l2.6 8.4L27 16l-8.4 2.6L16 27l-2.6-8.4L5 16l8.4-2.6z" className="fill-accent" />
      <circle cx="16" cy="16" r="2.2" className="fill-surface" />
    </svg>
  );
}

/**
 * Branded loading indicator: the Lodestar mark steady at the centre with an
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
      <LodestarMark className="h-[55%] w-[55%] animate-pulse [animation-duration:1.8s]" />
    </span>
  );
}

export function Wordmark({ withBy = false }: { withBy?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <LodestarMark />
      <div className="leading-none">
        <div className="text-[15px] font-semibold tracking-tight">Lodestar</div>
        {withBy && <div className="mt-1 text-2xs text-subtle">by Anchorlight</div>}
      </div>
    </div>
  );
}
