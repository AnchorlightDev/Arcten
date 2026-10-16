import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuerMatches, pkce, verifyIdToken, type Jwk } from "../src/oidc.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as object), kid: "test-1", alg: "RS256", use: "sig" } as Jwk;
const b64url = (x: string) => Buffer.from(x).toString("base64url");

function token(payload: Record<string, unknown>, kid = "test-1"): string {
  const h = b64url(JSON.stringify({ alg: "RS256", kid }));
  const p = b64url(JSON.stringify(payload));
  const sig = createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey).toString("base64url");
  return `${h}.${p}.${sig}`;
}

const ISSUER = "https://login.example.com/tenant";
const CLIENT = "client-abc";
const now = 1_800_000_000_000;
const base = { iss: ISSUER, aud: CLIENT, exp: Math.floor(now / 1000) + 3600, nonce: "n0nce", sub: "u1", email: "ben@anchorlight.dev", email_verified: true, name: "Ben" };
const opts = { jwks: [jwk], issuer: ISSUER, clientId: CLIENT, nonce: "n0nce", now };

describe("verifyIdToken", () => {
  it("accepts a valid token and returns the email", () => {
    expect(verifyIdToken(token(base), opts)).toMatchObject({ email: "ben@anchorlight.dev", sub: "u1", name: "Ben" });
  });
  it("accepts an array audience containing the client", () => {
    expect(verifyIdToken(token({ ...base, aud: ["other", CLIENT] }), opts).email).toBe("ben@anchorlight.dev");
  });
  it("rejects a wrong nonce, audience, issuer and expiry", () => {
    expect(() => verifyIdToken(token({ ...base, nonce: "bad" }), opts)).toThrow(/nonce/i);
    expect(() => verifyIdToken(token({ ...base, aud: "someone-else" }), opts)).toThrow(/audience/i);
    expect(() => verifyIdToken(token({ ...base, iss: "https://evil" }), opts)).toThrow(/issuer/i);
    expect(() => verifyIdToken(token({ ...base, exp: Math.floor(now / 1000) - 3600 }), opts)).toThrow(/expired/i);
  });
  it("rejects a tampered signature and unverified email", () => {
    const t = token(base);
    expect(() => verifyIdToken(t.slice(0, -4) + "AAAA", opts)).toThrow(/signature/i);
    expect(() => verifyIdToken(token({ ...base, email_verified: false }), opts)).toThrow(/verified/i);
  });
  it("falls back to preferred_username when it looks like an email", () => {
    const { email, ...noEmail } = base;
    void email;
    expect(verifyIdToken(token({ ...noEmail, preferred_username: "upn@anchorlight.dev" }), opts).email).toBe("upn@anchorlight.dev");
  });
});

describe("Microsoft Entra multi-tenant issuer", () => {
  const tmpl = "https://login.microsoftonline.com/{tenantid}/v2.0";
  const real = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
  it("matches the real tenant issuer against the {tenantid} template", () => {
    expect(issuerMatches(tmpl, real)).toBe(true);
    expect(issuerMatches(tmpl, "https://login.microsoftonline.com/0a1b2c/v2.0")).toBe(true); // any GUID-shaped tenant
    expect(issuerMatches(tmpl, "https://evil.example.com/x/v2.0")).toBe(false);
    expect(issuerMatches("https://exact.example/t", "https://exact.example/t")).toBe(true);
    expect(issuerMatches("https://exact.example/t", "https://exact.example/other")).toBe(false);
  });
  it("verifies an Entra token whose iss has the real tenant GUID", () => {
    const t = token({ ...base, iss: real });
    expect(verifyIdToken(t, { ...opts, issuer: tmpl }).email).toBe("ben@anchorlight.dev");
  });
});

describe("pkce", () => {
  it("produces a verifier and a different S256 challenge", () => {
    const p = pkce();
    expect(p.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(p.challenge).not.toBe(p.verifier);
  });
});
