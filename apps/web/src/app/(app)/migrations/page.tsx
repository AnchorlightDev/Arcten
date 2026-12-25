"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft, CheckCircle, Play, RotateCcw, XCircle } from "lucide-react";
import { useState } from "react";
import { Badge, Button, EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Migration = {
  id: string;
  projectId: string;
  sourceBindingId: string | null;
  sourceServerId: string | null;
  destinationNodeId: string | null;
  destinationServerId: string | null;
  migrationType: string;
  migrationStrategy: string | null;
  status: string;
  progress: number;
  currentStage: string | null;
  requestedBy: string | null;
  approvedBy: string | null;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  rollbackAvailableUntil: string | null;
  validationResults: Record<string, unknown> | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
};

type TransferFile = {
  id: string;
  sourcePath: string;
  destinationPath: string;
  fileSize: number | null;
  transferredBytes: number;
  status: string;
  retryCount: number;
  completedAt: string | null;
};

type MigrationEvent = {
  id: string;
  stage: string;
  severity: string;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

const statusTone: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  planning: "neutral",
  preflight: "warn",
  ready: "ok",
  transferring: "warn",
  validating: "warn",
  awaiting_cutover: "warn",
  cutting_over: "warn",
  completed: "ok",
  rolled_back: "danger",
  failed: "danger",
  cancelled: "neutral",
};

const severityTone: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  info: "neutral",
  warning: "warn",
  error: "danger",
  critical: "danger",
};

