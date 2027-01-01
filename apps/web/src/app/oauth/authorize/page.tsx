"use client";

import { useQuery } from "@tanstack/react-query";
import { Eye, Pencil, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AuthFrame } from "@/components/auth-frame";
import { Button, ErrorBanner, Field, Skeleton } from "@/components/ui";
import { api, ArctenApiError, errorMessage, unwrap, useMe } from "@/lib/api";

/**
 * The consent page for apps that connect to Arcten with OAuth, such as Claude through MCP.
 * The app sends the person here. They choose one organisation or all of theirs, and how much the app may do, confirm
 * their password, and are sent back to the app with a one-time code.
 */

/** Where the request is kept while the person signs in, so a long address survives the trip. */
const SAVED_REQUEST = "arcten.oauth.request";
/** The parts of the app's request that are passed to the API unchanged. */
const REQUEST_FIELDS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "scope", "resource", "state"] as const;
type AuthorizeRequest = { client_id: string; redirect_uri: string } & Partial<Record<(typeof REQUEST_FIELDS)[number], string>>;
type Access = "read" | "manage";
/** The organisation choice that stands for all of them. */
const ALL_ORGANIZATIONS = "all";

const ACCESS_LEVELS: { value: Access; icon: typeof Eye; title: string; body: string }[] = [
  { value: "read", icon: Eye, title: "Read only", body: "See services, Minecraft servers, databases, logs, metrics, backups and the audit log. It can't change anything." },
  { value: "manage", icon: Pencil, title: "Read and manage", body: "Everything above, plus start, stop, restart and deploy, run console commands, take backups, and update the software and plugins of servers at a hosting provider. It can't delete, restore or edit files." },
];

function readRequest(search: string): AuthorizeRequest | null {
  const params = new URLSearchParams(search);
  const request: Record<string, string> = {};
  for (const field of REQUEST_FIELDS) {
    const value = params.get(field);
    if (value) request[field] = value;
  }
  return request.client_id && request.redirect_uri ? (request as AuthorizeRequest) : null;
}

/** Send the browser back to the app. Addresses that would run code here are never followed. */
function leaveTo(address: string) {
  const protocol = new URL(address).protocol;
  if (["javascript:", "data:", "vbscript:", "blob:", "file:"].includes(protocol)) throw new Error("The app's return address isn't safe to open.");
  window.location.assign(address);
}

