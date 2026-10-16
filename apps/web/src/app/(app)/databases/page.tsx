"use client";

import { useQuery } from "@tanstack/react-query";
import { Database, Plus } from "lucide-react";
import Link from "next/link";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const TONE: Record<string, "ok" | "warn" | "danger" | "accent" | undefined> = {
  running: "ok", provisioning: "accent", starting: "accent", stopping: "accent", stopped: undefined, failed: "danger", node_offline: "warn", unknown: undefined,
};

export default function DatabasesPage() {
  const { org, can } = useOrg();
  const q = useQuery({ queryKey: ["databases", org.id], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/databases", { params: { path: { orgId: org.id } } })), refetchInterval: 5000 });

  return (
    <>
      <PageHeader title="Databases" description="App databases and credentials share an engine server on each node; legacy dedicated instances remain supported."
        actions={can("service.deploy") ? <Link href="/databases/new"><Button variant="primary" icon={<Plus className="h-4 w-4" />}>New database</Button></Link> : undefined} />
      {q.isError && <ErrorBanner message={errorMessage(q.error)} onRetry={() => q.refetch()} />}
      {!q.data ? <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24" />)}</div>
        : q.data.items.length === 0 ? <EmptyState icon={<Database className="h-5 w-5" />} title="No databases yet" body="Create a managed database to back your apps." />
        : <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {q.data.items.map((d) => (
              <Link key={d.id} href={`/databases/${d.id}`} className="card group p-4 hover:border-subtle">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[13px] font-semibold"><Database className="h-4 w-4 text-muted" />{d.name}</div>
                  <Badge tone={TONE[d.status]}>{d.status.replace("_", " ")}</Badge>
                </div>
                <div className="mt-2 text-xs text-muted">{d.engineName} {d.version} · {d.serverMode === "shared" ? "Shared server" : "Dedicated server"}</div>
                <div className="mt-1 text-xs text-subtle">{d.projectName} · {d.node?.name ?? "unplaced"}{d.address ? ` · ${d.address}` : ""}</div>
              </Link>
            ))}
          </div>}
    </>
  );
}
