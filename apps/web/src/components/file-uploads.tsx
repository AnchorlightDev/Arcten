"use client";

import { Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errorMessage } from "@/lib/api";
import { Button, Modal } from "./ui";

const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");

/** The files in a drop, and the names of any folders, which a browser hands over as if they were files. */
function dropped(data: DataTransfer): { files: File[]; folders: string[] } {
  const files: File[] = [], folders: string[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    const file = item.getAsFile();
    if (entry?.isDirectory) folders.push(entry.name);
    else if (file) files.push(file);
  }
  return { files, folders };
}

/**
 * Uploading to the folder a file manager shows, with a button or by dropping files anywhere on the
 * page. Files go one after the other, and one that fails doesn't stop the rest. It asks before it
 * replaces a file. A hook, so an upload carries on while a file is open in the editor.
 */
export function useFileUploads({ allowed, paused, folder, entries, maxBytes, maxLabel, sendingTo, send, onDone, onError }: {
  allowed: boolean;
  /** A file or a dialog is open, so a drop isn't meant for the folder. */
  paused: boolean;
  /** The folder's name, for people. */
  folder: string;
  /** What is in the folder, or undefined while that isn't known. */
  entries: { name: string; isDirectory: boolean }[] | undefined;
  maxBytes: number; maxLabel: string;
  /** Who a finished upload is passed on to, when that takes a while. */
  sendingTo?: string;
  send: (file: File, onProgress: (fraction: number) => void) => Promise<unknown>;
  onDone: () => void;
  onError: (message: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [replace, setReplace] = useState<File[] | null>(null);
  const [status, setStatus] = useState<{ index: number; total: number; progress: number | null } | null>(null);

  function pick(files: File[], folders: string[] = []) {
    if (files.length === 0 && folders.length === 0) return;
    if (status) return onError("Wait until the current upload has finished.");
    if (!entries) return onError("Wait until the folder has loaded, then try again.");
    if (folders.length > 0) return onError("Folders can't be uploaded. Drop the files inside them instead.");
    const big = files.find((f) => f.size > maxBytes);
    if (big) return onError(`${big.name} is too large. Files up to ${maxLabel} can be uploaded here.`);
    const clash = files.find((f) => entries.some((e) => e.isDirectory && e.name === f.name));
    if (clash) return onError(`There is already a folder called ${clash.name} here.`);
    onError(null);
    if (files.some((f) => entries.some((e) => e.name === f.name))) setReplace(files);
    else void start(files);
  }

  async function start(files: File[]) {
    setReplace(null);
    onError(null);
    const failed: string[] = [];
    for (const [index, file] of files.entries()) {
      setStatus({ index, total: files.length, progress: null });
      try {
        await send(file, (progress) => setStatus({ index, total: files.length, progress }));
      } catch (e) {
        failed.push(files.length > 1 ? `${file.name}: ${errorMessage(e)}` : errorMessage(e));
      }
    }
    setStatus(null);
    if (failed.length > 0) onError(files.length > 1 ? `${failed.length} of ${files.length} files weren't uploaded. ${failed.join(" ")}` : failed[0]!);
    onDone();
  }

  const accepts = allowed && !paused && !replace;
  const latest = useRef({ accepts, pick });
  latest.current = { accepts, pick };
  useEffect(() => {
    if (!allowed) return;
    // Always handled, so a file dropped in the wrong place doesn't open in place of the panel.
    const move = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = latest.current.accepts ? "copy" : "none";
      setOver(latest.current.accepts);
    };
    // Without a related target, the pointer has left the window and not just an element.
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setOver(false); };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setOver(false);
      if (!latest.current.accepts) return;
      const { files, folders } = dropped(e.dataTransfer!);
      latest.current.pick(files, folders);
    };
    window.addEventListener("dragover", move);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", move);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [allowed]);

  const replaced = replace?.filter((f) => entries?.some((e) => e.name === f.name)) ?? [];
  const count = status && status.total > 1 ? ` ${status.index + 1} of ${status.total}` : "";
  const label = !status ? "Upload"
    : status.progress !== null && status.progress >= 1 && sendingTo ? `Sending${count} to ${sendingTo}`
    : `Uploading${count}${status.progress !== null ? `, ${Math.round(status.progress * 100)}%` : ""}`;

  return {
    button: allowed && (
      <>
        <Button size="sm" icon={<Upload className="h-3.5 w-3.5" />} loading={!!status} onClick={() => input.current?.click()}>{label}</Button>
        <input ref={input} type="file" multiple className="hidden" aria-label="Upload files"
          onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; pick(files); }} />
      </>
    ),
    overlay: allowed && (
      <>
        {/* On the body, so it is centred in the window however far the list is scrolled. */}
        {over && accepts && createPortal(
          <div className="pointer-events-none fixed inset-0 z-40 grid place-items-center bg-bg/70 p-4" role="status">
            <div className="card flex max-w-full items-center gap-3 border-2 border-dashed border-accent px-6 py-5 text-sm font-medium">
              <Upload className="h-5 w-5 shrink-0 text-accent-text" aria-hidden />
              <span className="min-w-0 break-words">Drop to upload to {folder}</span>
            </div>
          </div>, document.body)}
        <Modal open={!!replace} onOpenChange={(o) => !o && setReplace(null)}
          title={replaced.length === 1 ? `Replace ${replaced[0]!.name}?` : `Replace ${replaced.length} files?`}
          description={`${replaced.length === 1 ? "A file with this name is" : "Files with these names are"} already in ${folder}. Replacing can't be undone.`}
          footer={<><Button variant="ghost" onClick={() => setReplace(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => replace && void start(replace)}>{replace && replace.length > replaced.length ? `Replace and upload all ${replace.length}` : "Replace"}</Button></>}>
          <ul className="max-h-48 space-y-1 overflow-y-auto break-all font-mono text-xs text-muted">{replaced.map((f) => <li key={f.name}>{f.name}</li>)}</ul>
        </Modal>
      </>
    ),
  };
}
