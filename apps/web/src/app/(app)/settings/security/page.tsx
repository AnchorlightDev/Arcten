"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Laptop, Plug, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

function device(ua: string | null) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /curl|node|undici/i.test(ua) ? "API client" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export default function SecurityPage() {
  const qc = useQueryClient();
  const router = useRouter();
  const q = useQuery({ queryKey: ["sessions"], queryFn: () => unwrap(api.GET("/api/v1/auth/sessions")) });

  async function revoke(id: string, current: boolean) {
    await unwrap(api.DELETE("/api/v1/auth/sessions/{sessionId}", { params: { path: { sessionId: id } } })).catch(() => {});
    if (current) {
      qc.clear();
      router.replace("/login");
    } else qc.invalidateQueries({ queryKey: ["sessions"] });
  }

  return (
    <div className="space-y-6">
      <MfaCard />
      <ApiTokensCard />
      <ConnectedAppsCard />
    <div className="grid gap-6 lg:grid-cols-3">
      <section className="lg:col-span-2">
        <h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2>
        {q.isError && <ErrorBanner message={errorMessage(q.error)} />}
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
      <aside className="card h-fit p-4">
        <div className="flex items-center gap-2 text-[13px] font-semibold"><ShieldCheck className="h-4 w-4 text-ok" /> How your account is protected</div>
        <ul className="mt-3 space-y-2 text-xs text-muted">
          <li>Passwords are hashed with Argon2id.</li>
          <li>Session tokens are random and stored only as SHA-256 hashes, in HttpOnly cookies.</li>
          <li>Repeated failed sign-ins temporarily lock the account.</li>
          <li>Every sign-in is written to the audit log.</li>
          <li>Two-factor authentication (TOTP) can be enabled above.</li>
        </ul>
      </aside>
    </div>
    </div>
  );
}

