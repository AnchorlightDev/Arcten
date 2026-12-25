import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let serverId: string;
let ownerId: string;

const base = () => `/api/v1/organizations/${orgId}`;
const GiB = 1024 ** 3;

async function addMember(email: string, role = "viewer") {
  const inv = await owner.post(`${base()}/invitations`, { email, role });
  const c = client(t.app);
  await c.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: email.split("@")[0], password: "another correct horse" });
  const list = await owner.get(`${base()}/members`);
  return { id: list.body.members.find((m: { email: string }) => m.email === email).userId, client: c };
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  orgId = s.body.organizationId;
  ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  projectId = (await owner.post(`${base()}/projects`, { name: "Crafting For Christ" })).body.id;

  const nodeId = crypto.randomUUID();
  // Node is offline so the route skips the live agent dispatch; facts still carry the SFTP host key.
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'disconnected',
                      ${t.sql.json({ cpuCores: 4, memoryTotalBytes: 8 * GiB, sftpPort: 2022, sftpFingerprint: "SHA256:abc123" } as never)},
                      ${t.sql.json({ diskFreeBytes: 100 * GiB } as never)}, '203.0.113.9')`;
  serverId = crypto.randomUUID();
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, jar_url, jar_checksum, java_version,
       memory_bytes, cpu_millis, port, eula_accepted_at, eula_accepted_by, node_id, observed_state)
      VALUES (${serverId}, ${projectId}, ${orgId}, 'Survival', 'survival', 'paper', '1.21', 'https://x/y.jar', 'sha256:deadbeef', 21,
              ${2 * GiB}, 2000, 25565, now(), ${ownerId}, ${nodeId}, 'running')`;
});
afterAll(() => t.close());

describe("SFTP credentials", () => {
  it("shows access details with the node's host key", async () => {
    const r = await owner.get(`${base()}/minecraft/${serverId}/sftp`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ host: "203.0.113.9", port: 2022, fingerprint: "SHA256:abc123", nodeOnline: false });
    expect(r.body.credentials).toEqual([]);
  });

  it("creates a credential, returns the password once, and stores only its hash", async () => {
    const created = await owner.post(`${base()}/minecraft/${serverId}/sftp/credentials`, { label: "Ben's laptop", readOnly: true });
    expect(created.status).toBe(201);
    expect(created.body.username).toMatch(/^ls-[a-f0-9]{10}$/);
    expect(created.body.password).toBeTruthy();

    const [row] = await t.sql<{ password_sha256: string }[]>`SELECT password_sha256 FROM sftp_credentials WHERE id = ${created.body.id}`;
    expect(row!.password_sha256).toBe(createHash("sha256").update(created.body.password).digest("hex"));

    const list = await owner.get(`${base()}/minecraft/${serverId}/sftp`);
    expect(list.body.credentials).toHaveLength(1);
    expect(list.body.credentials[0]).toMatchObject({ label: "Ben's laptop", readOnly: true, hasPassword: true });
  });

  it("revokes a credential and queues its removal from an offline node", async () => {
    const c = await owner.post(`${base()}/minecraft/${serverId}/sftp/credentials`, {});
    const del = await owner.del(`${base()}/minecraft/${serverId}/sftp/credentials/${c.body.id}`);
    expect(del.status).toBe(202);
    expect(del.body.status).toBe("revocation_pending");
    const [op] = await t.sql<{ kind: string; params: { credentials: { username: string; serverId: string }[] } }[]>`
      SELECT kind, params FROM operations WHERE id = ${del.body.operationId}`;
    expect(op!.kind).toBe("sftp.sync");
    // The other active credential is still sent; the revoked one isn't.
    expect(op!.params.credentials).toHaveLength(1);
    expect(op!.params.credentials[0]!.serverId).toBe(serverId);
    expect(op!.params.credentials[0]!.username).not.toBe(c.body.username);
    const again = await owner.del(`${base()}/minecraft/${serverId}/sftp/credentials/${c.body.id}`);
    expect(again.status).toBe(404);
  });

  it("enforces SFTP permissions via the access resolver", async () => {
    const m = await addMember("dev@anchorlight.dev", "viewer");

    // A plain viewer has neither sftp.access nor sftp.manage.
    expect((await m.client.get(`${base()}/minecraft/${serverId}/sftp`)).status).toBe(403);
    expect((await m.client.post(`${base()}/minecraft/${serverId}/sftp/credentials`, {})).status).toBe(403);

    // Grant them Service Administrator on this server → both work.
    await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: m.id }, roleKey: "service_admin", scopeType: "minecraft_server", scopeId: serverId });
    expect((await m.client.get(`${base()}/minecraft/${serverId}/sftp`)).status).toBe(200);
    expect((await m.client.post(`${base()}/minecraft/${serverId}/sftp/credentials`, { label: "dev" })).status).toBe(201);
  });
});
