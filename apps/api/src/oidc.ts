/**
 * OpenID Connect sign-in (spec §7), incl. Microsoft Entra ID.
 *
 * Authorization-code flow with PKCE. The id_token is verified against the
 * provider's JWKS (RS256), issuer, audience, expiry and nonce. The verifier is
 * pure (JWKS passed in) so it can be unit-tested. A matched (by verified email)
 * Lodestar user is signed in; unknown emails are rejected unless auto-provision
 * is enabled — keeping the invite-only default.
 */
import { createHash, createPublicKey, createVerify, randomBytes } from "node:crypto";
import type { Sql } from "./db.js";
import { getSecret, putSecret, type MasterKey } from "./secrets.js";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  label: string;
  autoProvision: boolean;
}

export async function getOidcConfig(sql: Sql, mk: MasterKey): Promise<OidcConfig | null> {
  const raw = await getSecret(sql, mk, "oidc.config");
  return raw ? (JSON.parse(raw.toString()) as OidcConfig) : null;
}
export async function saveOidcConfig(sql: Sql, mk: MasterKey, cfg: OidcConfig) {
  await putSecret(sql, mk, "oidc.config", Buffer.from(JSON.stringify(cfg)));
}

export const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface Pkce {
  verifier: string;
  challenge: string;
}
export function pkce(): Pkce {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
const discoCache = new Map<string, { at: number; value: Discovery }>();
const jwksCache = new Map<string, { at: number; value: Jwk[] }>();
const UA = { "user-agent": "Lodestar/0.1", accept: "application/json" };

export async function discover(issuer: string): Promise<Discovery> {
  const base = issuer.replace(/\/$/, "");
  const hit = discoCache.get(base);
  if (hit && Date.now() - hit.at < 60 * 60_000) return hit.value;
  const res = await fetch(`${base}/.well-known/openid-configuration`, { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`OIDC discovery failed (HTTP ${res.status}) for ${base}.`);
  const d = (await res.json()) as Discovery;
  if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri) throw new Error("OIDC discovery document is missing endpoints.");
  discoCache.set(base, { at: Date.now(), value: d });
  return d;
}

export interface Jwk {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}
export async function fetchJwks(jwksUri: string): Promise<Jwk[]> {
  const hit = jwksCache.get(jwksUri);
  if (hit && Date.now() - hit.at < 60 * 60_000) return hit.value;
  const res = await fetch(jwksUri, { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Couldn't fetch the OIDC signing keys (HTTP ${res.status}).`);
  const keys = ((await res.json()) as { keys: Jwk[] }).keys ?? [];
  jwksCache.set(jwksUri, { at: Date.now(), value: keys });
  return keys;
}

export function authorizeUrl(d: Discovery, cfg: OidcConfig, opts: { redirectUri: string; state: string; nonce: string; challenge: string }): string {
  const p = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: opts.redirectUri,
    scope: "openid email profile",
    state: opts.state,
    nonce: opts.nonce,
    code_challenge: opts.challenge,
    code_challenge_method: "S256",
  });
  return `${d.authorization_endpoint}?${p}`;
}

export async function exchangeCode(d: Discovery, cfg: OidcConfig, opts: { code: string; redirectUri: string; verifier: string }): Promise<{ id_token: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.verifier,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await fetch(d.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(10_000) });
  const json = (await res.json().catch(() => ({}))) as { id_token?: string; error_description?: string; error?: string };
  if (!res.ok || !json.id_token) throw new Error(`Token exchange failed: ${json.error_description ?? json.error ?? `HTTP ${res.status}`}`);
  return { id_token: json.id_token };
}

/**
 * Matches an id_token issuer against the expected one. Microsoft Entra's
 * multi-tenant discovery issuer contains a `{tenantid}` placeholder that the real
 * token fills with the tenant GUID, so that segment is matched as a wildcard.
 */
export function issuerMatches(expected: string, actual: string): boolean {
  const e = expected.replace(/\/$/, "");
  const a = actual.replace(/\/$/, "");
  if (!e.includes("{tenantid}")) return e === a;
  const re = new RegExp("^" + e.split("{tenantid}").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[0-9a-fA-F-]+") + "$");
  return re.test(a);
}

export interface IdClaims {
  email: string;
  sub: string;
  name: string | null;
}

/** Verifies an id_token against the JWKS, issuer, audience, expiry and nonce. Pure. */
export function verifyIdToken(idToken: string, opts: { jwks: Jwk[]; issuer: string; clientId: string; nonce: string; now?: number }): IdClaims {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed id_token.");
  const [h, p, sig] = parts as [string, string, string];
  const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg: string; kid?: string };
  if (header.alg !== "RS256") throw new Error(`Unsupported id_token algorithm ${header.alg}.`);
  const jwk = opts.jwks.find((k) => (header.kid ? k.kid === header.kid : true) && k.kty === "RSA");
  if (!jwk) throw new Error("No matching signing key for the id_token.");
  const key = createPublicKey({ key: jwk as never, format: "jwk" });
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(key, Buffer.from(sig, "base64url"));
  if (!ok) throw new Error("id_token signature is invalid.");

  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const iss = String(claims.iss ?? "").replace(/\/$/, "");
  if (!issuerMatches(opts.issuer, iss)) throw new Error("id_token issuer mismatch.");
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(opts.clientId) : aud === opts.clientId;
  if (!audOk) throw new Error("id_token audience mismatch.");
  if (typeof claims.exp === "number" && claims.exp < now - 60) throw new Error("id_token has expired.");
  if (claims.nonce !== opts.nonce) throw new Error("id_token nonce mismatch.");

  const emailRaw = (claims.email as string) ?? (typeof claims.preferred_username === "string" && claims.preferred_username.includes("@") ? (claims.preferred_username as string) : null);
  if (!emailRaw) throw new Error("The provider didn't return an email address.");
  if (claims.email_verified === false) throw new Error("Your email isn't verified with the identity provider.");
  return { email: emailRaw.toLowerCase(), sub: String(claims.sub ?? ""), name: (claims.name as string) ?? null };
}
