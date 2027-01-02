"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const ENABLED_KEY = "arcten.browser-alert-notifications.enabled";
const PUSH_ENABLED_KEY = "arcten.browser-alert-notifications.push-enabled";
const CHANGE_EVENT = "arcten:browser-alert-notifications-changed";

function backgroundPushEnabled() {
  return typeof window !== "undefined" && window.localStorage.getItem(PUSH_ENABLED_KEY) === "true";
}

export function browserAlertNotificationsAvailable() {
  return typeof window !== "undefined" && window.isSecureContext && "Notification" in window;
}

export function browserBackgroundPushAvailable() {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;
}

export function browserAlertNotificationsEnabled() {
  return typeof window !== "undefined" && window.localStorage.getItem(ENABLED_KEY) === "true";
}

export function setBrowserAlertNotificationsEnabled(enabled: boolean) {
  if (enabled) window.localStorage.setItem(ENABLED_KEY, "true");
  else {
    window.localStorage.removeItem(ENABLED_KEY);
    window.localStorage.removeItem(PUSH_ENABLED_KEY);
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function base64UrlBytes(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function enableBrowserAlertNotifications() {
  const permission = await requestBrowserAlertPermission();
  if (permission !== "granted") return permission;
  const config = await unwrap(api.GET("/api/v1/settings/notifications/push"));
  if (config.available && config.publicKey && browserBackgroundPushAvailable()) {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription() ?? await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlBytes(config.publicKey),
    });
    await unwrap(api.POST("/api/v1/settings/notifications/push-subscriptions", { body: { endpoint: subscription.endpoint } }));
    window.localStorage.setItem(PUSH_ENABLED_KEY, "true");
  } else {
    window.localStorage.removeItem(PUSH_ENABLED_KEY);
  }
  setBrowserAlertNotificationsEnabled(true);
  return permission;
}

export async function disableBrowserAlertNotifications() {
  const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/").catch(() => undefined) : undefined;
  const subscription = await registration?.pushManager.getSubscription().catch(() => null);
  if (subscription) {
    await unwrap(api.DELETE("/api/v1/settings/notifications/push-subscriptions", { body: { endpoint: subscription.endpoint } })).catch(() => {});
    await subscription.unsubscribe().catch(() => false);
  }
  setBrowserAlertNotificationsEnabled(false);
}

export async function requestBrowserAlertPermission(): Promise<NotificationPermission> {
  if (!browserAlertNotificationsAvailable()) return "denied";
  return Notification.permission === "granted" ? "granted" : Notification.requestPermission();
}

function readSeen(key: string): string[] | null {
  try {
    const value = localStorage.getItem(key);
    if (value === null) return null;
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch { return []; }
}

export function BrowserAlertNotifications() {
  const { org } = useOrg();
  const [enabled, setEnabled] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("unsupported");
  useEffect(() => {
    const sync = () => {
      const available = browserAlertNotificationsAvailable();
      setPermission(available ? Notification.permission : "unsupported");
      setEnabled(available && browserAlertNotificationsEnabled() && Notification.permission === "granted");
    };
    sync();
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener(CHANGE_EVENT, sync); window.removeEventListener("storage", sync); };
  }, []);

  const alerts = useQuery({
    queryKey: ["browser-alert-notifications", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/alerts", { params: { path: { orgId: org.id }, query: { status: "active" } } })),
    enabled: enabled && !backgroundPushEnabled(),
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
    retry: false,
  });

  const prefs = useQuery({
    queryKey: ["notification-prefs", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/notification-preferences", { params: { path: { orgId: org.id } } })),
    enabled: enabled && !backgroundPushEnabled(),
    refetchInterval: 5 * 60_000,
    retry: false,
  });

  useEffect(() => {
    // Waits for the preferences, so nothing that is turned off slips through. If they can't be read, everything shows.
    if (!enabled || backgroundPushEnabled() || permission !== "granted" || !alerts.data || prefs.isPending) return;
    const muted = new Set<string>(prefs.data?.items.filter((p) => !p.inAppEnabled).map((p) => p.category));
    const key = `arcten.browser-alert-notifications.seen.${org.id}`;
    const active = alerts.data.items.filter((alert) => alert.status !== "resolved");
    const seen = readSeen(key);
    if (seen === null) {
      localStorage.setItem(key, JSON.stringify(active.map((alert) => alert.id).slice(-500)));
      return;
    }
    const seenIds = new Set(seen);
    for (const alert of active) {
      if (seenIds.has(alert.id)) continue;
      seenIds.add(alert.id);
      if (muted.has(alert.category)) continue;
      const options: NotificationOptions = {
        body: `${alert.severity}: ${alert.targetLabel} needs attention. Open Arcten to review the alert.`,
        icon: "/arcten-symbol.svg",
        tag: `arcten-alert-${alert.id}`,
        data: { url: "/monitoring" },
      };
      void navigator.serviceWorker?.getRegistration("/").then((registration) => {
        if (registration) return registration.showNotification("Arcten alert", options);
        if (Notification.permission === "granted") new Notification("Arcten alert", options);
      }).catch(() => {});
    }
    localStorage.setItem(key, JSON.stringify([...seenIds].slice(-500)));
  }, [alerts.data, prefs.data, prefs.isPending, enabled, org.id, permission]);

  return null;
}
