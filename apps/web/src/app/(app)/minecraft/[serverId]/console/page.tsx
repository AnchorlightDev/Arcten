"use client";

import { ArrowDown, Check, Copy, CornerDownLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, cx, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

type Line = { seq: number; at: string; stream: string; text: string };
const MAX_LINES = 3000;

/** Colour Paper-style log levels without parsing anything else. */
function tone(l: Line) {
  if (l.stream === "input") return "text-term-accent";
  if (l.stream === "stderr" || /\b(ERROR|SEVERE)\]/.test(l.text)) return "text-term-error";
  if (/\bWARN\]/.test(l.text)) return "text-term-warn";
  return "";
}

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

export default function MinecraftConsole() {
  const { server: s } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", s.id);
  const [lines, setLines] = useState<Line[]>([]);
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
      const r = await unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/console", {
        params: { path: { orgId: org.id, serverId: s.id }, query: seq.current === undefined ? { limit: 500 } : { after: seq.current, limit: 1000 } },
      }));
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
  }, [org.id, s.id]);

  useEffect(() => {
    void poll();
    const t = setInterval(() => void poll(), 1000);
    return () => clearInterval(t);
  }, [poll]);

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
    if (await copyText(selected || lines.map((l) => l.text).join("\n"))) {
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
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/console", { params: { path: { orgId: org.id, serverId: s.id } }, body: { command: c } }));
      history.current = [c, ...history.current.filter((h) => h !== c)].slice(0, 50);
      hIdx.current = -1;
      setCmd("");
      setFollow(true);
      setTimeout(() => void poll(), 250);
    } catch (err) {
      setSendError(errorMessage(err));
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

  const canSend = access.has("service.console");
  const live = s.status === "running" || s.status === "starting";

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between border-b border-line bg-bg/40 px-3 py-2 text-2xs text-subtle">
        <span>Streamed from {s.node?.name ?? "the node"}. The last 5,000 lines are kept. Commands are recorded in the audit log.</span>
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
          : lines.length === 0 ? <div className="text-term-muted">No output yet. It appears here as soon as the server starts.</div>
          : lines.map((l) => (
            <div key={l.seq} className={cx("whitespace-pre-wrap break-all", tone(l))}>{consoleText(l.text)}</div>
          ))}
      </div>
      {canSend ? <form onSubmit={send} className="flex items-center gap-2 border-t border-line bg-bg/40 p-2">
        <span className="pl-1 font-mono text-xs text-subtle" aria-hidden>&gt;</span>
        <input className="input h-8 flex-1 font-mono text-xs" value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={onKey}
          placeholder={live ? "Type a command, e.g. list or say hello" : "The server isn't running"} disabled={!live} aria-label="Console command" maxLength={1000} autoComplete="off" spellCheck={false} />
        <Button size="sm" type="submit" loading={sending} disabled={!live || !cmd.trim()} icon={<CornerDownLeft className="h-3.5 w-3.5" />}>Send</Button>
      </form> : <p className="border-t border-line bg-bg/40 px-3 py-2 text-xs text-subtle">You have read-only console access.</p>}
      {sendError && <div className="border-t border-line p-2"><ErrorBanner message={sendError} /></div>}
    </div>
  );
}
