"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Laptop, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field, Modal, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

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
      description={recovery ? "Save these recovery codes somewhere safe — each works once if you lose your authenticator." : "Add Lodestar to your authenticator app, then enter the 6-digit code."}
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
            <a href={uri} className="mt-1 inline-block text-2xs text-accent underline">Open in authenticator app</a>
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
