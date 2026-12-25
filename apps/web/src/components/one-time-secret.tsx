"use client";

import { AlertTriangle, Check, Copy } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { cx } from "@/components/ui";

export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const t = setTimeout(() => setCopied(false), 2000); return () => clearTimeout(t); }, [copied]);
  return (
    <button type="button" className={cx("inline-flex h-7 shrink-0 items-center gap-1 rounded border border-line-strong bg-raised px-2 text-xs text-muted hover:text-fg", className)}
      onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false))}
      aria-label={copied ? "Copied" : label}>
      {copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

/** A secret revealed exactly once, with copy and an optional command block. */
export function OneTimeSecret({
  value, label = "Secret", warning = "Copy this now. It won't be shown again.", commands, commandsLabel = "Run on the server", onDismiss, children,
}: {
  value: string;
  label?: string;
  warning?: ReactNode;
  commands?: string;
  commandsLabel?: string;
  onDismiss?: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-2 rounded-md border border-warn/40 bg-warn/[.06] p-3 text-xs">
      <p className="flex items-start gap-1.5 text-fg"><AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0 text-warn" aria-hidden />{warning}</p>
      <div>
        <div className="mb-1 text-2xs text-subtle">{label}</div>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 select-all break-all rounded border border-line bg-bg px-2 py-1.5 font-mono text-[11px]">{value}</code>
          <CopyButton value={value} />
        </div>
      </div>
      {commands && (
        <div>
          <div className="mb-1 flex items-center justify-between"><span className="text-2xs text-subtle">{commandsLabel}</span><CopyButton value={commands} label="Copy commands" /></div>
          <pre tabIndex={0} className="max-h-72 overflow-auto whitespace-pre-wrap break-anywhere rounded border border-line bg-bg p-2 text-[11px]">{commands}</pre>
        </div>
      )}
      {children}
      {onDismiss && <div className="text-right"><button type="button" className="text-xs text-muted hover:text-fg" onClick={onDismiss}>I&apos;ve saved it</button></div>}
    </div>
  );
}
