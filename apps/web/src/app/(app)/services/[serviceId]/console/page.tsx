"use client";

import { ArrowDown, Check, Copy, CornerDownLeft, Eraser } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, cx, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

type Line = { key: string; stream: string; text: string };
const MAX_LINES = 5000;
const TIMEOUTS = [[60, "1 min"], [300, "5 min"], [900, "15 min"], [3600, "1 hour"]] as const;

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

function tone(l: Line) {
  if (l.stream === "input") return "text-term-accent";
  if (l.stream === "stderr" || l.stream === "error") return "text-term-error";
  if (l.stream === "system") return "text-term-muted";
  return "";
}

export default function ServiceConsole() {
  const { service: s } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const [lines, setLines] = useState<Line[]>([]);
  const [cmd, setCmd] = useState("");
  const [timeoutS, setTimeoutS] = useState<number>(300);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const history = useRef<string[]>([]);
  const hIdx = useRef(-1);
  const box = useRef<HTMLDivElement>(null);
  const cancelled = useRef(false);
  const counter = useRef(0);

  // Reset on mount too: React's dev double-mount runs the cleanup once, which would otherwise stick.
  useEffect(() => {
    cancelled.current = false;
    return () => { cancelled.current = true; };
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!follow || !el) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.anchorNode && el.contains(sel.anchorNode)) return;
    el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  const append = (more: Omit<Line, "key">[]) => {
    if (!more.length) return;
    setLines((prev) => [...prev, ...more.map((l) => ({ ...l, key: String(++counter.current) }))].slice(-MAX_LINES));
  };

  async function run(e: FormEvent) {
    e.preventDefault();
    const c = cmd.trim();
    if (!c || running) return;
    history.current = [c, ...history.current.filter((h) => h !== c)].slice(0, 50);
    hIdx.current = -1;
    setCmd(""); setError(null); setFollow(true); setRunning(true);
    append([{ stream: "input", text: `$ ${c}` }]);
    try {
      const { operationId } = await unwrap(api.POST("/api/v1/organizations/{orgId}/services/{serviceId}/exec", {
        params: { path: { orgId: org.id, serviceId: s.id } }, body: { command: c, timeoutSeconds: timeoutS },
      }));
      let after = 0;
      for (;;) {
        if (cancelled.current) return;
        const r = await unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/exec/{operationId}", {
          params: { path: { orgId: org.id, serviceId: s.id, operationId }, query: { after } },
        }));
        if (r.lines.length) {
          after = r.lines[r.lines.length - 1]!.seq;
          append(r.lines.map((l) => ({ stream: l.stream, text: l.line })));
        }
        if (r.status === "succeeded" || r.status === "failed") {
          // A full page means more lines are waiting; otherwise this poll already saw everything up to the result.
          if (r.lines.length === 2000) continue;
          append([r.status === "failed"
            ? { stream: "error", text: r.error ?? "The command failed." }
            : { stream: r.exitCode === 0 ? "system" : "error", text: r.exitCode == null ? "Finished" : `Exited with code ${r.exitCode}` }]);
          break;
        }
        await new Promise((res) => setTimeout(res, r.lines.length ? 300 : 700));
      }
    } catch (err) {
      const msg = errorMessage(err);
      append([{ stream: "error", text: msg }]);
      setError(msg);
    } finally {
      if (!cancelled.current) setRunning(false);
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
    if (el) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  }

  if (!access.has("service.console")) return <p className="text-sm text-muted">Your service access doesn’t include running console commands.</p>;
  if (s.kind === "scheduled_job") return <p className="text-sm text-muted">Scheduled jobs don’t keep a container running, so there’s no console. Use Run now on the Scheduled jobs tab.</p>;
  if (!s.currentRevision) return <p className="text-sm text-muted">No revision is running yet. Deploy the service to use the console.</p>;

  // A failed or in-progress deploy keeps the previous revision running, so only rule out states with no container.
  const live = s.status !== "stopped" && s.status !== "node_offline" && s.status !== "never_deployed";

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-bg/40 px-3 py-2 text-2xs text-subtle">
        <span>Runs in the live container on {s.node?.name ?? "the node"} with the service’s environment, via /bin/sh. Not interactive: commands that wait for input won’t get any. Commands are recorded in the audit log.</span>
        <span className="flex shrink-0 items-center gap-3">
          {!follow && (
            <button type="button" onClick={() => setFollow(true)} className="inline-flex items-center gap-1 text-accent-text hover:underline"><ArrowDown className="h-3 w-3" /> Jump to latest</button>
          )}
          <button type="button" onClick={() => void copyConsole()} disabled={!lines.length} title="Copies the selection, or everything if nothing is selected"
            className="inline-flex items-center gap-1 text-accent-text hover:underline disabled:opacity-50">
            {copied ? <><Check className="h-3 w-3" /> Copied</> : <><Copy className="h-3 w-3" /> Copy</>}
          </button>
          <button type="button" onClick={() => setLines([])} disabled={!lines.length || running} className="inline-flex items-center gap-1 text-accent-text hover:underline disabled:opacity-50">
            <Eraser className="h-3 w-3" /> Clear
          </button>
        </span>
      </div>
      <div ref={box} onScroll={onScroll} className="h-[56vh] min-h-[320px] overflow-auto theme-term bg-term-bg p-3 font-mono text-[11.5px] leading-[1.55] text-term-fg" role="log" tabIndex={0} aria-live="off" aria-label="Service console">
        {lines.length === 0
          ? <div className="text-term-muted">Run a command such as <span className="text-term-fg">node -v</span>, <span className="text-term-fg">npm run migrate</span> or <span className="text-term-fg">ls -la</span>. Output appears here.</div>
          : lines.map((l) => <div key={l.key} className={cx("whitespace-pre-wrap break-all", tone(l))}>{l.text || " "}</div>)}
        {running && <div className="text-term-muted">Running…</div>}
      </div>
      <form onSubmit={run} className="flex items-center gap-2 border-t border-line bg-bg/40 p-2">
        <span className="pl-1 font-mono text-xs text-subtle" aria-hidden>$</span>
        <input className="input h-8 flex-1 font-mono text-xs" value={cmd} onChange={(e) => setCmd(e.target.value)} onKeyDown={onKey}
          placeholder={live ? "Type a command and press Enter" : "The service isn't running"} disabled={!live || running}
          aria-label="Command" maxLength={4000} autoComplete="off" spellCheck={false} />
        <select className="input h-8 w-auto text-xs" value={timeoutS} onChange={(e) => setTimeoutS(Number(e.target.value))} aria-label="Time limit" title="Time limit" disabled={running}>
          {TIMEOUTS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
        <Button size="sm" type="submit" loading={running} disabled={!live || !cmd.trim()} icon={<CornerDownLeft className="h-3.5 w-3.5" />}>Run</Button>
      </form>
      {error && <div className="border-t border-line p-2"><ErrorBanner message={error} /></div>}
    </div>
  );
}
