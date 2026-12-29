import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  PROVIDER_TYPES,
  PROVIDER_CONNECTION_STATUSES,
  EXTERNAL_SERVER_STATUSES,
  PROVIDER_REGISTRY,
  defaultCapabilities,
  type ProviderType,
} from "@arcten/core";
import { Readable } from "node:stream";
import { MAX_CONSOLE_COMMAND, MAX_PROVIDER_FILE_BYTES, MAX_PROVIDER_PATH, providerPath, ProviderRunnerClient, RUNNER_SOFTWARE_TARGETS, type RunnerSoftwareTarget } from "@arcten/core/provider-runner";
import { MAX_PLUGIN_JAR_BYTES } from "@arcten/core/plugin-sites";
import { SOFTWARE_PROJECT_NAMES, SOFTWARE_PROJECTS, softwareProject, softwareUpdate, type SoftwareProject } from "@arcten/core/provider-software";
import {
  cleanRestartReason, DEFAULT_RESTART_MINUTES, isRestartTime, isTimeZone, MAX_RESTART_COUNTDOWN_S, MAX_RESTART_REASON, MIN_RESTART_COUNTDOWN_S,
  nextDailyRestart, quietestHour, restartWarningKind,
} from "@arcten/core/provider-restarts";
import { dailyRetries } from "@arcten/core/restart-retries";
import { audit } from "../audit.js";
import { auditServer, serverAccess } from "../server-access.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { checkFilesSoon, isScanned, refuseMalware } from "../plugin-scan.js";
import { Id, Timestamp } from "../schemas.js";
import { newId } from "../security.js";
import { MAX_PROVIDER_TEXT_BYTES, onRunner, ShockbyteAdapter } from "../providers/shockbyte.js";
import { ProviderError, type ProviderAdapter } from "../providers/types.js";

const OrgParams = z.object({ orgId: Id });
const ConnParams = z.object({ orgId: Id, connectionId: Id });
const BindingParams = z.object({ orgId: Id, bindingId: Id });
/** A folder on a provider's server, from its root: "/" or "/plugins". Tidied, so "/plugins/" becomes "/plugins". */
const FolderPath = z.string().max(MAX_PROVIDER_PATH).refine((p) => providerPath(p) !== null, "Use a full path from the server's root, such as /plugins.")
  .transform((p) => providerPath(p)!);
/** A file or folder on a provider's server. The root itself is not one. */
const FilePath = FolderPath.refine((p) => p !== "/", "Name a file or folder, not the server's root.");

