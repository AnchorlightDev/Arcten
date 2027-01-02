"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BookOpen, ExternalLink, HelpCircle, Search, X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { cx } from "./ui";

export const DOCS_URL = process.env.NEXT_PUBLIC_ARCTEN_DOCS_URL?.trim() ?? "";

type Article = { id: string; title: string; routes: string[]; body: string[] };

const ARTICLES: Article[] = [
  { id: "overview", title: "Your overview", routes: ["/overview"], body: [
    "The overview summarises the selected organisation: workloads that need attention, recent deployments and node health.",
    "Switch organisation from the menu at the top of the sidebar. Everything you see in the panel is scoped to that organisation.",
  ] },
  { id: "projects", title: "Projects and environments", routes: ["/projects"], body: [
    "A project groups related services, Minecraft servers, networks and databases. Each project has an environment: development, staging or production.",
    "Pages that belong to a production project show an amber line and a Production pill in the top bar, so you know your actions affect live workloads.",
  ] },
  { id: "services", title: "Services and builds", routes: ["/services"], body: [
    "A service is a web application, static site, background worker or scheduled job. Arcten deploys a prebuilt OCI image, or builds from a Git checkout using your Dockerfile or a generated one for Node.js, Python, PHP, Go, Java, Ruby, .NET, Rust or static content.",
    "Every deploy creates an immutable revision. Use Deploy latest to build the newest commit on the tracked branch; environment variables, domains and ports are managed from the service tabs.",
  ] },
  { id: "deployments", title: "Deployments", routes: ["/deployments", "/services/"], body: [
    "Deployments lists every build and rollout across the organisation with its status and logs. Open a deployment to follow the build log live.",
    "A failed deployment leaves the previous revision running.",
  ] },
  { id: "minecraft", title: "Minecraft servers and jars", routes: ["/minecraft", "/networks"], body: [
    "Arcten gets server software from PaperMC (default for Paper, Purpur and Velocity; the node checks the sha256), from an uploaded jar in the jar library, or from a custom URL.",
    "Networks connect a Velocity proxy to backend servers. The disk reservation of a server also sets its hard storage quota.",
  ] },
  { id: "storage", title: "Storage reservations and quotas", routes: ["/minecraft", "/databases", "/nodes"], body: [
    "Arcten reserves configured disk capacity during placement. A reservation protects node headroom; a hard quota limits writes to a workload's files.",
    "If a node lacks headroom, placement fails rather than overcommitting the disk.",
  ] },
  { id: "databases", title: "Databases", routes: ["/databases"], body: [
    "Managed databases run on your nodes alongside services. Connection details are exposed to services in the same project through environment variables.",
  ] },
  { id: "nodes", title: "Nodes and agent updates", routes: ["/nodes"], body: [
    "Nodes are hosts running the Arcten agent. Add one by running the installer with a join token from this page.",
    "Agent releases are signed. Publish once and every node updates itself: a canary first, then in batches. A node that cannot come back healthy rolls back on its own and the rollout pauses.",
  ] },
  { id: "monitoring", title: "Monitoring and alerts", routes: ["/monitoring"], body: [
    "Monitoring shows resource usage for nodes and workloads. Enable browser notifications to be alerted, and choose under Account which alerts reach you. Make your own alert rules under Alerts.",
  ] },
  { id: "backups", title: "Backups", routes: ["/backups", "/settings/backups"], body: [
    "Backups are arriving in Milestone 5. Backup destinations can already be configured under Settings.",
  ] },
  { id: "activity", title: "Activity log", routes: ["/activity"], body: [
    "Every change made through the panel or API is recorded with who made it and when. Use it to audit production changes.",
  ] },
  { id: "settings", title: "Organisation settings", routes: ["/settings"], body: [
    "Manage members and roles, integrations such as GitHub, notifications and security from Settings. Roles decide which actions are available on each resource.",
  ] },
  { id: "security", title: "Security and sessions", routes: ["/settings/security"], body: [
    "Passwords are hashed with Argon2id and must be at least 12 characters. Sessions use random tokens; you can review and revoke active sessions here.",
  ] },
  { id: "platform-updates", title: "Control-plane updates", routes: ["/settings/platform-updates", "/platform-updates"], body: [
    "Platform administrators can track an Arcten repository branch. The API records its latest commit and imports agent releases only after verifying their signatures.",
  ] },
  { id: "shortcuts", title: "Keyboard shortcuts", routes: [], body: [
    "Ctrl K (⌘K on Mac) opens the command palette: search resources, jump to pages and run quick actions.",
    "Press ? anywhere outside a text field to open this help panel.",
  ] },
];

