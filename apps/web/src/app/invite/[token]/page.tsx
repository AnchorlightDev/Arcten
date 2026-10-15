"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field, Skeleton } from "@/components/ui";
import { api, errorMessage, LodestarApiError, ROLE_LABEL, unwrap, useMe } from "@/lib/api";

export default function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMe();
  const invite = useQuery({
    queryKey: ["invite", token],
    queryFn: () => unwrap(api.GET("/api/v1/invitations/{token}", { params: { path: { token } } })),
    retry: false,
  });
  const [displayName, setName] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function accept(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const body = invite.data?.existingAccount ? { token } : { token, displayName, password };
      const res = await unwrap(api.POST("/api/v1/invitations/accept", { body }));
      localStorage.setItem("lodestar-org", res.organizationId);
      await qc.invalidateQueries();
      router.replace("/overview");
    } catch (err) {
      if (err instanceof LodestarApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
      setBusy(false);
    }
  }

  if (invite.isLoading) {
    return (
      <AuthFrame title="Loading invitation…">
        <Skeleton className="h-24" />
      </AuthFrame>
    );
  }
  if (invite.isError || !invite.data) {
    return (
      <AuthFrame title="Invitation unavailable" footer={<Link href="/login" className="text-accent hover:underline">Go to sign in</Link>}>
        <p className="text-sm text-muted">This invitation link is invalid, has expired, or has already been used. Ask the person who invited you to send a new one.</p>
      </AuthFrame>
    );
  }

  const inv = invite.data;
  return (
    <AuthFrame
      title={`Join ${inv.organizationName}`}
      subtitle={
        <>
          You've been invited as <span className="text-fg">{ROLE_LABEL[inv.role]}</span> using {inv.email}.
        </>
      }
    >
      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}
      {inv.existingAccount ? (
        me.data?.user.email === inv.email ? (
          <Button variant="primary" className="w-full" loading={busy} onClick={() => accept()}>
            Accept invitation
          </Button>
        ) : (
          <div className="space-y-3 text-sm text-muted">
            <p>You already have a Lodestar account. Sign in as {inv.email} first, then come back to this link.</p>
            <Link href={`/login?next=/invite/${token}`}>
              <Button variant="primary" className="w-full">Sign in to accept</Button>
            </Link>
          </div>
        )
      ) : (
        <form onSubmit={accept} className="space-y-4" noValidate>
          <Field label="Your name" htmlFor="name" error={errors.displayName}>
            <input id="name" className="input" autoComplete="name" value={displayName} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Choose a password" htmlFor="pw" error={errors.password} hint="At least 12 characters.">
            <input id="pw" type="password" className="input" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy}>
            Create account and join
          </Button>
        </form>
      )}
    </AuthFrame>
  );
}
