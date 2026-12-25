import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pkce } from "../src/oidc.js";
import { isFirewallChallenge, requestDeviceCode, requestDeviceToken } from "../src/providers/shockbyte-auth.js";

afterEach(() => vi.unstubAllGlobals());

function captureForm() {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
  return () => new URLSearchParams(String(fetchMock.mock.calls.at(-1)![1].body));
}

describe("Shockbyte device sign-in", () => {
  it("sends the PKCE challenge to start and its verifier with the device code to poll", async () => {
    const form = captureForm();
    const { verifier, challenge } = pkce();

    await requestDeviceCode(challenge);
    const start = form();
    expect(start.get("code_challenge_method")).toBe("S256");
    expect(start.has("code_verifier")).toBe(false);

    await requestDeviceToken("device-123", verifier);
    const poll = form();
    expect(poll.get("device_code")).toBe("device-123");
    const derived = createHash("sha256").update(poll.get("code_verifier")!).digest("base64url");
    expect(derived).toBe(start.get("code_challenge"));
  });

  it("tells a firewall challenge apart from a refusal by Shockbyte", () => {
    expect(isFirewallChallenge(new Response("<html>", { status: 403, headers: { "cf-mitigated": "challenge" } }))).toBe(true);
    expect(isFirewallChallenge(new Response("{}", { status: 403 }))).toBe(false);
  });
});
