"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap, useMe, useSetupStatus } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMe();
  const setup = useSetupStatus();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [mfaRequired, setMfaRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (setup.data?.setupRequired) router.replace("/setup");
    else if (me.data) router.replace("/overview");
  }, [me.data, setup.data, router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/auth/login", { body: { email, password, ...(totp ? { totp } : {}) } }));
      await qc.invalidateQueries({ queryKey: ["me"] });
      const next = new URLSearchParams(window.location.search).get("next");
      router.replace(next && next.startsWith("/") && !next.startsWith("//") ? next : "/overview");
    } catch (err) {
      if (err instanceof LodestarApiError && err.body.code === "mfa_required") {
        setMfaRequired(true);
        setError(null);
      } else {
        setError(errorMessage(err));
      }
      setBusy(false);
    }
  }

  return (
    <AuthFrame title="Sign in" subtitle="Manage your hosting infrastructure." footer="Access is by invitation. Ask an administrator for an invite.">
      <form onSubmit={submit} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="Email" htmlFor="email">
          <input id="email" type="email" className="input" autoComplete="username" autoFocus value={email}
            onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="Password" htmlFor="password">
          <input id="password" type="password" className="input" autoComplete="current-password" value={password}
            onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        {mfaRequired && (
          <Field label="Authenticator code" htmlFor="totp" hint="Enter the 6-digit code, or a recovery code.">
            <input id="totp" inputMode="text" autoComplete="one-time-code" className="input font-mono tracking-widest" autoFocus
              value={totp} onChange={(e) => setTotp(e.target.value)} required />
          </Field>
        )}
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          {mfaRequired ? "Verify" : "Sign in"}
        </Button>
      </form>
    </AuthFrame>
  );
}
