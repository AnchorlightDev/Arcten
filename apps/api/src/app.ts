import Fastify from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import swagger from "@fastify/swagger";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";
import { hashToken } from "./security.js";
import { captureException } from "@arcten/observability/sentry";
import { setupRoutes } from "./routes/setup.js";
import { authRoutes } from "./routes/auth.js";
import { orgRoutes } from "./routes/organizations.js";
import { projectRoutes } from "./routes/projects.js";
import { memberRoutes } from "./routes/members.js";
import { systemRoutes } from "./routes/system.js";
import { nodeRoutes } from "./routes/nodes.js";
import { agentDistRoutes } from "./routes/agent-dist.js";
import { serviceRoutes } from "./routes/services.js";
import { githubRoutes } from "./routes/github.js";
import { minecraftRoutes } from "./routes/minecraft.js";
import { updateRoutes } from "./routes/updates.js";
import { platformUpdateRoutes } from "./routes/platform-updates.js";
import { networkRoutes } from "./routes/networks.js";
import { jarRoutes } from "./routes/jars.js";
import { accessRoutes } from "./routes/access.js";
import { mfaRoutes } from "./routes/mfa.js";
import { oidcRoutes } from "./routes/oidc.js";
import { oauthRoutes } from "./routes/oauth.js";
import { sftpRoutes } from "./routes/sftp.js";
import { mcPortRoutes } from "./routes/mc-ports.js";
import { bedrockRoutes } from "./routes/bedrock.js";
import { mcPluginRoutes } from "./routes/mc-plugins.js";
import { databaseRoutes } from "./routes/databases.js";
import { monitoringRoutes } from "./routes/monitoring.js";
import { overviewRoutes } from "./routes/overview.js";
import { dnsRoutes } from "./routes/dns.js";
import { notificationRoutes } from "./routes/notifications.js";
import { backupStorageRoutes } from "./routes/backup-storage.js";
import { searchRoutes } from "./routes/search.js";
import { streamRoutes } from "./routes/streams.js";
import { logRoutes } from "./routes/logs.js";
import { eventRoutes } from "./routes/events.js";
import { uptimeRoutes } from "./routes/uptime.js";
import { operationRoutes } from "./routes/operations.js";
import { agentTunnelRoutes } from "./routes/agent-tunnel.js";
import { providerCompanionRoutes } from "./routes/provider-companions.js";
import { minecraftToolRoutes } from "./routes/minecraft-tools.js";
import { providerPluginRoutes } from "./routes/provider-plugins.js";
import { serverFileRoutes } from "./routes/server-files.js";
import { providerRoutes } from "./routes/providers.js";
import { migrationRoutes } from "./routes/migrations.js";
import type { Bus } from "./bus.js";
import type { EventBus } from "./event-bus.js";
import { rateLimitHook } from "./rate-limit.js";
import type { CA } from "./pki.js";
import type { AgentGateway } from "./gateway.js";
import { PROVIDER_ERROR_STATUS, ProviderError } from "./providers/types.js";

export const SESSION_COOKIE = "arcten_session";
export const CSRF_HEADER = "x-arcten-csrf";
export const VERSION = "1.4.0";

export interface Deps {
  config: Config;
  sql: Sql;
  redis: Redis | null;
  agent: { ca: CA; bus: Bus };
  eventBus: EventBus;
  mk: import("./secrets.js").MasterKey;
  gateway?: AgentGateway;
}

declare module "fastify" {
  interface FastifyInstance {
    deps: Deps;
    agent: Deps["agent"];
  }
}

const CORRELATION_RE = /^[A-Za-z0-9._-]{8,64}$/;

