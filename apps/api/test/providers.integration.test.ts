import { createServer, type Server } from "node:http";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderRunnerClient } from "@arcten/core/provider-runner";
import { migrationWorker } from "../../worker/src/migration-worker.js";
import { providerSyncWorker } from "../../worker/src/provider-sync.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

const SOCKET = path.join(tmpdir(), `runner-${process.pid}.sock`);
const SERVER = "11111111-2222-4333-8444-555555555555";
const server = {
  id: SERVER, name: "Lobby", game: "Minecraft", software: "Paper", version: "1.21", edition: "java", status: "online",
  address: "192.0.2.10", port: 20879, region: "Melbourne", memoryMb: 1024, cpuCores: 3, playersOnline: 11, maxPlayers: 500,
};

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let base: string;
let projectId: string;
let connectionId: string;
let bindingId: string;
let runner: Server;
/** What the pretend runner answers, by "METHOD path" with IDs shortened, and what it was asked. */
let answers: Record<string, [number, unknown]>;
let asked: string[] = [];
const error = (code: string, message = code): [number, unknown] => [code === "not_signed_in" ? 401 : 502, { error: { code, message } }];

beforeAll(async () => {
  runner = createServer((req, res) => {
    const key = `${req.method} ${req.url!.replace(connectionId ?? "-", ":c").replace(SERVER, ":s")}`;
    asked.push(key);
    const [status, body] = answers[key] ?? [400, { error: { code: "bad_request", message: `no answer for ${key}` } }];
    res.writeHead(status).end(JSON.stringify(body));
  });
  await rm(SOCKET, { force: true });
  await new Promise<void>((r) => runner.listen(SOCKET, r));
  t = await setupTestApp({ providerRunnerSocket: SOCKET });
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  base = `/api/v1/organizations/${s.body.organizationId}`;
  projectId = (await owner.post(`${base}/projects`, { name: "Network" })).body.id;
  answers = {
    "POST /shockbyte/:c/login": [200, { verificationUri: "https://auth.shockbyte.com/realms/shockbyte/device", userCode: "ABCD-EFGH", expiresInSeconds: 600 }],
    "GET /shockbyte/:c/login": [200, { state: "pending", account: null, error: null }],
    "GET /shockbyte/:c/account": [200, { account: "ann" }],
    "GET /shockbyte/:c/servers?details=1": [200, { servers: [server] }],
    "GET /shockbyte/:c/servers": [200, { servers: [server] }],
    "GET /shockbyte/:c/servers/:s": [200, server],
    "POST /shockbyte/:c/servers/:s/restart": [200, { ok: true }],
    "DELETE /shockbyte/:c": [200, { ok: true }],
  };
});
afterAll(async () => {
  await t.close();
  await new Promise((r) => runner.close(r));
});

const status = async () => (await owner.get(`${base}/providers/connections`)).body.find((c: { id: string }) => c.id === connectionId)?.status;

