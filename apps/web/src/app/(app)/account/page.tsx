"use client";

import type { NotificationCategory } from "@arcten/core/alert-rules";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Laptop, Lock, ShieldCheck, User } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field, PageHeader, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

function device(ua: string | null) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /curl|node|undici/i.test(ua) ? "API client" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

function ProfileCard() {
  const { user } = useOrg();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [displayName, setDisplayName] = useState(user.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  async function save(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true); setError(null); setSuccess(false);
    try {
      await unwrap(api.PATCH("/api/v1/auth/profile", { body: { displayName: displayName.trim() } }));
      qc.invalidateQueries({ queryKey: ["me"] });
      setSuccess(true);
      setEditing(false);
      setTimeout(() => setSuccess(false), 3000);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return (
    <section className="card p-5">
      <div className="flex items-center gap-2 text-[13px] font-semibold"><User className="h-4 w-4 text-muted" /> Profile</div>
      {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      {success && <p className="mt-2 text-xs text-ok">Display name updated.</p>}
      <div className="mt-4 space-y-3">
        <div>
          <div className="text-xs text-subtle">Email</div>
          <div className="mt-0.5 text-sm">{user.email}</div>
        </div>
        {editing ? (
          <form onSubmit={save} className="space-y-3">
            <Field label="Display name" htmlFor="display-name">
              <input id="display-name" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} required />
            </Field>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="sm" loading={busy}>Save</Button>
              <Button variant="ghost" size="sm" onClick={() => { setEditing(false); setDisplayName(user.displayName); }}>Cancel</Button>
            </div>
          </form>
        ) : (
          <div>
            <div className="text-xs text-subtle">Display name</div>
            <div className="mt-0.5 flex items-center gap-3 text-sm">
              {user.displayName}
              <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>Edit</Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function PasswordCard() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (newPassword !== confirm) { setError("Passwords do not match."); return; }
    setBusy(true); setError(null); setSuccess(false);
    try {
      await unwrap(api.POST("/api/v1/auth/change-password", { body: { currentPassword, newPassword } }));
      setSuccess(true);
      setCurrentPassword(""); setNewPassword(""); setConfirm("");
      setTimeout(() => setSuccess(false), 5000);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return (
    <section className="card p-5">
      <div className="flex items-center gap-2 text-[13px] font-semibold"><Lock className="h-4 w-4 text-muted" /> Change password</div>
      {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      {success && <p className="mt-2 text-xs text-ok">Password changed successfully.</p>}
      <form onSubmit={submit} className="mt-4 space-y-3">
        <Field label="Current password" htmlFor="cur-pw">
          <input id="cur-pw" className="input" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required />
        </Field>
        <Field label="New password" htmlFor="new-pw">
          <input id="new-pw" className="input" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required minLength={8} />
        </Field>
        <Field label="Confirm new password" htmlFor="confirm-pw">
          <input id="confirm-pw" className="input" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
        </Field>
        <Button type="submit" variant="primary" size="sm" loading={busy}>Change password</Button>
      </form>
    </section>
  );
}

function SessionsCard() {
  const router = useRouter();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["sessions"], queryFn: () => unwrap(api.GET("/api/v1/auth/sessions")) });

  async function revoke(id: string, current: boolean) {
    try {
      await unwrap(api.DELETE("/api/v1/auth/sessions/{sessionId}", { params: { path: { sessionId: id } } }));
    } catch {
      if (!current) return;
    }
    if (current) { qc.clear(); router.replace("/login"); }
    else qc.invalidateQueries({ queryKey: ["sessions"] });
  }

  return (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2>
      <div className="card divide-y divide-line">
        {!q.data
          ? [0, 1].map((i) => <div key={i} className="p-4"><Skeleton className="h-8" /></div>)
          : q.data.items.map((s) => (
            <div key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="grid h-8 w-8 place-items-center rounded border border-line bg-bg text-subtle"><Laptop className="h-4 w-4" /></span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium">{device(s.userAgent)}{s.current && <Badge tone="ok">This session</Badge>}</div>
                <div className="text-xs text-subtle">{s.ipAddress ?? "unknown IP"} · signed in {timeAgo(s.createdAt)} · active {timeAgo(s.lastSeenAt)}</div>
              </div>
              <Button size="sm" variant={s.current ? "ghost" : "danger"} onClick={() => revoke(s.id, s.current)}>{s.current ? "Sign out" : "Revoke"}</Button>
            </div>
          ))}
      </div>
    </section>
  );
}

function NotificationPreferencesCard() {
  const { org, user } = useOrg();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["notification-prefs", org.id],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/notification-preferences", { params: { path: { orgId: org.id } } })),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [local, setLocal] = useState<Record<string, { emailEnabled: boolean; pushEnabled: boolean; inAppEnabled: boolean }> | null>(null);

  const items = q.data?.items;
  const prefs = items?.map((p) => ({ ...p, ...(local?.[p.category] ?? {}) }));

  function toggle(category: string, channel: "emailEnabled" | "pushEnabled" | "inAppEnabled") {
    const current = prefs?.find((p) => p.category === category);
    if (!current) return;
    setLocal((prev) => ({
      ...(prev ?? {}),
      [category]: {
        emailEnabled: current.emailEnabled,
        pushEnabled: current.pushEnabled,
        inAppEnabled: current.inAppEnabled,
        [channel]: !current[channel],
      },
    }));
  }

  async function save() {
    if (!prefs) return;
    setBusy(true); setError(null); setSuccess(false);
    try {
      await unwrap(api.PUT("/api/v1/organizations/{orgId}/notification-preferences", {
        params: { path: { orgId: org.id } },
        body: { preferences: prefs.map((p) => ({ category: p.category, emailEnabled: p.emailEnabled, pushEnabled: p.pushEnabled, inAppEnabled: p.inAppEnabled })) },
      }));
      qc.invalidateQueries({ queryKey: ["notification-prefs", org.id] });
      setLocal(null);
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  const LABELS: Record<NotificationCategory, string> = {
    service_down: "Service down",
    service_unhealthy: "Service unhealthy",
    deployment_failed: "Deployment failed",
    cpu_threshold: "High CPU use, or a service near its limits",
    memory_threshold: "High memory use",
    error_log_rate: "Many errors in the logs",
    database_unhealthy: "Database problems",
    backup_failed: "Backup or restore failed",
    minecraft: "Minecraft servers: crashes, lag, restarts and updates",
    uptime_down: "Uptime monitor down",
    provider: "Hosting provider can't be reached",
    security_alert: "Malware and other security alerts",
    node_offline: "Node offline",
    other: "Everything else",
  };

  return (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold">Notification preferences</h2>
      <p className="mb-3 text-xs text-muted">Choose which alerts reach you, and how, for {org.name}. Email goes to the address you sign in with. Browser notifications need to be turned on under Monitoring: Push reaches you when Arcten is closed, In-app while it is open.{user.platformRole !== "none" && " Alerts about nodes cover the whole platform, so for those your last saved choice counts in every organisation."} Everything still shows on the Monitoring page.</p>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      {success && <p className="mb-2 text-xs text-ok">Preferences saved.</p>}
      <div className="card overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-b border-line text-xs text-subtle">
              <th className="px-4 py-2.5 text-left font-medium">Alert type</th>
              <th className="px-4 py-2.5 text-center font-medium">Email</th>
              <th className="px-4 py-2.5 text-center font-medium">Push</th>
              <th className="px-4 py-2.5 text-center font-medium">In-app</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {!prefs ? (
              <tr><td colSpan={4} className="p-4"><Skeleton className="h-32" /></td></tr>
            ) : prefs.map((p) => (
              <tr key={p.category} className="hover:bg-raised/40">
                <td className="px-4 py-2.5 font-medium">{LABELS[p.category] ?? p.category}</td>
                <td className="px-4 py-2.5 text-center">
                  <input type="checkbox" aria-label={`${LABELS[p.category]}: email`} checked={p.emailEnabled} onChange={() => toggle(p.category, "emailEnabled")} className="accent-accent" />
                </td>
                <td className="px-4 py-2.5 text-center">
                  <input type="checkbox" aria-label={`${LABELS[p.category]}: push`} checked={p.pushEnabled} onChange={() => toggle(p.category, "pushEnabled")} className="accent-accent" />
                </td>
                <td className="px-4 py-2.5 text-center">
                  <input type="checkbox" aria-label={`${LABELS[p.category]}: in-app`} checked={p.inAppEnabled} onChange={() => toggle(p.category, "inAppEnabled")} className="accent-accent" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {local && <div className="mt-3"><Button variant="primary" size="sm" loading={busy} onClick={save}>Save preferences</Button></div>}
    </section>
  );
}

export default function AccountPage() {
  return (
    <>
      <PageHeader title="Account" />
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <ProfileCard />
          <PasswordCard />
        </div>
        <div className="space-y-6">
          <SessionsCard />
          <aside className="card h-fit p-4">
            <div className="flex items-center gap-2 text-[13px] font-semibold"><ShieldCheck className="h-4 w-4 text-ok" /> How your account is protected</div>
            <ul className="mt-3 space-y-2 text-xs text-muted">
              <li>Passwords are hashed with Argon2id.</li>
              <li>Session tokens are random and stored only as SHA-256 hashes, in HttpOnly cookies.</li>
              <li>Repeated failed sign-ins temporarily lock the account.</li>
              <li>Every sign-in is written to the audit log.</li>
              <li>Two-factor authentication (TOTP) can be enabled in Settings.</li>
            </ul>
          </aside>
        </div>
      </div>
      <div className="mt-6">
        <NotificationPreferencesCard />
      </div>
    </>
  );
}
