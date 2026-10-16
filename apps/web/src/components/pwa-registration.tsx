"use client";

import { RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui";

export function PwaRegistration() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const isSecure = window.location.protocol === "https:" || window.location.hostname === "localhost";
    if (!isSecure) return;
    let reloading = false;
    const onControllerChange = () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).then((registration) => {
      const offerUpdate = () => {
        if (registration.waiting && navigator.serviceWorker.controller) setWaiting(registration.waiting);
      };
      offerUpdate();
      registration.addEventListener("updatefound", () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener("statechange", () => {
          if (installing.state === "installed" && navigator.serviceWorker.controller) offerUpdate();
        });
      });
    }).catch(() => {});
    return () => navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
  }, []);
  if (!waiting || dismissed) return null;
  return (
    <div role="status" className="fixed inset-x-3 bottom-3 z-[90] mx-auto flex max-w-lg items-center gap-3 rounded-lg border border-line-strong bg-surface p-3 shadow-xl shadow-black/30 sm:inset-x-auto sm:right-5">
      <RefreshCw className="h-4 w-4 shrink-0 text-accent" aria-hidden />
      <p className="min-w-0 flex-1 text-xs text-fg">A new Arcten version is ready. Reload to update.</p>
      <Button size="sm" variant="primary" onClick={() => waiting.postMessage({ type: "ACTIVATE_UPDATE" })}>Reload</Button>
      <button type="button" className="rounded p-1 text-subtle hover:bg-raised hover:text-fg" aria-label="Dismiss update notice" onClick={() => setDismissed(true)}>
        <X className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
