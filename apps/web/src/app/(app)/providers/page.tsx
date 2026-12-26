"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Key, Link2, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { externalAddress, externalDetail, externalHref, externalPlayers, ExternalNextRestart, ExternalPowerButtons, ExternalServerCard, ExternalServerNotes, ExternalStatusBadge, ExternalUpdateBadge, useExternalPower, useExternalServers, type ExternalServer } from "@/components/external-servers";
import { SoftwareLogo } from "@/components/software-logo";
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

type SignInPrompt = { verificationUri: string; userCode: string; expiresIn: number; interval: number };

const STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "neutral"> = {
  connected: "ok",
  degraded: "warn",
  authentication_required: "danger",
  disconnected: "danger",
  pending: "neutral",
  disabled: "neutral",
};

export default function ProvidersPage() {
  const { org, can } = useOrg();
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [selectedConn, setSelectedConn] = useState<string | null>(null);

  const connections = useQuery({
    queryKey: ["provider-connections", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/connections" as any, { params: { path: { orgId: org.id } } })),
    refetchInterval: 30_000,
  });

  const servers = useExternalServers(selectedConn, !!selectedConn);
  const power = useExternalPower();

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
    // After a failure too: it may have found that the sign-in expired.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
      qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
    },
  });

  const removeConn = useMutation({
    mutationFn: (connectionId: string) =>
      unwrap(api.DELETE("/api/v1/organizations/{orgId}/providers/connections/{connectionId}" as any, {
        params: { path: { orgId: org.id, connectionId } },
      })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["provider-servers", org.id] });
      qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
      setSelectedConn(null);
    },
  });

  const [signIn, setSignIn] = useState<{ connectionId: string; prompt: SignInPrompt | null } | null>(null);
  const [signInError, setSignInError] = useState<{ connectionId: string; message: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // Only the latest sign-in keeps polling: starting another, or leaving the page, ends the previous one.
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, []);

  const startSignIn = async (connectionId: string) => {
    const mine = ++attempt.current;
    const path = { orgId: org.id, connectionId };
    setSignInError(null);
    setCopied(false);
    setSignIn({ connectionId, prompt: null });
    const fail = (message: string) => { setSignIn(null); setSignInError({ connectionId, message }); };
    try {
      const prompt = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/auth/device/start" as any, { params: { path } })) as SignInPrompt;
      if (mine !== attempt.current) return;
      setSignIn({ connectionId, prompt });
      const giveUpAt = Date.now() + (prompt.expiresIn + 15) * 1000;
      let failures = 0;
      while (Date.now() < giveUpAt) {
        await new Promise((r) => setTimeout(r, prompt.interval * 1000));
        if (mine !== attempt.current) return;
        let poll: { status: string; error: string | null };
        try {
          poll = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/connections/{connectionId}/auth/device/poll" as any, { params: { path } })) as typeof poll;
          failures = 0;
        } catch (err) {
          if (++failures < 5) continue; // ride out a brief connection problem
          throw err;
        }
        if (mine !== attempt.current) return;
        if (poll.status === "pending") continue;
        if (poll.status !== "connected") return fail(poll.error || "The sign-in failed.");
        setSignIn(null);
        await qc.invalidateQueries({ queryKey: ["provider-connections", org.id] });
        setSelectedConn(connectionId);
        discover.mutate(connectionId);
        return;
      }
      fail("The sign-in code expired. Please start again.");
    } catch (err) {
      if (mine === attempt.current) fail(errorMessage(err));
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
        description="Connect accounts at other hosting companies. Their game servers appear under Minecraft, with their console, files, updates and restarts."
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
                        loading={signIn?.connectionId === c.id && !signIn.prompt}
                        onClick={(e: React.MouseEvent) => { e.stopPropagation(); void startSignIn(c.id); }}>
                        {signIn?.connectionId === c.id && signIn.prompt ? "Get a new code" : "Sign in"}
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
                      if (confirm("Remove this provider connection? Arcten signs out of the account and forgets its discovered servers. Nothing at the provider is changed or cancelled.")) removeConn.mutate(c.id);
                    }} icon={<Trash2 className="h-3.5 w-3.5" />} />
                  </div>
                )}
                {signIn?.connectionId === c.id && signIn.prompt && (
                  <div className="mt-3 rounded-lg border border-line bg-raised/60 p-4" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
                    <p className="text-sm font-medium mb-2">Sign in to your Shockbyte account</p>
                    <p className="text-xs text-subtle mb-3">
                      Open Shockbyte&apos;s sign-in page and enter this code. Your password stays with Shockbyte; Arcten never sees it.
                    </p>
                    <div className="flex flex-wrap items-center gap-3 mb-3">
                      <code className="rounded bg-surface px-3 py-2 text-lg font-mono font-bold tracking-widest">{signIn.prompt.userCode}</code>
                      <Button size="sm" onClick={() => {
                        void navigator.clipboard.writeText(signIn.prompt!.userCode).then(() => setCopied(true));
                      }}>{copied ? "Copied" : "Copy code"}</Button>
                    </div>
                    <a href={signIn.prompt.verificationUri} target="_blank" rel="noopener noreferrer" className="break-all text-sm text-accent-text hover:underline">
                      {signIn.prompt.verificationUri} &rarr;
                    </a>
                    <p className="text-xs text-subtle mt-2">Waiting for you to approve it. The code works for {Math.round(signIn.prompt.expiresIn / 60)} minutes.</p>
                  </div>
                )}
                {signInError?.connectionId === c.id && (
                  <div className="mt-2"><ErrorBanner message={signInError.message} /></div>
                )}
                {c.lastSyncError && signIn?.connectionId !== c.id && signInError?.connectionId !== c.id && (
                  <p className="mt-2 text-xs text-warn">{c.lastSyncError}</p>
                )}
                {[validate, discover, removeConn].map((m, i) => m.isError && m.variables === c.id && (
                  <div key={i} className="mt-2"><ErrorBanner message={errorMessage(m.error)} /></div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Discovered servers */}
      {selectedConn && (
        <div className="card">
          <div className="flex items-center justify-between border-b border-line px-4 py-3 text-sm font-medium">
            Discovered servers
            <Link href="/minecraft" className="text-xs font-normal text-accent-text hover:underline">Open in Minecraft</Link>
          </div>
          <ExternalServerNotes servers={servers.data} power={power} />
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
            <>
            <ul className="divide-y divide-line border-t border-line md:hidden">
              {servers.data.map((s) => <ExternalServerCard key={s.id} server={s} power={power} canPower={can("providers.manage")} />)}
            </ul>
            <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[640px] text-[13px]">
              <thead className="border-b border-line bg-bg/40 text-left text-xs text-subtle">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Server</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Players</th>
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
                        <SoftwareLogo software={s.software} className="h-5 w-5" />
                        <Link href={externalHref(s)} className="font-medium hover:text-accent-text">{s.name}</Link>
                        {s.arctenServerId && <Badge tone="ok">Imported</Badge>}
                      </div>
                      <div className="whitespace-nowrap text-2xs text-subtle">{externalDetail(s)}</div>
                      {s.nextRestart && <div className="mt-0.5 whitespace-nowrap text-2xs text-muted"><ExternalNextRestart server={s} /></div>}
                    </td>
                    <td className="px-4 py-3"><ExternalStatusBadge status={s.status} /></td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs">{externalPlayers(s) ?? <span className="text-subtle">-</span>}</td>
                    <td className="px-4 py-3 text-xs">{s.software ?? "-"} {s.version ?? ""}<ExternalUpdateBadge server={s} /></td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">{externalAddress(s) ?? "-"}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs text-muted">{s.allocatedMemoryMb ? `${s.allocatedMemoryMb} MB` : "-"}</td>
                    <td className="px-4 py-3 text-right">
                      {can("providers.manage") && <ExternalPowerButtons server={s} power={power} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            </>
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
          Connect a Shockbyte account to discover and manage your external servers. After creating the connection, choose Sign in to get a link and code.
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
