"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowDown, Box, RefreshCw, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton, cx } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Container = { name: string; status: string; image: string; uptime: string };

function statusTone(status: string): "ok" | "danger" | "neutral" {
  if (status.startsWith("Up")) return "ok";
  if (status.includes("Exited")) return "danger";
  return "neutral";
}

const TAIL_OPTIONS = [100, 200, 500, 1000, 2000] as const;

export default function ConsolePage() {
  const { org, can } = useOrg();
  const [selected, setSelected] = useState<string | null>(null);
  const [tail, setTail] = useState<number>(200);
  const [follow, setFollow] = useState(true);
  const [search, setSearch] = useState("");
  const box = useRef<HTMLDivElement>(null);

  const containers = useQuery({
    queryKey: ["system-containers"],
    queryFn: async () => (await unwrap(api.GET("/api/v1/system/containers" as any, {}))) as { containers: Container[] },
    refetchInterval: 15_000,
  });

  const logs = useQuery({
    queryKey: ["container-logs", selected, tail],
    queryFn: () => {
      if (!selected) return { container: "", lines: [] as string[] };
      return unwrap(api.GET("/api/v1/system/containers/{name}/logs" as any, {
        params: { path: { name: selected }, query: { tail } },
      })) as Promise<{ container: string; lines: string[] }>;
    },
    enabled: !!selected,
    refetchInterval: 5_000,
  });

  useEffect(() => {
    if (follow && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [logs.data, follow]);

  useEffect(() => {
    if (containers.data?.containers.length && !selected) {
      const apiC = containers.data.containers.find((c) => c.name === "arcten-api-1");
      setSelected(apiC?.name ?? containers.data.containers[0]?.name ?? null);
    }
  }, [containers.data, selected]);

  const filteredLines = logs.data?.lines.filter((l) =>
    !search || l.toLowerCase().includes(search.toLowerCase()),
  ) ?? [];

  return (
    <>
      <PageHeader
        title="Platform Console"
        description="View logs from Arcten platform containers."
        actions={
          <Button
            icon={<RefreshCw className="h-4 w-4" />}
            onClick={() => { containers.refetch(); logs.refetch(); }}
          >
            Refresh
          </Button>
        }
      />

      {containers.isError && <div className="mb-3"><ErrorBanner message={errorMessage(containers.error)} /></div>}

      {/* Container pills */}
      <div className="flex flex-wrap gap-2 mb-4">
        {!containers.data ? (
          [0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-32" />)
        ) : containers.data.containers.length === 0 ? (
          <EmptyState
            icon={<Box className="h-5 w-5" />}
            title="No containers found"
            body="Docker containers could not be listed. Make sure Docker is accessible from the API server."
          />
        ) : (
          containers.data.containers.map((c) => (
            <button
              key={c.name}
              onClick={() => setSelected(c.name)}
              className={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors",
                selected === c.name
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-line bg-surface hover:bg-raised/60",
              )}
            >
              <span className={cx(
                "h-2 w-2 rounded-full",
                statusTone(c.status) === "ok" ? "bg-green-500" :
                statusTone(c.status) === "danger" ? "bg-red-500" : "bg-gray-400",
              )} />
              <span className="font-mono text-xs">{c.name.replace("arcten-", "").replace("-1", "")}</span>
              <Badge tone={statusTone(c.status)}>{c.status.split(" ")[0]}</Badge>
            </button>
          ))
        )}
      </div>

      {/* Log viewer */}
      {selected && (
        <div className="card">
          <div className="border-b border-line px-4 py-2 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-subtle" />
              <span className="text-sm font-medium font-mono">{selected}</span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                placeholder="Filter..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="rounded border border-line bg-surface px-2 py-1 text-xs w-40 focus:outline-none focus:ring-1 focus:ring-accent"
              />
              <select
                value={tail}
                onChange={(e) => setTail(Number(e.target.value))}
                className="rounded border border-line bg-surface px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-accent"
              >
                {TAIL_OPTIONS.map((n) => (
                  <option key={n} value={n}>{n} lines</option>
                ))}
              </select>
              <Button
                size="sm"
                onClick={() => setFollow(!follow)}
                className={follow ? "text-accent" : ""}
                icon={<ArrowDown className="h-3.5 w-3.5" />}
              >
                {follow ? "Following" : "Follow"}
              </Button>
            </div>
          </div>

          <div
            ref={box}
            className="overflow-auto bg-[#0d1117] p-3 font-mono text-xs leading-5 text-gray-300"
            style={{ maxHeight: "70vh", minHeight: "300px" }}
          >
            {logs.isLoading ? (
              <div className="space-y-1">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-4" />)}</div>
            ) : logs.isError ? (
              <ErrorBanner message={errorMessage(logs.error)} />
            ) : filteredLines.length === 0 ? (
              <span className="text-gray-500">No log output{search ? " matching filter" : ""}</span>
            ) : (
              filteredLines.map((line, i) => (
                <div
                  key={i}
                  className={cx(
                    "whitespace-pre-wrap break-all hover:bg-white/5",
                    line.includes('"level":50') || line.includes('"level":"error"') || line.toLowerCase().includes("error")
                      ? "text-red-400"
                      : line.includes('"level":40') || line.includes('"level":"warn"') || line.toLowerCase().includes("warn")
                        ? "text-yellow-400"
                        : "",
                  )}
                >
                  {line}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>
  );
}
