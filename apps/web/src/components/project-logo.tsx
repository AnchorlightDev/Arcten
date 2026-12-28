"use client";

import { ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, cx, initials } from "./ui";

/** A project's logo, or its initials when it has none or the image doesn't load. */
export function ProjectLogo({ name, url, className = "h-9 w-9 rounded-md text-xs" }: { name: string; url: string | null; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!url || failed === url) return <span className={cx("grid shrink-0 place-items-center bg-accent-soft font-bold text-accent-soft-fg", className)} aria-hidden>{initials(name)}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt="" onError={() => setFailed(url)} className={cx("shrink-0 object-contain", className)} />;
}

const LOGO_SIZE = 256;

/** Shrinks any image the browser can show to a small PNG, so a large photo or an SVG works as a logo too. */
async function toLogo(file: File): Promise<Blob> {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    // An SVG without a size of its own reports 0.
    const w = img.naturalWidth || LOGO_SIZE, h = img.naturalHeight || LOGO_SIZE;
    const scale = file.type === "image/svg+xml" ? LOGO_SIZE / Math.max(w, h) : Math.min(1, LOGO_SIZE / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("no image");
    return png;
  } finally {
    URL.revokeObjectURL(src);
  }
}

/** undefined: leave the logo as it is. null: remove it. */
export type LogoChange = Blob | null | undefined;

export function LogoField({ name, url, value, onChange }: { name: string; url: string | null; value: LogoChange; onChange: (v: LogoChange) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!value) { setPreview(null); return; }
    const u = URL.createObjectURL(value);
    setPreview(u);
    return () => URL.revokeObjectURL(u);
  }, [value]);
  const shown = value === undefined ? url : preview;

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      onChange(await toLogo(file));
    } catch {
      setError("That file can't be opened as an image. Choose a PNG, JPEG, WebP or SVG.");
    }
  }

  return (
    <div>
      <div className="label">Logo</div>
      <div className="flex items-center gap-3">
        <ProjectLogo name={name} url={shown} className="h-14 w-14 rounded-lg text-base" />
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" className="sr-only" tabIndex={-1} aria-label="Logo image"
          onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
        <Button type="button" size="sm" icon={<ImagePlus className="h-3.5 w-3.5" />} onClick={() => input.current?.click()}>{shown ? "Change image" : "Upload image"}</Button>
        {shown && <Button type="button" size="sm" variant="ghost" onClick={() => { setError(null); onChange(url ? null : undefined); }}>Remove</Button>}
      </div>
      {error ? <p className="mt-1.5 text-xs text-danger" role="alert">{error}</p>
        : <p className="mt-1.5 text-xs text-subtle">PNG, JPEG, WebP or SVG. A square image looks best.</p>}
    </div>
  );
}

/** Saves a logo change. Sent as raw bytes, which the typed client doesn't do. */
export async function saveLogo(orgId: string, projectId: string, change: LogoChange) {
  if (change === undefined) return;
  const res = await fetch(`/api/v1/organizations/${orgId}/projects/${projectId}/logo`, {
    method: change ? "PUT" : "DELETE",
    headers: { "x-arcten-csrf": "1", ...(change ? { "content-type": change.type } : {}) },
    body: change ?? undefined,
  });
  if (res.ok) return;
  const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
  throw new Error(body?.error?.message ?? `The logo couldn't be saved (HTTP ${res.status}).`);
}
