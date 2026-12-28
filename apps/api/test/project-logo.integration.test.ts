import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string, projectId: string;
const base = () => `/api/v1/organizations/${orgId}`;
const png = (extra = "a") => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(extra)]);

const send = (method: "PUT" | "DELETE", body?: Buffer, type = "image/png", cookie = owner.cookie, id = projectId) => t.app.inject({
  method, url: `${base()}/projects/${id}/logo`, ...(body ? { payload: body } : {}),
  headers: { cookie, "x-arcten-csrf": "1", ...(body ? { "content-type": type } : {}) },
});
const fetchLogo = (url: string, cookie = owner.cookie) => t.app.inject({ method: "GET", url, headers: { cookie } });

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "Harbour" })).body.id;
});
afterAll(() => t.close());

describe("project logos", () => {
  it("has no logo to begin with", async () => {
    expect((await owner.get(`${base()}/projects/${projectId}`)).body.logoUrl).toBeNull();
    expect((await owner.get(`${base()}/projects/${projectId}/logo`)).status).toBe(404);
  });

  it("saves a logo, serves the same bytes and shows it wherever projects are listed", async () => {
    const put = await send("PUT", png());
    expect(put.statusCode).toBe(200);
    const url = put.json().logoUrl as string;
    const got = await fetchLogo(url);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    expect(got.headers["cache-control"]).toContain("immutable");
    expect(got.rawPayload.equals(png())).toBe(true);
    expect((await owner.get(`${base()}/projects`)).body.items[0].logoUrl).toBe(url);
    expect((await owner.get(`${base()}/overview`)).body.recentProjects[0].logoUrl).toBe(url);
  });

  it("gives a changed logo a new address, and doesn't let the old address be kept", async () => {
    const before = (await owner.get(`${base()}/projects/${projectId}`)).body;
    const after = (await send("PUT", png("b"))).json();
    expect(after.logoUrl).not.toBe(before.logoUrl);
    // An edit form that is already open can still be saved.
    expect(after.resourceVersion).toBe(before.resourceVersion);
    expect((await fetchLogo(before.logoUrl)).headers["cache-control"]).toBe("no-store");
  });

  it("goes by the image's bytes, not by the type it claims", async () => {
    const svg = await send("PUT", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"), "image/svg+xml");
    expect(svg.statusCode).toBe(400);
    expect((await send("PUT", Buffer.from("<html></html>"))).statusCode).toBe(400);
    expect((await send("PUT", Buffer.concat([png(), Buffer.alloc(1024 * 1024)]))).statusCode).toBe(413);
    expect((await fetchLogo((await owner.get(`${base()}/projects/${projectId}`)).body.logoUrl)).rawPayload.equals(png("b"))).toBe(true);
  });

  it("keeps people outside the organisation, and other organisations' projects, away", async () => {
    expect((await send("PUT", png(), "image/png", "")).statusCode).toBe(401);
    expect((await fetchLogo(`${base()}/projects/${projectId}/logo`, "")).statusCode).toBe(401);
    const otherOrg = crypto.randomUUID(), other = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, slug, name) VALUES (${otherOrg}, 'other', 'Other')`;
    await t.sql`INSERT INTO projects (id, organization_id, slug, name) VALUES (${other}, ${otherOrg}, 'secret', 'Secret')`;
    expect((await send("PUT", png(), "image/png", owner.cookie, other)).statusCode).toBe(404);
    expect((await send("DELETE", undefined, "", owner.cookie, other)).statusCode).toBe(404);
    expect((await owner.get(`${base()}/projects/${other}/logo`)).status).toBe(404);
  });

  it("lets someone who can only view projects see the logo but not change it", async () => {
    await t.sql`UPDATE users SET platform_role = 'none'`;
    await t.sql`UPDATE organization_memberships SET role = 'viewer' WHERE organization_id = ${orgId}`;
    expect((await owner.get(`${base()}/projects/${projectId}/logo`)).status).toBe(200);
    expect((await send("PUT", png())).statusCode).toBe(403);
    expect((await send("DELETE")).statusCode).toBe(403);
    await t.sql`UPDATE organization_memberships SET role = 'org_admin' WHERE organization_id = ${orgId}`;
  });

  it("removes the logo", async () => {
    expect((await send("DELETE")).statusCode).toBe(204);
    expect((await owner.get(`${base()}/projects/${projectId}`)).body.logoUrl).toBeNull();
    expect((await send("DELETE")).statusCode).toBe(204);
  });
});