export default function MigrationsPage() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);

  const { data: migrations, isLoading, error } = useQuery({
    queryKey: ["migrations", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/migrations" as any, { params: { path: { orgId: org.id } } })) as Promise<Migration[]>,
  });

  const { data: transfers } = useQuery({
    queryKey: ["migration-transfers", org.id, selected],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/migrations/{migrationId}/transfers" as any, {
      params: { path: { orgId: org.id, migrationId: selected! } },
    })) as Promise<TransferFile[]>,
    enabled: !!selected,
  });

  const { data: events } = useQuery({
    queryKey: ["migration-events", org.id, selected],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/migrations/{migrationId}/events" as any, {
      params: { path: { orgId: org.id, migrationId: selected! } },
    })) as Promise<MigrationEvent[]>,
    enabled: !!selected,
  });

  const preflight = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/migrations/{migrationId}/preflight" as any, {
      params: { path: { orgId: org.id, migrationId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migrations", org.id] }),
  });

  const startTransfer = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/migrations/{migrationId}/start" as any, {
      params: { path: { orgId: org.id, migrationId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migrations", org.id] }),
  });

  const cutoverMut = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/migrations/{migrationId}/cutover" as any, {
      params: { path: { orgId: org.id, migrationId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migrations", org.id] }),
  });

  const rollbackMut = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/migrations/{migrationId}/rollback" as any, {
      params: { path: { orgId: org.id, migrationId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migrations", org.id] }),
  });

  const cancelMut = useMutation({
    mutationFn: (id: string) => unwrap(api.POST("/api/v1/organizations/{orgId}/migrations/{migrationId}/cancel" as any, {
      params: { path: { orgId: org.id, migrationId: id } },
    })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migrations", org.id] }),
  });

  const selectedMig = migrations?.find((m: Migration) => m.id === selected);

  if (isLoading) return <Skeleton className="h-64" />;
  if (error) return <ErrorBanner message={String(error)} />;

  return (
    <div className="space-y-6">
      <PageHeader title="Server Migrations" description="Migrate servers from external hosting providers to your Arcten infrastructure." />

      {!migrations?.length ? (
        <EmptyState
          icon={<ArrowRightLeft className="h-5 w-5" />}
          title="No migrations"
          body="Create a migration from the Providers page by selecting a server to migrate."
        />
      ) : (
        <div className="rounded-lg border bg-card">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-muted-foreground">
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Progress</th>
                <th className="px-4 py-3 font-medium">Stage</th>
                <th className="px-4 py-3 font-medium">Created</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {migrations.map((m: Migration) => (
                <tr
                  key={m.id}
                  className={`border-b cursor-pointer hover:bg-muted/50 ${selected === m.id ? "bg-muted/50" : ""}`}
                  onClick={() => setSelected(selected === m.id ? null : m.id)}
                >
                  <td className="px-4 py-3">
                    <Badge tone={statusTone[m.status] ?? "neutral"}>{m.status.replace(/_/g, " ")}</Badge>
                  </td>
                  <td className="px-4 py-3 capitalize">{m.migrationType.replace(/_/g, " ")}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className="h-2 w-24 rounded-full bg-muted">
                        <div className="h-2 rounded-full bg-primary transition-all" style={{ width: `${m.progress}%` }} />
                      </div>
                      <span className="text-xs text-muted-foreground">{m.progress}%</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">{m.currentStage?.replace(/_/g, " ") ?? "-"}</td>
                  <td className="px-4 py-3 text-muted-foreground">{new Date(m.createdAt).toLocaleDateString()}</td>
                  <td className="px-4 py-3">
                    <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                      {m.status === "planning" && (
                        <Button size="sm" onClick={() => preflight.mutate(m.id)} disabled={preflight.isPending}>
                          <CheckCircle className="mr-1 h-3.5 w-3.5" /> Preflight
                        </Button>
                      )}
                      {m.status === "ready" && (
                        <Button size="sm" variant="primary" onClick={() => startTransfer.mutate(m.id)} disabled={startTransfer.isPending}>
                          <Play className="mr-1 h-3.5 w-3.5" /> Start
                        </Button>
                      )}
                      {m.status === "awaiting_cutover" && (
                        <Button size="sm" variant="primary" onClick={() => cutoverMut.mutate(m.id)} disabled={cutoverMut.isPending}>
                          Cutover
                        </Button>
                      )}
                      {m.status === "completed" && m.rollbackAvailableUntil && new Date(m.rollbackAvailableUntil) > new Date() && (
                        <Button size="sm" variant="danger" onClick={() => rollbackMut.mutate(m.id)} disabled={rollbackMut.isPending}>
                          <RotateCcw className="mr-1 h-3.5 w-3.5" /> Rollback
                        </Button>
                      )}
                      {!["completed", "rolled_back", "failed", "cancelled"].includes(m.status) && (
                        <Button size="sm" onClick={() => cancelMut.mutate(m.id)} disabled={cancelMut.isPending}>
                          <XCircle className="mr-1 h-3.5 w-3.5" /> Cancel
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedMig && (
        <div className="space-y-4">
          <h3 className="text-lg font-semibold">Migration Details</h3>

          {selectedMig.failureReason && (
            <ErrorBanner message={selectedMig.failureReason} />
          )}

          {transfers && transfers.length > 0 && (
            <div className="rounded-lg border bg-card">
              <div className="border-b px-4 py-3 font-medium">File Transfers</div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="px-4 py-2 font-medium">Source</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {transfers.map((t: TransferFile) => (
                    <tr key={t.id} className="border-b">
                      <td className="px-4 py-2 font-mono text-xs">{t.sourcePath}</td>
                      <td className="px-4 py-2">
                        <Badge tone={t.status === "completed" ? "ok" : t.status === "failed" ? "danger" : "neutral"}>{t.status}</Badge>
                      </td>
                      <td className="px-4 py-2 text-muted-foreground">{t.fileSize != null ? `${(t.fileSize / 1024).toFixed(1)} KB` : "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {events && events.length > 0 && (
            <div className="rounded-lg border bg-card">
              <div className="border-b px-4 py-3 font-medium">Event Log</div>
              <div className="divide-y max-h-80 overflow-y-auto">
                {events.map((e: MigrationEvent) => (
                  <div key={e.id} className="flex items-start gap-3 px-4 py-2">
                    <span className="text-xs text-muted-foreground whitespace-nowrap">{new Date(e.createdAt).toLocaleTimeString()}</span>
                    <Badge tone={severityTone[e.severity] ?? "neutral"}>{e.severity}</Badge>
                    <span className="text-sm">{e.message}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
