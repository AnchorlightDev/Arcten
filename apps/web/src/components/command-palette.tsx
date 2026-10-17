"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import {
  Boxes, Database, FolderKanban, FolderPlus, Gauge, Network, Pickaxe, Plus, Rocket, Search, Server, Settings, SunMoon, type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { cx } from "./ui";

export function toggleTheme() {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("arcten-theme", next); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("arcten-theme-change", { detail: next }));
}

function useIsMac() {
  const [mac, setMac] = useState(false);
  useEffect(() => setMac(/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)), []);
  return mac;
}

type Entry = { key: string; group: string; label: string; hint?: string; icon: LucideIcon; run: () => void; keywords?: string };

const TYPE_ICON: Record<string, LucideIcon> = { project: FolderKanban, service: Boxes, minecraft: Pickaxe, network: Network, database: Database };
const TYPE_GROUP: Record<string, string> = { project: "Projects", service: "Services", minecraft: "Minecraft servers", network: "Minecraft networks", database: "Databases" };
const GROUP_RANK = ["Projects", "Services", "Minecraft servers", "Minecraft networks", "Databases", "Quick actions"];

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const { org } = useOrg();
  const mac = useIsMac();
  const shortcut = mac ? "⌘K" : "Ctrl K";

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 180);
    return () => clearTimeout(timer);
  }, [query]);
  useEffect(() => {
    if (!open) return;
    setQuery(""); setDebounced(""); setActiveIndex(0);
    requestAnimationFrame(() => input.current?.focus());
  }, [open]);

  const search = useQuery({
    queryKey: ["global-search", org.id, debounced],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/search", { params: { path: { orgId: org.id }, query: { q: debounced } } })),
    enabled: open && debounced.length >= 2,
    staleTime: 15_000,
  });

  const go = (href: string) => () => { setOpen(false); router.push(href); };
  const actions: Entry[] = useMemo(() => [
    { key: "a:new-project", group: "Quick actions", label: "New project", icon: FolderPlus, run: go("/projects?new=1"), keywords: "create add" },
    { key: "a:new-service", group: "Quick actions", label: "New service", icon: Plus, run: go("/services/new"), keywords: "create add deploy app" },
    { key: "a:deployments", group: "Quick actions", label: "Go to Deployments", icon: Rocket, run: go("/deployments"), keywords: "builds releases" },
    { key: "a:nodes", group: "Quick actions", label: "Go to Nodes", icon: Server, run: go("/nodes"), keywords: "hosts servers" },
    { key: "a:monitoring", group: "Quick actions", label: "Go to Monitoring", icon: Gauge, run: go("/monitoring"), keywords: "metrics alerts" },
    { key: "a:settings", group: "Quick actions", label: "Go to Settings", icon: Settings, run: go("/settings"), keywords: "members preferences" },
    { key: "a:theme", group: "Quick actions", label: "Toggle theme", icon: SunMoon, run: () => { toggleTheme(); setOpen(false); }, keywords: "dark light mode" },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], []);

  const q = query.trim().toLowerCase();
  const entries: Entry[] = useMemo(() => {
    const results: Entry[] = q.length >= 2 ? (search.data?.items ?? []).map((item) => ({
      key: `${item.type}:${item.id}`, group: TYPE_GROUP[item.type] ?? "Results", label: item.name, hint: item.subtitle ?? undefined,
      icon: TYPE_ICON[item.type] ?? Boxes, run: go(item.href),
    })) : [];
    const acts = q ? actions.filter((a) => (a.label + " " + (a.keywords ?? "")).toLowerCase().includes(q)) : actions;
    // Rank: groups with a result whose name starts with the query come first, then by fixed order.
    const all = [...results, ...acts];
    const groups = [...new Set(all.map((e) => e.group))];
    const groupScore = (g: string) => {
      const prefix = all.some((e) => e.group === g && q && e.label.toLowerCase().startsWith(q)) ? 0 : 1;
      const rank = GROUP_RANK.indexOf(g);
      return prefix * 100 + (rank < 0 ? 50 : rank);
    };
    groups.sort((a, b) => groupScore(a) - groupScore(b));
    return groups.flatMap((g) => all.filter((e) => e.group === g));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.data, q, actions]);

  useEffect(() => { setActiveIndex(0); }, [entries.length, q]);
  useEffect(() => {
    listRef.current?.querySelector(`#cmd-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const searching = q.length >= 2;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button className="relative flex h-8 min-w-0 max-w-sm flex-1 items-center gap-2 rounded border border-line bg-surface px-2.5 text-left text-[13px] text-subtle hover:border-line-strong hover:text-muted" aria-label={`Search or run a command (${shortcut})`}>
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Search or jump to…</span>
          <span className="kbd hidden shrink-0 sm:inline-flex">{shortcut}</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-black/60 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-[12vh] z-50 w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-xl border border-line-strong bg-surface shadow-2xl shadow-black/40" aria-describedby="cmd-hint">
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <div className="flex items-center gap-3 border-b border-line px-4">
            <Search className="h-4 w-4 shrink-0 text-subtle" aria-hidden />
            <input
              ref={input}
              className="h-14 min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-subtle"
              placeholder="Search resources or type a command…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                const n = entries.length;
                if (event.key === "ArrowDown" && n) { event.preventDefault(); setActiveIndex((i) => (i + 1) % n); }
                else if (event.key === "ArrowUp" && n) { event.preventDefault(); setActiveIndex((i) => (i - 1 + n) % n); }
                else if (event.key === "Home" && n) { event.preventDefault(); setActiveIndex(0); }
                else if (event.key === "End" && n) { event.preventDefault(); setActiveIndex(n - 1); }
                else if (event.key === "Enter" && entries[activeIndex]) { event.preventDefault(); entries[activeIndex]!.run(); }
              }}
              role="combobox"
              aria-label="Search resources and commands"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls="cmd-results"
              aria-activedescendant={entries[activeIndex] ? `cmd-option-${activeIndex}` : undefined}
              autoComplete="off"
              maxLength={80}
            />
            <kbd className="kbd hidden sm:inline-flex">ESC</kbd>
          </div>
          <p id="cmd-hint" className="sr-only">Search projects, services, Minecraft servers, networks and databases, or run a quick action. Use arrow keys to choose.</p>
          <div ref={listRef} id="cmd-results" role="listbox" aria-label="Results" className="max-h-[min(60vh,28rem)] overflow-y-auto p-2">
            {searching && search.isPending && <p className="px-3 py-2 text-xs text-muted">Searching…</p>}
            {searching && search.isError && <p className="px-3 py-2 text-xs text-danger">{errorMessage(search.error)}</p>}
            {searching && search.isSuccess && search.data.items.length === 0 && <p className="px-3 py-2 text-xs text-muted">No resources match “{debounced}”.</p>}
            {entries.length === 0 && !searching && <p className="px-3 py-8 text-center text-sm text-muted">No commands match.</p>}
            {entries.map((e, index) => (
              <div key={e.key}>
                {(index === 0 || entries[index - 1]!.group !== e.group) && (
                  <div role="presentation" className="px-3 pb-1 pt-2.5 text-2xs font-medium uppercase tracking-wider text-subtle">{e.group}</div>
                )}
                <button id={`cmd-option-${index}`} role="option" aria-selected={activeIndex === index} tabIndex={-1}
                  onMouseMove={() => setActiveIndex(index)} onClick={e.run}
                  className={cx("flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors", activeIndex === index ? "bg-raised text-fg" : "text-muted hover:bg-raised/70 hover:text-fg")}>
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line bg-bg text-accent"><e.icon className="h-3.5 w-3.5" aria-hidden /></span>
                  <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{e.label}</span>{e.hint && <span className="block truncate text-2xs text-subtle">{e.hint}</span>}</span>
                </button>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between border-t border-line px-4 py-2 text-2xs text-subtle"><span>Scoped to {org.name}</span><span>↑ ↓ navigate&nbsp; · &nbsp;Enter open&nbsp; · &nbsp;? help</span></div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
