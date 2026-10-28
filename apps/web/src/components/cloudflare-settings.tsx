"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, ExternalLink } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

/** The API token's permissions, as Cloudflare's Create Token page names them (same set ReliStack uses). */
const TOKEN_PERMISSIONS = [
  { scope: "Account", group: "Cloudflare Tunnel", access: "Edit", key: "argotunnel", type: "edit", why: "List and create tunnels, and add or remove the routes Arcten manages." },
  { scope: "Account", group: "Account Settings", access: "Read", key: "account_settings", type: "read", why: "Find your accounts so you can pick from a list." },
  { scope: "Zone", group: "Zone", access: "Read", key: "zone", type: "read", why: "List your domains." },
  { scope: "Zone", group: "DNS", access: "Edit", key: "dns", type: "edit", why: "Create and remove the DNS record for each published domain." },
] as const;

/** Cloudflare's Create Token page with the permissions filled in. You still review and create the token there. */
const TOKEN_TEMPLATE_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
  JSON.stringify(TOKEN_PERMISSIONS.map((p) => ({ key: p.key, type: p.type }))),
)}&accountId=*&zoneId=all&name=${encodeURIComponent("Arcten")}`;

/** The Global API Key gives full control of the account; Arcten only accepts scoped API tokens. */
const looksLikeGlobalKey = (v: string) => /^[0-9a-f]{37}$/i.test(v.trim()) || v.trim().startsWith("cfk_");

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
  const [newName, setNewName] = useState("arcten");
  const [install, setInstall] = useState<{ name: string; command: string } | null>(null);

  useEffect(() => {
    const t = status.data?.tunnel;
    if (t && !accountId) setAccountId(t.accountId);
  }, [status.data?.tunnel]); // eslint-disable-line react-hooks/exhaustive-deps
  const configuredTunnels = status.data?.tunnels ?? [];
  const editing = configuredTunnels.find((t) => t.tunnelId === tunnelId);
  useEffect(() => {
    // Preselect when there is only one choice.
    const accounts = lists.data?.accounts ?? [];
    if (!accountId && accounts.length === 1) setAccountId(accounts[0]!.id);
  }, [lists.data, accountId]);
  const tunnels = lists.data?.accounts.find((a) => a.id === accountId)?.tunnels ?? [];

  const refresh = () => { void qc.invalidateQueries({ queryKey: ["cf-tunnel-settings"] }); void qc.invalidateQueries({ queryKey: ["cf-tunnels"] }); };

  async function saveToken(e: FormEvent) {
    e.preventDefault(); setErr(null); setSaved(null);
    if (looksLikeGlobalKey(token)) { setErr("That looks like your Global API Key, which gives full control of the account. Create a scoped API token instead."); return; }
    setBusy("token");
    try {
      await unwrap(api.PUT("/api/v1/settings/cloudflare", { body: { apiToken: token.trim() } }));
      setToken(""); setSaved("Cloudflare token saved."); refresh();
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function saveTunnel(e: FormEvent) {
    e.preventDefault(); setBusy("tunnel"); setErr(null); setSaved(null);
    try {
      const r = await unwrap(api.PUT("/api/v1/settings/cloudflare/tunnel", { body: { accountId, tunnelId, origin: origin.trim() } }));
      setSaved(editing ? `Updated ${r.tunnelName}.` : `Added ${r.tunnelName}. Choose it per domain, or make it the default.`); setTunnelId(""); refresh();
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function createTunnel() {
    setBusy("create"); setErr(null); setSaved(null); setInstall(null);
    try {
      const r = await unwrap(api.POST("/api/v1/settings/cloudflare/tunnels", { body: { accountId, name: newName.trim() } }));
      await qc.invalidateQueries({ queryKey: ["cf-tunnels"] });
      setTunnelId(r.id);
      setInstall({ name: r.name, command: r.installCommand });
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function removeTunnel(id: string) {
    setBusy(`remove:${id}`); setErr(null); setSaved(null);
    try { await unwrap(api.DELETE("/api/v1/settings/cloudflare/tunnel", { params: { query: { tunnelId: id } } })); refresh(); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function makeDefault(t: { accountId: string; tunnelId: string; origin: string }) {
    setBusy(`default:${t.tunnelId}`); setErr(null); setSaved(null);
    try { await unwrap(api.PUT("/api/v1/settings/cloudflare/tunnel", { body: { accountId: t.accountId, tunnelId: t.tunnelId, origin: t.origin, makeDefault: true } })); refresh(); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }

  const configured = !!status.data?.cloudflareConfigured;
  const current = status.data?.tunnel;

  return (
    <section className="card">
      <div className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
        <Cloud className="mt-0.5 h-4 w-4 text-subtle" />
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="text-[13px] font-semibold">Cloudflare & Tunnel</h2>
          <p className="mt-0.5 text-xs text-muted">Publish service domains through an existing Cloudflare Tunnel without opening ports. Arcten adds a tunnel route and a proxied DNS record for each domain, removes them with the domain, and never changes routes or records it didn&apos;t create.</p>
        </div>
        {configuredTunnels.length > 1 ? <Badge tone="ok">{configuredTunnels.length} tunnels</Badge> : current ? <Badge tone="ok">Tunnel: {current.tunnelName}</Badge> : configured ? <Badge tone="neutral">Token connected</Badge> : <Badge tone="neutral">Not connected</Badge>}
      </div>
      <div className="space-y-4 p-4">
        {err && <ErrorBanner message={err} />}
        {saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">{saved}</div>}

        <form onSubmit={saveToken} className="space-y-3">
          {!configured && (
            <div className="space-y-2 rounded border border-line p-3">
              <p className="text-xs font-medium">1. Create the token on Cloudflare</p>
              <p className="text-2xs text-muted">The button opens Cloudflare&apos;s Create Token page with these permissions filled in. Check <span className="font-medium text-fg">Cloudflare Tunnel › Edit</span> is there (Cloudflare sometimes leaves it out), optionally narrow it to your account and domain, then choose <span className="font-medium text-fg">Continue to summary → Create Token</span> and copy it.</p>
              <ul className="grid gap-1 sm:grid-cols-2">
                {TOKEN_PERMISSIONS.map((p) => (
                  <li key={p.key} className="rounded bg-raised/50 px-2 py-1 text-2xs"><span className="font-medium">{p.scope} › {p.group} › {p.access}</span><span className="block text-muted">{p.why}</span></li>
                ))}
              </ul>
              <a href={TOKEN_TEMPLATE_URL} target="_blank" rel="noreferrer" className="btn btn-primary inline-flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90">
                Create token on Cloudflare <ExternalLink className="h-3.5 w-3.5" />
              </a>
              <p className="pt-1 text-xs font-medium">2. Paste it here</p>
            </div>
          )}
          <Field label={configured ? "Replace API token" : "API token"} htmlFor="cf-token"
            hint="Arcten verifies the token, stores it encrypted and never shows it again.">
            <input id="cf-token" type="password" autoComplete="off" className="input font-mono text-xs" value={token} onChange={(e) => setToken(e.target.value)} placeholder={configured ? "•••••••• (saved)" : ""} />
          </Field>
          <div className="flex items-center justify-between">
            <a href={TOKEN_TEMPLATE_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">{configured ? "Create a new token on Cloudflare" : "Open the token page again"} <ExternalLink className="h-3 w-3" /></a>
            <Button type="submit" variant="primary" loading={busy === "token"} disabled={token.trim().length < 10}>{configured ? "Replace token" : "Connect"}</Button>
          </div>
        </form>

        {configured && configuredTunnels.length === 0 && (
          <div className="rounded border border-warn/40 bg-warn/[.07] px-3 py-2 text-xs">
            <span className="font-medium">No tunnel added yet.</span> The token is connected, but domains can&apos;t use Cloudflare Tunnel until you add one: pick the account and tunnel below, check the origin, then choose <span className="font-medium">Add tunnel</span>. Add each tunnel you want to route apps through.
          </div>
        )}

        {configured && configuredTunnels.length > 0 && (
          <div className="space-y-2 border-t border-line pt-4">
            <div className="text-xs font-medium text-muted">Tunnels Arcten can publish through</div>
            {configuredTunnels.map((t) => (
              <div key={t.tunnelId} className="flex flex-wrap items-center gap-2 rounded border border-line px-3 py-2 text-[13px]">
                <span className="font-medium">{t.tunnelName}</span>
                {t.isDefault && <Badge tone="accent">Default</Badge>}
                <span className="min-w-0 flex-1 truncate font-mono text-2xs text-subtle">{t.origin} · {t.domains} domain{t.domains === 1 ? "" : "s"}</span>
                {!t.isDefault && <Button size="sm" variant="ghost" loading={busy === `default:${t.tunnelId}`} onClick={() => void makeDefault(t)}>Make default</Button>}
                <Button size="sm" variant="ghost" onClick={() => { setAccountId(t.accountId); setTunnelId(t.tunnelId); setOrigin(t.origin); }}>Edit</Button>
                <Button size="sm" variant="ghost" loading={busy === `remove:${t.tunnelId}`} disabled={t.domains > 0} title={t.domains > 0 ? "Remove its domains first" : undefined} onClick={() => void removeTunnel(t.tunnelId)}>Remove</Button>
              </div>
            ))}
            <p className="text-2xs text-muted">Each domain is published through the tunnel chosen when it&apos;s added (the default unless you pick another).</p>
          </div>
        )}

        {configured && (
          <form onSubmit={saveTunnel} className="space-y-3 border-t border-line pt-4">
            <div className="text-xs font-medium text-muted">{editing ? `Edit ${editing.tunnelName}` : configuredTunnels.length ? "Add another tunnel" : "Add a tunnel"}</div>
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
                  <option value="__new__">+ Create a new tunnel…</option>
                  {tunnels.map((t) => <option key={t.id} value={t.id} disabled={!t.remoteConfig}>{t.name} · {t.status}{t.remoteConfig ? "" : " (local config, not supported)"}</option>)}
                </select>
              </Field>
            </div>
            {tunnelId === "__new__" && (
              <div className="flex items-end gap-2 rounded border border-line p-3">
                <div className="flex-1"><Field label="New tunnel name" htmlFor="cf-new"><input id="cf-new" className="input" value={newName} onChange={(e) => setNewName(e.target.value)} /></Field></div>
                <Button type="button" variant="primary" loading={busy === "create"} disabled={!newName.trim()} onClick={() => void createTunnel()}>Create tunnel</Button>
              </div>
            )}
            {install && (
              <div className="space-y-1 rounded border border-accent/30 bg-accent/[.06] p-3">
                <p className="text-xs font-medium">Tunnel “{install.name}” created. Install its connector on the machine that should run it (for example the control-plane host):</p>
                <code className="block select-all break-all rounded bg-raised px-2 py-1.5 font-mono text-2xs">{install.command}</code>
                <p className="text-2xs text-muted">This command contains the connector&apos;s secret and is shown only now. Install cloudflared first if needed. The tunnel shows as healthy once the connector is running, then save it below.</p>
              </div>
            )}
            <Field label="Origin" htmlFor="cf-origin" hint="Where this tunnel's cloudflared hands requests to Arcten. On the control-plane host, use the shared ingress (http://localhost:80). When cloudflared runs on a node, use that node's edge proxy HTTP port (Settings → Integrations → Edge proxy), for example http://localhost:8081. Pointing at anything else returns 404 for every domain on the tunnel.">
              <input id="cf-origin" className="input font-mono text-xs" value={origin} onChange={(e) => setOrigin(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button type="submit" variant="primary" loading={busy === "tunnel"} disabled={!accountId || !tunnelId || tunnelId === "__new__" || !origin.trim()}>{editing ? "Save tunnel" : "Add tunnel"}</Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
