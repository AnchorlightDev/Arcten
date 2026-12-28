"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui";

export interface ServerTab {
  /** What comes after `base` in the tab's address. Empty for the tab the server opens on. */
  path: string;
  label: string;
  /** Puts a dot beside the label, for something that wants a look. Says what it is. */
  notice?: string | null;
}

/** The tabs of a game server's page. Each tab has its own address, so it can be linked to and opened in a new window. */
export function ServerTabs({ base, tabs }: { base: string; tabs: ServerTab[] }) {
  const pathname = usePathname();
  return (
    <div className="mb-6 flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line" role="tablist">
      {tabs.map(({ path, label, notice }) => {
        const href = base + path;
        const active = path === "" ? pathname === base : pathname.startsWith(href);
        return (
          <Link key={label} href={href} role="tab" aria-selected={active} title={notice ?? undefined}
            className={cx("-mb-px shrink-0 border-b-2 pb-2.5 text-[13px] transition-colors", active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
            {label}
            {notice && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-accent align-middle"><span className="sr-only">{notice}</span></span>}
          </Link>
        );
      })}
    </div>
  );
}
