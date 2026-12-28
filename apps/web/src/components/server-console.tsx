"use client";

import { ArrowDown, Check, Copy, CornerDownLeft } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button, cx, ErrorBanner } from "@/components/ui";
import { errorMessage } from "@/lib/api";

/** One line of console output. Later lines have a higher `seq`. */
export type ConsoleLine = { seq: number; at: string | null; stream: string; text: string };
const MAX_LINES = 3000;

/** Thrown by a `send` whose server answered "no", with the reason to show as it is. */
export class ConsoleRefused extends Error {}

/** Colour Paper-style log levels without parsing anything else. */
function tone(l: ConsoleLine) {
  if (l.stream === "input") return "text-term-accent";
  if (l.stream === "stderr" || /\b(ERROR|SEVERE)\]/.test(l.text)) return "text-term-error";
  if (/\bWARN\]/.test(l.text)) return "text-term-warn";
  return "";
}

/** When a line was written, in the viewer's own time zone. The time some servers print in the line itself is the server's clock. */
const stamp = new Intl.DateTimeFormat(undefined, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const fullStamp = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long" });
const lineTime = (l: ConsoleLine) => (l.at ? stamp.format(new Date(l.at)) : null);

/** Clipboard API needs a secure context; plain-HTTP panels fall back to execCommand. */
async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try { return document.execCommand("copy"); } finally { ta.remove(); }
}

function consoleText(text: string) {
  const parts = text.split(/(https:\/\/spark\.lucko\.me\/[A-Za-z0-9]+)/g);
  return parts.map((part, index) => /^https:\/\/spark\.lucko\.me\/[A-Za-z0-9]+$/.test(part)
    ? <a key={index} href={part} target="_blank" rel="noopener noreferrer" className="text-term-accent underline">{part}</a>
    : part);
}

/** One line of output. Remembered, because there can be thousands and every key typed in the box below draws the console again. */
const Line = memo(function Line({ line: l }: { line: ConsoleLine }) {
  return (
    <div className={cx("whitespace-pre-wrap break-all", tone(l))}>
      {l.at && <time dateTime={l.at} title={fullStamp.format(new Date(l.at))} className="text-term-muted">{lineTime(l)}{"  "}</time>}
      {consoleText(l.text)}
    </div>
  );
});

/**
 * A live console: output that keeps itself up to date, and a box to type commands into.
 * It is used for servers on Arcten's own nodes and for servers at a hosting provider. The page
 * that shows it says how to fetch lines and how to send a command.
 */
