"use client";

import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity, Archive, Boxes, Check, ChevronsUpDown, FolderKanban, Gauge, LayoutDashboard, LogOut, Menu as MenuIcon,
  Moon, Network, Rocket, Search, Server, Settings, Sun, X, Pickaxe, Database } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api, ROLE_LABEL, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { Wordmark } from "./brand";
import { Avatar, cx } from "./ui";

type NavItem = { href: string; label: string; icon: typeof Gauge; milestone?: number };

const NAV: { group?: string; items: NavItem[] }[] = [
  {
    items: [
      { href: "/overview", label: "Overview", icon: LayoutDashboard },
      { href: "/projects", label: "Projects", icon: FolderKanban },
    ],
  },
  {
    group: "Hosting",
    items: [
      { href: "/services", label: "Services", icon: Boxes },
      { href: "/minecraft", label: "Minecraft Servers", icon: Pickaxe },
      { href: "/networks", label: "Minecraft Networks", icon: Network },
      { href: "/databases", label: "Databases", icon: Database },
      { href: "/nodes", label: "Nodes", icon: Server },
      { href: "/deployments", label: "Deployments", icon: Rocket },
    ],
  },
  {
    group: "Operations",
    items: [
      { href: "/backups", label: "Backups", icon: Archive, milestone: 5 },
      { href: "/monitoring", label: "Monitoring", icon: Gauge, milestone: 5 },
      { href: "/activity", label: "Activity", icon: Activity },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="flex flex-col gap-5" aria-label="Main">
      {NAV.map((section, i) => (
        <div key={i}>
          {section.group && <div className="mb-1.5 px-2.5 text-2xs font-medium uppercase tracking-wider text-subtle">{section.group}</div>}
          <ul className="flex flex-col gap-px">
            {section.items.map((item) => {
              const active = pathname === item.href || pathname.startsWith(item.href + "/");
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    className={cx(
                      "group flex h-8 items-center gap-2.5 rounded px-2.5 text-[13px] transition-colors",
                      active ? "bg-raised font-medium text-fg" : "text-muted hover:bg-raised/60 hover:text-fg",
                    )}
                  >
                    <item.icon className={cx("h-4 w-4 shrink-0", active ? "text-accent" : "text-subtle group-hover:text-muted")} aria-hidden />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.milestone && (
                      <span className="rounded border border-line px-1 font-mono text-[10px] leading-4 text-subtle" title={`Arrives in Milestone ${item.milestone}`}>
                        M{item.milestone}
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function OrgSwitcher() {
  const { org, orgs, setOrgId } = useOrg();
  return (
    <Menu.Root>
      <Menu.Trigger className="flex w-full items-center gap-2.5 rounded-md border border-line bg-bg/50 px-2.5 py-2 text-left transition-colors hover:border-line-strong">
        {org.logoUrl
          ? <img src={org.logoUrl} alt="" className="h-6 w-6 shrink-0 rounded object-cover" />
          : <span className="grid h-6 w-6 shrink-0 place-items-center rounded bg-accent/15 text-2xs font-semibold text-accent">{org.name.slice(0, 1)}</span>}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">{org.name}</span>
          <span className="block truncate text-2xs text-subtle">{org.role ? ROLE_LABEL[org.role] : "Platform access"}</span>
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 text-subtle" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="start" sideOffset={6} className="z-50 min-w-[220px] animate-in rounded-md border border-line-strong bg-surface p-1 shadow-xl shadow-black/30">
          <Menu.Label className="px-2 py-1.5 text-2xs uppercase tracking-wider text-subtle">Organisations</Menu.Label>
          {orgs.map((o) => (
            <Menu.Item key={o.id} onSelect={() => setOrgId(o.id)} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-raised">
              <span className="flex-1 truncate">{o.name}</span>
              {o.id === org.id && <Check className="h-3.5 w-3.5 text-accent" />}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function ThemeToggle() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  useEffect(() => setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark"), []);
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("lodestar-theme", next);
    } catch {
      /* ignore */
    }
    setTheme(next);
  };
  return (
    <button onClick={toggle} className="grid h-8 w-8 place-items-center rounded text-muted hover:bg-raised hover:text-fg" aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
      {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

function UserMenu() {
  const { user } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  async function signOut() {
    await unwrap(api.POST("/api/v1/auth/logout")).catch(() => {});
    qc.clear();
    router.replace("/login");
  }
  return (
    <Menu.Root>
      <Menu.Trigger className="flex items-center gap-2 rounded-full p-0.5 hover:bg-raised" aria-label="Account menu">
        <Avatar name={user.displayName} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={6} className="z-50 min-w-[230px] animate-in rounded-md border border-line-strong bg-surface p-1 shadow-xl shadow-black/30">
          <div className="px-2.5 py-2">
            <div className="text-[13px] font-medium">{user.displayName}</div>
            <div className="text-xs text-subtle">{user.email}</div>
            {user.platformRole !== "none" && <div className="mt-1.5 text-2xs text-accent">{ROLE_LABEL[user.platformRole]}</div>}
          </div>
          <Menu.Separator className="my-1 h-px bg-line" />
          <Menu.Item onSelect={() => router.push("/settings/security")} className="flex cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-[13px] outline-none data-[highlighted]:bg-raised">
            <Settings className="h-3.5 w-3.5 text-subtle" /> Sessions &amp; security
          </Menu.Item>
          <Menu.Item onSelect={signOut} className="flex cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-[13px] outline-none data-[highlighted]:bg-raised">
            <LogOut className="h-3.5 w-3.5 text-subtle" /> Sign out
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function SidebarBody({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <>
      <div className="flex h-14 items-center px-4">
        <Wordmark />
      </div>
      <div className="px-3 pb-3">
        <OrgSwitcher />
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-2">
        <NavLinks onNavigate={onNavigate} />
      </div>
      <div className="border-t border-line px-4 py-3 text-2xs text-subtle">
        Lodestar 0.1.0 · <span className="text-muted">by Anchorlight</span>
      </div>
    </>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const contentPath = usePathname();
  return (
    <div className="flex min-h-dvh">
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-line bg-surface lg:flex">
        <SidebarBody />
      </aside>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-black/60 lg:hidden" />
          <Dialog.Content className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-line bg-surface shadow-2xl lg:hidden" aria-describedby={undefined}>
            <Dialog.Title className="sr-only">Navigation</Dialog.Title>
            <Dialog.Close className="absolute right-3 top-3.5 rounded p-1.5 text-subtle hover:bg-raised" aria-label="Close navigation">
              <X className="h-4 w-4" />
            </Dialog.Close>
            <SidebarBody onNavigate={() => setOpen(false)} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-bg/85 px-4 backdrop-blur sm:px-6">
          <button onClick={() => setOpen(true)} className="-ml-1 grid h-8 w-8 place-items-center rounded text-muted hover:bg-raised lg:hidden" aria-label="Open navigation">
            <MenuIcon className="h-4 w-4" />
          </button>
          <div className="relative hidden max-w-sm flex-1 sm:block">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
            <input
              className="h-8 w-full cursor-not-allowed rounded border border-line bg-surface pl-8 pr-14 text-[13px] placeholder:text-subtle"
              placeholder="Search — coming soon"
              disabled
              aria-label="Global search (not yet available)"
            />
            <span className="kbd absolute right-2 top-1/2 -translate-y-1/2">⌘K</span>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <ThemeToggle />
            <UserMenu />
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-5 py-7 sm:px-8 sm:py-9">
          <div key={contentPath} className="anim-in">{children}</div>
        </main>
      </div>
    </div>
  );
}