export async function buildApp(deps: Deps) {
  const { config, sql } = deps;
  const app = Fastify({
    logger:
      config.logLevel === "silent"
        ? false
        : {
            level: config.logLevel,
            redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'],
          },
    bodyLimit: 1024 * 1024,
    trustProxy: config.env === "production" ? "loopback,uniquelocal" : "loopback",
    genReqId: (req) => {
      const h = req.headers["x-correlation-id"];
      return typeof h === "string" && CORRELATION_RE.test(h) ? h : randomUUID();
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.decorate("deps", deps);
  app.decorate("agent", deps.agent);
  app.decorateRequest("auth", null);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: "same-origin" },
  });
  await app.register(cookie);
  // Keep the raw JSON body (webhook signatures are computed over exact bytes).
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as { rawBody?: string }).rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      const err = new Error("Request body is not valid JSON") as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Arcten API",
        version: VERSION,
        description: "Arcten control plane API. All routes are versioned under /api/v1.",
      },
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: SESSION_COOKIE },
          apiToken: { type: "http", scheme: "bearer", bearerFormat: "Arcten API token" },
        },
      },
      security: [{ session: [] }, { apiToken: [] }],
    },
    transform: jsonSchemaTransform,
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-correlation-id", req.id);
    reply.header("cache-control", "no-store");

    // CSRF / cross-origin protection for state-changing requests. Browsers can't
    // add a custom header cross-origin without a CORS preflight, which we never grant.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && origin !== config.publicUrl) {
        throw new ApiError(403, "bad_origin", "Cross-origin request rejected.");
      }
      const hasBearer = typeof req.headers.authorization === "string" && /^Bearer\s+\S+$/i.test(req.headers.authorization);
      if (req.headers[CSRF_HEADER] !== "1" && !hasBearer && !req.routeOptions.config?.csrfExempt) {
        throw new ApiError(403, "csrf", `Missing ${CSRF_HEADER} header.`);
      }
    }

    const authorization = req.headers.authorization;
    const bearer = typeof authorization === "string" ? /^Bearer\s+(\S+)$/i.exec(authorization) : null;
    if (bearer) {
      const raw = bearer[1]!;
      const tokenMatch = /^lsat_[A-Za-z0-9_-]{40,60}$/.test(raw);
      if (!tokenMatch) return;
      const rows = await sql<
        { token_id: string; user_id: string; email: string; display_name: string; platform_role: "owner" | "admin" | "none"; organization_id: string | null; oauth_grant_id: string | null; token_name: string; app_name: string | null; scopes: string[]; stale: boolean }[]
      >`SELECT t.id AS token_id, u.id AS user_id, u.email, u.display_name, u.platform_role, t.organization_id, t.oauth_grant_id, t.name AS token_name, c.name AS app_name, t.scopes,
               t.last_used_at IS NULL OR t.last_used_at < now() - interval '1 minute' AS stale
        FROM api_tokens t JOIN users u ON u.id = t.user_id
        LEFT JOIN oauth_grants g ON g.id = t.oauth_grant_id LEFT JOIN oauth_clients c ON c.id = g.client_id
        WHERE t.token_hash = ${hashToken(raw)} AND t.revoked_at IS NULL AND t.expires_at > now() AND u.disabled_at IS NULL`;
      const t = rows[0];
      if (!t) return;
      // A connected app never gets platform administrator powers, also when it is for all organisations.
      const scoped = !!t.organization_id || !!t.oauth_grant_id;
      req.auth = { userId: t.user_id, sessionId: t.token_id, apiTokenId: t.token_id, email: t.email, displayName: t.display_name,
        platformRole: scoped ? "none" : t.platform_role, tokenOrganizationId: t.organization_id, tokenScopes: t.scopes,
        via: t.app_name !== null ? { kind: "app", name: t.app_name } : { kind: "token", name: t.token_name } };
      if (t.stale) await sql`UPDATE api_tokens SET last_used_at = now() WHERE id = ${t.token_id}`;
      return;
    }

    const token = req.cookies[SESSION_COOKIE];
    if (!token) return;
    const rows = await sql<
      { session_id: string; user_id: string; email: string; display_name: string; platform_role: "owner" | "admin" | "none"; stale: boolean }[]
    >`
      SELECT s.id AS session_id, u.id AS user_id, u.email, u.display_name, u.platform_role,
             s.last_seen_at < now() - interval '1 minute' AS stale
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${hashToken(token)} AND s.revoked_at IS NULL
        AND s.expires_at > now() AND u.disabled_at IS NULL`;
    const s = rows[0];
    if (!s) return;
    req.auth = {
      sessionId: s.session_id,
      userId: s.user_id,
      email: s.email,
      displayName: s.display_name,
      platformRole: s.platform_role,
    };
    if (s.stale) await sql`UPDATE sessions SET last_seen_at = now() WHERE id = ${s.session_id}`;
  });

  app.addHook("onRequest", rateLimitHook(deps.redis, {
    readLimit: config.apiRateLimitRead,
    writeLimit: config.apiRateLimitWrite,
    windowSeconds: config.apiRateLimitWindowS,
  }));

  app.setErrorHandler((err, req, reply) => {
    const correlationId = String(req.id);
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: {
          code: "validation_failed",
          message: "Some fields are invalid.",
          correlationId,
          details: err.validation.map((v) => ({
            field: v.instancePath.replace(/^\//, "").replace(/\//g, ".") || "",
            message: v.message,
          })),
        },
      });
    }
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, correlationId, details: err.details } });
    }
    if (err instanceof ProviderError) {
      return reply.code(PROVIDER_ERROR_STATUS[err.code] ?? 502).send({ error: { code: err.code.toLowerCase(), message: err.message, correlationId } });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: { code: "bad_request", message: e.message ?? "Bad request", correlationId } });
    }
    req.log.error({ err }, "unhandled error");
    void captureException(config.sentryDsn, "api", err);
    return reply.code(500).send({
      error: { code: "internal", message: "Something went wrong. Quote the correlation ID when reporting this.", correlationId },
    });
  });

  // Workloads need somewhere to run: refuse to create or deploy anything until a node exists.
  const NODE_REQUIRED_ROUTES = new Set([
    "/api/v1/organizations/:orgId/projects/:projectId/services",
    "/api/v1/organizations/:orgId/services/:serviceId/deployments",
    "/api/v1/organizations/:orgId/projects/:projectId/minecraft/servers",
    "/api/v1/organizations/:orgId/projects/:projectId/minecraft/networks",
    "/api/v1/organizations/:orgId/minecraft/networks/:networkId/backends",
    "/api/v1/organizations/:orgId/projects/:projectId/databases",
  ]);
  app.addHook("preHandler", async (req) => {
    if (req.method !== "POST" || !NODE_REQUIRED_ROUTES.has(req.routeOptions.url ?? "")) return;
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM nodes WHERE removed_at IS NULL`;
    if (!row || row.n === 0) {
      throw new ApiError(409, "no_nodes", "Add a node before deploying. Go to Nodes → Add node to enrol a server.");
    }
    const serviceId = (req.params as { serviceId?: string }).serviceId;
    if (serviceId) {
      const [svc] = await sql<{ name: string | null; state: string | null }[]>`
        SELECT n.name, n.connection_state AS state FROM services s LEFT JOIN nodes n ON n.id = s.node_id WHERE s.id = ${serviceId}`;
      if (svc && svc.state !== "connected") {
        throw new ApiError(409, "node_offline", `${svc.name ?? "This service's node"} is offline. Deploy again once it reconnects.`);
      }
    }
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: "not_found", message: "Route not found", correlationId: String(req.id) } }),
  );

  await app.register(
    async (v1) => {
      await v1.register(systemRoutes);
      await v1.register(setupRoutes);
      await v1.register(authRoutes);
      await v1.register(mfaRoutes);
      await v1.register(oidcRoutes);
      await v1.register(oauthRoutes);
      await v1.register(orgRoutes);
      await v1.register(projectRoutes);
      await v1.register(memberRoutes);
      await v1.register(nodeRoutes);
      await v1.register(agentDistRoutes);
      await v1.register(serviceRoutes);
      await v1.register(githubRoutes);
      await v1.register(minecraftRoutes);
      await v1.register(minecraftToolRoutes);
      await v1.register(updateRoutes);
      await v1.register(platformUpdateRoutes);
      await v1.register(networkRoutes);
      await v1.register(jarRoutes);
      await v1.register(accessRoutes);
      await v1.register(sftpRoutes);
      await v1.register(mcPortRoutes);
      await v1.register(bedrockRoutes);
      await v1.register(mcPluginRoutes);
      await v1.register(databaseRoutes);
      await v1.register(monitoringRoutes);
      await v1.register(overviewRoutes);
      await v1.register(notificationRoutes);
      await v1.register(backupStorageRoutes);
      await v1.register(searchRoutes);
      await v1.register(dnsRoutes);
      await v1.register(streamRoutes);
      await v1.register(logRoutes);
      await v1.register(eventRoutes);
      await v1.register(uptimeRoutes);
      await v1.register(operationRoutes);
      await v1.register(agentTunnelRoutes);
      await v1.register(providerRoutes);
      await v1.register(providerPluginRoutes);
      await v1.register(serverFileRoutes);
      await v1.register(providerCompanionRoutes);
      await v1.register(migrationRoutes);
    },
    { prefix: "/api/v1" },
  );

  return app;
}
