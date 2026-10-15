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
