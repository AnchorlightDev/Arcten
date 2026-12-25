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
import { ProviderRunnerClient } from "@arcten/core/provider-runner";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, Timestamp } from "../schemas.js";
import { newId } from "../security.js";
import { onRunner, ShockbyteAdapter } from "../providers/shockbyte.js";
import { ProviderError, type ProviderAdapter } from "../providers/types.js";

const OrgParams = z.object({ orgId: Id });
const ConnParams = z.object({ orgId: Id, connectionId: Id });
const BindingParams = z.object({ orgId: Id, bindingId: Id });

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
        label: z.string().min(1).max(100),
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
      WHERE id = ${conn.id} AND status <> 'connected' RETURNING id`;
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
      const existing = await sql<{ id: string }[]>`
        SELECT id FROM external_server_bindings
        WHERE connection_id = ${conn.id} AND external_server_id = ${s.externalId}`;

      if (existing.length > 0) {
        await sql`
          UPDATE external_server_bindings
          SET external_name = ${s.name}, external_status = ${s.status},
              external_address = ${s.address}, external_port = ${s.port},
              external_edition = ${s.edition}, external_software = ${s.software},
              external_version = ${s.version}, external_metadata = ${sql.json(s.metadata as any)},
              last_seen_at = now(), updated_at = now()
          WHERE id = ${existing[0]!.id}`;
        results.push({
          id: existing[0]!.id,
          connectionId: conn.id,
          providerType: conn.provider_type,
          externalId: s.externalId,
          name: s.name,
          gameType: s.gameType,
          edition: s.edition,
          software: s.software,
          version: s.version,
          status: s.status,
          address: s.address,
          port: s.port,
          location: s.location,
          allocatedMemoryMb: s.allocatedMemoryBytes ? Math.round(s.allocatedMemoryBytes / MiB) : null,
          playersOnline: s.playersOnline,
          playersMax: s.playersMax,
          arctenServerId: null,
          importedAt: null,
          lastSeenAt: new Date().toISOString(),
        });
      } else {
        const bindingId = newId();
        await sql`
          INSERT INTO external_server_bindings (id, organization_id, connection_id, external_server_id,
            external_name, external_status, external_address, external_port, external_edition,
            external_software, external_version, external_metadata, last_seen_at)
          VALUES (${bindingId}, ${req.params.orgId}, ${conn.id}, ${s.externalId},
            ${s.name}, ${s.status}, ${s.address}, ${s.port}, ${s.edition},
            ${s.software}, ${s.version}, ${sql.json(s.metadata as any)}, now())`;
        results.push({
          id: bindingId,
          connectionId: conn.id,
          providerType: conn.provider_type,
          externalId: s.externalId,
          name: s.name,
          gameType: s.gameType,
          edition: s.edition,
          software: s.software,
          version: s.version,
          status: s.status,
          address: s.address,
          port: s.port,
          location: s.location,
          allocatedMemoryMb: s.allocatedMemoryBytes ? Math.round(s.allocatedMemoryBytes / MiB) : null,
          playersOnline: s.playersOnline,
          playersMax: s.playersMax,
          arctenServerId: null,
          importedAt: null,
          lastSeenAt: new Date().toISOString(),
        });
      }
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
             b.external_metadata, c.provider_type,
             coalesce(b.last_seen_at > now() - interval '10 minutes', false) AS fresh
      FROM external_server_bindings b JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE b.organization_id = ${req.params.orgId}
        ${filter ? sql`AND b.connection_id = ${filter}` : sql``}
      ORDER BY b.external_name`;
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
    demand(subject, "providers.manage");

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

    const { action } = req.body;
    const fn = action === "start" ? adapter.startServer : action === "stop" ? adapter.stopServer : adapter.restartServer;
    const result = await call(conn.id, () => fn.call(adapter, conn.id, binding.external_server_id));
    if (result.success) {
      // Show it straight away. The next sync, within a minute, records what really happened.
      const status = { start: "starting", stop: "stopping", restart: "restarting" }[action];
      await sql`UPDATE external_server_bindings SET external_status = ${status}, updated_at = now() WHERE id = ${binding.id}`;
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
      summary: "Send a console command to an external server",
      params: BindingParams,
      body: z.object({ command: z.string().min(1).max(1000) }),
      response: {
        200: z.object({ success: z.boolean(), output: z.string().nullable(), error: z.string().nullable() }),
        403: ErrorBody,
        404: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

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

    return await call(conn.id, () => adapter.sendConsoleCommand(conn.id, binding.external_server_id, req.body.command));
  });

  app.get("/organizations/:orgId/providers/servers/:bindingId/console/history", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Get console history for an external server",
      params: BindingParams,
      response: {
        200: z.object({ lines: z.array(z.string()), timestamp: z.string().nullable() }),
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

    return await call(conn.id, () => adapter.getConsoleHistory(conn.id, binding.external_server_id));
  });

  // --- Files ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "List files on an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().default("/") }),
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

  // --- File read/write/delete/mkdir/rename ---

  app.get("/organizations/:orgId/providers/servers/:bindingId/files/read", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Read a file from an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().min(1).max(500) }),
      response: { 200: z.object({ content: z.string() }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.view");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    const content = await call(conn.id, () => adapter.readFile(conn.id, binding.external_server_id, req.query.path));
    return { content };
  });

  app.put("/organizations/:orgId/providers/servers/:bindingId/files/write", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Write a file on an external server",
      params: BindingParams,
      body: z.object({ path: z.string().min(1).max(500), content: z.string().max(10 * 1024 * 1024) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.writeFile(conn.id, binding.external_server_id, req.body.path, req.body.content));
    return noContent(reply);
  });

  app.delete("/organizations/:orgId/providers/servers/:bindingId/files", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Delete a file on an external server",
      params: BindingParams,
      querystring: z.object({ path: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.deleteFile(conn.id, binding.external_server_id, req.query.path));
    return noContent(reply);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/mkdir", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Create a directory on an external server",
      params: BindingParams,
      body: z.object({ path: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.createDirectory(conn.id, binding.external_server_id, req.body.path));
    return noContent(reply);
  });

  app.post("/organizations/:orgId/providers/servers/:bindingId/files/rename", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Rename/move a file on an external server",
      params: BindingParams,
      body: z.object({ oldPath: z.string().min(1).max(500), newPath: z.string().min(1).max(500) }),
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const { adapter, conn, binding } = await resolveBinding(req.params.orgId, req.params.bindingId);
    await call(conn.id, () => adapter.renameFile(conn.id, binding.external_server_id, req.body.oldPath, req.body.newPath));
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
