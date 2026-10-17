"use client";

import { FolderKanban, Gauge, LayoutDashboard, MoreHorizontal, Rocket } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "./ui";

const TABS = [
  { href: "/overview", label: "Overview", icon: LayoutDashboard },
  { href: "/projects", label: "Projects", icon: FolderKanban },
  { href: "/deployments", label: "Deployments", icon: Rocket },
  { href: "/monitoring", label: "Monitoring", icon: Gauge },
];

export function ShellMobileTabs({ onMore }: { onMore: () => void }) {
  const pathname = usePathname();
  const item = "flex flex-1 flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors";
  return (
    <nav aria-label="Primary" className="fixed inset-x-0 bottom-0 z-30 flex h-16 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
      {TABS.map((t) => {
        const active = pathname === t.href || pathname.startsWith(t.href + "/");
        return (
          <Link key={t.href} href={t.href} aria-current={active ? "page" : undefined} className={cx(item, active ? "text-accent-text" : "text-subtle hover:text-fg")}>
            <t.icon className="h-5 w-5" aria-hidden />
            {t.label}
          </Link>
        );
      })}
      <button type="button" onClick={onMore} className={cx(item, "text-subtle hover:text-fg")} aria-label="More navigation">
        <MoreHorizontal className="h-5 w-5" aria-hidden />
        More
      </button>
    </nav>
  );
}
