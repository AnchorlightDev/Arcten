"use client";

import { Copy, Download, Pause, Play, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, cx } from "@/components/ui";

export type LogLine = { at: string; stream: string; text: string };
type ConnState = "connecting" | "live" | "reconnecting" | "offline" | "error";

const MAX_LINES = 10_000;
const ROW_H = 18; // px, fixed row height for windowing
const OVERSCAN = 30;

/**
 * Live tail of a service's runtime logs over SSE (GET …/logs/stream). Lines arrive in
 * "lines" events; the server polls the node every ~2s. EventSource reconnects on its own;
 * on reconnect we pass `since` so we don't replay lines we already have.
 */
export function useLogStream(url: string | null) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [state, setState] = useState<ConnState>("connecting");
  const [message, setMessage] = useState<string | null>(null);
  const lastAt = useRef<string>("");

  useEffect(() => {
    if (!url) return;
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let stopped = false;
    const open = () => {
      const u = lastAt.current ? `${url}${url.includes("?") ? "&" : "?"}since=${encodeURIComponent(lastAt.current)}` : url;
      es = new EventSource(u, { withCredentials: true });
      es.addEventListener("lines", (ev) => {
        attempts = 0;
        const batch = JSON.parse((ev as MessageEvent).data) as LogLine[];
        if (!batch.length) return;
        lastAt.current = batch[batch.length - 1]!.at;
        setLines((prev) => { const next = prev.concat(batch); return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next; });
      });
      es.addEventListener("status", (ev) => {
        const s = JSON.parse((ev as MessageEvent).data) as { state: string; message?: string };
        if (s.state === "live") { setState("live"); setMessage(null); }
        else { setState(s.state === "node_offline" || s.state === "not_deployed" ? "offline" : "error"); setMessage(s.message ?? null); }
      });
      es.onerror = () => {
        // Browser auto-reconnects on network errors; if it gave up (CLOSED, e.g. 4xx), back off and reopen ourselves.
        setState("reconnecting");
        if (es?.readyState === EventSource.CLOSED && !stopped) {
          es.close();
          attempts++;
          retry = setTimeout(open, Math.min(1000 * 2 ** attempts, 30_000));
        }
      };
    };
    open();
    return () => { stopped = true; es?.close(); if (retry) clearTimeout(retry); };
  }, [url]);

  const clear = useCallback(() => setLines([]), []);
  return { lines, state, message, clear };
}

export function LogViewer({ lines, state, message, fileName, onClear, height = 520, headerNote }: {
  lines: LogLine[]; state: ConnState; message?: string | null; fileName: string; onClear?: () => void; height?: number; headerNote?: React.ReactNode;
}) {
  const [filter, setFilter] = useState("");
  const [stream, setStream] = useState<"all" | "stdout" | "stderr">("all");
  const [follow, setFollow] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const hasStreams = useMemo(() => lines.some((l) => l.stream === "stderr"), [lines]);

  const shown = useMemo(() => {
    const f = filter.toLowerCase();
    return lines.filter((l) => (stream === "all" || l.stream === stream) && (!f || l.text.toLowerCase().includes(f)));
  }, [lines, filter, stream]);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, follow]);

  const onScroll = () => {
    const el = box.current; if (!el) return;
    setScrollTop(el.scrollTop);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H * 2;
    if (!atBottom && follow) setFollow(false);
    else if (atBottom && !follow) setFollow(true);
  };

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const end = Math.min(shown.length, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN);
  const asText = () => shown.map((l) => `${l.at} ${l.stream} ${l.text}`).join("\n");

  async function copy() {
    try { await navigator.clipboard.writeText(asText()); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard denied */ }
  }
  function download() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([asText()], { type: "text/plain" }));
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const dot = state === "live" ? "bg-ok" : state === "offline" || state === "error" ? "bg-danger" : "bg-warn animate-pulse";
  const label = state === "live" ? "Live" : state === "connecting" ? "Connecting…" : state === "reconnecting" ? "Reconnecting…" : state === "offline" ? "Offline" : "Error";

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input className="input h-8 pl-8 text-xs" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter log lines" />
        </div>
        {hasStreams || stream !== "all" ? (
          <select className="input h-8 w-auto text-xs" value={stream} onChange={(e) => setStream(e.target.value as never)} aria-label="Stream">
            <option value="all">All output</option><option value="stdout">stdout</option><option value="stderr">stderr</option>
          </select>
        ) : null}
        <span className="flex items-center gap-1.5 text-xs text-muted" title={message ?? undefined}><span className={cx("h-2 w-2 rounded-full", dot)} />{label}</span>
        <div className="ml-auto flex gap-1">
          <Button size="sm" variant="ghost" icon={follow ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />} onClick={() => setFollow((f) => !f)}>{follow ? "Pause scroll" : "Follow"}</Button>
          <Button size="sm" variant="ghost" icon={<Copy className="h-3.5 w-3.5" />} onClick={copy} disabled={!shown.length}>{copied ? "Copied" : "Copy"}</Button>
          <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" />} onClick={download} disabled={!shown.length}>Download</Button>
          {onClear && <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onClear} disabled={!lines.length}>Clear</Button>}
        </div>
      </div>
      {message && state !== "live" && <p className="mb-2 text-xs text-muted">{message}</p>}
      <div className="card overflow-hidden">
        <div className="flex items-center justify-between border-b border-line bg-bg/40 px-3 py-2 text-2xs text-subtle">
          <span>{headerNote}</span>
          <span>{shown.length.toLocaleString()} of {lines.length.toLocaleString()} lines{lines.length >= MAX_LINES ? " (oldest dropped)" : ""}</span>
        </div>
        <div ref={box} onScroll={onScroll} style={{ height }} className="relative overflow-auto bg-[rgb(6_9_15)] font-mono text-[11.5px] text-[rgb(205_213_226)]" role="log" aria-live="off">
          {shown.length === 0 ? (
            <div className="p-3 text-[rgb(120_132_154)]">{state === "connecting" ? "Connecting to the node…" : lines.length ? "No matching lines." : "Waiting for output…"}</div>
          ) : (
            <div style={{ height: shown.length * ROW_H + 24, position: "relative" }}>
              {shown.slice(start, end).map((l, i) => (
                <div key={start + i} style={{ position: "absolute", top: (start + i) * ROW_H + 12, height: ROW_H, lineHeight: `${ROW_H}px` }}
                  className="flex w-full gap-3 overflow-hidden whitespace-pre px-3" title={l.text.length > 200 ? l.text : undefined}>
                  <span className="shrink-0 select-none text-[rgb(139_150_170)]">{l.at ? l.at.slice(11, 19) : ""}</span>
                  <span className={cx("truncate", l.stream === "stderr" && "text-[rgb(242_150_150)]")}>{l.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
