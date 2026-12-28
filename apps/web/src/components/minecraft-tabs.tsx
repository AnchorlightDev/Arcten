"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui";

const TABS = [
  ["/minecraft", "Servers"],
  ["/minecraft/players", "Players"],
  ["/minecraft/commands", "Scheduled commands"],
  ["/networks", "Networks"],
] as const;

/** Switches between the pages about all Minecraft servers and networks, which share one sidebar entry. */
export function MinecraftTabs() {
  const pathname = usePathname();
  return (
    <div className="mb-6 flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line" role="tablist">
      {TABS.map(([href, label]) => {
        const active = pathname === href;
        return (
          <Link key={href} href={href} role="tab" aria-selected={active}
            className={cx("-mb-px shrink-0 border-b-2 pb-2.5 text-[13px] transition-colors", active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
            {label}
          </Link>
        );
      })}
    </div>
  );
}
