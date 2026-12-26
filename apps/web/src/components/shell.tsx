"use client";

import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity, Archive, Bell, Boxes, Check, ChevronsUpDown, Cpu, FolderKanban, Gauge, Globe, LayoutDashboard, LogOut, Menu as MenuIcon,
  Monitor, Moon, Rocket, ScrollText, Server, Settings, Sun, Terminal, X, Pickaxe, Database, PanelLeftClose, PanelLeftOpen, ShieldAlert, CircleArrowUp, Plus, Cloud, ArrowRightLeft } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api, errorMessage, ROLE_LABEL, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { getThemePref, resolveTheme, setThemePref, THEME_EVENT, type ThemePref } from "@/lib/theme";
import { ArctenMark, Wordmark } from "./brand";
import { Avatar, Button, cx, ErrorBanner, Field, Modal } from "./ui";
import { CommandPalette } from "./command-palette";
import { HelpDrawer } from "./help-drawer";
import { useMarkProjectEnvironment, useShellEnvironment } from "./shell-environment";
import { ShellMobileTabs } from "./shell-mobile-tabs";

type NavItem = { href: string; label: string; icon: typeof Gauge; milestone?: number; also?: string[] };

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
      { href: "/minecraft", label: "Minecraft", icon: Pickaxe, also: ["/networks"] },
      { href: "/databases", label: "Databases", icon: Database },
      { href: "/nodes", label: "Nodes", icon: Server },
      { href: "/deployments", label: "Deployments", icon: Rocket },
      { href: "/providers", label: "Providers", icon: Cloud },
      { href: "/migrations", label: "Migrations", icon: ArrowRightLeft },
    ],
  },
  {
    group: "Operations",
    items: [
      { href: "/backups", label: "Backups", icon: Archive, milestone: 5 },
      { href: "/status", label: "Status", icon: Globe },
      { href: "/resources", label: "Resources", icon: Cpu },
      { href: "/monitoring", label: "Monitoring", icon: Gauge },
      { href: "/alerts", label: "Alerts", icon: Bell },
      { href: "/logs", label: "Logs", icon: ScrollText },
      { href: "/activity", label: "Activity", icon: Activity },
      { href: "/console", label: "Console", icon: Terminal },
      { href: "/platform-updates", label: "Platform updates", icon: CircleArrowUp },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

function NavLinks({ onNavigate, collapsed }: { onNavigate?: () => void; collapsed?: boolean }) {
  const pathname = usePathname();
  return (
    <nav className="flex flex-col gap-5" aria-label="Main">
      {NAV.map((section, i) => (
        <div key={i}>
          {section.group && (collapsed ? <div className="mx-auto mb-1.5 h-px w-6 bg-nav-line" aria-hidden /> : <div className="mb-1.5 px-2.5 text-2xs font-semibold uppercase tracking-[.14em] text-nav-muted">{section.group}</div>)}
          <ul className="flex flex-col gap-px">
            {section.items.map((item) => {
              const active = [item.href, ...(item.also ?? [])].some((h) => pathname === h || pathname.startsWith(h + "/"));
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    title={collapsed ? item.label : undefined}
                    aria-label={collapsed ? item.label : undefined}
                    className={cx(
                      "group relative flex h-9 items-center gap-2.5 rounded-md px-2.5", collapsed && "justify-center px-0 before:!-left-2", " text-[13px] font-medium transition-colors",
                      active
                        ? "bg-nav-active text-nav-fg-strong shadow-[inset_0_0_0_1px_rgb(var(--nav-indicator)/.12)] before:absolute before:inset-y-2 before:-left-3 before:w-[3px] before:rounded-r-full before:bg-nav-indicator"
                        : "text-nav-fg hover:bg-nav-hover hover:text-nav-fg-strong",
                    )}
                  >
                    <item.icon className={cx("h-4 w-4 shrink-0", active ? "text-nav-indicator" : "text-nav-muted group-hover:text-nav-fg")} aria-hidden />
                    {!collapsed && <span className="flex-1 truncate">{item.label}</span>}
                    {item.milestone && !collapsed && (
                      <span className="rounded border border-nav-line bg-nav-bg px-1.5 text-[10px] font-semibold leading-4 text-nav-muted" title={`Arrives in Milestone ${item.milestone}`}>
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
  const { user, org, orgs, setOrgId } = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  // Switching shows the new organisation from its overview: the page you're on belongs to the old one.
  const switchTo = (id: string) => {
    if (id === org.id) return;
    setOrgId(id);
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    router.push("/");
  };
  return (
    <>
    <Menu.Root>
      <Menu.Trigger className="flex w-full items-center gap-2.5 rounded-md border border-line bg-bg/50 px-2.5 py-2 text-left transition-colors hover:border-line-strong">
        {org.logoUrl
          ? <img src={org.logoUrl} alt="" className="h-6 w-6 shrink-0 rounded object-cover" />
          : <span className="grid h-6 w-6 shrink-0 place-items-center rounded bg-accent/20 text-2xs font-semibold text-accent-text">{org.name.slice(0, 1)}</span>}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">{org.name}</span>
          <span className="block truncate text-2xs text-subtle">{org.role ? ROLE_LABEL[org.role] : "Platform access"}</span>
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 text-subtle" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="start" sideOffset={6} className="z-50 min-w-[220px] animate-in rounded-lg border border-line bg-surface p-1 shadow-pop">
          <Menu.Label className="px-2 py-1.5 text-2xs uppercase tracking-wider text-subtle">Organisations</Menu.Label>
          {orgs.map((o) => (
            <Menu.Item key={o.id} onSelect={() => switchTo(o.id)} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-hover">
              <span className="flex-1 truncate">{o.name}</span>
              {o.role === null && <span className="text-2xs text-subtle">Platform</span>}
              {o.id === org.id && <Check className="h-3.5 w-3.5 text-accent-text" />}
            </Menu.Item>
          ))}
          {user.platformRole !== "none" && (
            <>
              <Menu.Separator className="my-1 h-px bg-line" />
              <Menu.Item onSelect={() => setCreating(true)} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-hover">
                <Plus className="h-3.5 w-3.5" /> New organisation
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
    <CreateOrganisation open={creating} onOpenChange={setCreating} onCreated={async (id) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      switchTo(id);
    }} />
    </>
  );
}

function CreateOrganisation({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (id: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) { setName(""); setError(null); } }, [open]);
  async function create() {
    setBusy(true); setError(null);
    try {
      const o = await unwrap(api.POST("/api/v1/organizations", { body: { name: name.trim() } }));
      onOpenChange(false);
      await onCreated(o.id);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New organisation"
      description="A separate space with its own projects, services and members. You'll be its admin and can invite others."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={busy} disabled={!name.trim()} onClick={() => void create()}>Create organisation</Button></>}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) void create(); }} className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <Field label="Name" htmlFor="org-name"><input id="org-name" className="input" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="My organisation" /></Field>
      </form>
    </Modal>
  );
}

const THEME_OPTIONS: { value: ThemePref; label: string; Icon: typeof Sun }[] = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
];

function ThemeToggle() {
  const [pref, setPref] = useState<ThemePref>("system");
  const [resolved, setResolved] = useState<"light" | "dark">("light");
  useEffect(() => {
    const sync = () => {
      const p = getThemePref();
      setPref(p);
      setResolved(resolveTheme(p));
    };
    sync();
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, []);
  const Current = pref === "system" ? Monitor : resolved === "dark" ? Moon : Sun;
  return (
    <Menu.Root>
      <Menu.Trigger className="grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg" aria-label={`Theme: ${pref}`} title="Theme">
        <Current className="h-4 w-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={6} className="z-50 min-w-[160px] animate-in rounded-lg border border-line bg-surface p-1 shadow-pop">
          <Menu.Label className="px-2 py-1.5 text-2xs font-semibold uppercase tracking-wider text-subtle">Theme</Menu.Label>
          <Menu.RadioGroup value={pref} onValueChange={(v) => setThemePref(v as ThemePref)}>
            {THEME_OPTIONS.map(({ value, label, Icon }) => (
              <Menu.RadioItem key={value} value={value} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-hover">
                <Icon className="h-3.5 w-3.5 text-subtle" aria-hidden />
                <span className="flex-1">{label}</span>
                <Menu.ItemIndicator><Check className="h-3.5 w-3.5 text-accent-text" /></Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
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
      <Menu.Trigger className="flex items-center gap-2 rounded-full p-0.5 hover:bg-hover" aria-label="Account menu">
        <Avatar name={user.displayName} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={6} className="z-50 min-w-[230px] animate-in rounded-lg border border-line bg-surface p-1 shadow-pop">
          <div className="px-2.5 py-2">
            <div className="text-[13px] font-medium">{user.displayName}</div>
            <div className="text-xs text-subtle">{user.email}</div>
            {user.platformRole !== "none" && <div className="mt-1.5 text-2xs text-accent-text">{ROLE_LABEL[user.platformRole]}</div>}
          </div>
          <Menu.Separator className="my-1 h-px bg-line" />
          <Menu.Item onSelect={() => router.push("/account")} className="flex cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-[13px] outline-none data-[highlighted]:bg-hover">
            <Settings className="h-3.5 w-3.5 text-subtle" /> Account
          </Menu.Item>
          <Menu.Item onSelect={signOut} className="flex cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-[13px] outline-none data-[highlighted]:bg-hover">
            <LogOut className="h-3.5 w-3.5 text-subtle" /> Sign out
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

const ARCTEN_VERSION = process.env.NEXT_PUBLIC_ARCTEN_VERSION || "1.3.0";
const COPYRIGHT_YEAR = new Date().getFullYear();

/**
 * Version, short commit and copyright. The version is stamped in at build time. The commit comes from
 * the running container (see the root layout), so a new commit alone doesn't rebuild the web image.
 */
function BuildInfo() {
  const [commit, setCommit] = useState("");
  useEffect(() => setCommit(document.documentElement.dataset.commit ?? ""), []);
  return (
    <div className="min-w-0 leading-tight" title={commit ? `Arcten ${ARCTEN_VERSION} (commit ${commit})` : `Arcten ${ARCTEN_VERSION}`}>
      <div className="truncate">
        Arcten v{ARCTEN_VERSION}
        {commit && <> · <a href={`https://github.com/AnchorlightDev/Arcten/commit/${commit}`} target="_blank" rel="noreferrer" className="font-mono hover:text-fg hover:underline">{commit.slice(0, 7)}</a></>}
      </div>
      <div className="truncate">© {COPYRIGHT_YEAR} Anchorlight</div>
    </div>
  );
}

function SidebarBody({ onNavigate, collapsed, onToggleCollapsed }: { onNavigate?: () => void; collapsed?: boolean; onToggleCollapsed?: () => void }) {
  return (
    <>
      <div className={cx("flex h-14 items-center", collapsed ? "justify-center px-2" : "px-4")}>
        {collapsed
          ? <span className="grid h-9 w-9 place-items-center rounded-lg bg-nav-bg-2 ring-1 ring-nav-line" aria-label="Arcten"><ArctenMark className="h-6 w-6" /></span>
          : <Wordmark />}
      </div>
      {!collapsed && (
        <div className="px-3 pb-3">
          <OrgSwitcher />
        </div>
      )}
      <div className={cx("flex-1 overflow-y-auto py-2", collapsed ? "px-2" : "px-3")}>
        <NavLinks onNavigate={onNavigate} collapsed={collapsed} />
      </div>
      <div className={cx("flex items-center border-t border-line py-2 text-2xs text-subtle", collapsed ? "justify-center px-2" : "justify-between px-4")}>
        {!collapsed && <BuildInfo />}
        {onToggleCollapsed && (
          <button onClick={onToggleCollapsed} className="grid h-7 w-7 place-items-center rounded text-subtle hover:bg-raised hover:text-fg"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
        )}
      </div>
    </>
  );
}

const COLLAPSE_KEY = "arcten-sidebar-collapsed";

/** Project pages have no layout of their own, so the shell marks their environment. */
function ProjectRouteEnvironment() {
  const pathname = usePathname();
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  const id = m && m[1] !== "new" ? m[1] : null;
  useMarkProjectEnvironment(id);
  return null;
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const contentPath = usePathname();
  const env = useShellEnvironment();
  const prod = env === "production";
  useEffect(() => {
    try { setCollapsed(localStorage.getItem(COLLAPSE_KEY) === "1"); } catch { /* ignore */ }
  }, []);
  const toggleCollapsed = () => setCollapsed((c) => {
    try { localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1"); } catch { /* ignore */ }
    return !c;
  });
  return (
    <div className="flex min-h-dvh">
      <ProjectRouteEnvironment />
      <aside className={cx("theme-nav sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-nav-line bg-nav-bg transition-[width] duration-200 lg:flex", collapsed ? "w-16" : "w-60")}>
        <SidebarBody collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
      </aside>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-nav-bg/60 lg:hidden" />
          <Dialog.Content className="theme-nav fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-nav-line bg-nav-bg shadow-pop lg:hidden" aria-describedby={undefined}>
            <Dialog.Title className="sr-only">Navigation</Dialog.Title>
            <Dialog.Close className="absolute right-3 top-3.5 rounded p-1.5 text-subtle hover:bg-raised" aria-label="Close navigation">
              <X className="h-4 w-4" />
            </Dialog.Close>
            <SidebarBody onNavigate={() => setOpen(false)} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className={cx("sticky top-0 z-30 flex h-14 items-center gap-3 bg-surface/85 shadow-[0_1px_0_rgb(var(--line))]", prod && "border-b-2 border-prod-line", " px-4 backdrop-blur-md sm:px-6")} data-environment={env ?? undefined}>
          <button onClick={() => setOpen(true)} className="-ml-1 grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-hover lg:hidden" aria-label="Open navigation">
            <MenuIcon className="h-4 w-4" />
          </button>
          <CommandPalette />
          {prod && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-prod-line/60 bg-prod-soft px-2.5 py-0.5 text-2xs font-semibold text-prod-fg" role="status" title="This page belongs to a production project">
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:inline">Production</span>
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            <HelpDrawer />
            <ThemeToggle />
            <UserMenu />
          </div>
        </header>
        <main className="mx-auto w-full min-w-0 max-w-7xl flex-1 px-5 pb-24 pt-7 sm:px-8 sm:pt-9 lg:pb-9">
          <div key={contentPath} className="anim-in">{children}</div>
        </main>
      </div>
      <ShellMobileTabs onMore={() => setOpen(true)} />
    </div>
  );
}
