"use client";

import * as Dialog from "@radix-ui/react-dialog";
import clsx from "clsx";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { forwardRef, useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

export const cx = clsx;

type Variant = "primary" | "secondary" | "ghost" | "danger";
const variants: Record<Variant, string> = {
  primary: "bg-accent-solid text-accent-fg border border-accent-solid hover:bg-accent-hover hover:border-accent-hover active:bg-accent-press shadow-[0_1px_2px_rgb(13_110_253/.25)]",
  // Brand secondary: quiet outline that takes the Cobalt edge on hover.
  secondary: "bg-surface text-fg border border-line-strong hover:border-accent/60 hover:text-accent-text hover:bg-accent-soft/40 shadow-1",
  ghost: "text-muted hover:text-fg hover:bg-hover border border-transparent",
  danger: "bg-danger-soft text-danger border border-danger/30 hover:border-danger/60",
};

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean; icon?: ReactNode }
>(function Button({ variant = "secondary", size = "md", loading, icon, className, children, disabled, ...rest }, ref) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        "inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-display font-semibold transition-colors duration-100 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-focus/30 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
        size === "sm" ? "h-7 px-2.5 text-xs" : "h-9 px-3.5 text-[13px]",
        variants[variant],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
});

const BADGE_TONES = {
  neutral: { box: "bg-sunken text-muted border-line", dot: "bg-subtle" },
  accent: { box: "bg-accent-soft text-accent-soft-fg border-accent/20", dot: "bg-accent" },
  ok: { box: "bg-ok-soft text-ok border-ok-dot/25", dot: "bg-ok-dot" },
  warn: { box: "bg-warn-soft text-warn border-warn-dot/30", dot: "bg-warn-dot" },
  danger: { box: "bg-danger-soft text-danger border-danger-dot/25", dot: "bg-danger-dot" },
  prod: { box: "bg-prod-soft text-prod-fg border-prod-line/50", dot: "bg-prod-line" },
} as const;

/** Soft background + dot + text. Pass dot={false} for plain label chips. */
export function Badge({ tone = "neutral", children, className, dot = false }: { tone?: keyof typeof BADGE_TONES; children: ReactNode; className?: string; dot?: boolean }) {
  const t = BADGE_TONES[tone];
  return (
    <span className={cx("inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-2xs font-semibold", t.box, className)}>
      {dot && <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", t.dot)} aria-hidden />}
      {children}
    </span>
  );
}

export function EnvBadge({ env }: { env: "development" | "staging" | "production" }) {
  const map = { production: ["prod", "Production"], staging: ["accent", "Staging"], development: ["neutral", "Development"] } as const;
  const [tone, label] = map[env];
  return <Badge tone={tone} dot>{label}</Badge>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded bg-raised", className)} aria-hidden />;
}

export function Field({ label, error, hint, children, htmlFor }: { label: string; error?: string; hint?: string; children: ReactNode; htmlFor: string }) {
  return (
    <div>
      <label className="label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {error ? (
        <p className="mt-1.5 text-xs text-danger" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1.5 text-xs text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger-dot/30 bg-danger-soft px-3 py-2.5 text-sm text-fg">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
      <div className="break-anywhere min-w-0 flex-1">{message}</div>
      {onRetry && (
        <button onClick={onRetry} className="text-xs font-semibold text-accent-text hover:underline">
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({ icon, title, body, action }: { icon: ReactNode; title: string; body: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <div className="mb-4 grid h-11 w-11 place-items-center rounded-xl bg-accent-soft text-accent-soft-fg">{icon}</div>
      <h3 className="font-display text-[15px] font-semibold">{title}</h3>
      <div className="mt-1 max-w-sm text-sm text-muted">{body}</div>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, logo, description, actions }: { title: string; /** Shown before the title. */ logo?: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <div className="flex items-center gap-2.5">{logo}<h1 className="min-w-0 font-display text-2xl font-bold leading-tight">{title}</h1></div>
        {description && <p className="mt-1.5 max-w-3xl text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size = "md",
}: {
  size?: "md" | "lg" | "xl";
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-nav-bg/50 backdrop-blur-[2px]" />
        <Dialog.Content className={cx("fixed inset-x-0 top-[12vh] z-50 mx-auto w-[calc(100vw-2rem)] animate-in rounded-xl border border-line bg-surface shadow-pop focus:outline-none",
          size === "xl" ? "max-w-4xl" : size === "lg" ? "max-w-2xl" : "max-w-md",
        )}>
          <div className="flex items-start justify-between border-b border-line px-5 py-4">
            <div className="min-w-0 break-words">
              <Dialog.Title className="font-display text-base font-semibold">{title}</Dialog.Title>
              {description && <Dialog.Description className="mt-1 text-[13px] text-muted">{description}</Dialog.Description>}
            </div>
            <Dialog.Close className="shrink-0 rounded-md p-1 text-subtle hover:bg-hover hover:text-fg" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="max-h-[65vh] overflow-y-auto px-5 py-4">{children}</div>
          {footer && <div className="flex justify-end gap-2 rounded-b-xl border-t border-line bg-sunken px-5 py-3">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 45 → "45s", 480 → "8m", 492 → "8m 12s", 3725 → "1h 2m". */
export function fmtDuration(totalSeconds: number): string {
  const t = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return sec ? `${m}m ${sec}s` : `${m}m`;
  return `${sec}s`;
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

export function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span
      className="inline-grid shrink-0 place-items-center rounded-full bg-accent-soft font-display font-semibold text-accent-soft-fg"
      style={{ width: size, height: size, fontSize: size * 0.38 }}
      aria-hidden
    >
      {initials(name)}
    </span>
  );
}

/**
 * Destructive confirmation that requires typing the resource's name. The
 * confirm button stays disabled until the typed value matches exactly.
 */
export function DangerConfirm({
  open,
  onOpenChange,
  title,
  description,
  name,
  confirmLabel = "Delete",
  busy,
  error,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description?: ReactNode;
  /** The exact text the user must type. */
  name: string;
  confirmLabel?: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: (typed: string) => void;
  children?: ReactNode;
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => { if (!open) setTyped(""); }, [open]);
  const match = typed === name;
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description ?? "This can't be undone."}
      footer={<>
        <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="danger" loading={busy} disabled={!match} onClick={() => onConfirm(typed)}>{confirmLabel}</Button>
      </>}
    >
      <form onSubmit={(e) => { e.preventDefault(); if (match && !busy) onConfirm(typed); }} className="space-y-3">
        {children}
        {error && <ErrorBanner message={error} />}
        <div>
          <label className="label" htmlFor="danger-confirm-input">Type <span className="font-mono text-fg">{name}</span> to confirm</label>
          <input id="danger-confirm-input" className="input font-mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} autoFocus />
        </div>
      </form>
    </Modal>
  );
}
