"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Eye, EyeOff, KeyRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, ArctenApiError, unwrap, useMe, useSetupStatus } from "@/lib/api";

/** Where to go after signing in: the page that sent the person here, if it is one of ours. */
function nextPath(): string {
  const next = new URLSearchParams(window.location.search).get("next");
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/overview";
}

export default function LoginPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMe();
  const setup = useSetupStatus();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [totp, setTotp] = useState("");
  const [mfaRequired, setMfaRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const oidc = useQuery({ queryKey: ["oidc"], queryFn: () => unwrap(api.GET("/api/v1/auth/oidc")), staleTime: 60_000 });

  useEffect(() => {
    if (setup.data?.setupRequired) router.replace("/setup");
    else if (me.data) router.replace(nextPath());
  }, [me.data, setup.data, router]);

  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get("oidc_error");
    if (e) setError(e === "no_account" ? "No Arcten account exists for that email. Ask an administrator for an invitation." : `Single sign-on failed: ${e}`);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await unwrap(api.POST("/api/v1/auth/login", { body: { email, password, ...(totp ? { totp } : {}) } }));
      await qc.invalidateQueries({ queryKey: ["me"] });
      router.replace(nextPath());
    } catch (err) {
      if (err instanceof ArctenApiError && err.body.code === "mfa_required") {
        setMfaRequired(true);
        setError(null);
      } else {
        setError(errorMessage(err));
      }
      setBusy(false);
    }
  }

  return (
    <AuthFrame title="Welcome back" subtitle="Sign in to manage your hosting infrastructure." footer="Access is by invitation. Ask an administrator for an invite.">
      <form onSubmit={submit} className="space-y-4">
        {error && <ErrorBanner message={error} />}
        <Field label="Email address" htmlFor="email">
          <input id="email" type="email" className="input h-10" autoComplete="username" autoFocus value={email}
            onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="Password" htmlFor="password">
          <div className="relative">
            <input id="password" type={showPassword ? "text" : "password"} className="input h-10 pr-11" autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} required />
            <button type="button" onClick={() => setShowPassword((s) => !s)}
              className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r text-subtle transition-colors hover:text-fg"
              aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword}>
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </Field>
        {!mfaRequired && <div className="-mt-2 text-right"><Link className="text-xs text-accent-text hover:underline" href="/forgot-password">Forgot password?</Link></div>}
        {mfaRequired && (
          <Field label="Authenticator code" htmlFor="totp" hint="Enter the 6-digit code, or a recovery code.">
            <input id="totp" inputMode="text" autoComplete="one-time-code" className="input h-10 font-mono tracking-widest" autoFocus
              value={totp} onChange={(e) => setTotp(e.target.value)} required />
          </Field>
        )}
        <Button type="submit" variant="primary" className="mt-1 h-10 w-full" loading={busy} icon={!busy ? <ArrowRight className="h-4 w-4" /> : undefined}>
          {mfaRequired ? "Verify and continue" : "Sign in to Arcten"}
        </Button>
      </form>
      {oidc.data?.enabled && !mfaRequired && (
        <>
          <div className="my-5 flex items-center gap-3 text-2xs text-subtle"><span className="h-px flex-1 bg-line" />OR<span className="h-px flex-1 bg-line" /></div>
          <a href={`/api/v1/auth/oidc/start?next=${encodeURIComponent(new URLSearchParams(typeof window !== "undefined" ? window.location.search : "").get("next") ?? "/overview")}`} className="block">
            <Button type="button" variant="secondary" className="h-10 w-full" icon={<KeyRound className="h-4 w-4" />}>{oidc.data.label}</Button>
          </a>
        </>
      )}
    </AuthFrame>
  );
}
