"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { cx, PageHeader } from "@/components/ui";

const TABS = [
  ["/settings", "Organisation"],
  ["/settings/members", "Members"],
  ["/settings/access", "Access control"],
  ["/settings/integrations", "Integrations"],
  ["/settings/notifications", "Notifications"],
  ["/settings/backups", "Backup storage"],
  ["/settings/security", "Sessions & security"],
] as const;

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <>
      <PageHeader title="Settings" />
      <div className="mb-6 flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line" role="tablist">
        {TABS.map(([href, label]) => {
          const active = pathname === href || href !== "/settings" && pathname.startsWith(`${href}/`);
          return (
            <Link key={href} href={href} role="tab" aria-selected={active}
              className={cx("-mb-px shrink-0 border-b-2 pb-2.5 text-[13px] transition-colors", active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg")}>
              {label}
            </Link>
          );
        })}
      </div>
      {children}
    </>
  );
}