/** Apps, such as Claude, that were given access by signing in with Arcten (OAuth). */
function ConnectedAppsCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["oauth-grants"], queryFn: () => unwrap(api.GET("/api/v1/auth/oauth-grants")) });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function disconnect(id: string, name: string) {
    if (!window.confirm(`Disconnect ${name}? It loses access to Arcten straight away.`)) return;
    setBusy(id); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/auth/oauth-grants/{grantId}", { params: { path: { grantId: id } } }));
      await qc.invalidateQueries({ queryKey: ["oauth-grants"] });
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(null); }
  }

  return <section className="card p-4">
    <div className="flex items-center gap-2 text-[13px] font-semibold"><Plug className="h-4 w-4 text-muted" /> Connected apps</div>
    <p className="mt-1 text-xs text-muted">Apps you allowed to use Arcten as you, such as Claude. To connect one, add your panel&apos;s address followed by <span className="font-mono">/mcp</span> in the app.</p>
    {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
    <div className="mt-3 divide-y divide-line rounded border border-line">
      {!q.data ? q.isError ? <div className="p-3"><ErrorBanner message={errorMessage(q.error)} /></div> : <div className="p-3"><Skeleton className="h-8" /></div>
        : q.data.items.length === 0 ? <p className="p-3 text-xs text-muted">No connected apps.</p>
          : q.data.items.map((grant) => <div key={grant.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium">{grant.clientName}</div>
              <div className="text-xs text-subtle">{grant.organizationName ?? "All organisations"} · {grant.access === "manage" ? "Read and manage" : "Read only"}</div>
              <div className="text-2xs text-subtle">Connected {timeAgo(grant.createdAt)} · {grant.lastUsedAt ? `used ${timeAgo(grant.lastUsedAt)}` : "not used since"} · ends {new Date(grant.expiresAt).toLocaleDateString("en-AU", { dateStyle: "medium" })} if unused</div>
            </div>
            <Button size="sm" variant="danger" loading={busy === grant.id} disabled={busy !== null} onClick={() => void disconnect(grant.id, grant.clientName)}>Disconnect</Button>
          </div>)}
    </div>
  </section>;
}

function ApiTokensCard() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["api-tokens"], queryFn: () => unwrap(api.GET("/api/v1/auth/api-tokens")) });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [created, setCreated] = useState<{ token: string; name: string } | null>(null);

  async function revoke(id: string, name: string) {
    if (!window.confirm(`Revoke the API token “${name}”? Integrations using it will stop working immediately.`)) return;
    setBusy(id); setError(null);
    try {
      await unwrap(api.DELETE("/api/v1/auth/api-tokens/{tokenId}", { params: { path: { tokenId: id } } }));
      await qc.invalidateQueries({ queryKey: ["api-tokens"] });
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(null); }
  }

  return <section className="card p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><div className="flex items-center gap-2 text-[13px] font-semibold"><KeyRound className="h-4 w-4 text-muted" /> API tokens</div>
        <p className="mt-1 text-xs text-muted">New tokens are limited to this organisation and the permissions you select.</p></div>
      <Button size="sm" variant="primary" onClick={() => { setCreated(null); setCreateOpen(true); }}>Create scoped token</Button>
    </div>
    <p className="mt-1 text-xs text-muted">New tokens are bounded by their scopes and your current permissions. Revoke legacy tokens you no longer recognize or use.</p>
    {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
    <div className="mt-3 divide-y divide-line rounded border border-line">
      {!q.data ? q.isError ? <div className="p-3"><ErrorBanner message={errorMessage(q.error)} /></div> : <div className="p-3"><Skeleton className="h-8" /></div>
        : q.data.items.length === 0 ? <p className="p-3 text-xs text-muted">No active API tokens.</p>
          : q.data.items.map((token) => <div key={token.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium">{token.name}</div>
              <div className="truncate text-xs text-subtle" title={token.scopes.join(", ")}>{token.organizationName ?? "All organisations"} · {token.scopes.length ? token.scopes.join(", ") : "legacy full-access token"}</div>
              <div className="text-2xs text-subtle">Created {timeAgo(token.createdAt)} · {token.lastUsedAt ? `used ${timeAgo(token.lastUsedAt)}` : "not used yet"} · expires {new Date(token.expiresAt).toLocaleDateString("en-AU", { dateStyle: "medium" })}</div>
            </div>
            {!token.scopes.length && <Badge tone="danger">Legacy unrestricted</Badge>}
            <Button size="sm" variant="danger" loading={busy === token.id} disabled={busy !== null} onClick={() => void revoke(token.id, token.name)}>Revoke</Button>
          </div>)}
    </div>
    <CreateScopedTokenModal open={createOpen} onOpenChange={setCreateOpen} organizationId={org.id}
      onCreated={(value) => { setCreateOpen(false); setCreated(value); qc.invalidateQueries({ queryKey: ["api-tokens"] }); }} />
    {created && <div className="mt-4 rounded border border-line-strong bg-bg/50 p-3">
      <div className="text-[13px] font-medium">{created.name} · shown once</div>
      <p className="mt-1 text-xs text-muted">Copy this token now. It cannot be revealed later.</p>
      <div className="mt-2 flex gap-2"><input readOnly className="input min-w-0 flex-1 font-mono text-xs" value={created.token} onFocus={(e) => e.currentTarget.select()} aria-label="New API token" />
        <Button size="sm" onClick={() => void navigator.clipboard?.writeText(created.token)}>Copy</Button>
        <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>Dismiss</Button></div>
    </div>}
  </section>;
}

const API_SCOPE_GROUPS: [string, [string, string][]][] = [
  ["Organisation and projects", [["org.read", "Read organisation"], ["project.read", "Read projects"], ["project.create", "Create projects"], ["project.update", "Update projects"], ["project.delete", "Delete projects"], ["org.members.manage", "Manage members"], ["org.audit.read", "Read audit log"]]],
  ["Services", [["service.view", "View services"], ["service.metrics.view", "View metrics"], ["service.logs.view", "View logs"], ["service.deploy", "Deploy"], ["service.operate", "Operate services"], ["service.start", "Start"], ["service.stop", "Stop"], ["service.restart", "Restart"], ["service.console", "Use console"], ["service.settings.edit", "Edit settings"], ["service.env.manage", "Manage environment"], ["service.secrets.manage", "Manage secrets"], ["secret.reveal", "Reveal secrets"]]],
  ["Files and Minecraft", [["files.view", "View files"], ["files.edit", "Edit files"], ["files.upload", "Upload files"], ["files.delete", "Delete files"], ["sftp.access", "Use SFTP"], ["sftp.manage", "Manage SFTP credentials"], ["mc.plugins.manage", "Manage plugins"], ["mc.players.manage", "Manage players"], ["mc.allowlist.manage", "Manage allowlists and bans"], ["proxy.backends.manage", "Manage proxy backends"], ["network.manage", "Manage networks"]]],
  ["Networking, backups, and administration", [["domains.manage", "Manage domains"], ["ports.allocate", "Allocate ports"], ["backups.manage", "Manage backups"], ["backups.restore", "Restore backups"], ["service.members.manage", "Manage service members"], ["service.delete", "Delete services"], ["roles.manage", "Manage roles and groups"], ["database.delete", "Delete databases"]]],
];

function CreateScopedTokenModal({ open, onOpenChange, organizationId, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; organizationId: string; onCreated: (token: { token: string; name: string }) => void;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [scopes, setScopes] = useState<string[]>(["org.read", "project.read", "service.view", "service.logs.view"]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setName(""); setPassword(""); setTotp(""); setScopes(["org.read", "project.read", "service.view", "service.logs.view"]); setError(null); } }, [open]);

  function toggle(scope: string, checked: boolean) {
    if (scope === "org.read") return;
    setScopes((current) => checked ? [...new Set([...current, scope])] : current.filter((value) => value !== scope));
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/auth/api-tokens", { body: { organizationId, name, scopes, password, ...(totp.trim() ? { totp: totp.trim() } : {}) } }));
      onCreated({ token: result.token, name });
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }
  return <Modal open={open} onOpenChange={onOpenChange} title="Create scoped API token"
    description="This token is bound to the current organisation. You can only use permissions your account already has, and the secret is shown once."
    footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="scoped-token" loading={busy}>Create token</Button></>}>
    <form id="scoped-token" onSubmit={submit} className="space-y-3">
      {error && <ErrorBanner message={error} />}
      <Field label="Token name" htmlFor="token-name"><input id="token-name" className="input" maxLength={80} required value={name} onChange={(e) => setName(e.target.value)} placeholder="CI deployment" /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Confirm password" htmlFor="token-password"><input id="token-password" type="password" className="input" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <Field label="Authenticator code (if enabled)" htmlFor="token-totp"><input id="token-totp" className="input font-mono" autoComplete="one-time-code" inputMode="numeric" maxLength={20} value={totp} onChange={(e) => setTotp(e.target.value)} /></Field>
      </div>
      <fieldset className="max-h-72 space-y-3 overflow-auto rounded border border-line p-3">
        <legend className="label px-1">Permission scopes</legend>
        {API_SCOPE_GROUPS.map(([group, items]) => <div key={group}>
          <div className="mb-1 text-xs font-semibold">{group}</div>
          <div className="grid gap-1 sm:grid-cols-2">{items.map(([scope, label]) => <label key={scope} className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={scopes.includes(scope)} disabled={scope === "org.read"} onChange={(e) => toggle(scope, e.target.checked)} />{label}
          </label>)}</div>
        </div>)}
      </fieldset>
    </form>
  </Modal>;
}

function MfaCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["mfa"], queryFn: () => unwrap(api.GET("/api/v1/auth/mfa")) });
  const [enrolling, setEnrolling] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["mfa"] });

  return (
    <section className="card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[13px] font-semibold"><KeyRound className="h-4 w-4 text-muted" /> Two-factor authentication
          {q.data?.confirmed ? <Badge tone="ok">On</Badge> : <Badge>Off</Badge>}</div>
        {q.data && (q.data.confirmed
          ? <div className="flex items-center gap-2"><span className="text-xs text-subtle">{q.data.recoveryCodesRemaining} recovery codes left</span><Button size="sm" variant="danger" onClick={() => setDisabling(true)}>Disable</Button></div>
          : <Button size="sm" variant="primary" onClick={() => setEnrolling(true)}>Enable</Button>)}
      </div>
      <p className="mt-2 text-xs text-muted">Protect sign-in with a time-based code from an authenticator app (Google Authenticator, 1Password, Aegis…).</p>
      <EnrollModal open={enrolling} onOpenChange={setEnrolling} onDone={refresh} />
      <DisableModal open={disabling} onOpenChange={setDisabling} onDone={refresh} />
    </section>
  );
}

function EnrollModal({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [uri, setUri] = useState("");
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function begin() {
    setBusy(true); setError(null);
    try { const r = await unwrap(api.POST("/api/v1/auth/mfa/setup")); setSecret(r.secret); setUri(r.otpauthUri); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  async function confirm(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { const r = await unwrap(api.POST("/api/v1/auth/mfa/confirm", { body: { code } })); setRecovery(r.recoveryCodes); onDone(); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  function reset() { setSecret(null); setUri(""); setCode(""); setRecovery(null); setError(null); }

  return (
    <Modal open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }} title="Enable two-factor authentication"
      description={recovery ? "Save these recovery codes somewhere safe — each works once if you lose your authenticator." : "Add Arcten to your authenticator app, then enter the 6-digit code."}
      footer={recovery
        ? <Button variant="primary" onClick={() => { onOpenChange(false); reset(); }}>Done</Button>
        : secret
          ? <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="mfa-confirm" loading={busy} disabled={code.length < 6}>Verify & enable</Button></>
          : <><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={busy} onClick={begin}>Start</Button></>}>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      {recovery ? (
        <div className="grid grid-cols-2 gap-1.5 rounded border border-line-strong p-3 font-mono text-xs">
          {recovery.map((c) => <code key={c}>{c}</code>)}
        </div>
      ) : secret ? (
        <form id="mfa-confirm" onSubmit={confirm} className="space-y-3" noValidate>
          <div>
            <div className="label">Secret key</div>
            <code className="block select-all break-all rounded border border-line-strong bg-surface-2 px-2 py-1.5 text-xs">{secret}</code>
            <a href={uri} className="mt-1 inline-block text-2xs text-accent-text underline">Open in authenticator app</a>
          </div>
          <Field label="6-digit code" htmlFor="mfa-code">
            <input id="mfa-code" inputMode="numeric" autoComplete="one-time-code" className="input font-mono tracking-widest" autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          </Field>
        </form>
      ) : (
        <p className="text-sm text-muted">We&apos;ll generate a secret for your authenticator app.</p>
      )}
    </Modal>
  );
}

function DisableModal({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await unwrap(api.DELETE("/api/v1/auth/mfa", { body: { password } })); onDone(); onOpenChange(false); setPassword(""); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Disable two-factor authentication"
      description="Confirm your password. Your authenticator and recovery codes will stop working."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="danger" type="submit" form="mfa-disable" loading={busy}>Disable</Button></>}>
      <form id="mfa-disable" onSubmit={submit} noValidate>
        {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
        <Field label="Password" htmlFor="mfa-pw"><input id="mfa-pw" type="password" className="input" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      </form>
    </Modal>
  );
}
