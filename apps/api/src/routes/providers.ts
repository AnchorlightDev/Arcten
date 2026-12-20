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
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, Timestamp } from "../schemas.js";
import { newId } from "../security.js";
import { encrypt, decrypt } from "../secrets.js";
import { ShockbyteAdapter } from "../providers/shockbyte.js";
import { ProviderError } from "../providers/types.js";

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
  arctenServerId: z.string().nullable(),
  importedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
});

function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function getAdapter(providerType: ProviderType): ShockbyteAdapter {
  if (providerType === "shockbyte") return new ShockbyteAdapter();
  throw new ApiError(400, "unsupported_provider", `Provider type "${providerType}" is not supported`);
}

export const providerRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk, eventBus } = app.deps;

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
        cliPath: z.string().min(1).max(500).optional(),
      }),
      response: { 201: ProviderConnectionOut, 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

    const id = newId();
    const capabilities = defaultCapabilities();
    const authPayload = JSON.stringify({ cliPath: req.body.cliPath ?? "panel" });
    const encAuth = encrypt(mk, Buffer.from(authPayload, "utf8"), `provider:${id}`);

    await sql`
      INSERT INTO hosting_provider_connections (id, organization_id, provider_type, label, status, capabilities, encrypted_auth, auth_key_version)
      VALUES (${id}, ${req.params.orgId}, ${req.body.providerType}, ${req.body.label}, 'pending', ${sql.json(capabilities as any)}, ${encAuth}, ${mk.version})`;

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

  app.delete("/organizations/:orgId/providers/connections/:connectionId", {
    schema: {
      tags: ["Hosting Providers"],
      summary: "Remove a provider connection",
      params: ConnParams,
      response: { 204: z.undefined(), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "providers.manage");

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

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    try {
      const result = await adapter.validateConnection(conn.id);
      const newStatus = result.valid ? "connected" : "authentication_required";
      await sql`
        UPDATE hosting_provider_connections
        SET status = ${newStatus}, account_id = ${result.accountId}, account_name = ${result.accountName},
            last_sync_error = ${result.error}, updated_at = now()
        WHERE id = ${conn.id}`;
      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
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

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number; status: string }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version, status
      FROM hosting_provider_connections
      WHERE id = ${req.params.connectionId} AND organization_id = ${req.params.orgId}`;
    if (!conn) throw notFound("Provider connection");
    if (conn.status !== "connected") throw new ApiError(409, "connection_not_ready", "Connection must be validated before discovery");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    try {
      const servers = await adapter.listServers(conn.id);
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
    } finally {
      adapter.removeConnection(conn.id);
    }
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
             b.external_metadata
      FROM external_server_bindings b
      WHERE b.organization_id = ${req.params.orgId}
        ${filter ? sql`AND b.connection_id = ${filter}` : sql``}
      ORDER BY b.external_name`;
    const MiB = 1024 * 1024;
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      externalId: r.external_server_id,
      name: r.external_name,
      gameType: r.external_metadata?.gameType ?? "minecraft",
      edition: r.external_edition ?? "unknown",
      software: r.external_software,
      version: r.external_version,
      status: r.external_status ?? "unknown",
      address: r.external_address,
      port: r.external_port,
      location: r.external_metadata?.location ?? null,
      allocatedMemoryMb: r.external_metadata?.allocatedMemoryBytes ? Math.round(r.external_metadata.allocatedMemoryBytes / MiB) : null,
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

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    try {
      const { action } = req.body;
      const fn = action === "start" ? adapter.startServer : action === "stop" ? adapter.stopServer : adapter.restartServer;
      const result = await fn.call(adapter, conn.id, binding.external_server_id);

      await audit(sql, req, {
        organizationId: req.params.orgId,
        action: `provider.server.${action}`,
        targetType: "external_server_binding",
        targetId: binding.id,
        outcome: result.success ? "success" : "failure",
        metadata: { externalServerId: binding.external_server_id, error: result.error },
      });

      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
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

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    try {
      return await adapter.sendConsoleCommand(conn.id, binding.external_server_id, req.body.command);
    } finally {
      adapter.removeConnection(conn.id);
    }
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

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    try {
      return await adapter.getConsoleHistory(conn.id, binding.external_server_id);
    } finally {
      adapter.removeConnection(conn.id);
    }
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
    try {
      return await adapter.listFiles(conn.id, binding.external_server_id, req.query.path);
    } finally {
      adapter.removeConnection(conn.id);
    }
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
    try {
      return await adapter.listBackups(conn.id, binding.external_server_id);
    } finally {
      adapter.removeConnection(conn.id);
    }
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
    try {
      const result = await adapter.createBackup(conn.id, binding.external_server_id, req.body.name);
      reply.code(201);
      return result;
    } finally {
      adapter.removeConnection(conn.id);
    }
  });

  async function resolveBinding(orgId: string, bindingId: string) {
    const [binding] = await sql<{ id: string; connection_id: string; external_server_id: string }[]>`
      SELECT b.id, b.connection_id, b.external_server_id
      FROM external_server_bindings b
      WHERE b.id = ${bindingId} AND b.organization_id = ${orgId}`;
    if (!binding) throw notFound("External server");

    const [conn] = await sql<{ id: string; provider_type: ProviderType; encrypted_auth: Buffer; auth_key_version: number }[]>`
      SELECT id, provider_type, encrypted_auth, auth_key_version
      FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
    if (!conn) throw notFound("Provider connection");

    const adapter = getAdapter(conn.provider_type);
    const authData = JSON.parse(decrypt(mk, conn.encrypted_auth, `provider:${conn.id}`).toString("utf8"));
    adapter.registerConnection(conn.id, { cliPath: authData.cliPath ?? "panel" });

    return { adapter, conn, binding };
  }
};
