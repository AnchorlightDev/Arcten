/**
 * Send email through Microsoft Graph using the Entra ID app that already provides
 * single sign-on (client-credentials flow). Requires the app registration to have the
 * Microsoft Graph *application* permission Mail.Send with admin consent, and a sender
 * mailbox in that tenant. Configured under Settings → Integrations → Email.
 */
import { createDecipheriv } from "node:crypto";
import type postgres from "postgres";

type Sql = postgres.Sql;

export interface GraphMailer { tenant: string; clientId: string; clientSecret: string; sender: string }

/** Entra issuers look like https://login.microsoftonline.com/<tenant>/v2.0. Shared endpoints can't issue app-only tokens. */
export function entraTenant(issuer: string): string | null {
  const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i.exec(issuer.trim());
  if (!m || ["common", "organizations", "consumers"].includes(m[1]!.toLowerCase())) return null;
  return m[1]!;
}

function openPlatformSecret(mk: Buffer, cipher: Buffer, version: number, key: string): string {
  if (version !== 1) throw new Error(`Platform secret ${key} uses unsupported master-key version ${version}.`);
  const d = createDecipheriv("aes-256-gcm", mk, cipher.subarray(0, 12));
  d.setAAD(Buffer.from(key));
  d.setAuthTag(cipher.subarray(12, 28));
  return Buffer.concat([d.update(cipher.subarray(28)), d.final()]).toString("utf8");
}

let cached: { at: number; value: GraphMailer | null } | null = null;

/** The Graph mailer when email is set to Microsoft 365 and Entra SSO is configured; otherwise null (use SMTP). */
export async function graphMailer(sql: Sql, mk: Buffer | null): Promise<GraphMailer | null> {
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value: GraphMailer | null = null;
  const [setting] = await sql<{ value: { provider?: string; sender?: string } }[]>`SELECT value FROM platform_settings WHERE key = 'email'`;
  if (mk && setting?.value.provider === "microsoft_graph" && setting.value.sender) {
    const [secret] = await sql<{ ciphertext: Buffer; key_version: number }[]>`SELECT ciphertext, key_version FROM platform_secrets WHERE key = 'oidc.config'`;
    if (!secret) throw new Error("Email is set to Microsoft 365, but Entra single sign-on isn't configured.");
    const oidc = JSON.parse(openPlatformSecret(mk, secret.ciphertext, secret.key_version, "oidc.config")) as { issuer: string; clientId: string; clientSecret: string };
    const tenant = entraTenant(oidc.issuer);
    if (!tenant) throw new Error("Microsoft 365 email needs the SSO issuer to name your tenant (not 'common' or 'organizations').");
    value = { tenant, clientId: oidc.clientId, clientSecret: oidc.clientSecret, sender: setting.value.sender };
  }
  cached = { at: Date.now(), value };
  return value;
}

let token: { key: string; value: string; expires: number } | null = null;

async function accessToken(m: GraphMailer): Promise<string> {
  const key = `${m.tenant}:${m.clientId}`;
  if (token && token.key === key && token.expires > Date.now() + 60_000) return token.value;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(m.tenant)}/oauth2/v2.0/token`, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: m.clientId, client_secret: m.clientSecret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  });
  const json = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !json.access_token) throw new Error(`Microsoft sign-in for email failed: ${(json.error_description ?? `HTTP ${res.status}`).split("\r\n")[0]}`);
  token = { key, value: json.access_token, expires: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return token.value;
}

export async function sendViaGraph(m: GraphMailer, to: string, subject: string, text: string): Promise<void> {
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(m.sender)}/sendMail`, {
    method: "POST", signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${await accessToken(m)}`, "content-type": "application/json" },
    body: JSON.stringify({ message: { subject, body: { contentType: "Text", content: text }, toRecipients: [{ emailAddress: { address: to } }] }, saveToSentItems: false }),
  });
  if (res.status !== 202) {
    const json = await res.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    const hint = res.status === 403 ? " Grant the app the Microsoft Graph application permission Mail.Send with admin consent." : res.status === 404 ? " Check the sender mailbox exists in this tenant." : "";
    throw new Error(`Microsoft Graph rejected the email (${json.error?.code ?? `HTTP ${res.status}`}): ${json.error?.message ?? ""}${hint}`.trim());
  }
}
