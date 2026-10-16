"use client";

import { useQuery } from "@tanstack/react-query";
import { Download, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, cx, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useService } from "@/lib/service-context";

export default function LogsTab() {
  const { service: s } = useService();
  const { org } = useOrg();
  const access = useResourceAccess("service", s.id);
  const [tail, setTail] = useState(200);
  const [filter, setFilter] = useState("");
  const [stream, setStream] = useState<"all" | "stdout" | "stderr">("all");
  const [auto, setAuto] = useState(true);
  const q = useQuery({
    queryKey: ["svc-logs", s.id, tail],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/services/{serviceId}/logs", { params: { path: { orgId: org.id, serviceId: s.id }, query: { tail } } })),
    enabled: access.has("service.logs.view") && !!s.currentRevision,
    refetchInterval: auto ? 4000 : false,
    retry: false,
  });

  const lines = useMemo(() => {
    const f = filter.toLowerCase();
    return (q.data?.lines ?? []).filter((l) => (stream === "all" || l.stream === stream) && (!f || l.text.toLowerCase().includes(f)));
  }, [q.data, filter, stream]);

  if (!access.has("service.logs.view")) return <p className="text-sm text-muted">Your service access doesn’t include viewing runtime logs.</p>;
  if (!s.currentRevision) return <p className="text-sm text-muted">No revision is running yet, so there are no runtime logs.</p>;

  function download() {
    const blob = new Blob([lines.map((l) => `${l.at} ${l.stream} ${l.text}`).join("\n")], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${s.slug}-logs.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input className="input h-8 pl-8 text-xs" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter log lines" />
        </div>
        <select className="input h-8 w-auto text-xs" value={stream} onChange={(e) => setStream(e.target.value as never)} aria-label="Stream">
          <option value="all">All output</option><option value="stdout">stdout</option><option value="stderr">stderr</option>
        </select>
        <select className="input h-8 w-auto text-xs" value={tail} onChange={(e) => setTail(Number(e.target.value))} aria-label="Lines">
          {[100, 200, 500, 1000, 2000].map((n) => <option key={n} value={n}>Last {n}</option>)}
        </select>
        <label className="flex items-center gap-1.5 text-xs text-muted"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Live</label>
        <div className="ml-auto flex gap-1">
          <Button size="sm" variant="ghost" icon={<RefreshCw className={cx("h-3.5 w-3.5", q.isFetching && "animate-spin")} />} onClick={() => q.refetch()}>Refresh</Button>
          <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" />} onClick={download} disabled={!lines.length}>Download</Button>
        </div>
      </div>
      {q.isError && <div className="mb-3"><ErrorBanner message={errorMessage(q.error)} /></div>}
      <div className="card overflow-hidden">
        <div className="border-b border-line bg-bg/40 px-3 py-2 text-2xs text-subtle">
          {q.data?.container ? <>From <span className="font-mono">{q.data.container}</span> on {s.node?.name}. Logs are read live from the node; nothing is stored in the control plane.</> : "Loading…"}
        </div>
        <div className="h-[520px] overflow-auto bg-[rgb(6_9_15)] p-3 font-mono text-[11.5px] leading-[1.55] text-[rgb(205_213_226)]" role="log">
          {lines.length === 0 ? <div className="text-[rgb(120_132_154)]">{q.isLoading ? "Fetching from the node…" : "No matching lines."}</div> : lines.map((l, i) => (
            <div key={i} className="flex gap-3 whitespace-pre-wrap break-all">
              <span className="shrink-0 select-none text-[rgb(139_150_170)]">{l.at ? l.at.slice(11, 19) : ""}</span>
              <span className={cx(l.stream === "stderr" && "text-[rgb(242_150_150)]")}>{l.text}</span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
