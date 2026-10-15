"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ScrollText } from "lucide-react";
import { useState } from "react";
import { describe, OutcomeIcon } from "@/components/activity";
import { Button, cx, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const FILTERS = [
  ["", "All events"],
  ["auth.", "Sign-ins"],
  ["project.", "Projects"],
  ["member.", "Members"],
] as const;
const PAGE = 25;

export default function ActivityPage() {
  const { org } = useOrg();
  const [action, setAction] = useState("");
  const [offset, setOffset] = useState(0);
  const q = useQuery({
    queryKey: ["audit", org.id, action, offset],
    queryFn: () =>
      unwrap(api.GET("/api/v1/organizations/{orgId}/audit-events", {
        params: { path: { orgId: org.id }, query: { limit: PAGE, offset, action: action || undefined } },
      })),
    placeholderData: keepPreviousData,
  });

  if (q.error instanceof LodestarApiError && q.error.status === 403) {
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
      <div className="mb-3 flex gap-1 overflow-x-auto rounded border border-line bg-surface p-0.5 sm:inline-flex" role="group" aria-label="Filter events">
        {FILTERS.map(([v, label]) => (
          <button key={v || "all"} onClick={() => { setAction(v); setOffset(0); }} aria-pressed={action === v}
            className={cx("h-8 shrink-0 rounded px-3 text-xs", action === v ? "bg-raised font-medium" : "text-muted hover:text-fg")}>
            {label}
          </button>
        ))}
      </div>
      {q.isError && <div className="mb-3"><ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} /></div>}
      <div className="card overflow-x-auto">
        {!q.data ? (
          <div className="space-y-3 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-5" />)}</div>
        ) : q.data.items.length === 0 ? (
          <EmptyState icon={<ScrollText className="h-5 w-5" />} title="No events" body="Nothing matches this filter yet." />
        ) : (
          <table className="w-full min-w-[640px] text-[13px]">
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
                return (
                  <tr key={e.id} className="hover:bg-raised/30">
                    <td className="px-4 py-2.5"><OutcomeIcon outcome={e.outcome} /></td>
                    <td className="px-2 py-2.5"><span className="font-medium">{e.actor}</span> <span className="text-muted">{d.verb}</span>{d.object && <span className="font-medium"> {d.object}</span>}</td>
                    <td className="px-4 py-2.5"><code className="font-mono text-2xs text-subtle">{e.action}</code></td>
                    <td className="px-4 py-2.5 font-mono text-2xs text-subtle">{e.ipAddress ?? "—"}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right text-xs text-subtle" title={e.correlationId ? `Correlation ID ${e.correlationId}` : undefined}>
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
            <span>{offset + 1}–{Math.min(offset + PAGE, q.data.total)} of {q.data.total}</span>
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
