/**
 * Microsoft Graph email using the Entra ID SSO app (client credentials). The worker
 * delivers queued mail with its own copy of this logic; the API uses it for test sends.
 */
import { ApiError } from "./http.js";

export function entraTenant(issuer: string): string | null {
  const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i.exec(issuer.trim());
  if (!m || ["common", "organizations", "consumers"].includes(m[1]!.toLowerCase())) return null;
  return m[1]!;
}

export async function sendGraphMail(cfg: { tenant: string; clientId: string; clientSecret: string; sender: string }, to: string, subject: string, text: string) {
  const tokenRes = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  }).catch((e: Error) => { throw new ApiError(502, "graph_unreachable", `Couldn't reach Microsoft sign-in (${e.message}).`); });
  const tok = await tokenRes.json().catch(() => ({})) as { access_token?: string; error_description?: string };
  if (!tokenRes.ok || !tok.access_token) throw new ApiError(502, "graph_auth_failed", `Microsoft sign-in failed: ${(tok.error_description ?? `HTTP ${tokenRes.status}`).split("\r\n")[0]}`);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.sender)}/sendMail`, {
    method: "POST", signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ message: { subject, body: { contentType: "Text", content: text }, toRecipients: [{ emailAddress: { address: to } }] }, saveToSentItems: false }),
  }).catch((e: Error) => { throw new ApiError(502, "graph_unreachable", `Couldn't reach Microsoft Graph (${e.message}).`); });
  if (res.status !== 202) {
    const json = await res.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    const hint = res.status === 403 ? " Grant the app the Microsoft Graph application permission Mail.Send and give admin consent." : res.status === 404 ? " Check the sender mailbox exists in this tenant." : "";
    throw new ApiError(502, "graph_send_failed", `Microsoft Graph rejected the email (${json.error?.code ?? `HTTP ${res.status}`}): ${json.error?.message ?? ""}${hint}`.trim());
  }
}
