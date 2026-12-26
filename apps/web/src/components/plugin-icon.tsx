"use client";

import { Package } from "lucide-react";
import { useState } from "react";
import { cx } from "./ui";

/** A plugin's logo from the site it comes from, or a package glyph when there's none or it doesn't load. */
export function PluginIcon({ url, className = "h-8 w-8" }: { url: string | null; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!url || failed === url) return <span className={cx("grid shrink-0 place-items-center rounded bg-raised text-subtle", className)} aria-hidden><Package className="h-1/2 w-1/2" /></span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(url)} className={cx("shrink-0 rounded object-cover", className)} />;
}
