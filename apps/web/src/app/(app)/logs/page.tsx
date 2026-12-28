"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search, X, AlertTriangle, Info, Bug, Flame, AlertCircle } from "lucide-react";
import { useState } from "react";
import { Button, cx, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const PAGE = 50;

const LEVELS = [
  { value: "", label: "All levels" },
  { value: "debug", label: "Debug" },
  { value: "info", label: "Info" },
  { value: "warn", label: "Warn" },
  { value: "error", label: "Error" },
  { value: "fatal", label: "Fatal" },
] as const;

const STREAMS = [
  { value: "", label: "All streams" },
  { value: "stdout", label: "stdout" },
  { value: "stderr", label: "stderr" },
] as const;

function LevelBadge({ level }: { level: string }) {
  const styles: Record<string, string> = {
    debug: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
    info: "bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
    warn: "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
    error: "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400",
    fatal: "bg-red-100 text-red-900 dark:bg-red-900/50 dark:text-red-300",
  };
  const icons: Record<string, typeof Info> = { debug: Bug, info: Info, warn: AlertTriangle, error: AlertCircle, fatal: Flame };
  const Icon = icons[level] ?? Info;
  return (
    <span className={cx("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium", styles[level] ?? styles.info)}>
      <Icon className="h-3 w-3" />
      {level}
    </span>
  );
}

function dateInputValue(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export default function LogsPage() {
  const { org } = useOrg();
  const [search, setSearch] = useState("");
  const [searchSubmitted, setSearchSubmitted] = useState("");
  const [level, setLevel] = useState("");
  const [stream, setStream] = useState("");
  const [serviceFilter, setServiceFilter] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());

  const hasFilters = searchSubmitted || level || stream || serviceFilter || since || until;

  const q = useQuery({
    queryKey: ["logs", org.id, page, searchSubmitted, level, stream, serviceFilter, since, until],
    queryFn: () =>
      unwrap(api.GET("/api/v1/organizations/{orgId}/logs", {
        params: {
          path: { orgId: org.id },
          query: {
            limit: PAGE,
            offset: page * PAGE,
            ...(searchSubmitted ? { search: searchSubmitted } : {}),
            ...(level ? { level: level as "info" } : {}),
            ...(stream ? { stream: stream as "stdout" } : {}),
            ...(serviceFilter ? { serviceId: serviceFilter } : {}),
            ...(since ? { since: new Date(since).toISOString() } : {}),
            ...(until ? { until: new Date(until + "T23:59:59").toISOString() } : {}),
          },
        },
      })),
    placeholderData: keepPreviousData,
  });

  const services = useQuery({
    queryKey: ["services", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services", { params: { path: { orgId: org.id } } })),
  });

  const total = q.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE));

  function clearFilters() {
    setSearch("");
    setSearchSubmitted("");
    setLevel("");
    setStream("");
    setServiceFilter("");
    setSince("");
    setUntil("");
    setPage(0);
  }

  function toggle(id: number) {
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Logs" description="Search and filter log entries across all services." />

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Search */}
        <div className="relative flex-1 min-w-[200px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
          <input
            className="h-9 w-full rounded-md border border-zinc-200 bg-white pl-9 pr-8 text-sm outline-none focus:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:focus:border-zinc-500"
            placeholder="Search log messages..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { setSearchSubmitted(search); setPage(0); } }}
          />
          {search && (
            <button className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600" onClick={() => { setSearch(""); setSearchSubmitted(""); setPage(0); }}>
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Service filter */}
        <select
          className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          value={serviceFilter}
          onChange={(e) => { setServiceFilter(e.target.value); setPage(0); }}
        >
          <option value="">All services</option>
          {(services.data?.items ?? []).map((s: { id: string; name: string }) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>

        {/* Level filter */}
        <select
          className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          value={level}
          onChange={(e) => { setLevel(e.target.value); setPage(0); }}
        >
          {LEVELS.map(({ value, label }) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>

        {/* Stream filter */}
        <select
          className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          value={stream}
          onChange={(e) => { setStream(e.target.value); setPage(0); }}
        >
          {STREAMS.map(({ value, label }) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>

        {/* Date range */}
        <input
          type="date"
          className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          value={since}
          max={until || undefined}
          onChange={(e) => { setSince(e.target.value); setPage(0); }}
        />
        <span className="text-xs text-zinc-500">to</span>
        <input
          type="date"
          className="h-9 rounded-md border border-zinc-200 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          value={until}
          min={since || undefined}
          onChange={(e) => { setUntil(e.target.value); setPage(0); }}
        />

        {hasFilters && (
          <Button size="sm" variant="ghost" onClick={clearFilters}>Clear filters</Button>
        )}
      </div>

      {/* Results */}
      {q.error && <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />}

      {q.isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-10 w-full rounded-md" />)}
        </div>
      ) : !q.data ? null : !q.data.items.length ? (
        <EmptyState
          icon={<Search className="h-10 w-10" />}
          title={hasFilters ? "No matching logs" : "No logs yet"}
          body={hasFilters ? "Try adjusting your filters." : "Log entries will appear here as your services run."}
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-700">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50 text-left text-xs font-medium text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/50 dark:text-zinc-400">
                  <th className="px-3 py-2 w-[180px]">Time</th>
                  <th className="px-3 py-2 w-[80px]">Level</th>
                  <th className="px-3 py-2 w-[140px]">Service</th>
                  <th className="px-3 py-2 w-[70px]">Stream</th>
                  <th className="px-3 py-2">Message</th>
                </tr>
              </thead>
              <tbody>
                {q.data.items.map((log) => (
                  <tr
                    key={log.id}
                    className={cx(
                      "border-b border-zinc-100 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/50 cursor-pointer",
                      log.level === "error" || log.level === "fatal" ? "bg-red-50/30 dark:bg-red-900/10" : "",
                    )}
                    onClick={() => toggle(log.id)}
                  >
                    <td className="px-3 py-2 whitespace-nowrap text-xs text-zinc-500 dark:text-zinc-400 font-mono">
                      {new Date(log.occurredAt).toLocaleString()}
                    </td>
                    <td className="px-3 py-2">
                      <LevelBadge level={log.level} />
                    </td>
                    <td className="px-3 py-2 truncate max-w-[140px] text-zinc-700 dark:text-zinc-300">
                      {log.serviceName}
                    </td>
                    <td className="px-3 py-2">
                      <span className={cx("text-xs font-mono", log.stream === "stderr" ? "text-red-500" : "text-zinc-500")}>
                        {log.stream}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-zinc-800 dark:text-zinc-200">
                      {expanded.has(log.id) ? (
                        <pre className="whitespace-pre-wrap break-all">{log.message}</pre>
                      ) : (
                        <span className="line-clamp-1">{log.message}</span>
                      )}
                      {expanded.has(log.id) && log.nodeName && (
                        <div className="mt-1 text-zinc-500 text-xs">Node: {log.nodeName}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div className="flex items-center justify-between text-sm text-zinc-500">
            <span>{total.toLocaleString()} log {total === 1 ? "entry" : "entries"}</span>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                <ChevronLeft className="h-4 w-4" /> Prev
              </Button>
              <span className="text-xs">Page {page + 1} of {totalPages}</span>
              <Button size="sm" variant="secondary" disabled={page + 1 >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
