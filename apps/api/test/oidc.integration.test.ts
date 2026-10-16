import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;

const base = () => `/api/v1/organizations/${orgId}`;
async function addMember(email: string) {
  const inv = await owner.post(`${base()}/invitations`, { email, role: "developer" });
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: email.split("@")[0], password: "another correct horse" });
  return c;
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
});
afterAll(() => t.close());

describe("OIDC", () => {
  it("reports disabled until configured and exposes the redirect URI to admins", async () => {
    expect((await owner.get("/api/v1/auth/oidc")).body).toMatchObject({ enabled: false });
    const s = await owner.get("/api/v1/settings/oidc");
    expect(s.body).toMatchObject({ configured: false });
    expect(s.body.redirectUri).toContain("/api/v1/auth/oidc/callback");
  });

  it("restricts configuration to platform administrators", async () => {
    const m = await addMember("dev@anchorlight.dev");
    expect((await m.get("/api/v1/settings/oidc")).status).toBe(403);
    expect((await m.put("/api/v1/settings/oidc", { issuer: "https://login.example.com", clientId: "x", clientSecret: "y" })).status).toBe(403);
  });

  it("start is unavailable when not configured", async () => {
    expect((await owner.get("/api/v1/auth/oidc/start")).status).toBe(404);
  });

  it("callback without state redirects back to login with an error", async () => {
    const r = await owner.get("/api/v1/auth/oidc/callback");
    expect(r.status).toBe(302);
    expect(r.headers.location).toContain("/login?oidc_error=missing_parameters");
  });
});
