import { randomBytes } from "node:crypto";

function parseDsn(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const projectId = url.pathname.split("/").filter(Boolean).at(-1);
    if (url.protocol !== "https:" || !url.username || url.password || !projectId || !/^\d+$/.test(projectId) || url.search || url.hash) return null;
    const prefix = url.pathname.split("/").filter(Boolean).slice(0, -1).join("/");
    return {
      key: decodeURIComponent(url.username),
      endpoint: `${url.origin}${prefix ? `/${prefix}` : ""}/api/${projectId}/envelope/`,
    };
  } catch {
    return null;
  }
}

function exceptionFrames(error) {
  if (!(error instanceof Error) || !error.stack) return [];
  return error.stack.split("\n").slice(1, 51).map((line) => {
    const match = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    return match
      ? { function: match[1] || "?", filename: match[2], lineno: Number(match[3]), colno: Number(match[4]) }
      : { function: "?", filename: line.trim() };
  }).reverse();
}

/** Sends only exception type and stack frames; messages, request data and locals are deliberately omitted. */
export async function captureException(dsn, component, error) {
  const parsed = parseDsn(dsn);
  if (!parsed) return;

  const id = randomBytes(16).toString("hex");
  const type = error instanceof Error && /^[A-Za-z_$][\w$]{0,100}$/.test(error.name) ? error.name : "Error";
  const event = {
    event_id: id,
    timestamp: new Date().toISOString(),
    platform: "node",
    level: "error",
    logger: "arcten",
    environment: process.env.LODESTAR_ENV ?? process.env.NODE_ENV ?? "production",
    tags: { component },
    exception: { values: [{ type, value: "Exception message omitted for privacy.", stacktrace: { frames: exceptionFrames(error) } }] },
  };
  const payload = JSON.stringify(event);
  const envelope = [
    JSON.stringify({ event_id: id, sent_at: new Date().toISOString(), dsn }),
    JSON.stringify({ type: "event", content_type: "application/json", length: Buffer.byteLength(payload) }),
    payload,
    "",
  ].join("\n");
  const endpoint = new URL(parsed.endpoint);
  endpoint.searchParams.set("sentry_key", parsed.key);
  endpoint.searchParams.set("sentry_version", "7");
  try {
    await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: envelope,
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Reporting must never take down or delay the service handling the exception.
  }
}