function contextual(pathname: string) {
  const score = (a: Article) => Math.max(0, ...a.routes.filter((r) => pathname === r || pathname.startsWith(r.endsWith("/") ? r : r + "/") || pathname === r.replace(/\/$/, "")).map((r) => r.length));
  return ARTICLES.map((a) => ({ a, s: score(a) })).filter((x) => x.s > 0).sort((x, y) => y.s - x.s).map((x) => x.a);
}

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
}

export function HelpDrawer() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const pathname = usePathname();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target)) {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { if (open) setQuery(""); }, [open]);

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q) return ARTICLES.filter((a) => (a.title + " " + a.body.join(" ")).toLowerCase().includes(q));
    const ctx = contextual(pathname);
    return [...ctx, ...ARTICLES.filter((a) => a.id === "shortcuts")];
  }, [query, pathname]);
  const ctxIds = useMemo(() => new Set(contextual(pathname).map((a) => a.id)), [pathname]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger className="grid h-8 w-8 place-items-center rounded text-muted hover:bg-raised hover:text-fg" aria-label="Help (?)" title="Help (?)">
        <HelpCircle className="h-4 w-4" />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-nav-bg/50" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-50 flex w-[24rem] max-w-[92vw] flex-col border-l border-line-strong bg-surface shadow-2xl help-slide" aria-describedby={undefined}>
          <div className="flex h-14 items-center gap-2 border-b border-line px-4">
            <BookOpen className="h-4 w-4 text-accent-text" aria-hidden />
            <Dialog.Title className="flex-1 text-sm font-semibold">Help</Dialog.Title>
            <Dialog.Close className="rounded p-1.5 text-subtle hover:bg-raised" aria-label="Close help"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="border-b border-line p-3">
            <label className="relative block">
              <span className="sr-only">Search help</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" aria-hidden />
              <input className="input pl-8" placeholder="Search help articles…" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
            </label>
          </div>
          <div className="flex-1 overflow-y-auto p-4">
            {!query && <p className="mb-3 text-2xs font-medium uppercase tracking-wider text-subtle">{ctxIds.size ? "About this page" : "General"}</p>}
            {list.length === 0 ? <p className="py-8 text-center text-sm text-muted">No articles match “{query}”.</p> : (
              <div className="flex flex-col gap-3">
                {list.map((a) => (
                  <article key={a.id} className={cx("rounded-md border p-3.5", ctxIds.has(a.id) && !query ? "border-accent/40 bg-accent/5" : "border-line bg-bg/40")}>
                    <h3 className="text-[13px] font-semibold">{a.title}</h3>
                    {a.body.map((p, i) => <p key={i} className="mt-1.5 text-[13px] leading-relaxed text-muted">{p}</p>)}
                  </article>
                ))}
              </div>
            )}
          </div>
          <div className="border-t border-line p-3">
            {DOCS_URL && <a href={DOCS_URL} target="_blank" rel="noreferrer" className="flex items-center justify-center gap-1.5 rounded border border-line px-3 py-2 text-[13px] text-muted hover:border-line-strong hover:text-fg">
              Open docs <ExternalLink className="h-3.5 w-3.5" aria-hidden />
            </a>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
