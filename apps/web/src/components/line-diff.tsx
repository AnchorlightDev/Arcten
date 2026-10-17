"use client";

import { useMemo } from "react";
import { Button, cx, ErrorBanner, Modal } from "@/components/ui";

export type DiffLine = { type: "same" | "add" | "del"; text: string; a?: number; b?: number };
type Hunk = { kind: "lines"; lines: DiffLine[] } | { kind: "gap"; count: number };

const MAX_LINES = 2000;
const LCS_CELL_LIMIT = 4_000_000;

/** Line diff: LCS for small inputs, prefix/suffix + replace block for large ones. */
export function diffLines(before: string, after: string): DiffLine[] {
  let a = before === "" ? [] : before.split("\n");
  let b = after === "" ? [] : after.split("\n");
  a = a.slice(0, MAX_LINES); b = b.slice(0, MAX_LINES);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const out: DiffLine[] = [];
  for (let i = 0; i < pre; i++) out.push({ type: "same", text: a[i]!, a: i + 1, b: i + 1 });
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
  if (am.length * bm.length <= LCS_CELL_LIMIT) {
    const n = am.length, m = bm.length;
    const t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i]![j] = am[i] === bm[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) { out.push({ type: "same", text: am[i]!, a: pre + i + 1, b: pre + j + 1 }); i++; j++; }
      else if (j < m && (i >= n || t[i]![j + 1]! >= t[i + 1]![j]!)) { out.push({ type: "add", text: bm[j]!, b: pre + j + 1 }); j++; }
      else { out.push({ type: "del", text: am[i]!, a: pre + i + 1 }); i++; }
    }
  } else {
    am.forEach((text, i) => out.push({ type: "del", text, a: pre + i + 1 }));
    bm.forEach((text, j) => out.push({ type: "add", text, b: pre + j + 1 }));
  }
  for (let k = 0; k < suf; k++) out.push({ type: "same", text: a[a.length - suf + k]!, a: a.length - suf + k + 1, b: b.length - suf + k + 1 });
  return out;
}

function hunks(lines: DiffLine[], context: number): Hunk[] {
  const keep = lines.map(() => false);
  lines.forEach((l, i) => { if (l.type !== "same") for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true; });
  const out: Hunk[] = [];
  let gap = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (gap) { out.push({ kind: "gap", count: gap }); gap = 0; }
      const last = out.at(-1);
      if (last?.kind === "lines") last.lines.push(l); else out.push({ kind: "lines", lines: [l] });
    } else gap++;
  });
  if (gap) out.push({ kind: "gap", count: gap });
  return out;
}

export function diffStats(lines: DiffLine[]) {
  return { added: lines.filter((l) => l.type === "add").length, removed: lines.filter((l) => l.type === "del").length };
}

/** Unified diff view; unchanged runs collapse to `context` lines around each change. */
export function LineDiff({ before, after, context = 3, className }: { before: string; after: string; context?: number; className?: string }) {
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const view = useMemo(() => hunks(lines, context), [lines, context]);
  const { added, removed } = diffStats(lines);
  const truncated = before.split("\n").length > MAX_LINES || after.split("\n").length > MAX_LINES;
  if (!added && !removed) return <p className={cx("rounded border border-line px-3 py-4 text-center text-xs text-muted", className)}>No changes.</p>;
  return (
    <div className={cx("overflow-hidden rounded border border-line", className)}>
      <div className="flex items-center gap-3 border-b border-line bg-bg/40 px-3 py-1.5 text-2xs">
        <span className="text-ok">+{added}</span><span className="text-danger">−{removed}</span>
        {truncated && <span className="text-warn">Only the first {MAX_LINES} lines are compared.</span>}
      </div>
      <div className="overflow-x-auto font-mono text-[11px] leading-5">
        {view.map((h, i) => h.kind === "gap" ? (
          <div key={i} className="bg-raised/50 px-3 text-subtle">⋯ {h.count} unchanged line{h.count === 1 ? "" : "s"}</div>
        ) : h.lines.map((l, j) => (
          <div key={`${i}-${j}`} className={cx("flex whitespace-pre", l.type === "add" && "bg-ok/10", l.type === "del" && "bg-danger/10")}>
            <span className="w-9 shrink-0 select-none pr-1 text-right text-subtle">{l.a ?? ""}</span>
            <span className="w-9 shrink-0 select-none pr-1 text-right text-subtle">{l.b ?? ""}</span>
            <span className={cx("w-4 shrink-0 select-none text-center", l.type === "add" ? "text-ok" : l.type === "del" ? "text-danger" : "text-subtle")}>{l.type === "add" ? "+" : l.type === "del" ? "−" : " "}</span>
            <span className={cx("pr-3", l.type === "same" && "text-muted")}>{l.text || " "}</span>
          </div>
        )))}
      </div>
    </div>
  );
}

/** Serialises a flat record as sorted `key: value` lines for diffing. */
export function toKeyValueText(obj: Record<string, unknown>, secretKeys: ReadonlySet<string> = new Set()): string {
  return Object.keys(obj).sort().map((k) => `${k}: ${secretKeys.has(k) ? "••••••••" : obj[k] == null ? "" : String(obj[k])}`).join("\n");
}

export function ReviewChangesModal({ open, onOpenChange, before, after, onConfirm, busy, error, title = "Review changes", description, confirmLabel = "Confirm and save" }: {
  open: boolean; onOpenChange: (o: boolean) => void; before: string; after: string; onConfirm: () => void;
  busy?: boolean; error?: string | null; title?: string; description?: string; confirmLabel?: string;
}) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title} description={description} size="xl"
      footer={<><Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Back to editing</Button><Button variant="primary" loading={busy} onClick={onConfirm}>{confirmLabel}</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      <LineDiff before={before} after={after} />
    </Modal>
  );
}
