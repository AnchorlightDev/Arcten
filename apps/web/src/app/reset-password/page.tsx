"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

export default function ResetPasswordPage() {
  const search = useSearchParams();
  const tokenParam = search.get("token");
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!tokenParam) return;
    setToken(tokenParam);
    window.history.replaceState(null, "", window.location.pathname);
  }, [tokenParam]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) { setError("The passwords do not match."); return; }
    setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/auth/password-reset/complete", { body: { token, password } }));
      setToken(""); setPassword(""); setConfirm(""); setComplete(true);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return <AuthFrame title="Choose a new password" subtitle="Reset links expire after one hour and can only be used once." footer={<Link className="text-accent-text hover:underline" href="/login">Return to sign in</Link>}>
    {complete ? <div className="space-y-4"><p className="rounded-md border border-line bg-bg/50 p-3 text-sm leading-6 text-muted">Your password has been changed. Sign in again on your devices.</p><Link className="inline-block text-sm text-accent-text hover:underline" href="/login">Continue to sign in</Link></div>
      : !token ? <div className="space-y-4"><p className="text-sm leading-6 text-muted">This reset link is missing or has expired. Request another link to continue.</p><Link href="/forgot-password"><Button variant="primary" className="w-full">Request a new link</Button></Link></div>
      : <form onSubmit={submit} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="New password" htmlFor="new-password" hint="Use at least 12 characters."><input id="new-password" type="password" className="input h-10" autoComplete="new-password" autoFocus minLength={12} maxLength={256} required value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
        <Field label="Confirm new password" htmlFor="confirm-password"><input id="confirm-password" type="password" className="input h-10" autoComplete="new-password" minLength={12} maxLength={256} required value={confirm} onChange={(event) => setConfirm(event.target.value)} /></Field>
        <Button type="submit" variant="primary" className="h-10 w-full" loading={busy}>Change password</Button>
      </form>}
  </AuthFrame>;
}
