const CACHE = "arcten-shell-v3";
const OFFLINE_PAGE = "/offline.html";
const SHELL_ASSETS = [OFFLINE_PAGE, "/favicon.svg", "/arcten-symbol.svg"];
const SHELL_PATHS = new Set(SHELL_ASSETS);
const MAX_STATIC_ASSETS = 200;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL_ASSETS)));
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "ACTIVATE_UPDATE") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith("arcten-") && key !== CACHE).map((key) => caches.delete(key)))),
      self.clients.claim(),
    ]),
  );
});

async function trimStaticAssets(cache) {
  const keys = await cache.keys();
  const staticKeys = keys.filter((request) => !SHELL_PATHS.has(new URL(request.url).pathname));
  const excess = staticKeys.slice(0, Math.max(0, staticKeys.length - MAX_STATIC_ASSETS));
  await Promise.all(excess.map((request) => cache.delete(request)));
}

async function cachedStaticAsset(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
  const control = response.headers.get("cache-control")?.toLowerCase() || "";
  const safeType = /^(text\/css|application\/(javascript|wasm)|text\/javascript|font\/|image\/)/.test(type);
  if (response.ok && response.type === "basic" && safeType && !control.includes("private") && !control.includes("no-store") && !response.headers.has("set-cookie")) {
    await cache.put(request, response.clone());
    await trimStaticAssets(cache);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(cachedStaticAsset(request).catch(() => caches.match(request).then((cached) => cached || Response.error())));
    return;
  }
  if (request.mode !== "navigate") return;

  event.respondWith(fetch(request).catch(async () => (await caches.match(OFFLINE_PAGE)) || Response.error()));
});

self.addEventListener("push", (event) => {
  // Push payloads intentionally contain no customer or alert details. The user
  // opens Arcten to view the authenticated alert list.
  event.waitUntil(self.registration.showNotification("Arcten alert", {
    body: "A new alert needs attention. Open Arcten to review it.",
    icon: "/arcten-symbol.svg",
    tag: "arcten-alerts",
    data: { url: "/monitoring" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let target;
  try {
    const candidate = new URL(event.notification.data?.url || "/monitoring", self.location.origin);
    target = candidate.origin === self.location.origin ? candidate.href : new URL("/monitoring", self.location.origin).href;
  } catch {
    target = new URL("/monitoring", self.location.origin).href;
  }
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
    const client = clients.find((item) => {
      try { return new URL(item.url).origin === self.location.origin; } catch { return false; }
    });
    if (client) {
      await client.navigate(target);
      return client.focus();
    }
    return self.clients.openWindow(target);
  }));
});
