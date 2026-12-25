import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { githubManifest } from "../src/github.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

describe("githubManifest", () => {
  it("points GitHub at Arcten's webhook and callback, read-only on push", () => {
    const m = githubManifest("https://panel.test/", "Arcten");
    expect(m.hook_attributes.url).toBe("https://panel.test/api/v1/github/webhook");
    expect(m.redirect_url).toBe("https://panel.test/settings/integrations/github/app-callback");
    expect(m.default_permissions).toEqual({ contents: "read", metadata: "read" });
    expect(m.default_events).toEqual(["push"]);
    expect(m.public).toBe(true); // installable on other GitHub accounts; each owner still has to approve it
  });
});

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

describe("Ungrouped project", () => {
  it("is created on first use, is idempotent, and is hidden from the Projects list", async () => {
    const first = await owner.post(`${base()}/projects/ensure-ungrouped`);
    expect(first.status).toBe(200);
    expect(first.body.name).toBe("Ungrouped");
    const again = await owner.post(`${base()}/projects/ensure-ungrouped`);
    expect(again.body.id).toBe(first.body.id);

    await owner.post(`${base()}/projects`, { name: "Real Project" });
    const list = await owner.get(`${base()}/projects`);
    expect(list.body.items.some((p: { id: string }) => p.id === first.body.id)).toBe(false);
    expect(list.body.items.some((p: { name: string }) => p.name === "Real Project")).toBe(true);
  });

});

describe("workspace branding", () => {
  it("sets an accent colour and logo, surfaced on /auth/me, and validates input", async () => {
    const ok = await owner.patch(`${base()}`, { name: "Anchorlight", brandColor: "#aabbcc", logoUrl: "https://cdn.test/logo.png" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ brandColor: "#aabbcc", logoUrl: "https://cdn.test/logo.png" });

    const me = await owner.get("/api/v1/auth/me");
    expect(me.body.organizations[0]).toMatchObject({ brandColor: "#aabbcc", logoUrl: "https://cdn.test/logo.png" });

    expect((await owner.patch(`${base()}`, { brandColor: "red" })).status).toBe(400);
    expect((await owner.patch(`${base()}`, { logoUrl: "http://insecure/logo.png" })).status).toBe(400);

    // Clearing works.
    const cleared = await owner.patch(`${base()}`, { brandColor: null, logoUrl: "" });
    expect(cleared.body).toMatchObject({ brandColor: null, logoUrl: null });
  });

  it("requires org.members.manage", async () => {
    const m = await addMember("brandviewer@anchorlight.dev");
    expect((await m.patch(`${base()}`, { name: "Hijack" })).status).toBe(403);
  });
});

describe("GitHub App automatic setup", () => {
  it("returns a manifest and the GitHub create URL for platform admins", async () => {
    const r = await owner.post("/api/v1/settings/github/manifest", { name: "Arcten" });
    expect(r.status).toBe(200);
    expect(r.body.postUrl).toContain("https://github.com/settings/apps/new?state=");
    expect(JSON.parse(r.body.manifest).redirect_url).toContain("/settings/integrations/github/app-callback");

    const org = await owner.post("/api/v1/settings/github/manifest", { organization: "anchorlight" });
    expect(org.body.postUrl).toContain("github.com/organizations/anchorlight/settings/apps/new");
  });

  it("refuses non-platform members and a bad exchange state", async () => {
    const m = await addMember("dev@anchorlight.dev");
    expect((await m.post("/api/v1/settings/github/manifest", {})).status).toBe(403);
    const bad = await owner.post("/api/v1/settings/github/manifest/exchange", { code: "abc", state: "not-a-valid-state" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("bad_state");
  });
});
