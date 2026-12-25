"use client";

import { Download, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export function PwaRegistration() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [iosInstall, setIosInstall] = useState(false);
  const [installDismissed, setInstallDismissed] = useState(true);
  const [installing, setInstalling] = useState(false);
  useEffect(() => {
    const installed = window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const dismissedInstall = localStorage.getItem("arcten-pwa-install-dismissed") === "1";
    setInstallDismissed(installed || dismissedInstall);
    if (!installed && !dismissedInstall) {
      const onBeforeInstall = (event: Event) => {
        event.preventDefault();
        setInstallPrompt(event as BeforeInstallPromptEvent);
      };
      const onInstalled = () => {
        setInstallDismissed(true);
        setInstallPrompt(null);
      };
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      const isSafari = /safari/i.test(navigator.userAgent) && !/crios|fxios|edgios/i.test(navigator.userAgent);
      setIosInstall(isIos && isSafari);
      window.addEventListener("beforeinstallprompt", onBeforeInstall);
      window.addEventListener("appinstalled", onInstalled);
      return () => {
        window.removeEventListener("beforeinstallprompt", onBeforeInstall);
        window.removeEventListener("appinstalled", onInstalled);
      };
    }
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const isSecure = window.location.protocol === "https:" || window.location.hostname === "localhost";
    if (!isSecure) return;
    let reloading = false;
    // On a first visit the new worker takes over a page that had none. That isn't an update, and
    // reloading would wipe whatever the visitor has started typing.
    let controlled = !!navigator.serviceWorker.controller;
    const onControllerChange = () => {
      if (!controlled) { controlled = true; return; }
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
  async function install() {
    if (!installPrompt) return;
    setInstalling(true);
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === "accepted") dismissInstall();
      setInstallPrompt(null);
    } finally {
      setInstalling(false);
    }
  }

  function dismissInstall() {
    localStorage.setItem("arcten-pwa-install-dismissed", "1");
    setInstallDismissed(true);
  }

  if ((!waiting || dismissed) && (installDismissed || (!installPrompt && !iosInstall))) return null;
  return (
    <div className="fixed inset-x-3 bottom-3 z-[90] mx-auto flex max-w-lg flex-col gap-2 sm:inset-x-auto sm:right-5">
      {(!installDismissed && (installPrompt || iosInstall)) && <div role="status" className="flex items-center gap-3 rounded-lg border border-line-strong bg-surface p-3 shadow-xl shadow-black/30">
        <Download className="h-4 w-4 shrink-0 text-accent-text" aria-hidden />
        <p className="min-w-0 flex-1 text-xs text-fg">{iosInstall ? "Add Arcten to your Home Screen: tap Share, then Add to Home Screen." : "Install Arcten for quick access. Live data still requires a connection."}</p>
        {installPrompt && <Button size="sm" variant="primary" loading={installing} onClick={() => void install()}>Install</Button>}
        <button type="button" className="rounded p-1 text-subtle hover:bg-raised hover:text-fg" aria-label="Dismiss install suggestion" onClick={dismissInstall}>
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>}
      {waiting && !dismissed && <div role="status" className="flex items-center gap-3 rounded-lg border border-line-strong bg-surface p-3 shadow-xl shadow-black/30">
        <RefreshCw className="h-4 w-4 shrink-0 text-accent-text" aria-hidden />
        <p className="min-w-0 flex-1 text-xs text-fg">A new Arcten version is ready. Reload to update.</p>
        <Button size="sm" variant="primary" onClick={() => waiting.postMessage({ type: "ACTIVATE_UPDATE" })}>Reload</Button>
        <button type="button" className="rounded p-1 text-subtle hover:bg-raised hover:text-fg" aria-label="Dismiss update notice" onClick={() => setDismissed(true)}>
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>}
    </div>
  );
}
