"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Plus, Send, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function NotificationSettings() {
  const { user, orgs } = useOrg();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [channelType, setChannelType] = useState<"webhook" | "discord" | "email">("webhook");
  const [url, setUrl] = useState("");
  const [organizationId, setOrganizationId] = useState("");
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const channels = useQuery({
    queryKey: ["alert-webhooks"],
    queryFn: () => unwrap(api.GET("/api/v1/settings/notifications/webhooks")),
    enabled: user.platformRole !== "none",
  });

  if (user.platformRole === "none") return <ErrorBanner message="Platform administrators can configure outbound alert channels." />;

  async function create(ev: FormEvent) {
    ev.preventDefault(); setBusy(true); setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/settings/notifications/webhooks", { body: { name: name.trim(), channelType, url: url.trim(), organizationId: organizationId || null } }));
      setNewSecret(result.signingSecret);
      setName(""); setUrl("");
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function setEnabled(id: string, enabled: boolean) {
    setError(null);
    try {
      await unwrap(api.PATCH("/api/v1/settings/notifications/webhooks/{webhookId}", { params: { path: { webhookId: id } }, body: { enabled } }));
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); }
  }

  async function setOrganization(id: string, organization: string) {
    setError(null);
    try {
      await unwrap(api.PATCH("/api/v1/settings/notifications/webhooks/{webhookId}", { params: { path: { webhookId: id } }, body: { organizationId: organization || null } }));
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); }
  }

  async function sendTest(id: string) {
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/settings/notifications/webhooks/{webhookId}/test", { params: { path: { webhookId: id } } }));
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); }
  }

  async function retryFailed(id: string) {
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/settings/notifications/webhooks/{webhookId}/retry", { params: { path: { webhookId: id } } }));
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/settings/notifications/webhooks/{webhookId}", { params: { path: { webhookId: id } } }));
      await qc.invalidateQueries({ queryKey: ["alert-webhooks"] });
    } catch (err) { setError(errorMessage(err)); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <section className="card">
        <div className="flex items-start gap-3 border-b border-line px-4 py-3">
          <Bell className="mt-0.5 h-4 w-4 text-subtle" />
          <div><h2 className="text-[13px] font-semibold">Alert notifications</h2><p className="mt-0.5 text-xs text-muted">Send firing and recovery events by email, Discord, or signed webhook.</p></div>
        </div>
        <div className="space-y-3 p-4">
          {error && <ErrorBanner message={error} />}
          {newSecret && <div className="rounded border border-warn/30 bg-warn/[.07] p-3 text-xs"><div className="font-medium">Copy the signing secret now</div><p className="mt-1 text-muted">It is shown once. Verify each event&apos;s <code className="font-mono">X-Arcten-Signature</code> as HMAC-SHA256 of the exact request body.</p><code className="mt-2 block break-all select-all font-mono">{newSecret}</code><button type="button" className="mt-2 text-accent-text hover:underline" onClick={() => setNewSecret(null)}>Dismiss</button></div>}
          {channels.isError && <ErrorBanner message={errorMessage(channels.error)} />}
          {channels.data?.items.length ? channels.data.items.map((channel) => (
            <div key={channel.id} className="flex flex-wrap items-center gap-3 rounded border border-line px-3 py-2.5">
              <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-medium">{channel.name} <span className="text-2xs uppercase text-subtle">{channel.channelType}</span></div><div className="truncate font-mono text-xs text-muted">{channel.hostname}</div>{channel.lastDelivery && <div className="mt-1 text-2xs text-subtle">Last event: {channel.lastDelivery.status}{channel.lastDelivery.status === "pending" ? ` · ${channel.lastDelivery.attempts} attempts` : ""}{channel.lastDelivery.lastError ? ` · ${channel.lastDelivery.lastError}` : ""}</div>}</div>
              <select className="input w-auto max-w-full" aria-label={`Alerts sent to ${channel.name}`} value={channel.organizationId ?? ""} onChange={(e) => void setOrganization(channel.id, e.target.value)}>
                <option value="">All organisations</option>
                {channel.organizationId && !orgs.some((o) => o.id === channel.organizationId) && <option value={channel.organizationId}>{channel.organizationName}</option>}
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              <Badge tone={channel.enabled ? "ok" : "neutral"}>{channel.enabled ? "Enabled" : "Paused"}</Badge>
              <Button size="sm" variant="secondary" icon={<Send className="h-3.5 w-3.5" />} disabled={!channel.enabled} onClick={() => void sendTest(channel.id)}>Send test</Button>
              {channel.failedDeliveries > 0 && <Button size="sm" variant="secondary" onClick={() => void retryFailed(channel.id)}>Retry failed ({channel.failedDeliveries})</Button>}
              <Button size="sm" variant="secondary" onClick={() => void setEnabled(channel.id, !channel.enabled)}>{channel.enabled ? "Pause" : "Enable"}</Button>
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Delete ${channel.name}`} onClick={() => void remove(channel.id)}>Delete</Button>
            </div>
          )) : !channels.isLoading && <p className="text-[13px] text-muted">No alert notification channels configured.</p>}
        </div>
      </section>

      <section className="card">
        <h2 className="border-b border-line px-4 py-3 text-[13px] font-semibold">Add a destination</h2>
        <form onSubmit={create} className="space-y-4 p-4">
          <Field label="Name" htmlFor="notification-name"><input id="notification-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="Incident channel" /></Field>
          <Field label="Destination type" htmlFor="notification-type"><select id="notification-type" className="input" value={channelType} onChange={(e) => setChannelType(e.target.value as "webhook" | "discord" | "email")}><option value="webhook">Signed webhook</option><option value="discord">Discord</option><option value="email">Email</option></select></Field>
          <Field label={channelType === "email" ? "Email address" : "Webhook URL"} htmlFor="notification-url" hint={channelType === "email" ? "Email delivery uses the worker's SMTP over TLS settings. Address is stored encrypted." : channelType === "discord" ? "Paste a Discord channel webhook URL. Stored encrypted and never shown again." : "Public HTTPS endpoint on port 443. Stored encrypted and never shown again."}><input id="notification-url" className="input font-mono text-xs" type={channelType === "email" ? "email" : "password"} value={url} onChange={(e) => setUrl(e.target.value)} required maxLength={2048} placeholder={channelType === "email" ? "ops@example.com" : channelType === "discord" ? "https://discord.com/api/webhooks/…" : "https://hooks.example.com/…"} autoComplete="new-password" /></Field>
          <Field label="Alerts from" htmlFor="notification-organisation" hint="Alerts about nodes don't belong to an organisation. Only a destination for all organisations gets them."><select id="notification-organisation" className="input" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}><option value="">All organisations</option>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>
          <div className="flex justify-end"><Button type="submit" variant="primary" loading={busy} icon={<Plus className="h-3.5 w-3.5" />}>Add channel</Button></div>
        </form>
      </section>
    </div>
  );
}
