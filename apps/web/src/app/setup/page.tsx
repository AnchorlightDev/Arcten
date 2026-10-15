"use client";

import { useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap, useSetupStatus } from "@/lib/api";

export default function SetupPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const status = useSetupStatus();
  const [form, setForm] = useState({ bootstrapToken: "", organizationName: "Anchorlight", displayName: "", email: "", password: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const completed = useRef(false);

  useEffect(() => {
    // Someone already set this install up: send them to sign in (but not after we just did it).
    if (status.data && !status.data.setupRequired && !completed.current) router.replace("/login");
  }, [status.data, router]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      await unwrap(api.POST("/api/v1/setup", { body: form }));
      completed.current = true;
      await qc.invalidateQueries();
      router.replace("/overview");
    } catch (err) {
      if (err instanceof LodestarApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <AuthFrame
      title="Set up Lodestar"
      subtitle="Create the Platform Owner account and your first organisation."
      footer="The setup token is printed in the API console on first start and works once."
    >
      <form onSubmit={submit} className="space-y-4" noValidate>
        {error && <ErrorBanner message={error} />}
        <Field label="Setup token" htmlFor="token" error={errors.bootstrapToken}>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
            <input id="token" className="input pl-8 font-mono text-xs" autoComplete="off" spellCheck={false} placeholder="lsb_…"
              value={form.bootstrapToken} onChange={set("bootstrapToken")} aria-invalid={!!errors.bootstrapToken} required />
          </div>
        </Field>
        <div className="border-t border-line pt-4">
          <Field label="Organisation name" htmlFor="org" error={errors.organizationName}>
            <input id="org" className="input" value={form.organizationName} onChange={set("organizationName")} required />
          </Field>
        </div>
        <Field label="Your name" htmlFor="name" error={errors.displayName}>
          <input id="name" className="input" autoComplete="name" value={form.displayName} onChange={set("displayName")} required />
        </Field>
        <Field label="Email" htmlFor="email" error={errors.email}>
          <input id="email" type="email" className="input" autoComplete="email" value={form.email} onChange={set("email")} required />
        </Field>
        <Field label="Password" htmlFor="password" error={errors.password} hint="At least 12 characters. A passphrase works well.">
          <input id="password" type="password" className="input" autoComplete="new-password" value={form.password}
            onChange={set("password")} aria-invalid={!!errors.password} required />
        </Field>
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          Create owner account
        </Button>
      </form>
    </AuthFrame>
  );
}
