"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ScrollText, Search, X } from "lucide-react";
import { useState, useMemo } from "react";
import { ACTION_CATEGORIES, describe, OutcomeIcon, Via } from "@/components/activity";
import { Button, cx, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const PAGE = 25;
const OUTCOMES = [
  ["", "Any outcome"],
  ["success", "Success"],
  ["failure", "Failure"],
  ["denied", "Denied"],
] as const;

function dateInputValue(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export default function ActivityPage() {
  const { org } = useOrg();
  const [action, setAction] = useState("");
  const [outcome, setOutcome] = useState<"" | "success" | "failure" | "denied">("");
  const [search, setSearch] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);

  const query = useMemo(() => {
    const q: Record<string, unknown> = { limit: PAGE, offset };
    if (action) q.action = action;
    if (outcome) q.outcome = outcome;
    if (search) q.search = search;
    if (since) q.since = new Date(since + "T00:00:00").toISOString();
    if (until) q.until = new Date(until + "T23:59:59").toISOString();
    return q;
  }, [action, outcome, search, since, until, offset]);

  const q = useQuery({
    queryKey: ["audit", org.id, query],
    queryFn: () =>
      unwrap(api.GET("/api/v1/organizations/{orgId}/audit-events", {
        params: { path: { orgId: org.id }, query: query as { limit: number; offset: number; action?: string; outcome?: "success" | "failure" | "denied"; search?: string; since?: string; until?: string } },
      })),
    placeholderData: keepPreviousData,
  });

  const resetFilters = () => {
    setAction("");
    setOutcome("");
    setSearch("");
    setSearchInput("");
    setSince("");
    setUntil("");
    setOffset(0);
  };
  const hasFilters = !!(action || outcome || search || since || until);

  if (q.error instanceof ArctenApiError && q.error.status === 403) {
    return (
      <>
        <PageHeader title="Activity" />
        <div className="card"><EmptyState icon={<ScrollText className="h-5 w-5" />} title="No access" body="Your role doesn't include the audit log. Ask an Organisation Administrator if you need it." /></div>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Activity" description="Every security-relevant action in this organisation. Secret values are never recorded." />

      <div className="mb-4 space-y-3">
        {/* Search bar */}
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
            <input
              className="input pl-9 text-xs"
              placeholder="Search by person, app, action or target..."
              aria-label="Search activity"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { setSearch(searchInput.trim()); setOffset(0); } }}
            />
            {search && (
              <button className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-subtle hover:text-fg" onClick={() => { setSearch(""); setSearchInput(""); setOffset(0); }} aria-label="Clear search">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <Button size="sm" variant="secondary" onClick={() => { setSearch(searchInput.trim()); setOffset(0); }}>Search</Button>
        </div>

        {/* Filter row */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Category dropdown */}
          <select aria-label="Category" className="input h-8 w-auto min-w-[140px] text-xs" value={action} onChange={(e) => { setAction(e.target.value); setOffset(0); }}>
            {ACTION_CATEGORIES.map(([v, label]) => (
              <option key={v || "all"} value={v}>{label}</option>
            ))}
          </select>

          {/* Outcome dropdown */}
          <select aria-label="Outcome" className="input h-8 w-auto min-w-[120px] text-xs" value={outcome} onChange={(e) => { setOutcome(e.target.value as typeof outcome); setOffset(0); }}>
            {OUTCOMES.map(([v, label]) => (
              <option key={v || "any"} value={v}>{label}</option>
            ))}
          </select>

          {/* Date range */}
          <div className="flex items-center gap-1 text-xs text-muted">
            <span>From</span>
            <input type="date" aria-label="From date" className="input h-8 w-auto text-xs" value={since} max={until || dateInputValue(new Date())} onChange={(e) => { setSince(e.target.value); setOffset(0); }} />
            <span>to</span>
            <input type="date" aria-label="To date" className="input h-8 w-auto text-xs" value={until} min={since} max={dateInputValue(new Date())} onChange={(e) => { setUntil(e.target.value); setOffset(0); }} />
          </div>

          {hasFilters && (
            <button className="ml-1 text-xs text-accent-text hover:underline" onClick={resetFilters}>Clear filters</button>
          )}
        </div>
      </div>

      {q.isError && <div className="mb-3"><ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} /></div>}

      <div className="card overflow-x-auto">
        {!q.data ? (
          <div className="space-y-3 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-5" />)}</div>
        ) : q.data.items.length === 0 ? (
          <EmptyState icon={<ScrollText className="h-5 w-5" />} title="No events" body={hasFilters ? "Nothing matches these filters. Try broadening your search." : "Nothing has been logged yet."} />
        ) : (
          <table className="w-full min-w-[700px] text-[13px]">
            <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
              <tr>
                <th className="w-8 px-4 py-2.5"><span className="sr-only">Outcome</span></th>
                <th className="px-2 py-2.5 font-medium">Event</th>
                <th className="px-4 py-2.5 font-medium">Action</th>
                <th className="px-4 py-2.5 font-medium">IP</th>
                <th className="px-4 py-2.5 text-right font-medium">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {q.data.items.map((e) => {
                const d = describe(e);
                const isExpanded = expanded === e.id;
                const metaEntries = Object.entries(e.metadata).filter(([, v]) => v != null && v !== "");
                return (
                  <tr key={e.id} className={cx("group", isExpanded ? "bg-raised/50" : "hover:bg-raised/30")} onClick={() => setExpanded(isExpanded ? null : e.id)} style={{ cursor: metaEntries.length ? "pointer" : undefined }}>
                    <td className="px-4 py-2.5 align-top"><OutcomeIcon outcome={e.outcome} /></td>
                    <td className="px-2 py-2.5 align-top">
                      <div>
                        <span className="font-medium">{e.actor}</span> <span className="text-muted">{d.verb}</span>
                        {d.object && <span className="font-medium"> {d.object}</span>}
                        <Via via={e.via} />
                      </div>
                      {isExpanded && metaEntries.length > 0 && (
                        <div className="mt-2 rounded border border-line bg-surface p-2">
                          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-2xs">
                            {e.targetType && <div key="_tt" className="contents"><dt className="font-medium text-subtle">Target type</dt><dd className="font-mono text-subtle">{e.targetType}</dd></div>}
                            {e.targetId && <div key="_tid" className="contents"><dt className="font-medium text-subtle">Target ID</dt><dd className="font-mono text-subtle">{e.targetId}</dd></div>}
                            {e.correlationId && <div key="_cid" className="contents"><dt className="font-medium text-subtle">Correlation ID</dt><dd className="font-mono text-subtle">{e.correlationId}</dd></div>}
                            {metaEntries.map(([k, v]) => (
                              <div key={k} className="contents"><dt className="font-medium text-subtle">{k}</dt><dd className="break-all font-mono text-subtle">{String(v)}</dd></div>
                            ))}
                          </dl>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 align-top"><code className="font-mono text-2xs text-subtle">{e.action}</code></td>
                    <td className="px-4 py-2.5 align-top font-mono text-2xs text-subtle">{e.ipAddress ?? "\u2014"}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right text-xs text-subtle align-top" title={e.correlationId ? `Correlation ID ${e.correlationId}` : undefined}>
                      {new Date(e.occurredAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" })}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {q.data && q.data.total > 0 && (
          <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-muted">
            <span>{offset + 1} to {Math.min(offset + PAGE, q.data.total)} of {q.data.total}</span>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} aria-label="Previous page"><ChevronLeft className="h-4 w-4" /></Button>
              <Button size="sm" variant="ghost" disabled={offset + PAGE >= q.data.total} onClick={() => setOffset(offset + PAGE)} aria-label="Next page"><ChevronRight className="h-4 w-4" /></Button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
