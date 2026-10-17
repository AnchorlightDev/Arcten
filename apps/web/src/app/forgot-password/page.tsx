"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      await unwrap(api.POST("/api/v1/auth/password-reset", { body: { email } }));
      setSent(true);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return <AuthFrame title="Reset your password" subtitle="We’ll email a one-time link if this address has an Arcten account." footer={<Link className="text-accent-text hover:underline" href="/login">Return to sign in</Link>}>
    {sent ? <div className="space-y-4"><p className="rounded-md border border-line bg-bg/50 p-3 text-sm leading-6 text-muted">If an account exists for that email, a password-reset link will be sent shortly. Check your inbox and spam folder.</p><Link className="inline-block text-sm text-accent-text hover:underline" href="/login">Back to sign in</Link></div> : <form onSubmit={submit} className="space-y-4">
      {error && <ErrorBanner message={error} />}
      <Field label="Email address" htmlFor="reset-email"><input id="reset-email" type="email" className="input h-10" autoComplete="email" autoFocus required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></Field>
      <Button type="submit" variant="primary" className="h-10 w-full" loading={busy}>Send reset link</Button>
    </form>}
  </AuthFrame>;
}
