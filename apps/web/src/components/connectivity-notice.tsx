"use client";

import { useEffect, useState } from "react";

export function ConnectivityNotice() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  if (online) return null;
  return (
    <div role="status" className="fixed inset-x-0 top-0 z-[100] border-b border-warn/40 bg-bg/95 px-4 py-2 text-center text-xs text-fg shadow-lg backdrop-blur">
      You’re offline. Live data and control-plane actions are unavailable until your connection returns.
    </div>
  );
}
