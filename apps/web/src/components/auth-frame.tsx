import type { ReactNode } from "react";
import { Wordmark } from "./brand";

export function AuthFrame({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="relative grid min-h-dvh place-items-center overflow-hidden px-4 py-10">
      {/* Quiet star-chart backdrop */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[.5]"
        style={{
          backgroundImage:
            "linear-gradient(rgb(var(--line) / .55) 1px, transparent 1px), linear-gradient(90deg, rgb(var(--line) / .55) 1px, transparent 1px)",
          backgroundSize: "44px 44px",
          maskImage: "radial-gradient(ellipse 60% 55% at 50% 40%, black, transparent 75%)",
        }}
      />
      <div className="relative w-full max-w-[400px] animate-in">
        <div className="mb-8 flex justify-center">
          <Wordmark withBy />
        </div>
        <div className="card p-6 shadow-xl shadow-black/20">
          <h1 className="text-base font-semibold">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
          <div className="mt-5">{children}</div>
        </div>
        {footer && <div className="mt-5 text-center text-xs text-subtle">{footer}</div>}
      </div>
    </div>
  );
}
