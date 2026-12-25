/**
 * Shockbyte device sign-in (OAuth 2.0 Device Authorization Grant, RFC 8628).
 * Shockbyte's login server requires PKCE here too: the challenge goes with the
 * start request and the matching verifier with every poll.
 */
export const SHOCKBYTE_CLIENT_ID = "panel-cli";
const OIDC_BASE = "https://auth.shockbyte.com/realms/shockbyte/protocol/openid-connect";
export const SHOCKBYTE_DEVICE_URL = `${OIDC_BASE}/auth/device`;
export const SHOCKBYTE_OIDC_TOKEN_URL = `${OIDC_BASE}/token`;
const TIMEOUT_MS = 20_000;

/** Names Arcten honestly on every Shockbyte request, so Shockbyte can recognise and allow it. */
export const SHOCKBYTE_HEADERS = { "User-Agent": "Arcten/1.1 (self-hosted control plane)", Accept: "application/json" };

export const SHOCKBYTE_BLOCKED_MESSAGE = "Shockbyte's firewall blocked this Arcten server. Ask Shockbyte support to allow it, then try again.";

/** True when Cloudflare answered with a browser check instead of passing the request to Shockbyte. */
export function isFirewallChallenge(res: Response): boolean {
  return res.headers.get("cf-mitigated") === "challenge";
}

function postForm(url: string, params: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { ...SHOCKBYTE_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export function requestDeviceCode(challenge: string): Promise<Response> {
  return postForm(SHOCKBYTE_DEVICE_URL, {
    client_id: SHOCKBYTE_CLIENT_ID,
    scope: "openid offline_access",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
}

export function requestDeviceToken(deviceCode: string, verifier: string): Promise<Response> {
  return postForm(SHOCKBYTE_OIDC_TOKEN_URL, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: SHOCKBYTE_CLIENT_ID,
    device_code: deviceCode,
    code_verifier: verifier,
  });
}
