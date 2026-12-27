/** Players and scheduled commands, on one of Arcten's own servers and one at a hosting provider. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RunnerError } from "@arcten/core/provider-runner";
import { onlineFrom, playerCommand } from "@arcten/core/minecraft-players";
import { evaluateAlerts } from "../../worker/src/alerts.js";
import { commandScheduleWorker } from "../../worker/src/command-schedules.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>, viewer: ReturnType<typeof client>;
let base: string, orgId: string, projectId: string, ownerId: string, nodeId: string, own: string, hosted: string, proxy: string;
let disk: Record<string, string>, sent: string[], refuse: string | null, stop = false;
/** Commands the pretend provider was sent, and whether it takes them. */
let atProvider: string[], providerDown = false;
/** Who the pretend servers say is on, and what they print about it. Null when they don't answer. */
let onOwn: string[] | null, onProxy: Record<string, string[]> | null;
const runner = { async consoleSend(_c: string, _s: string, command: string) { if (providerDown) throw new RunnerError("provider_error", "Panel is down"); atProvider.push(command); } } as never;

async function node() {
  while (!stop) {
    for (const o of await t.sql<{ id: string; kind: string; params: Record<string, string> }[]>`SELECT id, kind, params FROM operations WHERE status = 'queued' ORDER BY created_at`) {
      const file = o.kind === "mc.files.read" ? disk[o.params.path!] : undefined;
      if (o.kind === "mc.command") {
        sent.push(o.params.command!);
        const say = o.params.command === "minecraft:list uuids" && onOwn ? [`[12:00:00 INFO]: There are ${onOwn.length} of a max of 40 players online: ${onOwn.map((n) => `${n} (8667ba71-b85a-4004-af54-457a9734eed7)`).join(", ")}`]
          : o.params.command === "glist all" && onProxy ? [...Object.entries(onProxy).map(([s, n]) => `[12:00:00 INFO]: [${s}] (${n.length}): ${n.join(", ")}`), `[12:00:00 INFO]: ${Object.values(onProxy).flat().length} players are currently connected to the proxy.`] : [];
        for (const line of say) await t.sql`INSERT INTO minecraft_console_lines (server_id, seq, at, stream, line) SELECT ${o.params.serverId!}, coalesce(max(seq), 0) + 1, now(), 'stdout', ${line} FROM minecraft_console_lines WHERE server_id = ${o.params.serverId!}`;
      }
      const error = o.kind === "mc.files.read" && file === undefined ? "Not found." : refuse;
      const result = file === undefined ? {} : { size: file.length, base64: Buffer.from(file).toString("base64") };
      await t.sql`UPDATE operations SET status = ${error ? "failed" : "succeeded"}, finished_at = now(), result = ${t.sql.json(result)}, error = ${error} WHERE id = ${o.id}`;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app); viewer = client(t.app);
  orgId = (await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken })).body.organizationId;
  base = `/api/v1/organizations/${orgId}`;
  projectId = (await owner.post(`${base}/projects`, { name: "Games" })).body.id;
  ownerId = (await owner.get("/api/v1/auth/me")).body.user.id;
  const inv = await owner.post(`${base}/invitations`, { email: "viewer@example.com", role: "viewer" });
  await viewer.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Viewer", password: "another correct horse" });
  nodeId = crypto.randomUUID(); own = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, public_ip) VALUES (${nodeId}, 'mc-1', ${["minecraft"]}, 'connected', '203.0.113.9')`;
  await t.sql`INSERT INTO minecraft_servers
      (id, project_id, organization_id, name, slug, software, mc_version, build, jar_url, jar_checksum, java_version, memory_bytes, cpu_millis, port,
       eula_accepted_at, eula_accepted_by, node_id, observed_state, desired_state, observed_at, started_at, applied_at, players_online, players_max)
      VALUES (${own}, ${projectId}, ${orgId}, 'Lobby', 'lobby', 'paper', '1.21.4', '50', 'https://x/y.jar', 'sha256:dead', 21, 2147483648, 2000, 25570,
              now(), ${ownerId}, ${nodeId}, 'running', 'running', now(), now(), now(), 3, 40)`;
  const [c] = await t.sql`INSERT INTO hosting_provider_connections (organization_id, provider_type, label, status) VALUES (${orgId}, 'shockbyte', 'Main', 'connected') RETURNING id`;
  const add = async (name: string, software: string) => (await t.sql`
    INSERT INTO external_server_bindings (organization_id, connection_id, external_server_id, external_name, external_software, external_status, external_metadata, last_seen_at)
    VALUES (${orgId}, ${c!.id}, ${crypto.randomUUID()}, ${name}, ${software}, 'online', ${t.sql.json({ playersOnline: 0 })}, now()) RETURNING id`)[0]!.id as string;
  hosted = await add("Survival", "Paper"); proxy = await add("Proxy", "Velocity");
  void node().catch(() => {});
});
afterAll(async () => { stop = true; await t.close(); });
beforeEach(async () => {
  disk = {}; sent = []; onOwn = []; onProxy = {}; atProvider = []; refuse = null; providerDown = false;
  await t.sql`DELETE FROM minecraft_command_schedules`; await t.sql`DELETE FROM alerts`;
  await t.sql`UPDATE external_server_bindings SET external_status = 'online', last_seen_at = now(), external_metadata = '{"playersOnline": 0}'`;
});

describe("players", () => {
  const act = (body: Record<string, unknown>, who = owner) => who.post(`${base}/providers/players`, { servers: [own], ...body });

  it("puts the server's own lists together, and leaves its other settings alone", async () => {
    disk = {
      "/usercache.json": JSON.stringify([{ name: "Steve", uuid: "8667ba71-b85a-4004-af54-457a9734eed7" }, { name: "bad name; stop" }]),
      "/ops.json": JSON.stringify([{ name: "Alex" }]), "/whitelist.json": "not json",
      "/banned-players.json": JSON.stringify([{ name: "steve", reason: "Griefing" }]),
      "/server.properties": "rcon.password=hunter2\nwhite-list=true\n",
    };
    const r = await owner.get(`${base}/providers/servers/${own}/players`);
    expect(r.body).toEqual({
      supported: true, reason: null, running: true, network: false, allowlistOn: true,
      players: [
        { name: "Alex", uuid: null, operator: true, allowlisted: false, banned: false, banReason: null },
        { name: "Steve", uuid: "8667ba71-b85a-4004-af54-457a9734eed7", operator: false, allowlisted: false, banned: true, banReason: "Griefing" },
      ],
    });
    expect((await owner.get(`${base}/providers/servers/${proxy}/players`)).body).toMatchObject({ supported: false, reason: expect.stringContaining("proxy") });
  });

  it("sends one command per server and says which didn't take it", async () => {
    const r = await act({ action: "ban", player: "Steve", reason: "Griefing at spawn", servers: [own, own, proxy, crypto.randomUUID()] });
    expect(r.body.results.map((x: { sent: boolean }) => x.sent)).toEqual([true, false, false]);
    expect(sent).toEqual(["ban Steve Griefing at spawn"]);
    await act({ action: "allowlist_add", player: "Alex" }); await act({ action: "allowlist_on" }); await act({ action: "pardon", player: "Steve", reason: "ignored" });
    expect(sent.slice(1)).toEqual(["whitelist add Alex", "whitelist on", "pardon Steve"]);
    const [event] = await t.sql`SELECT target_type, metadata FROM audit_events WHERE action = 'minecraft.player.ban'`;
    expect(event).toMatchObject({ target_type: "minecraft_server", metadata: { player: "Steve", reason: "Griefing at spawn" } });
    await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${own}`;
    expect((await act({ action: "kick", player: "Steve" })).body.results[0]).toMatchObject({ sent: false, error: "The server isn't running." });
  });

  it("kicks only someone who is online, and says who that is", async () => {
    onOwn = ["Steve", ".Bedrock_1"];
    expect((await owner.get(`${base}/providers/servers/${own}/players/online`)).body).toEqual({ players: [{ name: "Steve", server: null }, { name: ".Bedrock_1", server: null }] });
    expect((await act({ action: "kick", player: "steve", reason: "Bye" })).body.results[0]).toMatchObject({ sent: true });
    onOwn = [".Bedrock_1"];
    expect((await act({ action: "kick", player: "Steve" })).body.results[0]).toMatchObject({ sent: false, error: "Steve isn't online here." });
    // Someone who joined after the last answer is found by asking again.
    onOwn = [".Bedrock_1", "Alex"];
    await new Promise((r) => setTimeout(r, 1_100));
    expect((await act({ action: "kick", player: "Alex" })).body.results[0]).toMatchObject({ sent: true });
    expect(sent.filter((c) => c.startsWith("kick"))).toEqual(["kick steve Bye", "kick Alex"]);
    expect((await viewer.get(`${base}/providers/servers/${own}/players/online`)).status).toBe(403);
  });

  it("sends kicks and bans through a proxy with LiteBans, and nothing else", async () => {
    await t.sql`UPDATE external_server_bindings SET external_software = 'Velocity' WHERE id = ${own}`;
    const info = async () => (await owner.get(`${base}/providers/servers/${own}/players`)).body;
    expect(await info()).toMatchObject({ supported: false, reason: expect.stringContaining("LiteBans") });
    expect((await act({ action: "ban", player: "Steve" })).body.results[0].sent).toBe(false);
    await t.sql`INSERT INTO external_server_plugins (binding_id, file_name, plugin_name) VALUES (${own}, 'LiteBans.jar', 'LiteBans')`;
    expect(await info()).toMatchObject({ supported: true, network: true, players: [] });
    onProxy = { lobby: ["Steve"], survival: ["Alex", "Kim"] };
    expect((await owner.get(`${base}/providers/servers/${own}/players/online`)).body.players).toContainEqual({ name: "Kim", server: "survival" });
    sent = [];
    expect((await act({ action: "kick", player: "Alex" })).body.results[0].sent).toBe(true);
    expect((await act({ action: "kick", player: "Nobody" })).body.results[0].error).toBe("Nobody isn't online on this network.");
    await act({ action: "ban", player: "Offline", reason: "7d -s Griefing server:lobby" });
    await act({ action: "pardon", player: "Offline" });
    expect((await act({ action: "op", player: "Alex" })).body.results[0]).toMatchObject({ sent: false, error: expect.stringContaining("only takes kicks") });
    expect(sent.filter((c) => c !== "glist all")).toEqual(["kick Alex", "ban Offline 7d s Griefing server lobby", "unban Offline"]);
    await t.sql`DELETE FROM external_server_plugins WHERE binding_id = ${own}`;
    await t.sql`UPDATE external_server_bindings SET external_software = 'Paper' WHERE id = ${own}`;
  });

  it("reads who is on from real consoles, and isn't fooled by chat or half an answer", () => {
    const uuid = "8667ba71-b85a-4004-af54-457a9734eed7";
    expect(onlineFrom("Paper", ["minecraft:list uuids", "System chat: There are 0 of a max of 50 players online:"])).toEqual([]);
    expect(onlineFrom("Fabric", [`[11:38:12] [Server thread/INFO]: There are 1 of a max of 20 players online: Steve (${uuid})`])).toEqual([{ name: "Steve", server: null }]);
    expect(onlineFrom("Paper", [`<Steve> There are 1 of a max of 20 players online: Alex (${uuid})`, "Steve: There are 0 of a max of 20 players online:"])).toBeNull();
    expect(onlineFrom("Paper", [`There are 3 of a max of 20 players online: Steve (${uuid}), Al`])).toBeNull();
    expect(onlineFrom("Velocity", ["[11:38:17 INFO]: 0 players are currently connected to the proxy."])).toEqual([]);
    expect(onlineFrom("Velocity", ["[lobby] (1): Steve"])).toBeNull();
    expect(onlineFrom("Velocity", ["[lobby] (1): Old", "1 player is currently connected to the proxy.", "[lobby] (1): Steve", "1 player is currently connected to the proxy."])).toEqual([{ name: "Steve", server: "lobby" }]);
    expect(playerCommand("pardon", "Steve", "", true)).toBe("unban Steve");
  });

  it("takes nothing that could be another command, and nothing from a viewer", async () => {
    for (const body of [{ action: "ban", player: "Steve\nstop" }, { action: "ban", player: "@a" }, { action: "ban", player: "Steve", reason: "x\nstop" }, { action: "ban" }, { action: "stop", player: "Steve" }]) expect((await act(body)).status).toBe(400);
    expect((await act({ action: "kick", player: "Steve" }, viewer)).status).toBe(403);
    expect((await act({ action: "kick", player: "Steve", servers: [hosted] }, viewer)).status).toBe(403);
    expect((await viewer.get(`${base}/providers/servers/${own}/players`)).status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe("scheduled commands", () => {
  const path = () => `${base}/minecraft/command-schedules`;
  const body = (more: Record<string, unknown> = {}) => ({ name: "Reminder", commands: ["/say Join our Discord", "save-all"], cron: "*/30 * * * *", timeZone: "Australia/Sydney", servers: [own, hosted], ...more });
  const tick = () => commandScheduleWorker(t.sql, runner)();
  const due = (ago = "1 second") => t.sql`UPDATE minecraft_command_schedules SET next_run_at = date_trunc('milliseconds', now()) - ${ago}::interval`;
  const runs = async () => Object.fromEntries((await owner.get(path())).body[0].servers.map((s: any) => [s.name, s.lastRun && [s.lastRun.status, s.lastRun.detail]]));

  it("sends them to both kinds of server when it is time, once", async () => {
    const r = await owner.post(path(), body());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ commands: ["say Join our Discord", "save-all"], enabled: true, nextRunAt: expect.any(String), servers: [{ name: "Lobby", own: true, lastRun: null }, { name: "Survival", own: false }] });
    expect(await tick()).toEqual({ done: 0, skipped: 0, failed: 0 });
    await due();
    expect((await Promise.all([tick(), tick()])).reduce((n, x) => n + x.done!, 0)).toBe(2);
    expect([sent, atProvider]).toEqual([["say Join our Discord", "save-all"], ["say Join our Discord", "save-all"]]);
    expect(await runs()).toEqual({ Lobby: ["done", null], Survival: ["done", null] });
    expect(new Date((await owner.get(path())).body[0].nextRunAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("skips empty and stopped servers, and a time that passed while Arcten was off", async () => {
    await owner.post(path(), body({ onlyWithPlayers: true }));
    await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${own}`;
    await due(); await tick();
    expect(await runs()).toEqual({ Lobby: ["skipped", "The server wasn't running."], Survival: ["skipped", "Nobody was online."] });
    await due("10 minutes"); await tick();
    expect(await runs()).toMatchObject({ Survival: ["skipped", "Arcten wasn't running at the time."] });
    expect([sent, atProvider]).toEqual([[], []]);
  });

  it("runs on request, whoever is on and also when it is off", async () => {
    const { id } = (await owner.post(path(), body({ onlyWithPlayers: true, enabled: false, servers: [hosted] }))).body;
    await due(); await tick();
    expect(atProvider).toEqual([]);
    expect((await owner.post(`${path()}/${id}/run`)).status).toBe(202);
    await tick(); await tick();
    expect(atProvider).toHaveLength(2);
  });

  it("says when a server couldn't be reached, with an alert until it works again", async () => {
    await owner.post(path(), body({ servers: [hosted] }));
    providerDown = true; await due(); await tick();
    expect(await runs()).toEqual({ Survival: ["failed", "Panel is down"] });
    const alerts = () => t.sql`SELECT message FROM alerts WHERE kind = 'scheduled_command_failed' AND status <> 'resolved'`;
    await evaluateAlerts(t.sql);
    expect(await alerts()).toEqual([{ message: "Scheduled commands didn't reach Survival: Reminder." }]);
    providerDown = false; await due(); await tick(); await evaluateAlerts(t.sql);
    expect(await alerts()).toEqual([]);
  });

  it("can be changed and deleted, but not by someone who can't use the console", async () => {
    const { id } = (await owner.post(path(), body())).body;
    expect((await viewer.get(path())).body).toEqual([]);
    expect((await viewer.post(path(), body())).status).toBe(403);
    expect((await viewer.put(`${path()}/${id}`, body())).status).toBe(404);
    expect((await viewer.post(`${path()}/${id}/run`)).status).toBe(404);
    for (const bad of [{ cron: "61 * * * *" }, { cron: "0 0 31 2 *" }, { timeZone: "Mars/Base" }, { commands: ["say a\nstop"] }, { commands: ["--server x"] }, { commands: [] }, { servers: [] }]) expect((await owner.post(path(), body(bad))).status).toBe(400);
    expect((await owner.post(path(), body({ servers: [crypto.randomUUID()] }))).status).toBe(404);
    const r = await owner.put(`${path()}/${id}`, body({ name: "Evening", servers: [hosted], cron: "0 18 * * *", enabled: false }));
    expect(r.body).toMatchObject({ name: "Evening", enabled: false, nextRunAt: null, servers: [{ name: "Survival" }] });
    expect((await owner.del(`${path()}/${id}`)).status).toBe(204);
    expect((await owner.get(path())).body).toEqual([]);
  });
});
