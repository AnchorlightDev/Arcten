"use client";

import { useQuery } from "@tanstack/react-query";
import { Archive, Database, FolderClock, Gamepad2, HardDrive } from "lucide-react";
import Link from "next/link";
import { Badge, EmptyState, ErrorBanner, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { fmtBytes } from "@/components/charts";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function BackupsPage() {
  const { org, can, user } = useOrg();
  const enabled = can("project.read");
  const inventory = useQuery({
    queryKey: ["backup-inventory", org.id],
    enabled,
    refetchInterval: 30_000,
    queryFn: async () => {
      const [databases, minecraft, scheduledJobs, serviceVolumes] = await Promise.all([
        unwrap(api.GET("/api/v1/organizations/{orgId}/database-backups", { params: { path: { orgId: org.id } } })),
        unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft-backups", { params: { path: { orgId: org.id } } })),
        unwrap(api.GET("/api/v1/organizations/{orgId}/scheduled-job-backups", { params: { path: { orgId: org.id } } })),
        unwrap(api.GET("/api/v1/organizations/{orgId}/service-volume-backups", { params: { path: { orgId: org.id } } })),
      ]);
      return { databases: databases.items, minecraft: minecraft.items, scheduledJobs: scheduledJobs.items, serviceVolumes: serviceVolumes.items };
    },
  });

  const databases = inventory.data?.databases ?? [];
  const minecraft = inventory.data?.minecraft ?? [];
  const scheduledJobs = inventory.data?.scheduledJobs ?? [];
  const serviceVolumes = inventory.data?.serviceVolumes ?? [];
  const total = databases.length + minecraft.length + scheduledJobs.length + serviceVolumes.length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Backups"
        description="Off-node recovery points for databases, Minecraft servers, scheduled workloads, and persistent services in this organisation."
        actions={user.platformRole !== "none" ? <Link href="/settings/backups" className="text-xs font-medium text-accent-text hover:underline">Backup storage settings →</Link> : undefined}
      />

      {!enabled ? <ErrorBanner message="You need project read access to view this organisation's backups." />
        : inventory.isError ? <ErrorBanner message={(inventory.error as Error).message} />
          : !inventory.data ? <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-64" /><Skeleton className="h-64" /></div>
            : total === 0 ? (
              <EmptyState icon={<Archive className="h-5 w-5" />} title="No off-node backups yet"
                body={<>Configure S3-compatible backup storage, then enable schedules or take a backup from a database, Minecraft server, or workload. Completed off-node backups will appear here.</>}
                action={user.platformRole !== "none" ? <Link href="/settings/backups" className="text-sm font-medium text-accent-text hover:underline">Configure backup storage</Link> : undefined} />
            ) : (
              <div className="grid items-start gap-4 lg:grid-cols-2">
                <section className="card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <div className="flex items-center gap-2"><Database className="h-4 w-4 text-subtle" /><h2 className="text-[13px] font-semibold">Database backups</h2></div>
                    <Badge tone="ok">{databases.length} off-node</Badge>
                  </div>
                  {databases.length === 0 ? <p className="px-4 py-8 text-center text-xs text-muted">No database backups in off-node storage.</p> : (
                    <ul className="divide-y divide-line">
                      {databases.map((backup) => (
                        <li key={backup.backupId} className="flex items-center gap-3 px-4 py-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium">{backup.databaseName}</p>
                            <p className="mt-0.5 truncate text-2xs text-muted">{backup.engine} {backup.version} · {backup.nodeName ?? "source node unavailable"} · {timeAgo(backup.createdAt)}{backup.protectedAt ? " · protected" : ""}</p>
                          </div>
                          <span className="shrink-0 text-2xs text-subtle">{backup.sizeBytes == null ? "—" : fmtBytes(backup.sizeBytes)}</span>
                          <Link href={`/databases/${backup.databaseId}`} className="shrink-0 text-xs font-medium text-accent-text hover:underline">Open</Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <div className="flex items-center gap-2"><HardDrive className="h-4 w-4 text-subtle" /><h2 className="text-[13px] font-semibold">Persistent service-volume backups</h2></div>
                    <Badge tone="ok">{serviceVolumes.length} off-node</Badge>
                  </div>
                  {serviceVolumes.length === 0 ? <p className="px-4 py-8 text-center text-xs text-muted">No persistent service-volume backups in off-node storage.</p> : (
                    <ul className="divide-y divide-line">
                      {serviceVolumes.map((backup) => (
                        <li key={backup.backupId} className="flex items-center gap-3 px-4 py-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium">{backup.serviceName}</p>
                            <p className="mt-0.5 truncate text-2xs text-muted">{backup.source} · {backup.nodeName ?? "source node unavailable"} · {timeAgo(backup.createdAt)}{backup.protectedAt ? " · protected" : ""}</p>
                          </div>
                          <span className="shrink-0 text-2xs text-subtle">{backup.sizeBytes == null ? "—" : fmtBytes(backup.sizeBytes)}</span>
                          <Link href={`/services/${backup.serviceId}/settings`} className="shrink-0 text-xs font-medium text-accent-text hover:underline">Open</Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <div className="flex items-center gap-2"><Gamepad2 className="h-4 w-4 text-subtle" /><h2 className="text-[13px] font-semibold">Minecraft backups</h2></div>
                    <Badge tone="ok">{minecraft.length} off-node</Badge>
                  </div>
                  {minecraft.length === 0 ? <p className="px-4 py-8 text-center text-xs text-muted">No Minecraft backups in off-node storage.</p> : (
                    <ul className="divide-y divide-line">
                      {minecraft.map((backup) => (
                        <li key={backup.backupId} className="flex items-center gap-3 px-4 py-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium">{backup.serverName}</p>
                            <p className="mt-0.5 truncate text-2xs text-muted">{backup.edition} · {backup.software} {backup.version} · {backup.sourceDeleted ? "source removed" : backup.nodeName ?? "source node unavailable"} · {timeAgo(backup.createdAt)}{backup.protectedAt ? " · protected" : ""}</p>
                          </div>
                          <span className="shrink-0 text-2xs text-subtle">{backup.sizeBytes == null ? "—" : fmtBytes(backup.sizeBytes)}</span>
                          {backup.sourceDeleted ? <Badge tone="neutral">Recover via another server</Badge> : <Link href={`/minecraft/${backup.serverId}/backups`} className="shrink-0 text-xs font-medium text-accent-text hover:underline">Open</Link>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <div className="flex items-center gap-2"><FolderClock className="h-4 w-4 text-subtle" /><h2 className="text-[13px] font-semibold">Scheduled workload backups</h2></div>
                    <Badge tone="ok">{scheduledJobs.length} off-node</Badge>
                  </div>
                  {scheduledJobs.length === 0 ? <p className="px-4 py-8 text-center text-xs text-muted">No scheduled workload backups in off-node storage.</p> : (
                    <ul className="divide-y divide-line">
                      {scheduledJobs.map((backup) => (
                        <li key={backup.backupId} className="flex items-center gap-3 px-4 py-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium">{backup.serviceName} · {backup.scheduleName}</p>
                            <p className="mt-0.5 truncate text-2xs text-muted">{backup.nodeName ?? "source node unavailable"} · {timeAgo(backup.createdAt)}{backup.protectedAt ? " · protected" : ""}</p>
                          </div>
                          <span className="shrink-0 text-2xs text-subtle">{backup.sizeBytes == null ? "—" : fmtBytes(backup.sizeBytes)}</span>
                          <Link href={`/services/${backup.serviceId}/scheduled-jobs`} className="shrink-0 text-xs font-medium text-accent-text hover:underline">Open</Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            )}

      <p className="text-2xs text-subtle">This list shows completed backups with an off-node copy. Local-only archives remain available on each workload&apos;s backup page and cannot recover a lost node.</p>
    </div>
  );
}