describe("Shockbyte connections", () => {
  it("connects with a link and code, without storing or returning any credential", async () => {
    // A program path in the request must be ignored: it used to choose what Arcten ran.
    const created = await owner.post(`${base}/providers/connections`, { providerType: "shockbyte", label: "Main", cliPath: "/bin/sh" });
    expect(created.status).toBe(201);
    connectionId = created.body.id;
    const start = await owner.post(`${base}/providers/connections/${connectionId}/auth/device/start`);
    expect(start.body).toMatchObject({ userCode: "ABCD-EFGH", expiresIn: 600 });
    const poll = () => owner.post(`${base}/providers/connections/${connectionId}/auth/device/poll`);
    expect((await poll()).body.status).toBe("pending");
    answers["GET /shockbyte/:c/login"] = [200, { state: "connected", account: "ann", error: null }];
    expect((await poll()).body).toEqual({ status: "connected", error: null });
    expect(await status()).toBe("connected");
    const [row] = await t.sql`SELECT account_name, encrypted_auth FROM hosting_provider_connections WHERE id = ${connectionId}`;
    expect(row).toMatchObject({ account_name: "ann", encrypted_auth: null });
  });

  it("discovers servers, repeatedly, before they belong to a project", async () => {
    for (let i = 0; i < 2; i++) {
      const r = await owner.post(`${base}/providers/connections/${connectionId}/discover`);
      expect(r.status).toBe(200);
      expect(r.body).toHaveLength(1);
      expect(r.body[0].providerType).toBe("shockbyte");
      bindingId = r.body[0].id;
    }
    const list = await owner.get(`${base}/providers/servers?connectionId=${connectionId}`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ name: "Lobby", providerType: "shockbyte", gameType: "minecraft", software: "Paper", version: "1.21", edition: "java", location: "Melbourne", allocatedMemoryMb: 1024, address: "192.0.2.10", port: 20879, status: "online", playersOnline: 11, playersMax: 500 });
  });

  it("keeps status and players current, and stops trusting them once updates stop", async () => {
    const shown = async () => { const [s] = (await owner.get(`${base}/providers/servers`)).body; return [s.status, s.playersOnline, s.playersMax, s.location]; };
    const sync = async () => {
      await t.sql`UPDATE hosting_provider_connections SET last_sync_at = now() - interval '2 minutes' WHERE id = ${connectionId}`;
      return providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET))();
    };
    answers["GET /shockbyte"] = [200, { connections: [] }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, playersOnline: 4 }] }];
    expect(await sync()).toMatchObject({ synced: 1, errors: 0 });
    await sync();
    expect(await shown()).toEqual(["online", 4, 500, "Melbourne"]);
    const [history] = await t.sql`SELECT count(*)::int AS n FROM provider_sync_history WHERE connection_id = ${connectionId}`;
    expect(history!.n).toBe(1);
    await t.sql`UPDATE external_server_bindings SET last_seen_at = now() - interval '11 minutes' WHERE id = ${bindingId}`;
    expect(await shown()).toEqual(["unknown", null, 500, "Melbourne"]);
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [server] }];
    await sync();
  });

  it("sends power actions and reports a provider's refusal", async () => {
    const power = (action: string) => owner.post(`${base}/providers/servers/${bindingId}/power`, { action });
    expect((await power("restart")).body).toEqual({ success: true, error: null });
    expect((await owner.get(`${base}/providers/servers`)).body[0].status).toBe("restarting");
    answers["POST /shockbyte/:c/servers/:s/stop"] = error("provider_error", "Server is locked");
    expect((await power("stop")).body).toEqual({ success: false, error: "Server is locked" });
    expect((await power("delete")).status).toBe(400);
  });

  it("says plainly which features aren't available yet", async () => {
    const r = await owner.get(`${base}/providers/servers/${bindingId}/files`);
    expect(r.status).toBe(501);
    expect(r.body.error.message).toMatch(/isn't available in Arcten yet/);
  });

  it("asks for a new sign-in when the login expires, but not when Shockbyte is having trouble", async () => {
    answers["GET /shockbyte/:c/account"] = error("provider_error", "Panel is down");
    expect((await owner.post(`${base}/providers/connections/${connectionId}/validate`)).status).toBe(502);
    expect(await status()).toBe("connected");
    answers["GET /shockbyte/:c/servers/:s"] = error("not_signed_in", "Sign in again.");
    expect((await owner.get(`${base}/providers/servers/${bindingId}/details`)).status).toBe(409);
    expect(await status()).toBe("authentication_required");
    answers["GET /shockbyte/:c/account"] = [200, { account: "ann" }];
    expect((await owner.post(`${base}/providers/connections/${connectionId}/validate`)).body.valid).toBe(true);
    expect(await status()).toBe("connected");
  });

  it("keeps organisations apart", async () => {
    const other = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, name, slug) VALUES (${other}, 'Other', 'other')`;
    asked = [];
    for (const [method, p] of [["post", "auth/device/start"], ["post", "auth/device/poll"], ["post", "validate"], ["post", "discover"]] as const) {
      expect((await owner[method](`/api/v1/organizations/${other}/providers/connections/${connectionId}/${p}`)).status).toBe(404);
    }
    expect((await owner.del(`/api/v1/organizations/${other}/providers/connections/${connectionId}`)).status).toBe(404);
    expect((await owner.post(`/api/v1/organizations/${other}/providers/servers/${bindingId}/power`, { action: "stop" })).status).toBe(404);
    const stranger = client(t.app);
    expect((await stranger.post(`${base}/providers/connections/${connectionId}/auth/device/start`)).status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("doesn't import servers yet, since Arcten couldn't control them", async () => {
    const r = await owner.post(`${base}/providers/servers/${bindingId}/import`, { projectId });
    expect(r.status).toBe(501);
    expect(await t.sql`SELECT 1 FROM minecraft_servers`).toHaveLength(0);
  });

  it("background sync updates servers, keeps missing ones, and removes logins without a connection", async () => {
    const orphan = crypto.randomUUID();
    const sync = providerSyncWorker(t.sql, new ProviderRunnerClient(SOCKET));
    answers["GET /shockbyte"] = [200, { connections: [connectionId, orphan] }];
    answers[`DELETE /shockbyte/${orphan}`] = [200, { ok: true }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [{ ...server, name: "Renamed" }] }];
    const due = () => t.sql`UPDATE hosting_provider_connections SET last_sync_at = NULL`;
    asked = [];
    await due();
    expect(await sync()).toEqual({ synced: 1, errors: 0, removed: 1 });
    expect(asked).not.toContain("DELETE /shockbyte/:c");
    answers["GET /shockbyte"] = [200, { connections: [] }];
    answers["GET /shockbyte/:c/servers"] = [200, { servers: [] }];
    await due();
    await sync();
    expect((await owner.get(`${base}/providers/servers`)).body.map((s: { name: string }) => s.name)).toEqual(["Renamed"]);
    answers["GET /shockbyte/:c/servers"] = error("not_signed_in");
    await due();
    expect(await sync()).toMatchObject({ errors: 1 });
    expect(await status()).toBe("authentication_required");
  });

  it("fails a started migration instead of claiming it copied anything", async () => {
    const id = crypto.randomUUID();
    const [org] = await t.sql`SELECT id FROM organizations WHERE slug <> 'other'`;
    await t.sql`INSERT INTO server_migrations (id, organization_id, project_id, migration_type, status) VALUES (${id}, ${org!.id}, ${projectId}, 'backup_based', 'transferring')`;
    await migrationWorker(t.sql)();
    const [m] = await t.sql`SELECT status, failure_reason FROM server_migrations WHERE id = ${id}`;
    expect(m).toMatchObject({ status: "failed" });
    expect(m!.failure_reason).toMatch(/nothing was transferred/);
  });

  it("signs out when a connection is removed", async () => {
    asked = [];
    expect((await owner.del(`${base}/providers/connections/${connectionId}`)).status).toBe(204);
    expect(asked).toEqual(["DELETE /shockbyte/:c"]);
    expect(await status()).toBeUndefined();
  });
});
