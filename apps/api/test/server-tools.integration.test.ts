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
/** The plugins folder of the server at the provider, and whether it loses the answer to a move it made. */
let jars: string[] = [], loseAnswer = false, refuseMove = false;
const down = () => { if (providerDown) throw new RunnerError("provider_error", "Panel is down"); };
const runner = {
  async consoleSend(_c: string, _s: string, command: string) { down(); atProvider.push(command); },
  async listFiles() { down(); return jars.map((name) => ({ name, isDirectory: false, size: 10, modifiedAt: "2026-01-01T00:00:00.000Z" })); },
  async deleteFile(_c: string, _s: string, path: string) { jars = jars.filter((j) => `/plugins/${j}` !== path); },
  async moveFile(_c: string, _s: string, from: string, to: string) {
    if (refuseMove) throw new RunnerError("provider_error", "The file is in use.");
    if (!jars.some((j) => `/plugins/${j}` === from)) throw new RunnerError("not_found", "Not found.");
    jars = jars.map((j) => (`/plugins/${j}` === from ? to.slice(9) : j));
    if (loseAnswer) throw new RunnerError("timeout", "No answer.");
  },
} as never;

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
    expect(await alerts()).toEqual([{ message: "A schedule failed on Survival: Reminder." }]);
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

describe("schedules that change plugins and restart", () => {
  const path = () => `${base}/minecraft/command-schedules`;
  const soon = () => new Date(Date.now() + 3600_000).toISOString();
  const body = (more: Record<string, unknown> = {}) => ({ name: "Event ends", commands: ["say The event is over"], plugins: [{ name: "EventPlugin", enabled: false }], restartMinutes: 5, runAt: soon(), timeZone: "Australia/Sydney", servers: [hosted], ...more });
  const tick = () => commandScheduleWorker(t.sql, runner)();
  const due = (ago = "1 second") => t.sql`UPDATE minecraft_command_schedules SET next_run_at = date_trunc('milliseconds', now()) - ${ago}::interval`;
  const last = async () => { const r = (await owner.get(path())).body[0].servers[0].lastRun; return r && [r.status, r.detail]; };
  const restarts = () => t.sql`SELECT binding_id, reason, countdown_seconds, status FROM external_server_restarts`;
  const plugins = async () => (await owner.get(`${base}/providers/servers/${hosted}/plugins`)).body;
  beforeEach(async () => {
    jars = ["EventPlugin-1.2.jar", "Vault.jar"]; loseAnswer = refuseMove = false;
    for (const table of ["external_server_plugins", "external_disabled_plugins", "external_server_restarts", "external_plugin_updates"]) await t.sql`DELETE FROM ${t.sql(table)}`;
    await t.sql`INSERT INTO external_server_plugins (binding_id, file_name, plugin_name, version, sha512, site, project_id, matched_by, auto_update)
                VALUES (${hosted}, 'EventPlugin-1.2.jar', 'EventPlugin', '1.2', 'abc', 'modrinth', 'evt', 'link', true), (${hosted}, 'Vault.jar', 'Vault', '1.7', 'def', NULL, NULL, NULL, false)`;
  });

  it("turns a plugin off and restarts, once, and on again with what was known about it", async () => {
    const made = await owner.post(path(), body());
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ cron: null, runAt: expect.any(String), nextRunAt: made.body.runAt, restartMinutes: 5, plugins: [{ name: "EventPlugin", enabled: false }] });
    await due(); expect(await tick()).toEqual({ done: 1, skipped: 0, failed: 0 }); await tick();
    expect(atProvider).toEqual(["say The event is over"]);
    expect(jars).toEqual(["EventPlugin-1.2.jar.disabled", "Vault.jar"]);
    expect(await restarts()).toEqual([{ binding_id: hosted, reason: "plugin changes", countdown_seconds: 300, status: "pending" }]);
    expect((await owner.get(path())).body[0]).toMatchObject({ enabled: true, nextRunAt: null });
    expect(await plugins()).toMatchObject({ plugins: [{ name: "Vault" }], disabled: [{ name: "EventPlugin", version: "1.2" }] });
    const [event] = await t.sql`SELECT outcome, metadata FROM audit_events WHERE action = 'provider.plugin.disable'`;
    expect(event).toMatchObject({ outcome: "success", metadata: { plugin: "EventPlugin", schedule: "Event ends" } });

    // The restart above is still counting down, and loads this too.
    await t.sql`DELETE FROM minecraft_command_schedules`;
    await owner.post(path(), body({ commands: [], plugins: [{ name: "eventplugin", enabled: true }] }));
    loseAnswer = true; await due(); await tick();
    expect(await last()).toEqual(["done", "A restart was already counting down on this server."]);
    expect(jars).toEqual(["EventPlugin-1.2.jar", "Vault.jar"]);
    expect(await plugins()).toMatchObject({ disabled: [], plugins: [{ name: "EventPlugin", version: "1.2", autoUpdate: true, source: { site: "modrinth", matchedBy: "link" } }, { name: "Vault" }] });
  });

  it("counts a plugin that is already off or on as done, and never leaves two versions on", async () => {
    await owner.post(path(), body({ restartMinutes: null, commands: [] }));
    await due(); await tick(); await due(); await tick();
    expect(await last()).toEqual(["done", null]);
    // Someone put a newer one on by hand.
    jars.push("EventPlugin-1.3.jar");
    await t.sql`INSERT INTO external_server_plugins (binding_id, file_name, plugin_name) VALUES (${hosted}, 'EventPlugin-1.3.jar', 'EventPlugin')`;
    await t.sql`UPDATE minecraft_command_schedules SET plugin_changes = '[{"name": "EventPlugin", "enabled": true}]'`;
    await due(); await tick();
    expect(await last()).toEqual(["done", null]);
    expect(jars).toEqual(["EventPlugin-1.2.jar.disabled", "Vault.jar", "EventPlugin-1.3.jar"]);
  });

  it("finds a jar that was replaced by hand since the last check", async () => {
    jars = ["EventPlugin-1.3.jar"];
    await owner.post(path(), body()); await due(); await tick();
    expect(jars).toEqual(["EventPlugin-1.3.jar.disabled"]);
  });

  it("doesn't restart when a plugin couldn't be changed, and raises an alert, also for a schedule that ran once", async () => {
    await owner.post(path(), body({ plugins: [{ name: "Vault", enabled: false }, { name: "Nothing", enabled: false }] }));
    await due(); await tick();
    expect(await last()).toEqual(["failed", "1 of 2 plugins were changed. Nothing wasn't found on this server. The server wasn't restarted."]);
    expect(await restarts()).toEqual([]);
    await evaluateAlerts(t.sql);
    expect(await t.sql`SELECT message FROM alerts WHERE kind = 'scheduled_command_failed'`).toEqual([{ message: "A schedule failed on Survival: Event ends." }]);
    // A run that was missed is a failure too: the plugin is still on.
    jars = ["EventPlugin-1.2.jar"];
    await t.sql`DELETE FROM minecraft_command_schedules`; await owner.post(path(), body());
    await due("10 minutes"); await tick();
    expect(await last()).toEqual(["failed", "Arcten wasn't running at the time."]);
    expect(jars).toEqual(["EventPlugin-1.2.jar"]);
  });

  it("turns on only the version that was turned off last, never two of them", async () => {
    await owner.post(path(), body({ restartMinutes: null, commands: [] }));
    await due(); await tick();
    // A newer one is put on by hand, and turned off as well.
    jars.push("EventPlugin-1.3.jar");
    await t.sql`INSERT INTO external_server_plugins (binding_id, file_name, plugin_name, version) VALUES (${hosted}, 'EventPlugin-1.3.jar', 'EventPlugin', '1.3')`;
    await due(); await tick();
    expect(jars.filter((j) => j.endsWith(".jar"))).toEqual(["Vault.jar"]);
    expect((await plugins()).disabled).toMatchObject([{ name: "EventPlugin", version: "1.3" }]);
    await t.sql`UPDATE minecraft_command_schedules SET plugin_changes = '[{"name": "EventPlugin", "enabled": true}]'`;
    await due(); await tick();
    expect(await last()).toEqual(["done", null]);
    expect(jars.filter((j) => j.endsWith(".jar"))).toEqual(["Vault.jar", "EventPlugin-1.3.jar"]);
    expect((await plugins()).disabled).toEqual([]);
  });

  it("doesn't turn an old version on beside one put up by hand since the last check", async () => {
    await owner.post(path(), body({ restartMinutes: null, commands: [] }));
    await due(); await tick();
    jars.push("EventPlugin-1.3.jar");
    await t.sql`UPDATE minecraft_command_schedules SET plugin_changes = '[{"name": "EventPlugin", "enabled": true}]'`;
    await due(); await tick();
    expect(await last()).toEqual(["done", null]);
    expect(jars).toEqual(["EventPlugin-1.2.jar.disabled", "Vault.jar", "EventPlugin-1.3.jar"]);
  });

  it("doesn't list a plugin as off when it couldn't be turned off", async () => {
    refuseMove = true;
    await owner.post(path(), body()); await due(); await tick();
    expect(await last()).toEqual(["failed", "The file is in use. The server wasn't restarted."]);
    expect(await plugins()).toMatchObject({ plugins: [{ name: "EventPlugin" }, { name: "Vault" }], disabled: [] });
    expect(await t.sql`SELECT 1 FROM external_disabled_plugins`).toHaveLength(0);
  });

  it("doesn't carry out a request to run now long after it was made", async () => {
    await owner.post(path(), body());
    await t.sql`UPDATE minecraft_command_schedules SET run_requested_at = date_trunc('milliseconds', now()) - interval '10 minutes'`;
    await tick();
    expect(await last()).toEqual(["failed", "Arcten wasn't running at the time."]);
    expect([atProvider, jars[0], (await restarts()).length]).toEqual([[], "EventPlugin-1.2.jar", 0]);
  });

  it("doesn't hold up other schedules while one waits for a server", async () => {
    await t.sql`INSERT INTO external_plugin_updates (binding_id, organization_id, items, restart, status, started_at) VALUES (${hosted}, ${orgId}, '[]', 'none', 'installing', now())`;
    await owner.post(path(), body({ commands: [] })); await due();
    const run = commandScheduleWorker(t.sql, runner, undefined, 300), began = Date.now();
    await run();
    expect(Date.now() - began).toBeLessThan(1_500);
    expect(await last()).toBeNull();
    await t.sql`UPDATE external_plugin_updates SET status = 'done'`;
    // It carries on by itself, and isn't started a second time.
    await run();
    await expect.poll(last, { timeout: 5_000 }).toEqual(["done", null]);
    expect(await restarts()).toHaveLength(1);
  });

  it("changes plugins on a stopped server, and doesn't wait for players", async () => {
    await owner.post(path(), body({ onlyWithPlayers: true }));
    await due(); await tick();
    expect([atProvider, jars[0], (await restarts()).length]).toEqual([[], "EventPlugin-1.2.jar.disabled", 1]);
    await t.sql`DELETE FROM external_server_restarts`;
    await t.sql`UPDATE minecraft_command_schedules SET plugin_changes = '[{"name": "EventPlugin", "enabled": true}]'`;
    await t.sql`UPDATE external_server_bindings SET external_status = 'offline' WHERE id = ${hosted}`;
    await due(); await tick();
    expect(await last()).toEqual(["done", "The server is stopped, so the plugin changes load when it next starts."]);
    expect([atProvider, jars[0], (await restarts()).length]).toEqual([[], "EventPlugin-1.2.jar", 0]);
  });

  it("takes only schedules that make sense, from people who may do all of it", async () => {
    for (const bad of [
      { commands: [], plugins: [], restartMinutes: null }, { cron: "0 18 * * *" }, { runAt: null }, { runAt: "2020-01-01T00:00:00Z" }, { restartMinutes: 0 }, { restartMinutes: 61 },
      { plugins: [{ name: "Arcten", enabled: false }] }, { plugins: [{ name: "Vault", enabled: true }, { name: "vault", enabled: false }] },
    ]) expect((await owner.post(path(), body(bad))).status, JSON.stringify(bad)).toBe(400);
    for (const servers of [[own], [hosted]]) for (const only of [{ commands: [], plugins: [] }, { commands: [], restartMinutes: null }]) expect((await viewer.post(path(), body({ ...only, servers }))).status).toBe(403);
    await owner.post(path(), body({ commands: [], plugins: [] }));
    expect((await viewer.get(path())).body).toEqual([]);
  });
});
