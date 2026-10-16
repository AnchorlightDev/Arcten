import { cx } from "./ui";

/**
 * Arcten compass emblem used across the panel.
 */
export function ArctenMark({ className }: { className?: string }) {
  return <img src="/arcten-symbol.svg" className={cx("h-6 w-6", className)} alt="" aria-hidden="true" />;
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
    <span className={cx("brand-lockup inline-block", withBy ? "w-[188px]" : "w-[158px]")}>
      <img src="/arcten-horizontal-white.svg" className="brand-lockup-dark h-auto w-full" alt="Arcten by Anchorlight" />
      <img src="/arcten-horizontal-color.svg" className="brand-lockup-light h-auto w-full" alt="" aria-hidden="true" />
    </span>
  );
}
