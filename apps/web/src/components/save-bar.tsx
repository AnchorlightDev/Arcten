"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui";

const LEAVE_MESSAGE = "You have unsaved changes. Leave this page and discard them?";

/**
 * Warns before leaving with unsaved changes: browser unload/refresh, and
 * in-app link clicks (intercepted in the capture phase before Next's router).
 */
export function useUnsavedChangesGuard(dirty: boolean, message = LEAVE_MESSAGE) {
  const ref = useRef(dirty);
  ref.current = dirty;
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => { if (ref.current) { e.preventDefault(); e.returnValue = ""; } };
    const onClick = (e: MouseEvent) => {
      if (!ref.current || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      if (!window.confirm(message)) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => { window.removeEventListener("beforeunload", onUnload); document.removeEventListener("click", onClick, true); };
  }, [message]);
}

/** Sticky bottom bar shown only while a form has unsaved changes. */
export function SaveBar({
  dirty, count, summary, saving, saveLabel = "Save changes", onSave, onDiscard, disabled,
}: {
  dirty: boolean;
  count?: number;
  summary?: string;
  saving?: boolean;
  saveLabel?: string;
  onSave: () => void;
  onDiscard: () => void;
  disabled?: boolean;
}) {
  useUnsavedChangesGuard(dirty);
  if (!dirty) return null;
  const label = summary ?? (count != null ? `${count} unsaved change${count === 1 ? "" : "s"}` : "Unsaved changes");
  return (
    <div role="region" aria-label="Unsaved changes" className="sticky bottom-4 z-30 mt-4 animate-in">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-accent/40 bg-surface/95 px-4 py-2.5 shadow-xl shadow-black/30 backdrop-blur">
        <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-[13px]" aria-live="polite">{label}</span>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onDiscard}>Discard</Button>
        <Button size="sm" variant="primary" loading={saving} disabled={disabled} onClick={onSave}>{saveLabel}</Button>
      </div>
    </div>
  );
}