export function ServerConsole({ load, send: sendCommand, canSend, live, note, pollMs = 1000, maxCommandLength = 1000, emptyText = "No output yet. It appears here as soon as the server starts." }: {
  /** Fetch console lines: the most recent ones when `after` is undefined, otherwise only newer ones. Keep it the same function between renders (useCallback), or the console starts again. */
  load: (after: number | undefined) => Promise<{ lines: ConsoleLine[]; nextSeq: number }>;
  /** Send a command. Throw to show an error under the box. */
  send: (command: string) => Promise<void>;
  /** Whether this person may send commands. Without it the console is read-only. */
  canSend: boolean;
  /** Whether the server is running, so a command would reach it. */
  live: boolean;
  /** A short line above the output saying where it comes from. */
  note: ReactNode;
  /** How often to ask for new lines. */
  pollMs?: number;
  maxCommandLength?: number;
  emptyText?: string;
}) {
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cmd, setCmd] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const history = useRef<string[]>([]);
  const hIdx = useRef(-1);
  const box = useRef<HTMLDivElement>(null);
  const seq = useRef<number | undefined>(undefined);
  const inFlight = useRef(false);

  const poll = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const r = await load(seq.current);
      seq.current = Math.max(seq.current ?? 0, r.nextSeq);
      // Merge by sequence number so overlapping or repeated polls never show a line twice.
      if (r.lines.length) setLines((prev) => {
        const last = prev.length ? prev[prev.length - 1]!.seq : 0;
        return [...prev, ...r.lines.filter((l) => l.seq > last)].slice(-MAX_LINES);
      });
      setLoaded(true);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      inFlight.current = false;
    }
  }, [load]);

  useEffect(() => {
    // A different server: start again from nothing.
    seq.current = undefined;
    setLines([]);
    setLoaded(false);
    void poll();
    // Don't keep asking while nobody is looking at the page.
    const t = setInterval(() => { if (!document.hidden) void poll(); }, pollMs);
    return () => clearInterval(t);
  }, [poll, pollMs]);

  useEffect(() => {
    const el = box.current;
    if (!follow || !el) return;
    // Don't yank the view (and the user's selection) while they're selecting text in the console.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.anchorNode && el.contains(sel.anchorNode)) return;
    el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  async function copyConsole() {
    const el = box.current;
    const sel = window.getSelection();
    const selected = sel && !sel.isCollapsed && el && sel.anchorNode && el.contains(sel.anchorNode) ? sel.toString() : "";
    if (await copyText(selected || lines.map((l) => (l.at ? `${lineTime(l)}  ${l.text}` : l.text)).join("\n"))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  function onScroll() {
    const el = box.current;
    if (!el) return;
    setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const c = cmd.trim();
    if (!c) return;
    setSending(true); setSendError(null);
    try {
      await sendCommand(c);
      history.current = [c, ...history.current.filter((h) => h !== c)].slice(0, 50);
      hIdx.current = -1;
      setCmd("");
      setFollow(true);
      setTimeout(() => void poll(), 250);
    } catch (err) {
      // A provider's refusal comes with its own explanation; errorMessage() only knows Arcten's errors.
      setSendError(err instanceof ConsoleRefused ? err.message : errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp" && history.current.length) {
      e.preventDefault();
      hIdx.current = Math.min(history.current.length - 1, hIdx.current + 1);
      setCmd(history.current[hIdx.current]!);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      hIdx.current = Math.max(-1, hIdx.current - 1);
      setCmd(hIdx.current < 0 ? "" : history.current[hIdx.current]!);
    }
  }

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between border-b border-line bg-bg/40 px-3 py-2 text-2xs text-subtle">
        <span>{note}</span>
        <span className="flex shrink-0 items-center gap-3">
          {!follow && (
            <button type="button" onClick={() => setFollow(true)} className="inline-flex items-center gap-1 text-accent-text hover:underline"><ArrowDown className="h-3 w-3" /> Jump to latest</button>
          )}
          <button type="button" onClick={() => void copyConsole()} disabled={!lines.length} title="Copies the selection, or the whole console if nothing is selected"
            className="inline-flex items-center gap-1 text-accent-text hover:underline disabled:opacity-50">
            {copied ? <><Check className="h-3 w-3" /> Copied</> : <><Copy className="h-3 w-3" /> Copy</>}
          </button>
        </span>
      </div>
      {error && <div className="border-b border-line p-2"><ErrorBanner message={error} /></div>}
      <div ref={box} onScroll={onScroll} className="h-[56vh] min-h-[320px] overflow-auto theme-term bg-term-bg p-3 font-mono text-[11.5px] leading-[1.55] text-term-fg" role="log" tabIndex={0} aria-live="off" aria-label="Server console">
        {!loaded ? <div className="text-term-muted">Loading…</div>
          : lines.length === 0 ? <div className="text-term-muted">{emptyText}</div>
          : lines.map((l) => <Line key={l.seq} line={l} />)}
      </div>
      {canSend ? <form onSubmit={send} className="flex items-center gap-2 border-t border-line bg-bg/40 p-2">
        <span className="pl-1 font-mono text-xs text-subtle" aria-hidden>&gt;</span>
        <input className="input h-8 flex-1 font-mono text-xs" value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={onKey}
          placeholder={live ? "Type a command, e.g. list or say hello" : "The server isn't running"} disabled={!live} aria-label="Console command" maxLength={maxCommandLength} autoComplete="off" spellCheck={false} />
        <Button size="sm" type="submit" loading={sending} disabled={!live || !cmd.trim()} icon={<CornerDownLeft className="h-3.5 w-3.5" />}>Send</Button>
      </form> : <p className="border-t border-line bg-bg/40 px-3 py-2 text-xs text-subtle">You have read-only console access.</p>}
      {sendError && <div className="border-t border-line p-2"><ErrorBanner message={sendError} /></div>}
    </div>
  );
}
