import type { ReactNode } from "react";
import { ArrowUpRight, Boxes, Pickaxe, Server, ShieldCheck } from "lucide-react";
import { LodestarMark, Wordmark } from "./brand";

export function AuthFrame({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="relative min-h-dvh overflow-hidden bg-bg">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_16%_20%,rgba(37,99,235,.16),transparent_40%),radial-gradient(ellipse_at_82%_82%,rgba(56,189,248,.07),transparent_34%)]" />
      <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[.19] [background-image:linear-gradient(rgb(var(--line))_1px,transparent_1px),linear-gradient(90deg,rgb(var(--line))_1px,transparent_1px)] [background-size:56px_56px] [mask-image:linear-gradient(90deg,black,transparent_78%)]" />

      <div className="relative mx-auto grid min-h-dvh max-w-7xl items-center gap-10 px-5 py-8 sm:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(380px,480px)] lg:gap-16 lg:px-12">
        <section className="hidden max-w-2xl lg:block">
          <Wordmark withBy />
          <div className="mt-16 max-w-xl">
            <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-accent/20 bg-accent/5 px-3 py-1.5 text-xs font-medium text-accent">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" /> Your infrastructure, in view
            </div>
            <h2 className="text-4xl font-semibold leading-[1.12] tracking-tight xl:text-5xl">One clear view of everything you run.</h2>
            <p className="mt-5 max-w-lg text-base leading-7 text-muted">Deploy services, manage game servers, and keep your nodes healthy from one calm, focused control plane.</p>
          </div>

          <div className="relative mt-12 max-w-xl overflow-hidden rounded-xl border border-line-strong bg-surface/80 p-5 shadow-2xl shadow-black/20 backdrop-blur">
            <div aria-hidden className="absolute -right-16 -top-20 h-56 w-56 rounded-full border border-accent/15" />
            <div aria-hidden className="absolute -right-5 -top-9 h-36 w-36 rounded-full border border-accent/15" />
            <div className="relative flex items-center justify-between border-b border-line pb-4">
              <div>
                <p className="text-2xs font-medium uppercase tracking-[.18em] text-subtle">Lodestar workspace</p>
                <p className="mt-1 text-sm font-semibold">Your infrastructure, organised</p>
              </div>
              <div className="grid h-9 w-9 place-items-center rounded-lg border border-accent/20 bg-accent/10 text-accent"><LodestarMark className="h-6 w-6" /></div>
            </div>
            <div className="relative mt-4 grid grid-cols-3 gap-2">
              {[
                { icon: Boxes, label: "Services" },
                { icon: Pickaxe, label: "Game servers" },
                { icon: Server, label: "Nodes" },
              ].map((item) => (
                <div key={item.label} className="rounded-lg border border-line bg-bg/70 p-3">
                  <item.icon className="h-4 w-4 text-muted" aria-hidden />
                  <p className="mt-5 text-xs font-medium">{item.label}</p>
                </div>
              ))}
            </div>
            <div className="relative mt-4 flex items-center gap-2 border-t border-line pt-4 text-xs text-muted">
              <ShieldCheck className="h-4 w-4 text-ok" /> Private by design <ArrowUpRight className="ml-auto h-3.5 w-3.5 text-subtle" />
            </div>
          </div>
          <p className="mt-8 text-xs text-subtle">Built for teams running on their own infrastructure.</p>
        </section>

        <section className="mx-auto w-full max-w-[440px]">
          <div className="mb-7 flex justify-center lg:hidden"><Wordmark withBy /></div>
          <div className="rounded-xl border border-line-strong bg-surface/95 p-6 shadow-2xl shadow-black/25 sm:p-8">
            <div className="mb-7">
              <div className="mb-4 hidden h-10 w-10 place-items-center rounded-lg border border-accent/20 bg-accent/10 text-accent lg:grid"><LodestarMark className="h-7 w-7" /></div>
              <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
              {subtitle && <p className="mt-1.5 text-sm leading-6 text-muted">{subtitle}</p>}
            </div>
            {children}
          </div>
          {footer && <div className="mx-auto mt-5 max-w-sm text-center text-xs leading-5 text-subtle">{footer}</div>}
          <p className="mt-8 text-center text-2xs text-subtle">Lodestar <span className="mx-1">·</span> by Anchorlight</p>
        </section>
      </div>
    </main>
  );
}
