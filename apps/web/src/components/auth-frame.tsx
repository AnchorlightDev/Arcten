import type { ReactNode } from "react";
import { Boxes, Database, Pickaxe } from "lucide-react";
import { ArctenMark, Wordmark } from "./brand";

const CAPABILITIES = [
  { icon: Boxes, title: "Web services and APIs", body: "Deploy from Git or a pinned image, with HTTPS, rollbacks and logs." },
  { icon: Pickaxe, title: "Minecraft servers and networks", body: "Paper, Fabric, Forge and Velocity networks, with consoles, plugins and backups." },
  { icon: Database, title: "Managed databases", body: "Per-app databases with off-node backups and guarded failover." },
];

/**
 * Sign-in, setup, invitation and password screens. ReliStack's split layout in
 * Arcten's identity: a Midnight Navy brand panel (white lockup, the orbit arcs
 * from the presentation artwork) beside a plain form card on the light canvas.
 */
export function AuthFrame({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="grid min-h-dvh bg-bg lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <section className="theme-hero relative hidden flex-col justify-between overflow-hidden bg-hero-bg px-12 py-11 lg:flex xl:px-16">
        <svg aria-hidden className="pointer-events-none absolute -bottom-56 -right-56 h-[720px] w-[720px] text-cyan/[.09]" viewBox="0 0 720 720" fill="none">
          <circle cx="360" cy="360" r="358" stroke="currentColor" />
          <circle cx="360" cy="360" r="270" stroke="currentColor" />
          <circle cx="360" cy="360" r="182" stroke="currentColor" />
        </svg>
        <ArctenMark className="pointer-events-none absolute -bottom-10 -right-10 h-72 w-72 opacity-[.07]" />

        <Wordmark withBy />

        <div className="relative max-w-md">
          <h2 className="text-[44px] font-bold leading-[1.05] tracking-[-0.035em] text-nav-fg-strong xl:text-[52px]">Build without limits.</h2>
          <p className="mt-4 text-base leading-7 text-muted">Reliable hosting for modern ideas. Your nodes, your data, one panel.</p>
          <ul className="mt-10 space-y-5">
            {CAPABILITIES.map((c) => (
              <li key={c.title} className="flex gap-3.5">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-hero-hover text-cyan ring-1 ring-hero-line"><c.icon className="h-[18px] w-[18px]" aria-hidden /></span>
                <span>
                  <span className="block text-sm font-semibold text-nav-fg-strong">{c.title}</span>
                  <span className="mt-0.5 block text-[13px] leading-5 text-muted">{c.body}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <p className="relative text-xs text-subtle">Built to guide your infrastructure.</p>
      </section>

      <section className="flex flex-col px-5 py-8 sm:px-8">
        <div className="flex flex-1 flex-col items-center justify-center">
          <div className="w-full max-w-[420px]">
            <div className="mb-8 flex justify-center lg:hidden"><Wordmark withBy /></div>
            <div className="rounded-xl border border-line bg-surface p-6 shadow-2 sm:p-8">
              <div className="mb-7">
                <h1 className="text-[22px] font-bold">{title}</h1>
                {subtitle && <p className="mt-1.5 text-sm leading-6 text-muted">{subtitle}</p>}
              </div>
              {children}
            </div>
            {footer && <div className="mx-auto mt-5 max-w-sm text-center text-xs leading-5 text-muted">{footer}</div>}
          </div>
        </div>
        <p className="mt-8 text-center text-2xs text-subtle">Arcten by Anchorlight</p>
      </section>
    </main>
  );
}
