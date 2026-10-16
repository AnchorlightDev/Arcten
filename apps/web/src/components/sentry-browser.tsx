"use client";

import { useEffect } from "react";

const dsn = process.env.NEXT_PUBLIC_ARCTEN_SENTRY_DSN;
const seen = new WeakSet<Error>();
let sent = 0;

function sentryEndpoint(raw: string) {
  try {
    const url = new URL(raw);
    const parts = url.pathname.split("/").filter(Boolean);
    const projectId = parts.pop();
    if (url.protocol !== "https:" || !url.username || url.password || url.search || url.hash || !projectId || !/^\d+$/.test(projectId)) return null;
    return { url: `${url.origin}/${parts.length ? `${parts.join("/")}/` : ""}api/${projectId}/envelope/`, key: decodeURIComponent(url.username) };
  } catch {
    return null;
  }
}

function frames(error: Error) {
  return (error.stack ?? "").split("\n").slice(1, 51).flatMap((line) => {
    const chrome = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    const firefox = /^(.*?)@(.+?):(\d+):(\d+)$/.exec(line.trim());
    const match = chrome ?? firefox;
    if (!match) return [];
    let filename = match[2]!;
    try {
      const url = new URL(filename);
      filename = url.origin + url.pathname;
    } catch {
      filename = filename.split(/[?#]/, 1)[0]!;
    }
    return [{ function: match[1] || "?", filename, lineno: Number(match[3]), colno: Number(match[4]) }];
  }).reverse();
}

export function SentryBrowser() {
  useEffect(() => {
    const parsed = dsn ? sentryEndpoint(dsn) : null;
    if (!parsed) return;
    const onError = (event: ErrorEvent) => captureBrowserException(event.error);
    const onRejection = (event: PromiseRejectionEvent) => captureBrowserException(event.reason);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return null;
}

/** Captures only the exception type and stack; messages, component props and request data are omitted. */
export function captureBrowserException(value: unknown) {
  if (!dsn || !(value instanceof Error) || !value.stack || seen.has(value) || sent >= 5) return;
  const parsed = sentryEndpoint(dsn);
  if (!parsed) return;
  seen.add(value);
  sent++;
  const eventId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const type = /^[A-Za-z_$][\w$]{0,100}$/.test(value.name) ? value.name : "Error";
  const event = JSON.stringify({
    event_id: eventId,
    timestamp: new Date().toISOString(),
    platform: "javascript",
    level: "error",
    logger: "arcten",
    environment: process.env.NODE_ENV ?? "production",
    tags: { component: "web" },
    exception: { values: [{ type, value: "Exception message omitted for privacy.", stacktrace: { frames: frames(value) } }] },
  });
  const envelope = [
    JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn }),
    JSON.stringify({ type: "event", content_type: "application/json", length: new TextEncoder().encode(event).byteLength }),
    event,
    "",
  ].join("\n");
  const endpoint = new URL(parsed.url);
  endpoint.searchParams.set("sentry_key", parsed.key);
  endpoint.searchParams.set("sentry_version", "7");
  void fetch(endpoint, { method: "POST", headers: { "content-type": "application/x-sentry-envelope" }, body: envelope, keepalive: true }).catch(() => {});
}
