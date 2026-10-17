"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, ExternalLink } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

const TOKEN_HELP = "https://dash.cloudflare.com/profile/api-tokens";

/**
 * Platform settings for Cloudflare: the scoped API token, and the remotely managed tunnel
 * Arcten publishes service domains through (no open ports; Arcten adds and removes the
 * tunnel route and proxied DNS record per domain).
 */
export function CloudflareSettings() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["cf-tunnel-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/cloudflare/tunnel")) });
  const lists = useQuery({
    queryKey: ["cf-tunnels"], queryFn: () => unwrap(api.GET("/api/v1/settings/cloudflare/tunnels")),
    enabled: !!status.data?.cloudflareConfigured, retry: false,
  });
  const [token, setToken] = useState("");
  const [accountId, setAccountId] = useState("");
  const [tunnelId, setTunnelId] = useState("");
  const [origin, setOrigin] = useState("http://localhost:80");
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    const t = status.data?.tunnel;
    if (t) { setAccountId(t.accountId); setTunnelId(t.tunnelId); setOrigin(t.origin); }
  }, [status.data?.tunnel]);
  useEffect(() => {
    // Preselect when there is only one choice.
    const accounts = lists.data?.accounts ?? [];
    if (!accountId && accounts.length === 1) setAccountId(accounts[0]!.id);
  }, [lists.data, accountId]);
  const tunnels = lists.data?.accounts.find((a) => a.id === accountId)?.tunnels ?? [];

  const refresh = () => { void qc.invalidateQueries({ queryKey: ["cf-tunnel-settings"] }); void qc.invalidateQueries({ queryKey: ["cf-tunnels"] }); };

  async function saveToken(e: FormEvent) {
    e.preventDefault(); setBusy("token"); setErr(null); setSaved(null);
    try {
      await unwrap(api.PUT("/api/v1/settings/cloudflare", { body: { apiToken: token.trim() } }));
      setToken(""); setSaved("Cloudflare token saved."); refresh();
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function saveTunnel(e: FormEvent) {
    e.preventDefault(); setBusy("tunnel"); setErr(null); setSaved(null);
    try {
      const r = await unwrap(api.PUT("/api/v1/settings/cloudflare/tunnel", { body: { accountId, tunnelId, origin: origin.trim() } }));
      setSaved(`Domains can now be published through ${r.tunnelName}.`); refresh();
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function removeTunnel() {
    setBusy("remove"); setErr(null); setSaved(null);
    try { await unwrap(api.DELETE("/api/v1/settings/cloudflare/tunnel", {})); setTunnelId(""); refresh(); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }

  const configured = !!status.data?.cloudflareConfigured;
  const current = status.data?.tunnel;

  return (
    <section className="card">
      <div className="flex items-start gap-3 border-b border-line px-4 py-3">
        <Cloud className="mt-0.5 h-4 w-4 text-subtle" />
        <div className="flex-1">
          <h2 className="text-[13px] font-semibold">Cloudflare & Tunnel</h2>
          <p className="mt-0.5 text-xs text-muted">Publish service domains through an existing Cloudflare Tunnel without opening ports. Arcten adds a tunnel route and a proxied DNS record for each domain, removes them with the domain, and never changes routes or records it didn&apos;t create.</p>
        </div>
        {current ? <Badge tone="ok">Tunnel: {current.tunnelName}</Badge> : configured ? <Badge tone="neutral">Token connected</Badge> : <Badge tone="neutral">Not connected</Badge>}
      </div>
      <div className="space-y-4 p-4">
        {err && <ErrorBanner message={err} />}
        {saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">{saved}</div>}

        <form onSubmit={saveToken} className="space-y-2">
          <Field label={configured ? "Replace API token" : "API token"} htmlFor="cf-token"
            hint="Create a token with Account › Cloudflare Tunnel › Edit, Account › Account Settings › Read, Zone › Zone › Read and Zone › DNS › Edit. Arcten stores it encrypted.">
            <input id="cf-token" type="password" autoComplete="off" className="input font-mono text-xs" value={token} onChange={(e) => setToken(e.target.value)} placeholder={configured ? "•••••••• (saved)" : ""} />
          </Field>
          <div className="flex items-center justify-between">
            <a href={TOKEN_HELP} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">Open Cloudflare&apos;s token page <ExternalLink className="h-3 w-3" /></a>
            <Button type="submit" variant="primary" loading={busy === "token"} disabled={token.trim().length < 10}>{configured ? "Replace token" : "Connect"}</Button>
          </div>
        </form>

        {configured && (
          <form onSubmit={saveTunnel} className="space-y-3 border-t border-line pt-4">
            {lists.isError && <ErrorBanner message={`Couldn't list tunnels: ${errorMessage(lists.error)}. Check the token has Cloudflare Tunnel › Edit and Account Settings › Read.`} />}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Account" htmlFor="cf-account">
                <select id="cf-account" className="input" value={accountId} onChange={(e) => { setAccountId(e.target.value); setTunnelId(""); }} disabled={!lists.data}>
                  <option value="">{lists.isLoading ? "Loading…" : "Choose…"}</option>
                  {lists.data?.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </Field>
              <Field label="Tunnel" htmlFor="cf-tunnel" hint="Must be remotely managed (created in the dashboard and installed with a token).">
                <select id="cf-tunnel" className="input" value={tunnelId} onChange={(e) => setTunnelId(e.target.value)} disabled={!accountId}>
                  <option value="">Choose…</option>
                  {tunnels.map((t) => <option key={t.id} value={t.id} disabled={!t.remoteConfig}>{t.name} · {t.status}{t.remoteConfig ? "" : " (local config, not supported)"}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Origin" htmlFor="cf-origin" hint="Where cloudflared reaches Arcten's shared ingress. Use http://localhost:80 when cloudflared runs on the control-plane host, otherwise that host's LAN address.">
              <input id="cf-origin" className="input font-mono text-xs" value={origin} onChange={(e) => setOrigin(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-2">
              {current && <Button type="button" variant="secondary" loading={busy === "remove"} onClick={() => void removeTunnel()}>Stop using tunnel</Button>}
              <Button type="submit" variant="primary" loading={busy === "tunnel"} disabled={!accountId || !tunnelId || !origin.trim()}>Save tunnel</Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
