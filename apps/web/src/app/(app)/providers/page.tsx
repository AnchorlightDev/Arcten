"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft, Cloud, Download, Key, Link2, Play, Plus, RefreshCw, Server, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, PageHeader, Skeleton } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type Connection = {
  id: string;
  providerType: string;
  label: string;
  status: string;
  accountId: string | null;
  accountName: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  createdAt: string;
};

type ExternalServer = {
  id: string;
  connectionId: string;
  externalId: string;
  name: string;
  edition: string;
  software: string | null;
  version: string | null;
  status: string;
  address: string | null;
  port: number | null;
  allocatedMemoryMb: number | null;
  arctenServerId: string | null;
};

const STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  connected: "ok",
  degraded: "warn",
  authentication_required: "danger",
  disconnected: "danger",
  pending: "neutral",
  disabled: "neutral",
};

const SERVER_STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  online: "ok",
  starting: "warn",
  stopping: "warn",
  restarting: "warn",
  offline: "neutral",
  crashed: "danger",
  unknown: "neutral",
};

export default function ProvidersPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [selectedConn, setSelectedConn] = useState<string | null>(null);

  const connections = useQuery({
    queryKey: ["provider-connections", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/connections" as any, { params: { path: { orgId: org.id } } })),
  });

  const servers = useQuery({
    queryKey: ["provider-servers", org.id, selectedConn],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers" as any, {
      params: { path: { orgId: org.id }, query: selectedConn ? { connectionId: selectedConn } : {} },
    })),
    enabled: !!selectedConn,
  });

  const validate = useMutation({
    mutationFn: (connectionId: string) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/validate" as any, {
        params: { path: { orgId: org.id, connectionId } },
      })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["provider-connections", org.id] }),
  });

  const discover = useMutation({
    mutationFn: (connectionId: string) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/discover" as any, {
        params: { path: { orgId: org.id, connectionId } },
      })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
      qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
    },
  });

  const projects = useQuery({
    queryKey: ["projects", org.id, "all"],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects", { params: { path: { orgId: org.id }, query: { limit: 100, offset: 0, sort: "name" } } })),
  });

  const importServer = useMutation({
    mutationFn: ({ bindingId, projectId }: { bindingId: string; projectId: string }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/import" as any, {
        params: { path: { orgId: org.id, bindingId } },
        body: { projectId },
      })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
    },
  });

  const powerAction = useMutation({
    mutationFn: ({ bindingId, action }: { bindingId: string; action: "start" | "stop" | "restart" }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/power" as any, {
        params: { path: { orgId: org.id, bindingId } },
        body: { action },
      })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
    },
  });

  const router = useRouter();

  const createMigration = useMutation({
    mutationFn: ({ bindingId, projectId }: { bindingId: string; projectId: string }) =>
      unwrap(api.POST("/api/v1/organizations/{orgId}/migrations" as any, {
        params: { path: { orgId: org.id } },
        body: { projectId, sourceBindingId: bindingId, migrationType: "backup_based" },
      })),
    onSuccess: () => router.push("/migrations"),
  });

  const removeConn = useMutation({
    mutationFn: (connectionId: string) =>
      unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/connections/{connectionId}" as any, {
        params: { path: { orgId: org.id, connectionId } },
      })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
      setSelectedConn(null);
    },
  });

  const [deviceAuth, setDeviceAuth] = useState<{
    connectionId: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string | null;
    interval: number;
  } | null>(null);
  const [deviceLoading, setDeviceLoading] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  const startDeviceAuth = async (connectionId: string) => {
    setDeviceLoading(connectionId);
    setDeviceError(null);
    setDeviceAuth(null);
    try {
      const res = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/auth/device/start" as any, {
        params: { path: { orgId: org.id, connectionId } },
      })) as { verificationUri: string; verificationUriComplete: string | null; userCode: string; expiresIn: number; interval: number };

      setDeviceAuth({
        connectionId,
        userCode: res.userCode,
        verificationUri: res.verificationUri,
        verificationUriComplete: res.verificationUriComplete,
        interval: res.interval,
      });

      // Start polling for approval
      const pollInterval = setInterval(async () => {
        try {
          const poll = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/auth/device/poll" as any, {
            params: { path: { orgId: org.id, connectionId } },
          })) as { status: string; error: string | null };

          if (poll.status === "connected") {
            clearInterval(pollInterval);
            setDeviceAuth(null);
            setDeviceLoading(null);
            qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
          } else if (poll.status === "expired" || poll.status === "error") {
            clearInterval(pollInterval);
            setDeviceAuth(null);
            setDeviceLoading(null);
            setDeviceError(poll.error || "Authentication failed.");
          }
        } catch {
          clearInterval(pollInterval);
          setDeviceAuth(null);
          setDeviceLoading(null);
          setDeviceError("Polling failed.");
        }
      }, (res.interval || 5) * 1000);

      // Auto-expire after expiresIn seconds
      setTimeout(() => {
        clearInterval(pollInterval);
        setDeviceAuth((prev) => {
          if (prev?.connectionId === connectionId) {
            setDeviceLoading(null);
            setDeviceError("Device code expired. Please try again.");
            return null;
          }
          return prev;
        });
      }, res.expiresIn * 1000);
    } catch (err) {
      setDeviceLoading(null);
      setDeviceError(errorMessage(err));
    }
  };

  const actions = can("providers.manage") && (
    <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setShowAdd(true)}>
      Connect provider
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Hosting Providers"
        description="Connect external hosting providers to manage, monitor and migrate servers from a unified dashboard."
        actions={actions}
      />

      {connections.isError && <div className="mb-3"><ErrorBanner message={errorMessage(connections.error)} onRetry={() => connections.refetch()} /></div>}

      {/* Connections list */}
      <div className="card mb-4">
        <div className="border-b border-line px-4 py-3 text-sm font-medium">Connections</div>
        {!connections.data ? (
          <div className="space-y-px">{[0, 1].map((i) => <div key={i} className="px-4 py-4"><Skeleton className="h-5" /></div>)}</div>
        ) : connections.data.length === 0 ? (
          <EmptyState
            icon={<Cloud className="h-5 w-5" />}
            title="No providers connected"
            body="Connect a hosting provider like Shockbyte to discover and manage your external servers alongside native Arcten workloads."
            action={actions}
          />
        ) : (
          <div className="divide-y divide-line">
            {connections.data.map((c: Connection) => (
              <div
                key={c.id}
                className={`px-4 py-3 cursor-pointer hover:bg-raised/40 ${selectedConn === c.id ? "bg-raised/60" : ""}`}
                onClick={() => setSelectedConn(selectedConn === c.id ? null : c.id)}
              >
                <div className="flex items-center gap-2">
                  <Link2 className="h-4 w-4 shrink-0 text-subtle" />
                  <span className="font-medium truncate">{c.label}</span>
                  <Badge tone={STATUS_TONE[c.status] ?? "neutral"}>{c.status.replace(/_/g, " ")}</Badge>
                </div>
                <div className="mt-0.5 text-xs text-subtle">
                  {c.providerType}{c.accountName ? ` : ${c.accountName}` : ""}
                  {c.lastSyncAt ? ` : synced ${new Date(c.lastSyncAt).toLocaleDateString()}` : ""}
                </div>
                {can("providers.manage") && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {(c.status === "authentication_required" || c.status === "pending") && (
                      <Button size="sm" variant="primary" icon={<Key className="h-3.5 w-3.5" />}
                        loading={deviceLoading === c.id}
                        onClick={(e: React.MouseEvent) => { e.stopPropagation(); startDeviceAuth(c.id); }}>
                        Sign in
                      </Button>
                    )}
                    <Button size="sm" onClick={(e: React.MouseEvent) => { e.stopPropagation(); validate.mutate(c.id); }}
                      loading={validate.isPending && validate.variables === c.id}>
                      Validate
                    </Button>
                    <Button size="sm" onClick={(e: React.MouseEvent) => { e.stopPropagation(); discover.mutate(c.id); }}
                      loading={discover.isPending && discover.variables === c.id}
                      disabled={c.status !== "connected"} icon={<RefreshCw className="h-3.5 w-3.5" />}>
                      Discover
                    </Button>
                    <Button size="sm" variant="danger" onClick={(e: React.MouseEvent) => {
                      e.stopPropagation();
                      if (confirm("Remove this provider connection? Discovered servers will remain but cannot be managed.")) removeConn.mutate(c.id);
                    }} icon={<Trash2 className="h-3.5 w-3.5" />} />
                  </div>
                )}
                {deviceAuth && deviceAuth.connectionId === c.id && (
                  <div className="mt-3 rounded-lg border border-line bg-raised/60 p-4" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
                    <p className="text-sm font-medium mb-2">Sign in to your Shockbyte account</p>
                    <p className="text-xs text-subtle mb-3">
                      Open the link below and enter this code to connect your account:
                    </p>
                    <div className="flex items-center gap-3 mb-3">
                      <code className="rounded bg-surface px-3 py-2 text-lg font-mono font-bold tracking-widest">{deviceAuth.userCode}</code>
                      <Button size="sm" onClick={() => {
                        navigator.clipboard.writeText(deviceAuth.userCode);
                      }}>Copy code</Button>
                    </div>
                    <a
                      href={deviceAuth.verificationUriComplete || deviceAuth.verificationUri}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-sm text-accent hover:underline"
                    >
                      {deviceAuth.verificationUri} &rarr;
                    </a>
                    <p className="text-xs text-subtle mt-2">Waiting for approval...</p>
                  </div>
                )}
                {deviceError && deviceLoading === null && (
                  <div className="mt-2"><ErrorBanner message={deviceError} /></div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Discovered servers */}
      {selectedConn && (
        <div className="card">
          <div className="border-b border-line px-4 py-3 text-sm font-medium">Discovered servers</div>
          {servers.isLoading ? (
            <div className="space-y-px">{[0, 1, 2].map((i) => <div key={i} className="px-4 py-4"><Skeleton className="h-5" /></div>)}</div>
          ) : servers.isError ? (
            <div className="p-4"><ErrorBanner message={errorMessage(servers.error)} onRetry={() => servers.refetch()} /></div>
          ) : !servers.data || servers.data.length === 0 ? (
            <EmptyState
              icon={<Server className="h-5 w-5" />}
              title="No servers discovered"
              body="Run discovery on the connection above to find servers from this provider."
            />
          ) : (
            <table className="w-full min-w-[640px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Server</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Edition</th>
                  <th className="px-4 py-2.5 font-medium">Software</th>
                  <th className="px-4 py-2.5 font-medium">Address</th>
                  <th className="px-4 py-2.5 text-right font-medium">Memory</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {servers.data.map((s: ExternalServer) => (
                  <tr key={s.id} className="hover:bg-raised/40">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{s.name}</span>
                        {s.arctenServerId && <Badge tone="ok">Imported</Badge>}
                      </div>
                      <div className="text-2xs text-subtle font-mono">{s.externalId}</div>
                    </td>
                    <td className="px-4 py-3"><Badge tone={SERVER_STATUS_TONE[s.status] ?? "neutral"}>{s.status}</Badge></td>
                    <td className="px-4 py-3 text-xs">{s.edition}</td>
                    <td className="px-4 py-3 text-xs">{s.software ?? "-"} {s.version ?? ""}</td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">{s.address ? `${s.address}:${s.port}` : "-"}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs text-muted">{s.allocatedMemoryMb ? `${s.allocatedMemoryMb} MB` : "-"}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        {can("providers.manage") && (
                          <>
                            {s.status === "offline" && (
                              <Button size="sm" icon={<Play className="h-3.5 w-3.5" />}
                                onClick={() => powerAction.mutate({ bindingId: s.id, action: "start" })}
                                loading={powerAction.isPending && (powerAction.variables as any)?.bindingId === s.id}>
                                Start
                              </Button>
                            )}
                            {s.status === "online" && (
                              <Button size="sm" icon={<Square className="h-3.5 w-3.5" />}
                                onClick={() => powerAction.mutate({ bindingId: s.id, action: "stop" })}
                                loading={powerAction.isPending && (powerAction.variables as any)?.bindingId === s.id}>
                                Stop
                              </Button>
                            )}
                            <Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />}
                              onClick={() => powerAction.mutate({ bindingId: s.id, action: "restart" })}
                              loading={powerAction.isPending && (powerAction.variables as any)?.bindingId === s.id}>
                              Restart
                            </Button>
                            {!s.arctenServerId && projects.data?.items?.length && (
                              <Button size="sm" variant="primary" icon={<Download className="h-3.5 w-3.5" />}
                                onClick={() => {
                                  const p = projects.data.items[0];
                                  if (p) importServer.mutate({ bindingId: s.id, projectId: p.id });
                                }}
                                loading={importServer.isPending && (importServer.variables as any)?.bindingId === s.id}>
                                Import
                              </Button>
                            )}
                            {s.arctenServerId && projects.data?.items?.length && can("migrations.manage") && (
                              <Button size="sm" icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                                onClick={() => {
                                  const p = projects.data.items[0];
                                  if (p) createMigration.mutate({ bindingId: s.id, projectId: p.id });
                                }}
                                loading={createMigration.isPending && (createMigration.variables as any)?.bindingId === s.id}>
                                Migrate
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {showAdd && <AddConnectionModal orgId={org.id} open={showAdd} onOpenChange={(o) => { if (!o) { setShowAdd(false); qc.invalidateQueries({ queryKey: ["provider-connections", org.id] }); } }} />}
    </>
  );
}

function AddConnectionModal({ orgId, open, onOpenChange }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!label.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections" as any, {
        params: { path: { orgId } },
        body: { providerType: "shockbyte", label: label.trim() },
      }));
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal title="Connect hosting provider" open={open} onOpenChange={onOpenChange}>
      <form onSubmit={handleSubmit} className="space-y-4">
        <p className="text-sm text-subtle">
          Connect a Shockbyte account to discover and manage your external servers. After creating the connection, set your panel API key to authenticate.
        </p>
        <Field label="Connection label" hint="A name to identify this connection, e.g. 'Production Shockbyte'" htmlFor="conn-label">
          <input id="conn-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My Shockbyte account" required />
        </Field>
        {error && <ErrorBanner message={error} />}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={loading} disabled={!label.trim()}>Connect</Button>
        </div>
      </form>
    </Modal>
  );
}
