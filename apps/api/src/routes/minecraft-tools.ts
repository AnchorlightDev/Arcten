/**
 * Players and scheduled commands, for every Minecraft server: Arcten's own, whose `bindingId` is the
 * server's id, and those at a hosting provider. Player actions are sent straight away. Scheduled commands
 * are sent by the worker (see apps/worker/src/command-schedules.ts).
 */
import { text } from "node:stream/consumers";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { allowlistOn, isListAction, knownPlayers, PLAYER_ACTIONS, PLAYER_FILES, PLAYER_NAME, playerCommand, playerNeed } from "@arcten/core/minecraft-players";
import { MAX_CONSOLE_COMMAND, ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { ServerControl } from "@arcten/core/server-control";
import { audit } from "../audit.js";
import { isValidTimeZone, nextCronRun } from "../cron.js";
import { ApiError, ErrorBody, notFound, requireAuth } from "../http.js";
import { Id } from "../schemas.js";
import { auditServer, serverAccess } from "../server-access.js";

const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_SCHEDULES = 100;
const noControl = (s: string) => !/[\u0000-\u001f\u007f-\u009f]/.test(s);

interface Binding { id: string; connection_id: string | null; organization_id: string; external_server_id: string; external_name: string; external_status: string | null; external_software: string | null; external_edition: string | null; seen: boolean }

/** Why players can't be managed on a server, or null when they can. */
function unsupported(b: Binding): string | null {
  if (/velocity|bungee|waterfall/i.test(b.external_software ?? "")) return "A proxy has no player lists of its own. Do this on the servers behind it.";
  if (b.external_edition === "bedrock" || /bedrock/i.test(b.external_software ?? "")) return "This only works on Java servers.";
  return null;
}
const stopped = (b: Binding) => ["offline", "stopping", "crashed"].includes(b.external_status ?? "");

const PlayersOut = z.object({
  supported: z.boolean(),
  /** Why not, when it isn't supported. */
  reason: z.string().nullable(),
  running: z.boolean(),
  /** Whether only allowlisted players may join. Null when the server doesn't say. */
  allowlistOn: z.boolean().nullable(),
  /** Everyone on the server's own lists: who joined lately, operators, the allowlist and bans. Who is online now isn't known. */
  players: z.array(z.object({
    name: z.string(), uuid: z.string().nullable(), operator: z.boolean(), allowlisted: z.boolean(), banned: z.boolean(), banReason: z.string().nullable(),
  })),
});

const Command = z.string().trim().transform((c) => c.replace(/^\//, "").trim()).pipe(z.string().min(1).max(MAX_CONSOLE_COMMAND)
  .refine(noControl, "A console command can't contain line breaks or control characters.")
  .refine((c) => !c.startsWith("-"), "A console command can't start with a dash."));
const ScheduleIn = z.object({
  name: z.string().trim().min(1).max(80),
  /** Sent in this order. */
  commands: z.array(Command).min(1).max(10),
  /** Five fields: minute, hour, day of the month, month, day of the week. */
  cron: z.string().trim().min(9).max(120),
  timeZone: z.string().max(64).refine(isValidTimeZone, "Choose a valid time zone."),
  servers: z.array(Id).min(1).max(50),
  /** Skip a server while nobody is on it. */
  onlyWithPlayers: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
const ScheduleOut = z.object({
  id: Id, name: z.string(), commands: z.array(z.string()), cron: z.string(), timeZone: z.string(), onlyWithPlayers: z.boolean(), enabled: z.boolean(),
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
           coalesce(last_seen_at > now() - interval '10 minutes', false) AS seen
    FROM external_server_bindings WHERE organization_id = ${orgId} AND id = ANY(${ids})`;

  // --- Players ---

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
    if (reason) return { supported: false, reason, running: !stopped(b), allowlistOn: null, players: [] };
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
    return { supported: true, reason: null, running: !stopped(b), allowlistOn: allowlistOn(properties!), players: knownPlayers(Object.fromEntries(names.map((n, i) => [n, lists[i]]))) };
  });

  app.post("/organizations/:orgId/providers/players", {
    schema: {
      tags: ["Minecraft"],
      summary: "Kick, ban or unban a player, change who is an operator or on the allowlist, or turn the allowlist on or off, on one or several servers. Sent to each server's console, which has the last word. Each server gets its own line in the answer. Audited per server.",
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
      if (stopped(b)) return fail("The server isn't running.");
      try {
        await servers.consoleSend(b.connection_id, b.external_server_id, playerCommand(action, player, reason));
      } catch (err) {
        if (!(err instanceof RunnerError)) throw err;
        return fail(err.message);
      }
      await auditServer(sql, req, b.organization_id, b, `provider.server.player.${action}`, { externalServerId: b.external_server_id, name: b.external_name, ...(player ? { player } : {}), ...(reason ? { reason } : {}) });
      return { bindingId, name: b.external_name, sent: true, error: null };
    }));
    return { results };
  });

  // --- Scheduled commands ---

  interface ScheduleRow { id: string; name: string; commands: string[]; cron: string; time_zone: string; only_with_players: boolean; enabled: boolean; next_run_at: Date | null; display_name: string | null }
  interface ServerRow { schedule_id: string; id: string; connection_id: string | null; external_name: string; ran_at: Date | null; status: "done" | "skipped" | "failed" | null; detail: string | null }

  /** The schedules someone may see: those whose servers they may all send commands to. */
  async function list(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, only?: string): Promise<z.infer<typeof ScheduleOut>[]> {
    const rows = await sql<ScheduleRow[]>`
      SELECT s.*, u.display_name FROM minecraft_command_schedules s LEFT JOIN users u ON u.id = s.created_by
      WHERE s.organization_id = ${orgId} ${only ? sql`AND s.id = ${only}` : sql``} ORDER BY lower(s.name), s.id`;
    const on = await sql<ServerRow[]>`
      SELECT x.schedule_id, b.id, b.connection_id, b.external_name, r.ran_at, r.status, r.detail
      FROM minecraft_command_schedule_servers x JOIN external_server_bindings b ON b.id = x.binding_id
      LEFT JOIN LATERAL (SELECT * FROM minecraft_command_runs r WHERE r.schedule_id = x.schedule_id AND r.binding_id = x.binding_id ORDER BY r.ran_at DESC, r.id DESC LIMIT 1) r ON true
      WHERE x.schedule_id = ANY(${rows.map((r) => r.id)}) ORDER BY lower(b.external_name), b.id`;
    const allowed = new Map<string, boolean>();
    for (const b of on) if (!allowed.has(b.id)) allowed.set(b.id, await access.allows(b, "console"));
    return rows.flatMap((s) => {
      const mine = on.filter((b) => b.schedule_id === s.id);
      if (!mine.length || !mine.every((b) => allowed.get(b.id))) return [];
      return [{
        id: s.id, name: s.name, commands: s.commands, cron: s.cron, timeZone: s.time_zone, onlyWithPlayers: s.only_with_players, enabled: s.enabled,
        nextRunAt: s.enabled ? s.next_run_at?.toISOString() ?? null : null, createdBy: s.display_name,
        servers: mine.map((b) => ({ bindingId: b.id, name: b.external_name, own: !b.connection_id, lastRun: b.ran_at && b.status ? { at: b.ran_at.toISOString(), status: b.status, detail: b.detail } : null })),
      }];
    });
  }
  async function one(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, id: string) {
    const [s] = await list(access, orgId, id);
    if (!s) throw notFound("Scheduled command");
    return s;
  }
  /** The servers named, which all have to be there and open to this person. */
  async function targets(access: Awaited<ReturnType<typeof serverAccess>>, orgId: string, wanted: string[]): Promise<string[]> {
    const ids = [...new Set(wanted)], found = await bindings(orgId, ids);
    if (found.length !== ids.length) throw notFound("Server");
    for (const b of found) await access.require(b, "console");
    return ids;
  }
  function nextRun(cron: string, timeZone: string): Date {
    try { return nextCronRun(cron, new Date(), timeZone); } catch (err) { throw new ApiError(400, "invalid_schedule", (err as Error).message); }
  }
  const record = (req: Parameters<typeof audit>[1], orgId: string, action: string, s: { id: string; name: string; [k: string]: unknown }) => {
    const { id, ...metadata } = s;
    return audit(sql, req, { organizationId: orgId, action: `minecraft.command_schedule.${action}`, targetType: "minecraft_command_schedule", targetId: id, outcome: "success", metadata });
  };

  app.get("/organizations/:orgId/minecraft/command-schedules", {
    schema: {
      tags: ["Minecraft"], summary: "Console commands that are sent to Minecraft servers at set times, and how the last run went on each server",
      params: z.object({ orgId: Id }), response: { 200: z.array(ScheduleOut), 403: ErrorBody },
    },
  }, async (req) => list(await serverAccess(sql, requireAuth(req), req.params.orgId), req.params.orgId));

  app.post("/organizations/:orgId/minecraft/command-schedules", {
    schema: {
      tags: ["Minecraft"], summary: "Send console commands to one or several Minecraft servers at set times. Audited.",
      params: z.object({ orgId: Id }), body: ScheduleIn, response: { 201: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req), { orgId } = req.params, v = req.body;
    const access = await serverAccess(sql, auth, orgId);
    const ids = await targets(access, orgId, v.servers), next = nextRun(v.cron, v.timeZone);
    const [n] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM minecraft_command_schedules WHERE organization_id = ${orgId}`;
    if (n!.count >= MAX_SCHEDULES) throw new ApiError(409, "too_many_schedules", `An organisation can have ${MAX_SCHEDULES} scheduled commands. Delete one you no longer need first.`);
    const id = await sql.begin(async (tx) => {
      const [s] = await tx<{ id: string }[]>`
        INSERT INTO minecraft_command_schedules (organization_id, name, commands, cron, time_zone, only_with_players, enabled, next_run_at, created_by)
        VALUES (${orgId}, ${v.name}, ${v.commands}, ${v.cron}, ${v.timeZone}, ${v.onlyWithPlayers}, ${v.enabled}, ${v.enabled ? next : null}, ${auth.userId}) RETURNING id`;
      await tx`INSERT INTO minecraft_command_schedule_servers (schedule_id, binding_id) SELECT ${s!.id}, unnest(${ids}::uuid[])`;
      return s!.id;
    });
    const s = await one(access, orgId, id);
    await record(req, orgId, "create", { id, name: v.name, commands: v.commands, cron: v.cron, timeZone: v.timeZone, enabled: v.enabled, servers: s.servers.map((b) => b.name) });
    return reply.code(201).send(s);
  });

  app.put("/organizations/:orgId/minecraft/command-schedules/:scheduleId", {
    schema: {
      tags: ["Minecraft"], summary: "Change scheduled commands, or turn them on or off. Send all of it, not only what changes. Audited.",
      params: ScheduleParams, body: ScheduleIn, response: { 200: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const { orgId, scheduleId } = req.params, v = req.body;
    const access = await serverAccess(sql, requireAuth(req), orgId);
    await one(access, orgId, scheduleId);
    const ids = await targets(access, orgId, v.servers), next = nextRun(v.cron, v.timeZone);
    await sql.begin(async (tx) => {
      await tx`
        UPDATE minecraft_command_schedules SET name = ${v.name}, commands = ${v.commands}, cron = ${v.cron}, time_zone = ${v.timeZone},
          only_with_players = ${v.onlyWithPlayers}, enabled = ${v.enabled}, next_run_at = ${v.enabled ? next : null}, updated_at = now()
        WHERE id = ${scheduleId}`;
      await tx`DELETE FROM minecraft_command_schedule_servers WHERE schedule_id = ${scheduleId} AND NOT (binding_id = ANY(${ids}))`;
      await tx`INSERT INTO minecraft_command_schedule_servers (schedule_id, binding_id) SELECT ${scheduleId}, unnest(${ids}::uuid[]) ON CONFLICT DO NOTHING`;
    });
    const s = await one(access, orgId, scheduleId);
    await record(req, orgId, "update", { id: scheduleId, name: v.name, commands: v.commands, cron: v.cron, timeZone: v.timeZone, enabled: v.enabled, servers: s.servers.map((b) => b.name) });
    return s;
  });

  app.post("/organizations/:orgId/minecraft/command-schedules/:scheduleId/run", {
    schema: {
      tags: ["Minecraft"], summary: "Send scheduled commands now, whoever is online. They go out within a few seconds. Audited.",
      params: ScheduleParams, response: { 202: ScheduleOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const { orgId, scheduleId } = req.params;
    const access = await serverAccess(sql, requireAuth(req), orgId);
    const s = await one(access, orgId, scheduleId);
    await sql`UPDATE minecraft_command_schedules SET run_requested_at = date_trunc('milliseconds', now()) WHERE id = ${scheduleId}`;
    await record(req, orgId, "run", { id: scheduleId, name: s.name, commands: s.commands, servers: s.servers.map((b) => b.name) });
    return reply.code(202).send(s);
  });

  app.delete("/organizations/:orgId/minecraft/command-schedules/:scheduleId", {
    schema: { tags: ["Minecraft"], summary: "Delete scheduled commands. Audited.", params: ScheduleParams, response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    const { orgId, scheduleId } = req.params;
    const s = await one(await serverAccess(sql, requireAuth(req), orgId), orgId, scheduleId);
    await sql`DELETE FROM minecraft_command_schedules WHERE id = ${scheduleId}`;
    await record(req, orgId, "delete", { id: scheduleId, name: s.name });
    return reply.code(204).send(null);
  });
};