export default function OAuthAuthorizePage() {
  const router = useRouter();
  const me = useMe();
  // undefined: not read yet. null: the address has no request in it.
  const [request, setRequest] = useState<AuthorizeRequest | null | undefined>(undefined);
  const [organizationId, setOrganizationId] = useState("");
  const [access, setAccess] = useState<Access>("read");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [busy, setBusy] = useState<"allow" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Read the request from the address, or pick up the one saved before signing in.
  useEffect(() => {
    const fromAddress = readRequest(window.location.search);
    if (fromAddress) return setRequest(fromAddress);
    const saved = window.sessionStorage.getItem(SAVED_REQUEST);
    setRequest(saved ? readRequest(saved) : null);
  }, []);

  // Not signed in: keep the request, sign in, and come back here.
  const signedOut = me.error instanceof ArctenApiError && me.error.status === 401;
  useEffect(() => {
    if (!signedOut || !request) return;
    window.sessionStorage.setItem(SAVED_REQUEST, new URLSearchParams(request).toString());
    router.replace(`/login?next=${encodeURIComponent("/oauth/authorize")}`);
  }, [signedOut, request, router]);

  const details = useQuery({
    queryKey: ["oauth-authorize", request],
    queryFn: () => unwrap(api.GET("/api/v1/oauth/authorize/details", { params: { query: request! } })),
    enabled: !!request && !!me.data,
    retry: false,
  });

  useEffect(() => {
    if (!details.data) return;
    window.sessionStorage.removeItem(SAVED_REQUEST);
    setAccess(details.data.requestedAccess);
    setOrganizationId((current) => current || (details.data.organizations.length > 1 ? ALL_ORGANIZATIONS : details.data.organizations[0]?.id) || "");
  }, [details.data]);

  async function decide(approve: boolean, event?: FormEvent) {
    event?.preventDefault();
    if (!request) return;
    setBusy(approve ? "allow" : "cancel");
    setError(null);
    try {
      const result = await unwrap(api.POST("/api/v1/oauth/authorize/decision", {
        body: approve
          ? { ...request, approve: true, ...(organizationId === ALL_ORGANIZATIONS ? { allOrganizations: true } : { organizationId }), access, password, ...(totp.trim() ? { totp: totp.trim() } : {}) }
          : { ...request, approve: false },
      }));
      leaveTo(result.redirectTo);
    } catch (err) {
      setError(err instanceof ArctenApiError || err instanceof TypeError ? errorMessage(err) : (err as Error).message);
      setBusy(null);
    }
  }

  if (request === null) {
    return (
      <AuthFrame title="Nothing to approve" subtitle="This page is opened by an app that wants to connect to Arcten. Start from the app, for example by adding Arcten as a connector in Claude.">
        <Button variant="secondary" className="h-10 w-full" onClick={() => router.replace("/overview")}>Go to Arcten</Button>
      </AuthFrame>
    );
  }
  if (details.isError) {
    return (
      <AuthFrame title="This app can't be connected" subtitle="Nothing was shared with the app.">
        <ErrorBanner message={errorMessage(details.error)} />
      </AuthFrame>
    );
  }
  if (!details.data) {
    return <AuthFrame title="Connect an app" subtitle="Checking the request."><Skeleton className="h-40" /></AuthFrame>;
  }

  const { client, organizations, mfaRequired } = details.data;
  if (organizations.length === 0) {
    return (
      <AuthFrame title="This app can't be connected" subtitle="Nothing was shared with the app.">
        <ErrorBanner message="Your account isn't a member of an organisation, so there is nothing an app could be given access to." />
      </AuthFrame>
    );
  }

  return (
    <AuthFrame
      title={`Connect ${client.name}?`}
      subtitle={<>This app wants to use Arcten as <strong className="font-semibold text-fg">{me.data?.user.email}</strong>. After you allow it, you are sent to <strong className="break-all font-semibold text-fg">{client.redirectTo}</strong>. Only continue if you started this yourself.</>}
      footer="You can disconnect an app at any time under Settings, Security."
    >
      <form onSubmit={(event) => void decide(true, event)} className="space-y-4">
        {error && <ErrorBanner message={error} />}

        {organizations.length > 1 ? (
          <Field label="Organisation" htmlFor="organization" hint={organizationId === ALL_ORGANIZATIONS ? "The app sees every organisation you are a member of, including ones you join later." : "The app only sees this organisation."}>
            <select id="organization" className="input h-10" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
              <option value={ALL_ORGANIZATIONS}>All my organisations</option>
              {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </Field>
        ) : (
          <p className="text-[13px] text-muted">The app only sees <strong className="font-semibold text-fg">{organizations[0]!.name}</strong>.</p>
        )}

        <fieldset>
          <legend className="mb-1.5 text-[13px] font-medium">What it may do</legend>
          <div className="space-y-2">
            {ACCESS_LEVELS.map((level) => (
              <label key={level.value} className={`flex cursor-pointer gap-3 rounded border p-3 transition-colors ${access === level.value ? "border-accent bg-accent/5" : "border-line hover:border-line-strong"}`}>
                <input type="radio" name="access" className="mt-1" value={level.value} checked={access === level.value} onChange={() => setAccess(level.value)} />
                <span>
                  <span className="flex items-center gap-1.5 text-[13px] font-semibold"><level.icon className="h-3.5 w-3.5 text-muted" aria-hidden />{level.title}</span>
                  <span className="mt-0.5 block text-xs leading-5 text-muted">{level.body}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="mt-1.5 text-xs text-subtle">It never gets more than your own role in {organizationId === ALL_ORGANIZATIONS ? "each" : "the"} organisation allows.</p>
        </fieldset>

        <Field label="Confirm your password" htmlFor="password">
          <input id="password" type="password" className="input h-10" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        {mfaRequired && (
          <Field label="Authenticator code" htmlFor="totp" hint="Enter the 6-digit code, or a recovery code.">
            <input id="totp" inputMode="text" autoComplete="one-time-code" className="input h-10 font-mono tracking-widest" value={totp} onChange={(e) => setTotp(e.target.value)} required />
          </Field>
        )}

        <div className="flex gap-2 pt-1">
          <Button type="button" variant="secondary" className="h-10 flex-1" loading={busy === "cancel"} disabled={busy !== null} onClick={() => void decide(false)}>Cancel</Button>
          <Button type="submit" variant="primary" className="h-10 flex-1" loading={busy === "allow"} disabled={busy !== null} icon={busy ? undefined : <ShieldCheck className="h-4 w-4" />}>Allow</Button>
        </div>
      </form>
    </AuthFrame>
  );
}