const ProviderConnectionOut = z.object({
  id: Id,
  providerType: z.enum(PROVIDER_TYPES),
  label: z.string(),
  status: z.enum(PROVIDER_CONNECTION_STATUSES),
  accountId: z.string().nullable(),
  accountName: z.string().nullable(),
  capabilities: z.record(z.string(), z.unknown()),
  lastSyncAt: z.string().nullable(),
  lastSyncError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ExternalServerOut = z.object({
  id: Id,
  connectionId: Id,
  providerType: z.enum(PROVIDER_TYPES),
  externalId: z.string(),
  name: z.string(),
  gameType: z.string(),
  edition: z.enum(["java", "bedrock", "unknown"]),
  software: z.string().nullable(),
  version: z.string().nullable(),
  status: z.enum(EXTERNAL_SERVER_STATUSES),
  address: z.string().nullable(),
  port: z.number().nullable(),
  location: z.string().nullable(),
  allocatedMemoryMb: z.number().nullable(),
  playersOnline: z.number().nullable(),
  playersMax: z.number().nullable(),
  arctenServerId: z.string().nullable(),
  importedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  /** A newer build of this server's software is out. See the server's software for the details. */
  updateAvailable: z.boolean(),
  /** The build the server runs and the newest build of its version, when Arcten has worked them out. */
  softwareBuild: z.number().nullable(),
  latestBuild: z.number().nullable(),
  /** The next restart Arcten has planned: a countdown that is running, one that loads plugin updates at the quiet time, or the daily one. Null when there is none. */
  nextRestart: z.object({ at: z.string(), kind: z.enum(["countdown", "updates", "daily"]) }).nullable(),
});

function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export const providerRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, eventBus, config } = app.deps;
  const runner = new ProviderRunnerClient(config.providerRunnerSocket);
  const adapters: Record<ProviderType, ProviderAdapter> = { shockbyte: new ShockbyteAdapter(runner) };

  /** Run a provider call; if the provider says the sign-in is gone, show that on the connection too. */
  async function call<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProviderError && e.code === "PROVIDER_AUTH_REQUIRED") {
        await sql`UPDATE hosting_provider_connections SET status = 'authentication_required', last_sync_error = ${e.message}, updated_at = now()
                  WHERE id = ${connectionId}`;
      }
      throw e;
    }
  }

  // --- Provider metadata ---

  app.get("/providers/types", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List available provider types and their metadata",
      response: { 200: z.array(z.object({ type: z.string(), name: z.string(), website: z.string(), logoUrl: z.string().nullable(), description: z.string() })) },
    },
  }, async () => {
    return Object.entries(PROVIDER_REGISTRY).map(([type, meta]) => ({
      type,
      name: meta.displayName,
      website: meta.documentationUrl,
      logoUrl: null,
      description: meta.description,
    }));
  });

  app.get("/providers/types/:providerType/capabilities", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get default capabilities for a provider type",
      params: z.object({ providerType: z.enum(PROVIDER_TYPES) }),
      response: { 200: z.record(z.string(), z.unknown()) },
    },
  }, async (req) => {
    return defaultCapabilities() as unknown as Record<string, unknown>;
  });

  // --- Connections CRUD ---

  app.get("/organizations/:orgId/providers/connections", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List provider connections for an organization",
      params: OrgParams,
      response: { 200: z.array(ProviderConnectionOut), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");
    const rows = await sql<any[]>`
      SELECT id, provider_type, label, status, account_id, account_name,
             capabilities, last_sync_at, last_sync_error, created_at, updated_at
      FROM hosting_provider_connections
      WHERE organization_id = ${req.params.orgId}
      ORDER BY created_at DESC`;
    return rows.map((r) => ({
      id: r.id,
      providerType: r.provider_type,
      label: r.label,
      status: r.status,
      accountId: r.account_id,
      accountName: r.account_name,
      capabilities: r.capabilities ?? {},
      lastSyncAt: isoOrNull(r.last_sync_at),
      lastSyncError: r.last_sync_error,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
  });

  app.post("/organizations/:orgId/providers/connections", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a new provider connection",
      params: OrgParams,
      body: z.object({
        providerType: z.enum(PROVIDER_TYPES),
        label: z.string().trim().min(1).max(100),
      }),
      response: { 201: ProviderConnectionOut, 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const id = newId();
    const capabilities = defaultCapabilities();

    await sql`
      INSERT INTO hosting_provider_connections (id, organization_id, provider_type, label, status, capabilities)
      VALUES (${id}, ${req.params.orgId}, ${req.body.providerType}, ${req.body.label}, 'pending', ${sql.json(capabilities as any)})`;

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.connection.create",
      targetType: "hosting_provider_connection",
      targetId: id,
      outcome: "success",
      metadata: { providerType: req.body.providerType, label: req.body.label },
    });

    eventBus.emit({
      type: "provider.connected",
      organizationId: req.params.orgId,
      data: { connectionId: id, providerType: req.body.providerType },
    });

    reply.code(201);
    return {
      id,
      providerType: req.body.providerType,
      label: req.body.label,
      status: "pending" as const,
      accountId: null,
      accountName: null,
      capabilities: capabilities as unknown as Record<string, unknown>,
      lastSyncAt: null,
      lastSyncError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });

  app.get("/organizations/:orgId/providers/connections/:connectionId", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get a provider connection",
      params: ConnParams,
      response: { 200: ProviderConnectionOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");
    const [r] = await sql<any[]>`
      SELECT id, provider_type, label, status, account_id, account_name,
             capabilities, last_sync_at, last_sync_error, created_at, updated_at
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!r) throw notFound("Provider connection");
    return {
      id: r.id,
      providerType: r.provider_type,
      label: r.label,
      status: r.status,
      accountId: r.account_id,
      accountName: r.account_name,
      capabilities: r.capabilities ?? {},
      lastSyncAt: isoOrNull(r.last_sync_at),
      lastSyncError: r.last_sync_error,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  });

  // Sign-in, step 1: get a link and code to approve on the provider's own site
  app.post("/organizations/:orgId/providers/connections/:connectionId/auth/device/start", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Start signing in to a provider account with a link and code",
      params: ConnParams,
      response: {
        200: z.object({
          verificationUri: z.string(),
          userCode: z.string(),
          expiresIn: z.number(),
          interval: z.number(),
        }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const conn = await manageableConnection(requireAuth(req), req.params);
    const prompt = await onRunner(runner.startLogin(conn.id));
    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.connection.sign_in_start",
      targetType: "hosting_provider_connection",
      targetId: conn.id,
      outcome: "success",
    });
    return { verificationUri: prompt.verificationUri, userCode: prompt.userCode, expiresIn: prompt.expiresInSeconds, interval: 3 };
  });

  // Sign-in, step 2: poll until it's approved
  app.post("/organizations/:orgId/providers/connections/:connectionId/auth/device/poll", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Check whether a provider sign-in has been approved",
      params: ConnParams,
      response: {
        200: z.object({ status: z.enum(["pending", "connected", "expired", "error"]), error: z.string().nullable() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const conn = await manageableConnection(requireAuth(req), req.params);
    const login = await onRunner(runner.loginState(conn.id));
    if (login.state === "none") return { status: "expired" as const, error: "This sign-in is no longer running. Please start again." };
    if (login.state !== "connected") return { status: login.state, error: login.error };

    const updated = await sql`
      UPDATE hosting_provider_connections
      SET status = 'connected', account_name = ${login.account}, last_sync_error = NULL,
          capabilities = ${sql.json(adapters[conn.provider_type].getCapabilities() as any)}, updated_at = now()
      WHERE id = ${conn.id} AND (status <> 'connected' OR account_name IS DISTINCT FROM ${login.account}) RETURNING id`;
    if (updated.length) {
      await audit(sql, req, {
        organizationId: req.params.orgId,
        action: "provider.connection.sign_in",
        targetType: "hosting_provider_connection",
        targetId: conn.id,
        outcome: "success",
      });
    }
    return { status: "connected" as const, error: null };
  });

  app.delete("/organizations/:orgId/providers/connections/:connectionId", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Remove a provider connection",
      params: ConnParams,
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const conn = await manageableConnection(requireAuth(req), req.params);
    // If the runner is down the login stays there for now; the worker's sync removes logins without a connection.
    await runner.removeConnection(conn.id).catch((err) => req.log.warn({ code: err.code }, "could not sign out of the provider"));

    const [r] = await sql<{ id: string; provider_type: string }[]>`
      DELETE FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}
      RETURNING id, provider_type`;
    if (!r) throw notFound("Provider connection");

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.connection.delete",
      targetType: "hosting_provider_connection",
      targetId: r.id,
      outcome: "success",
    });

    eventBus.emit({
      type: "provider.disconnected",
      organizationId: req.params.orgId,
      data: { connectionId: r.id, providerType: r.provider_type },
    });

    return noContent(reply);
  });

  // --- Connection health check ---

  app.post("/organizations/:orgId/providers/connections/:connectionId/validate", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Validate a provider connection and update its status",
      params: ConnParams,
      response: {
        200: z.object({ valid: z.boolean(), accountId: z.string().nullable(), accountName: z.string().nullable(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = adapters[conn.provider_type];

    const result = await call(conn.id, () => adapter.validateConnection(conn.id));
    const newStatus = result.valid ? "connected" : "authentication_required";
    await sql`
      UPDATE hosting_provider_connections
      SET status = ${newStatus}, account_id = ${result.accountId}, account_name = ${result.accountName},
          last_sync_error = ${result.error}, updated_at = now()
      WHERE id = ${conn.id}`;
    return result;
  });

  // --- Server discovery ---

  app.post("/organizations/:orgId/providers/connections/:connectionId/discover", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Discover servers from a provider connection",
      params: ConnParams,
      response: { 200: z.array(ExternalServerOut), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; status: string }[]>`
      SELECT id, provider_type, status
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");
    if (conn.status !== "connected") throw new ApiError(409, "connection_not_ready", "Connection must be validated before discovery");

    const adapter = adapters[conn.provider_type];

    const servers = await call(conn.id, () => adapter.listServers(conn.id));
    const MiB = 1024 * 1024;

    const results = [];
    for (const s of servers) {
      // One statement, so two people discovering at once can't both try to add the same server.
      // A server whose details couldn't be read this time keeps what was known: the list alone doesn't say what it runs.
      const [saved] = await sql<{
        id: string; minecraft_server_id: string | null; imported_at: Date | null; external_edition: typeof s.edition; external_software: string | null; external_version: string | null;
        external_metadata: { gameType?: string; location?: string; allocatedMemoryBytes?: number };
      }[]>`
        INSERT INTO external_server_bindings (id, organization_id, connection_id, external_server_id,
          external_name, external_status, external_address, external_port, external_edition,
          external_software, external_version, external_metadata, last_seen_at)
        VALUES (${newId()}, ${req.params.orgId}, ${conn.id}, ${s.externalId},
          ${s.name}, ${s.status}, ${s.address}, ${s.port}, ${s.edition},
          ${s.software}, ${s.version}, ${sql.json(s.metadata as any)}, now())
        ON CONFLICT (connection_id, external_server_id) DO UPDATE
        SET external_name = excluded.external_name, external_status = excluded.external_status,
            external_address = excluded.external_address, external_port = excluded.external_port,
            external_edition = CASE WHEN excluded.external_edition = 'unknown' THEN external_server_bindings.external_edition ELSE excluded.external_edition END,
            external_software = coalesce(excluded.external_software, external_server_bindings.external_software),
            external_version = coalesce(excluded.external_version, external_server_bindings.external_version),
            external_metadata = external_server_bindings.external_metadata || jsonb_strip_nulls(excluded.external_metadata)
              || jsonb_build_object('playersOnline', excluded.external_metadata->'playersOnline'),
            last_seen_at = now(), updated_at = now()
        RETURNING id, minecraft_server_id, imported_at, external_edition, external_software, external_version, external_metadata`;
      const known = saved!.external_metadata;
      results.push({
        id: saved!.id,
        connectionId: conn.id,
        providerType: conn.provider_type,
        externalId: s.externalId,
        name: s.name,
        gameType: known.gameType ?? s.gameType,
        edition: saved!.external_edition ?? s.edition,
        software: saved!.external_software,
        version: saved!.external_version,
        status: s.status,
        address: s.address,
        port: s.port,
        location: known.location ?? null,
        allocatedMemoryMb: known.allocatedMemoryBytes ? Math.round(known.allocatedMemoryBytes / MiB) : null,
        playersOnline: s.playersOnline,
        playersMax: s.playersMax,
        arctenServerId: saved!.minecraft_server_id,
        importedAt: isoOrNull(saved!.imported_at),
        lastSeenAt: new Date().toISOString(),
        updateAvailable: false,
        softwareBuild: null,
        latestBuild: null,
        nextRestart: null,
      });
    }

    await sql`
      UPDATE hosting_provider_connections
      SET last_sync_at = now(), last_sync_error = NULL, updated_at = now()
      WHERE id = ${conn.id}`;

    eventBus.emit({
      type: "provider.sync",
      organizationId: req.params.orgId,
      data: { connectionId: conn.id, serversFound: servers.length },
    });

    return results;
  });

  // --- External server bindings ---

  /** From when the daily restart can fall again: the worker starts at most one in twelve hours, also when that one was cancelled. */
  const dailyFrom = (last: Date | null | undefined) => new Date(Math.max(Date.now(), last ? last.getTime() + 12 * 3600_000 : 0));

  /** The quietest hour (UTC) of each server that has enough player history to tell. */
  async function quietHours(ids: string[]): Promise<Map<string, number | null>> {
    if (!ids.length) return new Map();
    const rows = await sql<{ binding_id: string; hour: number; average: number; first: Date }[]>`
      SELECT binding_id, extract(hour FROM sampled_at AT TIME ZONE 'UTC')::int AS hour, avg(players_online)::float8 AS average, min(sampled_at) AS first
      FROM external_server_player_samples WHERE binding_id = ANY(${ids}) AND sampled_at > now() - interval '14 days' GROUP BY 1, 2`;
    return new Map(ids.map((id) => {
      const hours = rows.filter((r) => r.binding_id === id);
      return [id, quietestHour(hours, hours.length ? new Date(Math.min(...hours.map((h) => h.first.getTime()))) : null)];
    }));
  }

  /** What Arcten knows about looking after each server: updates, and when it restarts next. Joins `b`, and `c` for its connection if it has one. */
  const upkeepColumns = sql`
    coalesce(b.last_seen_at > now() - interval '10 minutes', false) AS fresh,
    -- Only what was found about the software the server runs now counts.
    coalesce(sw.latest_build > sw.build AND b.external_software ~* sw.project, false) AS update_available,
    CASE WHEN b.external_software ~* sw.project THEN sw.build END AS software_build,
    CASE WHEN b.external_software ~* sw.project THEN sw.latest_build END AS latest_build,
    (SELECT r.restart_at FROM external_server_restarts r WHERE r.binding_id = b.id AND r.status IN ('pending', 'restarting')) AS countdown_at,
    (SELECT u.restart_at FROM external_plugin_updates u WHERE u.binding_id = b.id AND u.status = 'waiting') AS updates_at,
    d.use_quietest, d.restart_time, d.time_zone, d.last_scheduled_at,
    -- The daily restart leaves a stopped server alone, and one Arcten has lost sight of.
    coalesce(d.enabled AND (b.connection_id IS NULL OR c.status = 'connected') AND b.last_seen_at > now() - interval '10 minutes'
             AND b.external_status NOT IN ('offline', 'crashed', 'unknown'), false) AS daily`;
  const upkeepJoins = sql`
    LEFT JOIN external_server_software sw ON sw.binding_id = b.id
    LEFT JOIN external_server_restart_schedules d ON d.binding_id = b.id`;

  /** Works out each server's next restart, from rows with the columns above. */
  async function nextRestarts(rows: any[]): Promise<(row: any) => z.infer<typeof ExternalServerOut>["nextRestart"]> {
    const daily = rows.filter((r) => r.daily).map((r) => r.id);
    const [quiet, retries] = await Promise.all([quietHours(rows.filter((r) => r.daily && r.use_quietest).map((r) => r.id)), daily.length ? dailyRetries(sql, daily) : null]);
    return (r) => {
      const planned: { at: Date; kind: "countdown" | "updates" | "daily" }[] = [];
      if (r.countdown_at) planned.push({ at: r.countdown_at, kind: "countdown" });
      if (r.updates_at) planned.push({ at: r.updates_at, kind: "updates" });
      if (r.daily) planned.push({ at: nextDailyRestart(dailyFrom(r.last_scheduled_at), { useQuietest: r.use_quietest, quietestHourUtc: quiet.get(r.id) ?? null, time: r.restart_time, timeZone: r.time_zone }), kind: "daily" });
      // One that failed today is tried again before the next daily one.
      const retry = retries?.get(r.id);
      if (retry) planned.push({ at: new Date(Math.max(retry.at.getTime(), Date.now()) + retry.countdownSeconds * 1000), kind: "daily" });
      const [first] = planned.sort((a, b) => a.at.getTime() - b.at.getTime());
      return first ? { at: first.at.toISOString(), kind: first.kind } : null;
    };
  }

  app.get("/organizations/:orgId/providers/upkeep", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Software updates and the next restart of every Minecraft server you can see: Arcten's own, whose bindingId is the server's id, and those at a hosting provider",
      params: OrgParams,
      response: {
        200: z.array(z.object({
          bindingId: Id, name: z.string(), /** One of Arcten's own servers. */ own: z.boolean(),
          software: z.string().nullable(), version: z.string().nullable(), status: z.string(),
          updateAvailable: ExternalServerOut.shape.updateAvailable, softwareBuild: ExternalServerOut.shape.softwareBuild, latestBuild: ExternalServerOut.shape.latestBuild,
          nextRestart: ExternalServerOut.shape.nextRestart,
        })),
        403: ErrorBody,
      },
    },
  }, async (req) => {
    const access = await serverAccess(sql, requireAuth(req), req.params.orgId);
    const rows = await access.visible(await sql<any[]>`
      SELECT b.id, b.connection_id, b.external_name, b.external_software, b.external_version, b.external_status, ${upkeepColumns}
      FROM external_server_bindings b LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id ${upkeepJoins}
      WHERE b.organization_id = ${req.params.orgId} ORDER BY lower(b.external_name), b.id`);
    const next = await nextRestarts(rows);
    return rows.map((r) => ({
      bindingId: r.id, name: r.external_name, own: !r.connection_id, software: r.external_software, version: r.external_version, status: (r.fresh && r.external_status) || "unknown",
      updateAvailable: r.update_available, softwareBuild: r.software_build, latestBuild: r.latest_build, nextRestart: next(r),
    }));
  });

  app.get("/organizations/:orgId/providers/servers", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List all discovered external servers",
      params: OrgParams,
      querystring: z.object({ connectionId: Id.optional() }),
      response: { 200: z.array(ExternalServerOut), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const filter = req.query.connectionId;
    const rows = await sql<any[]>`
      SELECT b.id, b.connection_id, b.external_server_id, b.external_name, b.external_status,
             b.external_address, b.external_port, b.external_edition, b.external_software,
             b.external_version, b.minecraft_server_id, b.imported_at, b.last_seen_at,
             b.external_metadata, c.provider_type, ${upkeepColumns}
      FROM external_server_bindings b JOIN hosting_provider_connections c ON c.id = b.connection_id ${upkeepJoins}
      WHERE b.organization_id = ${req.params.orgId}
        ${filter ? sql`AND b.connection_id = ${filter}` : sql``}
      ORDER BY b.external_name`;
    const nextRestart = await nextRestarts(rows);
    const MiB = 1024 * 1024;
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      providerType: r.provider_type,
      externalId: r.external_server_id,
      name: r.external_name,
      gameType: r.external_metadata?.gameType ?? "minecraft",
      edition: r.external_edition ?? "unknown",
      software: r.external_software,
      version: r.external_version,
      // Once updates stop arriving, an old status would be a guess.
      status: (r.fresh && r.external_status) || "unknown",
      address: r.external_address,
      port: r.external_port,
      location: r.external_metadata?.location ?? null,
      allocatedMemoryMb: r.external_metadata?.allocatedMemoryBytes ? Math.round(r.external_metadata.allocatedMemoryBytes / MiB) : null,
      playersOnline: r.fresh ? r.external_metadata?.playersOnline ?? null : null,
      playersMax: r.external_metadata?.maxPlayers ?? null,
      arctenServerId: r.minecraft_server_id,
      importedAt: isoOrNull(r.imported_at),
      lastSeenAt: isoOrNull(r.last_seen_at),
      updateAvailable: r.update_available,
      softwareBuild: r.software_build,
      latestBuild: r.latest_build,
      nextRestart: nextRestart(r),
    }));
  });

  // --- Power management for external servers ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/power", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Send a power action to an external server",
      params: BindingParams,
      body: z.object({ action: z.enum(["start", "stop", "restart"]) }),
      response: {
        200: z.object({ success: z.boolean(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.operate");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string; external_status: string | null }[]>`
      SELECT b.id, b.connection_id, b.external_server_id, b.external_status
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = adapters[conn.provider_type];

    const { action } = req.body;
    const fn = action === "start" ? adapter.startServer : action === "stop" ? adapter.stopServer : adapter.restartServer;
    const result = await call(conn.id, () => fn.call(adapter, conn.id, binding.external_server_id));
    if (result.success) {
      // Show it straight away. The next sync, within a minute, records what really happened.
      const status = { start: "starting", stop: "stopping", restart: "restarting" }[action];
      await sql`UPDATE external_server_bindings SET external_status = ${status}, updated_at = now() WHERE id = ${binding.id}`;
      // Plugin updates that were waiting for a quiet time are loaded now, so that restart is no longer needed.
      // Starting a server that already runs does nothing, so that doesn't count.
      if (action === "restart" || (action === "start" && ["offline", "stopping", "crashed"].includes(binding.external_status ?? ""))) {
        await sql`UPDATE external_plugin_updates SET status = 'done', note = 'The server restarted before its quiet time, which loaded the new versions.'
                  WHERE binding_id = ${binding.id} AND status = 'waiting'`;
      }
    }

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: `provider.server.${action}`,
      targetType: "external_server_binding",
      targetId: binding.id,
      outcome: result.success ? "success" : "failure",
      metadata: { externalServerId: binding.external_server_id, error: result.error },
    });

    return result;
  });

  // --- Console ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/console/send", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Send a console command to an external server (audited). Read the console history to see what it printed.",
      params: BindingParams,
      body: z.object({
        command: z.string().trim().min(1).max(MAX_CONSOLE_COMMAND)
          .refine((c) => !/[\u0000-\u001f\u007f-\u009f]/.test(c), "A console command can't contain line breaks or control characters.")
          .refine((c) => !c.startsWith("-"), "A console command can't start with a dash."),
      }),
      response: {
        200: z.object({ success: z.boolean(), output: z.string().nullable(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.operate");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = adapters[conn.provider_type];

    const { command } = req.body;
    const record = (outcome: "success" | "failure", error: string | null) => audit(sql, req, {
      organizationId: req.params.orgId, action: "provider.console.command", targetType: "external_server_binding", targetId: binding.id,
      outcome, metadata: { externalServerId: binding.external_server_id, command, error },
    });
    try {
      const result = await call(conn.id, () => adapter.sendConsoleCommand(conn.id, binding.external_server_id, command));
      await record(result.success ? "success" : "failure", result.error);
      return result;
    } catch (e) {
      await record("failure", (e as Error).message);
      throw e;
    }
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/console/history", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Recent console output of an external server, oldest first. Pass the returned nextSeq as `after` to get only newer lines.",
      params: BindingParams,
      querystring: z.object({ after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }),
      response: {
        200: z.object({
          lines: z.array(z.object({ seq: z.number(), at: z.string().nullable(), stream: z.enum(["stdout", "stderr"]), text: z.string() })),
          nextSeq: z.number(),
        }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${req.params.bindingId} AND b.organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = adapters[conn.provider_type];

    return await call(conn.id, () => adapter.getConsoleHistory(conn.id, binding.external_server_id, req.query.after));
  });

  // --- Player activity ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/activity", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "When a server is busy and quiet: average players for each hour of the day (UTC), from counts Arcten records about every five minutes",
      params: BindingParams,
      querystring: z.object({ days: z.coerce.number().int().min(1).max(30).default(14) }),
      response: {
        200: z.object({
          days: z.number(),
          /** The oldest count used, or null when there are none yet. */
          since: z.string().nullable(),
          samples: z.number(),
          /** Whether there is enough history (three days) to trust the quietest hour. */
          enough: z.boolean(),
          hours: z.array(z.object({ hour: z.number(), average: z.number(), peak: z.number(), samples: z.number() })),
          /** The hour of the day (UTC) with the fewest players on average, or null without enough history. */
          quietestHour: z.number().nullable(),
        }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const [binding] = await sql<{ id: string; connection_id: string | null }[]>`
      SELECT id, connection_id FROM external_server_bindings WHERE id = ${req.params.bindingId} AND organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("Server");
    await access.require(binding, "view");

    const hours = await sql<{ hour: number; average: number; peak: number; samples: number; first: Date }[]>`
      SELECT extract(hour FROM sampled_at AT TIME ZONE 'UTC')::int AS hour, avg(players_online)::float8 AS average,
             max(players_online)::int AS peak, count(*)::int AS samples, min(sampled_at) AS first
      FROM external_server_player_samples
      WHERE binding_id = ${binding.id} AND sampled_at > now() - make_interval(days => ${req.query.days})
      GROUP BY 1 ORDER BY 1`;
    const since = hours.length ? new Date(Math.min(...hours.map((h) => h.first.getTime()))) : null;
    const quietest = quietestHour(hours, since);
    return {
      days: req.query.days,
      since: since?.toISOString() ?? null,
      samples: hours.reduce((n, h) => n + h.samples, 0),
      enough: quietest !== null,
      hours: hours.map((h) => ({ hour: h.hour, average: Math.round(h.average * 100) / 100, peak: h.peak, samples: h.samples })),
      quietestHour: quietest,
    };
  });

  // From here down to "Files", every route also works on one of Arcten's own Minecraft servers: `bindingId`
  // is then the server's own id. The worker carries the work out in the same way for both.

  // --- Restarts with a warning ---

  const RestartOut = z.object({
    /** How players are warned on this server. "none" means it has no console command that reaches players. */
    warnings: z.enum(["plugin", "bossbar", "chat", "alert", "none"]),
    /** The countdown that is running, or null. */
    open: z.object({
      id: Id, source: z.enum(["manual", "daily"]), reason: z.string(), restartAt: z.string(), countdownSeconds: z.number(),
      status: z.enum(["pending", "restarting", "cancelling"]), requestedBy: z.string().nullable(),
      /** True when the countdown ends in a software update, which the provider applies by restarting the server. */
      update: z.boolean(),
      /** Why the last warning couldn't be sent, if it couldn't. The restart still goes ahead. */
      warningError: z.string().nullable(),
    }).nullable(),
    /** The restart that finished most recently, or null. */
    last: z.object({
      source: z.enum(["manual", "daily"]), status: z.enum(["cancelled", "done", "failed"]), finishedAt: z.string().nullable(), error: z.string().nullable(),
      update: z.boolean(),
      /** When Arcten starts the warning for another try, after a daily restart failed. In the past while it waits for the server to be reachable. Null when there won't be one. */
      retryAt: z.string().nullable(),
    }).nullable(),
    schedule: z.object({
      enabled: z.boolean(), useQuietest: z.boolean(), time: z.string(), timeZone: z.string(), countdownMinutes: z.number(),
      /** The quietest hour of the day in UTC, or null until there are three days of player counts. */
      quietestHour: z.number().nullable(),
      /** When the daily restart next falls, or null while it is off. */
      next: z.string().nullable(),
    }),
  });

  interface RestartBinding {
    id: string; organization_id: string; /** Null for one of Arcten's own servers. */ connection_id: string | null; external_server_id: string; external_name: string; status: string;
    external_edition: string | null; external_software: string | null; game_type: string | null; companion: boolean;
  }
  /** A server of this organisation, at a provider or one of Arcten's own, with a status that is "unknown" once updates stop arriving. */
  async function restartBinding(orgId: string, bindingId: string): Promise<RestartBinding> {
    const [b] = await sql<RestartBinding[]>`
      SELECT id, organization_id, connection_id, external_server_id, external_name, external_edition, external_software, external_metadata->>'gameType' AS game_type,
             CASE WHEN last_seen_at > now() - interval '10 minutes' THEN coalesce(external_status, 'unknown') ELSE 'unknown' END AS status,
             -- The Arcten plugin was running when Arcten last looked.
             EXISTS (SELECT 1 FROM external_server_companions k WHERE k.binding_id = external_server_bindings.id AND k.running AND k.polled_at > now() - interval '15 minutes') AS companion
      FROM external_server_bindings WHERE id = ${bindingId} AND organization_id = ${orgId}`;
    if (!b) throw notFound("Server");
    return b;
  }

  async function restartState(b: RestartBinding): Promise<z.infer<typeof RestartOut>> {
    const [open] = await sql<any[]>`
      SELECT r.id, r.source, r.action, r.reason, r.restart_at, r.countdown_seconds, r.status, r.error, u.display_name
      FROM external_server_restarts r LEFT JOIN users u ON u.id = r.requested_by
      WHERE r.binding_id = ${b.id} AND r.status IN ('pending', 'restarting', 'cancelling')`;
    const [last] = await sql<any[]>`
      SELECT source, action, status, finished_at, error FROM external_server_restarts
      WHERE binding_id = ${b.id} AND status IN ('cancelled', 'done', 'failed') ORDER BY finished_at DESC NULLS LAST LIMIT 1`;
    const [s] = await sql<{ enabled: boolean; use_quietest: boolean; restart_time: string; time_zone: string; countdown_seconds: number; last_scheduled_at: Date | null }[]>`
      SELECT enabled, use_quietest, restart_time, time_zone, countdown_seconds, last_scheduled_at FROM external_server_restart_schedules WHERE binding_id = ${b.id}`;
    const quiet = (await quietHours([b.id])).get(b.id) ?? null, retry = (await dailyRetries(sql, [b.id])).get(b.id);
    const schedule = { enabled: s?.enabled ?? false, useQuietest: s?.use_quietest ?? true, time: s?.restart_time ?? "04:00", timeZone: s?.time_zone ?? "UTC" };
    return {
      warnings: restartWarningKind({ gameType: b.game_type ?? "minecraft", edition: b.external_edition ?? "unknown", software: b.external_software, companion: b.companion }),
      open: open ? {
        id: open.id, source: open.source, reason: open.reason, restartAt: open.restart_at.toISOString(), countdownSeconds: open.countdown_seconds,
        status: open.status, requestedBy: open.display_name ?? null, update: open.action !== "restart", warningError: open.error ?? null,
      } : null,
      last: last ? { source: last.source, status: last.status, finishedAt: isoOrNull(last.finished_at), error: last.error ?? null, update: last.action !== "restart", retryAt: retry?.at.toISOString() ?? null } : null,
      schedule: {
        ...schedule,
        countdownMinutes: s ? Math.round(s.countdown_seconds / 60) : DEFAULT_RESTART_MINUTES,
        quietestHour: quiet,
        next: schedule.enabled ? nextDailyRestart(dailyFrom(s?.last_scheduled_at), { ...schedule, quietestHourUtc: quiet }).toISOString() : null,
      },
    };
  }

  app.get("/organizations/:orgId/providers/servers/:bindingId/restart", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "The restart countdown running on a server, if any, and its daily restart settings",
      params: BindingParams,
      response: { 200: RestartOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "view");
    return restartState(b);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/restart", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Restart a server after a countdown that warns players (chat messages and, on Java Edition, a boss bar)",
      params: BindingParams,
      body: z.object({
        delayMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(MAX_RESTART_COUNTDOWN_S / 60),
        reason: z.string().max(MAX_RESTART_REASON).default(""),
      }),
      response: { 201: RestartOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "restart");
    if (b.status === "offline" || b.status === "stopping") throw new ApiError(409, "server_not_running", `This server is ${b.status === "offline" ? "stopped" : "being stopped"}. Start it instead.`);

    const seconds = req.body.delayMinutes * 60;
    const reason = cleanRestartReason(req.body.reason);
    const added = await sql`
      INSERT INTO external_server_restarts (binding_id, organization_id, source, requested_by, reason, countdown_seconds, restart_at)
      VALUES (${b.id}, ${req.params.orgId}, 'manual', ${auth.userId}, ${reason}, ${seconds}, now() + make_interval(secs => ${seconds}))
      ON CONFLICT DO NOTHING`;
    if (!added.count) throw new ApiError(409, "restart_in_progress", "A restart countdown is already running on this server. Cancel it first.");
    await auditServer(sql, req, req.params.orgId, b, "provider.server.restart.schedule", { externalServerId: b.external_server_id, name: b.external_name, delayMinutes: req.body.delayMinutes, reason });
    return reply.code(201).send(await restartState(b));
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/restart", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Cancel the restart countdown on a server. Players are told it was cancelled.",
      params: BindingParams,
      response: { 200: RestartOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "restart");
    // Only one that hasn't reached the restart itself: that can't be taken back.
    const [cancelled] = await sql<{ source: string }[]>`
      UPDATE external_server_restarts SET status = 'cancelling' WHERE binding_id = ${b.id} AND status = 'pending' RETURNING source`;
    if (!cancelled) throw notFound("Restart countdown");
    await auditServer(sql, req, req.params.orgId, b, "provider.server.restart.cancel", { externalServerId: b.external_server_id, name: b.external_name, source: cancelled.source });
    return restartState(b);
  });

  app.put("/organizations/:orgId/providers/servers/:bindingId/restart/schedule", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Set the daily restart of a server: at its quietest hour, or at a fixed time",
      params: BindingParams,
      body: z.object({
        enabled: z.boolean(),
        /** Restart at the quietest hour once Arcten knows it. Until then, and when this is off, `time` is used. */
        useQuietest: z.boolean(),
        time: z.string().refine(isRestartTime, "Use a 24-hour time such as 04:00."),
        timeZone: z.string().max(64).refine(isTimeZone, "Unknown time zone."),
        countdownMinutes: z.number().int().min(MIN_RESTART_COUNTDOWN_S / 60).max(30),
      }),
      response: { 200: RestartOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "schedule");
    const s = req.body;
    await sql`
      INSERT INTO external_server_restart_schedules (binding_id, enabled, use_quietest, restart_time, time_zone, countdown_seconds)
      VALUES (${b.id}, ${s.enabled}, ${s.useQuietest}, ${s.time}, ${s.timeZone}, ${s.countdownMinutes * 60})
      ON CONFLICT (binding_id) DO UPDATE
      SET enabled = excluded.enabled, use_quietest = excluded.use_quietest, restart_time = excluded.restart_time,
          time_zone = excluded.time_zone, countdown_seconds = excluded.countdown_seconds, updated_at = now()`;
    await auditServer(sql, req, req.params.orgId, b, "provider.server.restart.schedule.update", { externalServerId: b.external_server_id, name: b.external_name, ...s });
    return restartState(b);
  });

  /** The most servers one request can update. */
  const MAX_BULK_SERVERS = 50;

  // --- Software updates: which Paper, Purpur or Velocity build a server runs, and the newest one ---
  // The worker does the checking (see apps/worker/src/provider-software.ts). These routes read what it
  // found, ask it to look again, and start an update, which runs through the restart countdown above.

  const SoftwareOut = z.object({
    /** False when this server's software isn't one Arcten can check for updates. Everything else is then empty. */
    supported: z.boolean(),
    project: z.enum(SOFTWARE_PROJECTS).nullable(),
    /** The project's name, such as "Paper". */
    name: z.string().nullable(),
    /** What the server runs, or null until a check has worked it out. */
    version: z.string().nullable(),
    build: z.number().nullable(),
    /** The newest build of the running version that the provider offers, and the newest version of the project. */
    latestBuild: z.number().nullable(),
    /** The newest build the project has released, when the provider doesn't offer it yet. Otherwise null. */
    unofferedBuild: z.number().nullable(),
    latestVersion: z.string().nullable(),
    updateAvailable: z.boolean(),
    buildsBehind: z.number(),
    /** A newer version than the one running, or null. */
    newerVersion: z.string().nullable(),
    /** Whether Arcten will move the server to the newer version itself. Only for proxies, which have no world to convert. */
    canUpdateVersion: z.boolean(),
    checkedAt: z.string().nullable(),
    /** A check is waiting to run or running now. */
    checking: z.boolean(),
    /** Why the last check couldn't tell. */
    error: z.string().nullable(),
    /** An update that is counting down or being applied now. Cancel it with DELETE .../restart. */
    pending: z.object({ target: z.enum(RUNNER_SOFTWARE_TARGETS), restartAt: z.string(), status: z.enum(["pending", "restarting", "cancelling"]) }).nullable(),
    /**
     * The last update Arcten asked the provider for. "waiting": the server hasn't come back with a new build
     * yet. "unchanged": it has had long enough and still runs the old build, so the update didn't take.
     */
    lastUpdate: z.object({ requestedAt: z.string(), outcome: z.enum(["applied", "waiting", "unchanged"]), fromBuild: z.number().nullable(), fromVersion: z.string().nullable() }).nullable(),
  });

  interface SoftwareRow {
    project: SoftwareProject | null; version: string | null; build: number | null; latest_build: number | null; project_build: number | null; latest_version: string | null;
    checked_at: Date | null; error: string | null; due: boolean;
    update_requested_at: Date | null; update_from_version: string | null; update_from_build: number | null; update_recent: boolean | null;
  }

  async function softwareState(b: RestartBinding): Promise<z.infer<typeof SoftwareOut>> {
    const project = softwareProject(b.external_software);
    const none = {
      supported: false, project: null, name: null, version: null, build: null, latestBuild: null, unofferedBuild: null, latestVersion: null, updateAvailable: false, buildsBehind: 0,
      newerVersion: null, canUpdateVersion: false, checkedAt: null, checking: false, error: null, pending: null, lastUpdate: null,
    };
    if (!project) return none;
    const [row] = await sql<SoftwareRow[]>`
      SELECT project, version, build, latest_build, project_build, latest_version, checked_at, error, check_after <= now() AS due,
             update_requested_at, update_from_version, update_from_build, update_requested_at > now() - interval '15 minutes' AS update_recent
      FROM external_server_software WHERE binding_id = ${b.id}`;
    const [open] = await sql<{ action: "update_build" | "update_version"; restart_at: Date; status: "pending" | "restarting" | "cancelling" }[]>`
      SELECT action, restart_at, status FROM external_server_restarts
      WHERE binding_id = ${b.id} AND action <> 'restart' AND status IN ('pending', 'restarting', 'cancelling')`;
    // What an earlier check found about other software (the server was Paper, and is Velocity now) says nothing.
    const s = row?.project === project ? row : undefined;
    const running = s?.version && s.build !== null ? { version: s.version, build: s.build } : null;
    const update = softwareUpdate(running, { latestBuild: s?.latest_build ?? null, latestVersion: s?.latest_version ?? null });
    const changed = !!s && (s.build !== s.update_from_build || s.version !== s.update_from_version);
    return {
      ...none,
      supported: true, project, name: SOFTWARE_PROJECT_NAMES[project],
      version: running?.version ?? null, build: running?.build ?? null,
      latestBuild: s?.latest_build ?? null, latestVersion: s?.latest_version ?? null,
      unofferedBuild: s && s.project_build !== null && s.project_build > Math.max(s.latest_build ?? 0, s.build ?? 0) ? s.project_build : null,
      ...update,
      canUpdateVersion: project === "velocity" && update.newerVersion !== null,
      checkedAt: isoOrNull(s?.checked_at), checking: !row || row.due || (row.project !== null && row.project !== project), error: s?.error ?? null,
      pending: open ? { target: open.action === "update_version" ? "version" : "build", restartAt: open.restart_at.toISOString(), status: open.status } : null,
      lastUpdate: s?.update_requested_at ? {
        requestedAt: s.update_requested_at.toISOString(), outcome: changed ? "applied" : s.update_recent ? "waiting" : "unchanged",
        fromBuild: s.update_from_build, fromVersion: s.update_from_version,
      } : null,
    };
  }

  app.get("/organizations/:orgId/providers/servers/:bindingId/software", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Which Paper, Purpur or Velocity build a server runs, and whether a newer one is out",
      params: BindingParams,
      response: { 200: SoftwareOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "view");
    return softwareState(b);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/software/check", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Look for a software update now. The check runs in the background: read the software again a few seconds later.",
      params: BindingParams,
      response: { 200: SoftwareOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "software");
    await sql`
      INSERT INTO external_server_software (binding_id, check_after) VALUES (${b.id}, now())
      ON CONFLICT (binding_id) DO UPDATE SET check_after = now()`;
    return softwareState(b);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/software/update", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Update a server to the newest build of its version, or a proxy to the newest version. The server restarts to apply it, after a countdown that warns players. Audited.",
      params: BindingParams,
      body: z.object({
        target: z.enum(RUNNER_SOFTWARE_TARGETS).default("build"),
        /** How long players are warned for. 0 updates straight away, without a warning. A stopped server is always updated straight away. */
        delayMinutes: z.number().int().min(0).max(MAX_RESTART_COUNTDOWN_S / 60),
      }),
      response: { 201: SoftwareOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    const b = await restartBinding(req.params.orgId, req.params.bindingId);
    await access.require(b, "software");
    await startSoftwareUpdate(req, auth.userId, b, req.body.target, req.body.delayMinutes);
    return reply.code(201).send(await softwareState(b));
  });

  /** Start the countdown to a software update on one server. Throws an ApiError saying why when it can't. */
  async function startSoftwareUpdate(req: FastifyRequest, userId: string, b: RestartBinding, target: RunnerSoftwareTarget, delayMinutes: number) {
    const state = await softwareState(b);
    if (!state.supported || state.build === null) {
      throw new ApiError(409, "software_unknown", "Arcten doesn't know which build this server runs yet. Check for updates first.");
    }
    if (target === "build" && !state.updateAvailable) throw new ApiError(409, "up_to_date", "This server already runs the newest build of its version.");
    if (target === "version" && !state.canUpdateVersion) {
      throw new ApiError(409, "version_update_unavailable", state.newerVersion
        ? `Arcten doesn't change a game server's Minecraft version here, because the world is converted and can't go back. Make a backup, then change it in ${b.connection_id ? "your provider's panel" : "the server's Settings"}.`
        : "This server already runs the newest version.");
    }
    const to = target === "build" ? `${state.name} build ${state.latestBuild}` : `${state.name} ${state.newerVersion}`;
    // Nobody is on a stopped server to warn. The update is saved now and applies when it next starts.
    const seconds = b.status === "offline" ? 0 : delayMinutes * 60;
    const added = await sql`
      INSERT INTO external_server_restarts (binding_id, organization_id, source, action, requested_by, reason, countdown_seconds, restart_at)
      VALUES (${b.id}, ${b.organization_id}, 'manual', ${target === "build" ? "update_build" : "update_version"}, ${userId},
              ${cleanRestartReason(`update to ${to}`)}, ${seconds}, now() + make_interval(secs => ${seconds}))
      ON CONFLICT DO NOTHING`;
    if (!added.count) throw new ApiError(409, "restart_in_progress", "A restart countdown is already running on this server. Cancel it first.");
    await auditServer(sql, req, b.organization_id, b, "provider.server.software.update.schedule", {
      externalServerId: b.external_server_id, name: b.external_name, target, from: `${state.name} ${state.version} build ${state.build}`, to,
      delayMinutes: Math.round(seconds / 60),
    });
    return to;
  }

  app.post("/organizations/:orgId/providers/software/update", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Update several servers to the newest build of their version at once. Each server gets its own countdown, and its own line in the answer saying whether it started. Audited per server.",
      params: z.object({ orgId: Id }),
      body: z.object({
        bindingIds: z.array(Id).min(1).max(MAX_BULK_SERVERS),
        /** How long players are warned for on each server. 0 updates straight away. */
        delayMinutes: z.number().int().min(0).max(MAX_RESTART_COUNTDOWN_S / 60),
      }),
      response: {
        200: z.object({
          results: z.array(z.object({
            bindingId: Id, name: z.string().nullable(), started: z.boolean(),
            /** What the server is being updated to, such as "Paper build 232". */
            to: z.string().nullable(),
            /** Why this server's update didn't start. */
            error: z.string().nullable(),
          })),
        }),
        403: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const access = await serverAccess(sql, auth, req.params.orgId);
    await access.requireAny(req.body.bindingIds, "software");
    const results = [];
    // One at a time, in the order asked for. A server that can't be updated doesn't stop the others.
    for (const bindingId of new Set(req.body.bindingIds)) {
      let name: string | null = null;
      try {
        const b = await restartBinding(req.params.orgId, bindingId);
        await access.require(b, "software");
        name = b.external_name;
        const to = await startSoftwareUpdate(req, auth.userId, b, "build", req.body.delayMinutes);
        results.push({ bindingId, name, started: true, to, error: null });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        results.push({ bindingId, name, started: false, to: null, error: err.message });
      }
    }
    return { results };
  });

  // --- Files ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List a folder on an external server: folders first, then files, each by name",
      params: BindingParams,
      querystring: z.object({ path: FolderPath.default("/") }),
      response: {
        200: z.array(z.object({ name: z.string(), path: z.string(), isDirectory: z.boolean(), size: z.number().nullable(), modifiedAt: z.string().nullable() })),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    return await call(conn.id, () => adapter.listFiles(conn.id, binding.external_server_id, req.query.path));
  });

  // --- Backups ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/backups", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List backups for an external server",
      params: BindingParams,
      response: {
        200: z.array(z.object({ id: z.string(), name: z.string(), resourceType: z.string(), status: z.string(), size: z.number().nullable(), createdAt: z.string(), completedAt: z.string().nullable() })),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    return await call(conn.id, () => adapter.listBackups(conn.id, binding.external_server_id));
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/backups", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a backup for an external server",
      params: BindingParams,
      body: z.object({ name: z.string().min(1).max(80) }),
      response: {
        201: z.object({ id: z.string(), status: z.string() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const result = await call(conn.id, () => adapter.createBackup(conn.id, binding.external_server_id, req.body.name));
    reply.code(201);
    return result;
  });

  // --- Import: link an external server to an Arcten minecraft_server record ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/import", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Import an external server into Arcten as a managed minecraft_server",
      params: BindingParams,
      body: z.object({ projectId: Id }),
      response: {
        200: z.object({ serverId: Id, bindingId: Id }),
        403: ErrorBody,
        404: ErrorBody,
        409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.import");

    // Arcten runs every minecraft_server on its own nodes. Until an imported server's controls go to its
    // provider instead, importing would create one whose start, stop and settings don't work.
    throw new ProviderError("PROVIDER_UNSUPPORTED", "Importing servers isn't available yet. You can start, stop and restart them from the Providers page.");
  });

  // --- Server detail for external servers ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/details", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get detailed information about an external server",
      params: BindingParams,
      response: {
        200: z.object({
          id: z.string(), name: z.string(), status: z.string(),
          edition: z.string(), software: z.string().nullable(), version: z.string().nullable(),
          address: z.string().nullable(), port: z.number().nullable(),
          uptimeSeconds: z.number().nullable(),
          cpuPercent: z.number().nullable(), memoryUsedBytes: z.number().nullable(), diskUsedBytes: z.number().nullable(),
          playersOnline: z.number().nullable(), playersMax: z.number().nullable(),
        }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const details = await call(conn.id, () => adapter.getServer(conn.id, binding.external_server_id));
    if (!details) throw notFound("Server not reachable at provider");
    return {
      id: details.externalId, name: details.name, status: details.status,
      edition: details.edition, software: details.software, version: details.version,
      address: details.address, port: details.port,
      uptimeSeconds: details.uptimeSeconds,
      cpuPercent: details.cpuPercent, memoryUsedBytes: details.memoryUsedBytes, diskUsedBytes: details.diskUsedBytes,
      playersOnline: details.playersOnline, playersMax: details.playersMax,
    };
  });

  // --- Files: view, edit, upload, download, delete, new folder, rename ---
  // Listing a folder needs providers.view. Opening or downloading a file needs providers.manage, because
  // server files hold secrets such as database passwords and the RCON password.

  /** Record a change to a server's files. */
  const auditFile = (req: Parameters<typeof audit>[1], orgId: string, binding: { id: string; external_server_id: string }, action: string, metadata: Record<string, unknown>) =>
    audit(sql, req, {
      organizationId: orgId, action: `provider.file.${action}`, targetType: "external_server_binding", targetId: binding.id,
      outcome: "success", metadata: { externalServerId: binding.external_server_id, ...metadata },
    });

  app.get("/organizations/:orgId/providers/servers/:bindingId/files/read", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Read a text file on an external server (up to 2 MiB). Files that aren't text answer 415: download those.",
      params: BindingParams,
      querystring: z.object({ path: FilePath }),
      response: { 200: z.object({ content: z.string() }), 403: ErrorBody, 404: ErrorBody, 413: ErrorBody, 415: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const content = await call(conn.id, () => adapter.readFile(conn.id, binding.external_server_id, req.query.path));
    return { content };
  });

  app.put("/organizations/:orgId/providers/servers/:bindingId/files/write", {
    bodyLimit: 2 * MAX_PROVIDER_TEXT_BYTES,
    schema: {
      tags: ["Hosting Providers"],
      summary: "Save a text file on an external server, replacing it if it exists (audited)",
      params: BindingParams,
      body: z.object({ path: FilePath, content: z.string().max(MAX_PROVIDER_TEXT_BYTES) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.writeFile(conn.id, binding.external_server_id, req.body.path, req.body.content));
    await auditFile(req, req.params.orgId, binding, "write", { path: req.body.path, size: Buffer.byteLength(req.body.content) });
    return noContent(reply);
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/files/download", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Download one file from an external server (up to 256 MiB)",
      params: BindingParams,
      querystring: z.object({ path: FilePath }),
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const { size, stream } = await call(conn.id, () => adapter.downloadFile(conn.id, binding.external_server_id, req.query.path));
    const name = req.query.path.split("/").pop()!.replace(/[^\w.\-]/g, "_");
    return reply.header("content-type", "application/octet-stream").header("content-length", size)
      .header("content-disposition", `attachment; filename="${name}"`).header("x-content-type-options", "nosniff").send(stream);
  });

  // An upload is the file's bytes and nothing else, passed straight on to the provider service.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/upload", {
    bodyLimit: MAX_PROVIDER_FILE_BYTES,
    schema: {
      tags: ["Hosting Providers"],
      summary: "Upload a file to an external server (raw bytes, Content-Type: application/octet-stream, up to 256 MiB). Replaces a file with the same name. Audited.",
      params: BindingParams,
      querystring: z.object({ path: FilePath }),
      response: { 200: z.object({ path: z.string(), size: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 413: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const length = Number(req.headers["content-length"]);
    if (!(req.body instanceof Readable) || !Number.isSafeInteger(length) || length < 0) {
      throw new ApiError(400, "invalid_upload", "Send the file's bytes with Content-Type: application/octet-stream and a Content-Length.");
    }
    if (length > MAX_PROVIDER_FILE_BYTES) throw new ApiError(413, "file_too_large", "That file is bigger than 256 MB, the most Arcten uploads in one go.");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    let body = req.body, doubtful = false;
    if (isScanned(req.query.path) && length <= MAX_PLUGIN_JAR_BYTES) {
      // Read whole, so that known malware never reaches the server.
      const chunks: Buffer[] = [];
      let got = 0;
      for await (const chunk of body) {
        if ((got += (chunk as Buffer).length) > length) throw new ApiError(400, "invalid_upload", "The file is longer than its Content-Length says.");
        chunks.push(chunk as Buffer);
      }
      const file = Buffer.concat(chunks);
      doubtful = await refuseMalware(sql, req.params.orgId, req.query.path, file);
      body = Readable.from([file]);
    }
    const size = await call(conn.id, () => adapter.uploadFile(conn.id, binding.external_server_id, req.query.path, body, length));
    if (doubtful) await checkFilesSoon(sql, binding.id);
    await auditFile(req, req.params.orgId, binding, "upload", { path: req.query.path, size });
    return { path: req.query.path, size };
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Delete a file on an external server, or a folder with everything in it (audited)",
      params: BindingParams,
      querystring: z.object({ path: FilePath }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.deleteFile(conn.id, binding.external_server_id, req.query.path));
    await auditFile(req, req.params.orgId, binding, "delete", { path: req.query.path });
    return noContent(reply);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/mkdir", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a folder on an external server (audited)",
      params: BindingParams,
      body: z.object({ path: FilePath }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.createDirectory(conn.id, binding.external_server_id, req.body.path));
    await auditFile(req, req.params.orgId, binding, "mkdir", { path: req.body.path });
    return noContent(reply);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/rename", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Rename or move a file or folder on an external server (audited)",
      params: BindingParams,
      body: z.object({ oldPath: FilePath, newPath: FilePath }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.renameFile(conn.id, binding.external_server_id, req.body.oldPath, req.body.newPath));
    await auditFile(req, req.params.orgId, binding, "rename", { oldPath: req.body.oldPath, newPath: req.body.newPath });
    return noContent(reply);
  });

  // --- Backup restore and download ---

  app.post("/organizations/:orgId/providers/servers/:bindingId/backups/:backupId/restore", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Restore a backup on an external server",
      params: z.object({ orgId: Id, bindingId: Id, backupId: z.string().min(1).max(64) }),
      response: {
        200: z.object({ success: z.boolean(), error: z.string().nullable() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const result = await call(conn.id, () => adapter.restoreBackup(conn.id, binding.external_server_id, req.params.backupId));
    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "provider.backup.restore",
      targetType: "external_server_binding",
      targetId: binding.id,
      outcome: result.success ? "success" : "failure",
      metadata: { backupId: req.params.backupId, error: result.error },
    });
    return result;
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/backups/:backupId/download", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get a download URL for a backup",
      params: z.object({ orgId: Id, bindingId: Id, backupId: z.string().min(1).max(64) }),
      response: {
        200: z.object({ url: z.string().nullable() }),
        403: ErrorBody, 404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const url = await call(conn.id, () => adapter.downloadBackupUrl(conn.id, binding.external_server_id, req.params.backupId));
    return { url };
  });

  /** The connection in the request, once the caller is known to be allowed to manage it. */
  async function manageableConnection(auth: ReturnType<typeof requireAuth>, { orgId, connectionId }: z.infer<typeof ConnParams>) {
    const subject = await orgSubject(sql, auth, orgId);
    demand(subject, "providers.manage");
    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type FROM hosting_provider_connections
      WHERE id = ${connectionId} AND organization_id = ${orgId}`;
    if (!conn) throw notFound("Provider connection");
    return conn;
  }

  async function resolveBinding(orgId: string, bindingId: string) {
    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${bindingId} AND b.organization_id = ${orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType }[]>`
      SELECT id, provider_type
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = adapters[conn.provider_type];

    return { adapter, conn, binding };
  }
};
