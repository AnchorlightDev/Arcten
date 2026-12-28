/**
 * Players and schedules (commands, plugin changes and restarts at set times), for every Minecraft server: Arcten's own, whose `bindingId` is the
 * server's id, and those at a hosting provider. Player actions are sent straight away. Schedules are run
 * by the worker (see apps/worker/src/command-schedules.ts).
 */
import { text } from "node:stream/consumers";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { allowlistOn, isListAction, isNetworkAction, type OnlinePlayer, knownPlayers, PLAYER_ACTIONS, PLAYER_FILES, PLAYER_NAME, playerCommand, playerNeed } from "@arcten/core/minecraft-players";
import { MAX_CONSOLE_COMMAND, ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { ServerControl } from "@arcten/core/server-control";
import { audit } from "../audit.js";
import { isValidTimeZone, nextCronRun } from "../cron.js";
import { MAX_RESTART_COUNTDOWN_S, MIN_RESTART_COUNTDOWN_S } from "@arcten/core/provider-restarts";
import { ApiError, ErrorBody, notFound, requireAuth } from "../http.js";
import { Id } from "../schemas.js";
import { auditServer, serverAccess, type ServerNeed } from "../server-access.js";

const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_SCHEDULES = 100;
const noControl = (s: string) => !/[\u0000-\u001f\u007f-\u009f]/.test(s);

interface Binding { id: string; connection_id: string | null; organization_id: string; external_server_id: string; external_name: string; external_status: string | null; external_software: string | null; external_edition: string | null; seen: boolean; lite_bans: boolean }

const isProxy = (b: Binding) => /velocity|bungee|waterfall/i.test(b.external_software ?? "");
/** Why players can't be managed on a server, or null when they can. */
function unsupported(b: Binding): string | null {
  if (isProxy(b) && !(b.lite_bans && /velocity/i.test(b.external_software ?? ""))) return "Players can be kicked and banned from a proxy when it is Velocity with LiteBans. This one isn't, so do it on the servers behind it.";
  if (b.external_edition === "bedrock" || /bedrock/i.test(b.external_software ?? "")) return "This only works on Java servers.";
  return null;
}
const stopped = (b: Binding) => ["offline", "stopping", "crashed"].includes(b.external_status ?? "");

const PlayersOut = z.object({
  supported: z.boolean(),
  /** Why not, when it isn't supported. */
  reason: z.string().nullable(),
  running: z.boolean(),
  /** A proxy: a kick or ban here counts on every server behind it, and nothing else can be done here. */
  network: z.boolean(),
  /** Whether only allowlisted players may join. Null when the server doesn't say. */
  allowlistOn: z.boolean().nullable(),
  /** Everyone on the server's own lists: who joined lately, operators, the allowlist and bans. Who is online now is asked for separately. Empty for a proxy. */
  players: z.array(z.object({
    name: z.string(), uuid: z.string().nullable(), operator: z.boolean(), allowlisted: z.boolean(), banned: z.boolean(), banReason: z.string().nullable(),
  })),
});

const Command = z.string().trim().transform((c) => c.replace(/^\//, "").trim()).pipe(z.string().min(1).max(MAX_CONSOLE_COMMAND)
  .refine(noControl, "A console command can't contain line breaks or control characters.")
  .refine((c) => !c.startsWith("-"), "A console command can't start with a dash."));
const PluginChange = z.object({
  /** What the plugin calls itself, as in the server's plugin list. */
  name: z.string().trim().min(1).max(100).refine(noControl, "Name a plugin.")
    .refine((n) => !["arcten", "spark"].includes(n.toLowerCase()), "Arcten looks after its own plugin and spark, so a schedule can't change them."),
  enabled: z.boolean(),
});
const ScheduleIn = z.object({
  name: z.string().trim().min(1).max(80),
  /** Sent in this order, before anything else happens. */
  commands: z.array(Command).max(10).default([]),
  /** Turned on or off after the commands. They load, or stop loading, when the server next starts. */
  plugins: z.array(PluginChange).max(20).default([]),
  /** Restart at the end, with players warned for this many minutes. Left out or null for no restart. */
  restartMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(MAX_RESTART_COUNTDOWN_S / 60).nullable().default(null),
  /** To run again and again. Five fields: minute, hour, day of the month, month, day of the week. */
  cron: z.string().trim().min(9).max(120).nullable().default(null),
  /** To run once, at this moment. */
  runAt: z.string().datetime({ offset: true }).nullable().default(null),
  timeZone: z.string().max(64).refine(isValidTimeZone, "Choose a valid time zone."),
  servers: z.array(Id).min(1).max(50),
  /** Don't send the commands to a server while nobody is on it. Plugins and the restart don't wait for players. */
  onlyWithPlayers: z.boolean().default(false),
  enabled: z.boolean().default(true),
}).refine((v) => v.commands.length || v.plugins.length || v.restartMinutes !== null, { message: "Give the schedule something to do.", path: ["commands"] })
  .refine((v) => (v.cron === null) !== (v.runAt === null), { message: "Give either cron or runAt.", path: ["cron"] })
  .refine((v) => new Set(v.plugins.map((p) => p.name.toLowerCase())).size === v.plugins.length, { message: "Name each plugin once.", path: ["plugins"] });
const ScheduleOut = z.object({
  id: Id, name: z.string(), commands: z.array(z.string()), plugins: z.array(z.object({ name: z.string(), enabled: z.boolean() })), restartMinutes: z.number().nullable(),
  cron: z.string().nullable(), runAt: z.string().nullable(), timeZone: z.string(), onlyWithPlayers: z.boolean(), enabled: z.boolean(),
  /** Null when it is off, and when it was to run once and has. */
  nextRunAt: z.string().nullable(), createdBy: z.string().nullable(),
  servers: z.array(z.object({
    bindingId: Id, name: z.string(), own: z.boolean(),
    lastRun: z.object({ at: z.string(), status: z.enum(["done", "skipped", "failed"]), detail: z.string().nullable() }).nullable(),
  })),
});
const ScheduleParams = z.object({ orgId: Id, scheduleId: Id });

export const minecraftToolRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config } = app.deps;
  const servers = new ServerControl(sql, new ProviderRunnerClient(config.providerRunnerSocket), (nodeId) => app.agent.bus.publish(nodeId, { type: "dispatch" }));

  const bindings = (orgId: string, ids: string[]) => sql<Binding[]>`
    SELECT id, connection_id, organization_id, external_server_id, external_name, external_status, external_software, external_edition,
           coalesce(last_seen_at > now() - interval '10 minutes', false) AS seen,
           EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = external_server_bindings.id AND lower(p.plugin_name) = 'litebans') AS lite_bans
    FROM external_server_bindings WHERE organization_id = ${orgId} AND id = ANY(${ids})`;

  // --- Players ---

  /** Answers about who is on, for a few seconds: each one is a command in the server's console. */
  const online = new Map<string, { at: number; answer: Promise<OnlinePlayer[] | null> }>();
  function whoIsOn(b: Binding, maxAgeMs: number): Promise<OnlinePlayer[] | null> {
    const known = online.get(b.id);
    if (known && Date.now() - known.at < maxAgeMs) return known.answer;
    const answer = servers.onlinePlayers(b.connection_id, b.external_server_id, b.external_software);
    const entry = { at: Date.now(), answer };
    if (online.size > 500) online.clear();
    online.set(b.id, entry);
    // A question that failed is asked again next time.
    const forget = () => { if (online.get(b.id) === entry) online.delete(b.id); };
    answer.then((on) => { if (!on) forget(); }, forget);
    return answer;
  }
  const isOn = (on: OnlinePlayer[], player: string) => on.some((p) => p.name.toLowerCase() === player.toLowerCase());

  app.get("/organizations/:orgId/providers/servers/:bindingId/players", {
    schema: {
      tags: ["Minecraft"], summary: "The players a server knows: who joined lately, its operators, its allowlist and its bans. Read from the server's own files.",
      params: z.object({ orgId: Id, bindingId: Id }), response: { 200: PlayersOut, 403: ErrorBody, 404: ErrorBody, 502: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const [b] = await bindings(req.params.orgId, [req.params.bindingId]);
    if (!b) throw notFound("Server");
    if (!(await access.allows(b, "allowlist"))) await access.require(b, "players");
    const reason = unsupported(b);
    if (reason) return { supported: false, reason, running: !stopped(b), network: isProxy(b), allowlistOn: null, players: [] };
    if (isProxy(b)) return { supported: true, reason: null, running: !stopped(b), network: true, allowlistOn: null, players: [] };
    /** A file's text, or null when the server doesn't have it. */
    const read = async (path: string) => {
      try {
        return await text((await servers.downloadFile(b.connection_id, b.external_server_id, path, MAX_LIST_BYTES)).stream);
      } catch (err) {
        if (!(err instanceof RunnerError)) throw err;
        if (err.code === "not_found" || err.code === "too_large") return null;
        throw new ApiError(502, "provider_error", err.message);
      }
    };
    const names = Object.keys(PLAYER_FILES) as (keyof typeof PLAYER_FILES)[];
    const [properties, ...lists] = await Promise.all([read("/server.properties"), ...names.map((n) => read(PLAYER_FILES[n]))]);
    // Only this one setting leaves here: the file holds passwords too.
    return { supported: true, reason: null, running: !stopped(b), network: false, allowlistOn: allowlistOn(properties!), players: knownPlayers(Object.fromEntries(names.map((n, i) => [n, lists[i]]))) };
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/players/online", {
    schema: {
      tags: ["Minecraft"], summary: "Who is on a server right now. Asked in the server's console, so it takes a few seconds. A proxy with LiteBans answers for its whole network.",
      params: z.object({ orgId: Id, bindingId: Id }),
      response: {
        200: z.object({
          /** Null when the server didn't answer. */
          players: z.array(z.object({ name: z.string(), /** Which server of the network they are on. Null when asked of that server itself. */ server: z.string().nullable() })).nullable(),
        }),
        403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody,
      },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const [b] = await bindings(req.params.orgId, [req.params.bindingId]);
    if (!b) throw notFound("Server");
    await access.require(b, "players");
    const reason = unsupported(b);
    if (reason) throw new ApiError(409, "not_supported", reason);
    if (stopped(b)) return { players: [] };
    try {
      return { players: await whoIsOn(b, 10_000) };
    } catch (err) {
      if (err instanceof RunnerError) throw new ApiError(502, "provider_error", err.message);
      throw err;
    }
  });

  app.post("/organizations/:orgId/providers/players", {
    schema: {
      tags: ["Minecraft"],
      summary: "Kick, ban or unban a player, change who is an operator or on the allowlist, or turn the allowlist on or off, on one or several servers. Sent to each server's console, which has the last word. A kick is only sent where the player is online. On a proxy with LiteBans a kick, ban or unban counts for its whole network. Each server gets its own line in the answer. Audited per server.",
      params: z.object({ orgId: Id }),
      body: z.object({
        action: z.enum(PLAYER_ACTIONS),
        /** Leave out for "allowlist_on" and "allowlist_off". */
        player: z.string().trim().regex(PLAYER_NAME, "Enter a valid player name.").optional(),
        /** Shown to the player. Only for "kick" and "ban". */
        reason: z.string().trim().max(100).refine(noControl, "The reason can't contain line breaks.").default(""),
        servers: z.array(Id).min(1).max(50),
      }).refine((v) => isListAction(v.action) || v.player, { message: "Name a player.", path: ["player"] }),
      response: { 200: z.object({ results: z.array(z.object({ bindingId: Id, name: z.string().nullable(), sent: z.boolean(), error: z.string().nullable() })) }), 403: ErrorBody },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const { action, player = "", reason } = req.body, need = playerNeed(action), ids = [...new Set(req.body.servers)];
    await access.requireAny(ids, need);
    const found = new Map((await bindings(req.params.orgId, ids)).map((b) => [b.id, b]));
    const results = await Promise.all(ids.map(async (bindingId) => {
      const b = found.get(bindingId);
      if (!b) return { bindingId, name: null, sent: false, error: "This server wasn't found." };
      const fail = (error: string) => ({ bindingId, name: b.external_name, sent: false, error });
      if (!(await access.allows(b, need))) return { bindingId, name: null, sent: false, error: "You can't do this on this server." };
      const no = unsupported(b);
      if (no) return fail(no);
      if (isProxy(b) && !isNetworkAction(action)) return fail("A proxy only takes kicks, bans and unbans. Do this on the servers behind it.");
      if (stopped(b)) return fail("The server isn't running.");
      try {
        if (action === "kick") {
          // Someone may have joined since the last answer, so only a fresh one can say that they aren't on.
          let on = await whoIsOn(b, 30_000);
          if (on && !isOn(on, player)) on = await whoIsOn(b, 1_000);
          if (!on) return fail("The server didn't say who is online, so nothing was sent. Try again in a moment.");
          if (!isOn(on, player)) return fail(`${player} isn't online ${isProxy(b) ? "on this network" : "here"}.`);
        }
        await servers.consoleSend(b.connection_id, b.external_server_id, playerCommand(action, player, reason, b.lite_bans));
        if (action === "kick" || action === "ban") online.delete(b.id);
      } catch (err) {
        if (!(err instanceof RunnerError)) throw err;
        return fail(err.message);
      }
      await auditServer(sql, req, b.organization_id, b, `provider.server.player.${action}`, { externalServerId: b.external_server_id, name: b.external_name, ...(player ? { player } : {}), ...(reason ? { reason } : {}) });
      return { bindingId, name: b.external_name, sent: true, error: null };
    }));
    return { results };
  });

  // --- Schedules ---

  interface ScheduleRow { id: string; name: string; commands: string[]; plugin_changes: { name: string; enabled: boolean }[]; restart_countdown_seconds: number | null; cron: string | null; run_at: Date | null; time_zone: string; only_with_players: boolean; enabled: boolean; next_run_at: Date | null; display_name: string | null }
  interface ServerRow { schedule_id: string; id: string; connection_id: string | null; external_name: string; ran_at: Date | null; status: "done" | "skipped" | "failed" | null; detail: string | null }

  /** What someone must be allowed to do on every server of a schedule, to see it as well as to change it. */
  const needs = (v: { commands: unknown[]; plugins: unknown[]; restart: boolean }): ServerNeed[] =>
    [...(v.commands.length ? ["console"] as const : []), ...(v.plugins.length ? ["plugins"] as const : []), ...(v.restart ? ["restart"] as const : [])];

  /** The schedules someone may see: those that do nothing they couldn't do themselves. */
  async function list(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, only?: string): Promise<z.infer<typeof ScheduleOut>[]> {
    const rows = await sql<ScheduleRow[]>`
      SELECT s.*, u.display_name FROM minecraft_command_schedules s LEFT JOIN users u ON u.id = s.created_by
      WHERE s.organization_id = ${orgId} ${only ? sql`AND s.id = ${only}` : sql``} ORDER BY lower(s.name), s.id`;
    const on = await sql<ServerRow[]>`
      SELECT x.schedule_id, b.id, b.connection_id, b.external_name, r.ran_at, r.status, r.detail
      FROM minecraft_command_schedule_servers x JOIN external_server_bindings b ON b.id = x.binding_id
      LEFT JOIN LATERAL (SELECT * FROM minecraft_command_runs r WHERE r.schedule_id = x.schedule_id AND r.binding_id = x.binding_id ORDER BY r.ran_at DESC, r.id DESC LIMIT 1) r ON true
      WHERE x.schedule_id = ANY(${rows.map((r) => r.id)}) ORDER BY lower(b.external_name), b.id`;
    const known = new Map<string, boolean>();
    const allowed = async (b: ServerRow, need: ServerNeed) => {
      const key = `${b.id} ${need}`;
      if (!known.has(key)) known.set(key, await access.allows(b, need));
      return known.get(key)!;
    };
    const out: z.infer<typeof ScheduleOut>[] = [];
    for (const s of rows) {
      const mine = on.filter((b) => b.schedule_id === s.id);
      let mayAll = mine.length > 0;
      for (const need of needs({ commands: s.commands, plugins: s.plugin_changes, restart: s.restart_countdown_seconds !== null })) for (const b of mine) mayAll &&= await allowed(b, need);
      if (!mayAll) continue;
      out.push({
        id: s.id, name: s.name, commands: s.commands, plugins: s.plugin_changes, restartMinutes: s.restart_countdown_seconds === null ? null : s.restart_countdown_seconds / 60,
        cron: s.cron, runAt: s.run_at?.toISOString() ?? null, timeZone: s.time_zone, onlyWithPlayers: s.only_with_players, enabled: s.enabled,
        nextRunAt: s.enabled ? s.next_run_at?.toISOString() ?? null : null, createdBy: s.display_name,
        servers: mine.map((b) => ({ bindingId: b.id, name: b.external_name, own: !b.connection_id, lastRun: b.ran_at && b.status ? { at: b.ran_at.toISOString(), status: b.status, detail: b.detail } : null })),
      });
    }
    return out;
  }
  async function one(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, id: string) {
    const [s] = await list(access, orgId, id);
    if (!s) throw notFound("Schedule");
    return s;
  }
  /** The servers named, which all have to be there and open to this person. */
  async function targets(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, v: z.infer<typeof ScheduleIn>): Promise<string[]> {
    const ids = [...new Set(v.servers)], found = await bindings(orgId, ids);
    if (found.length !== ids.length) throw notFound("Server");
    for (const b of found) for (const need of needs({ ...v, restart: v.restartMinutes !== null })) await access.require(b, need);
    return ids;
  }
  function nextRun(v: z.infer<typeof ScheduleIn>): Date | null {
    if (v.runAt) {
      const at = new Date(v.runAt);
      if (v.enabled && at.getTime() <= Date.now()) throw new ApiError(400, "invalid_schedule", "Choose a time that is still to come.");
      return at;
    }
    try { return nextCronRun(v.cron!, new Date(), v.timeZone); } catch (err) { throw new ApiError(400, "invalid_schedule", (err as Error).message); }
  }
  /** What the audit log keeps about a schedule. */
  const facts = (v: z.infer<typeof ScheduleIn>) => ({ name: v.name, commands: v.commands, plugins: v.plugins, restartMinutes: v.restartMinutes, cron: v.cron, runAt: v.runAt, timeZone: v.timeZone, enabled: v.enabled });
  const record = (req: Parameters<typeof audit>[1], orgId: string, action: string, s: { id: string; name: string; [k: string]: unknown }) => {
    const { id, ...metadata } = s;
    return audit(sql, req, { organizationId: orgId, action: `minecraft.command_schedule.${action}`, targetType: "minecraft_command_schedule", targetId: id, outcome: "success", metadata });
  };

  app.get("/organizations/:orgId/minecraft/command-schedules", {
    schema: {
      tags: ["Minecraft"], summary: "What is done on Minecraft servers at set times (console commands, turning plugins on or off, restarts), and how the last run went on each server",
      params: z.object({ orgId: Id }), response: { 200: z.array(ScheduleOut), 403: ErrorBody },
    },
  }, async (req) => list(await serverAccess(sql, requireAuth(req), req.params.orgId), req.params.orgId));

  app.post("/organizations/:orgId/minecraft/command-schedules", {
    schema: {
      tags: ["Minecraft"], summary: "Send console commands, turn plugins on or off and restart, on one or several Minecraft servers, at set times or once. Audited.",
      params: z.object({ orgId: Id }), body: ScheduleIn, response: { 201: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req), { orgId } = req.params, v = req.body;
    const access = await serverAccess(sql, auth, orgId);
    const ids = await targets(access, orgId, v), next = nextRun(v);
    const [n] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM minecraft_command_schedules WHERE organization_id = ${orgId}`;
    if (n!.count >= MAX_SCHEDULES) throw new ApiError(409, "too_many_schedules", `An organisation can have ${MAX_SCHEDULES} schedules. Delete one you no longer need first.`);
    const id = await sql.begin(async (tx) => {
      const [s] = await tx<{ id: string }[]>`
        INSERT INTO minecraft_command_schedules (organization_id, name, commands, plugin_changes, restart_countdown_seconds, cron, run_at, time_zone, only_with_players, enabled, next_run_at, created_by)
        VALUES (${orgId}, ${v.name}, ${v.commands}, ${sql.json(v.plugins)}, ${v.restartMinutes && v.restartMinutes * 60}, ${v.cron}, ${v.runAt}, ${v.timeZone}, ${v.onlyWithPlayers}, ${v.enabled}, ${v.enabled ? next : null}, ${auth.userId}) RETURNING id`;
      await tx`INSERT INTO minecraft_command_schedule_servers (schedule_id, binding_id) SELECT ${s!.id}, unnest(${ids}::uuid[])`;
      return s!.id;
    });
    const s = await one(access, orgId, id);
    await record(req, orgId, "create", { id, ...facts(v), servers: s.servers.map((b) => b.name) });
    return reply.code(201).send(s);
  });

  app.put("/organizations/:orgId/minecraft/command-schedules/:scheduleId", {
    schema: {
      tags: ["Minecraft"], summary: "Change a schedule, or turn it on or off. Send all of it, not only what changes. Audited.",
      params: ScheduleParams, body: ScheduleIn, response: { 200: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const { orgId, scheduleId } = req.params, v = req.body;
    const access = await serverAccess(sql, requireAuth(req), orgId);
    await one(access, orgId, scheduleId);
    const ids = await targets(access, orgId, v), next = nextRun(v);
    await sql.begin(async (tx) => {
      await tx`
        UPDATE minecraft_command_schedules SET name = ${v.name}, commands = ${v.commands}, plugin_changes = ${sql.json(v.plugins)}, restart_countdown_seconds = ${v.restartMinutes && v.restartMinutes * 60},
          cron = ${v.cron}, run_at = ${v.runAt}, time_zone = ${v.timeZone},
          only_with_players = ${v.onlyWithPlayers}, enabled = ${v.enabled}, next_run_at = ${v.enabled ? next : null}, updated_at = now()
        WHERE id = ${scheduleId}`;
      await tx`DELETE FROM minecraft_command_schedule_servers WHERE schedule_id = ${scheduleId} AND NOT (binding_id = ANY(${ids}))`;
      await tx`INSERT INTO minecraft_command_schedule_servers (schedule_id, binding_id) SELECT ${scheduleId}, unnest(${ids}::uuid[]) ON CONFLICT DO NOTHING`;
    });
    const s = await one(access, orgId, scheduleId);
    await record(req, orgId, "update", { id: scheduleId, ...facts(v), servers: s.servers.map((b) => b.name) });
    return s;
  });

  app.post("/organizations/:orgId/minecraft/command-schedules/:scheduleId/run", {
    schema: {
      tags: ["Minecraft"], summary: "Run a schedule now, whoever is online. It starts within a few seconds. Audited.",
      params: ScheduleParams, response: { 202: ScheduleOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const { orgId, scheduleId } = req.params;
    const access = await serverAccess(sql, requireAuth(req), orgId);
    const s = await one(access, orgId, scheduleId);
    await sql`UPDATE minecraft_command_schedules SET run_requested_at = date_trunc('milliseconds', now()) WHERE id = ${scheduleId}`;
    await record(req, orgId, "run", { id: scheduleId, name: s.name, commands: s.commands, plugins: s.plugins, restartMinutes: s.restartMinutes, servers: s.servers.map((b) => b.name) });
    return reply.code(202).send(s);
  });

  app.delete("/organizations/:orgId/minecraft/command-schedules/:scheduleId", {
    schema: { tags: ["Minecraft"], summary: "Delete a schedule. Plugins it turned off stay off. Audited.", params: ScheduleParams, response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    const { orgId, scheduleId } = req.params;
    const s = await one(await serverAccess(sql, requireAuth(req), orgId), orgId, scheduleId);
    await sql`DELETE FROM minecraft_command_schedules WHERE id = ${scheduleId}`;
    await record(req, orgId, "delete", { id: scheduleId, name: s.name });
    return reply.code(204).send(null);
  });
};
