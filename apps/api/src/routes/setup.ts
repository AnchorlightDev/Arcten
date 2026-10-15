import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { setupRequired } from "../bootstrap.js";
import { ApiError, ErrorBody } from "../http.js";
import { DisplayName, Email, Password } from "../schemas.js";
import { hashPassword, hashToken, newId, slugify } from "../security.js";
import { rateLimit, startSession } from "../sessions.js";

export const setupRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, redis } = app.deps;

  app.get(
    "/setup/status",
    {
      schema: {
        tags: ["Setup"],
        summary: "Whether first-run setup is still required",
        security: [],
        response: { 200: z.object({ setupRequired: z.boolean() }) },
      },
    },
    async () => ({ setupRequired: await setupRequired(sql) }),
  );

  app.post(
    "/setup",
    {
      schema: {
        tags: ["Setup"],
        summary: "Create the Platform Owner and first organisation using the one-time bootstrap token",
        security: [],
        body: z.object({
          bootstrapToken: z.string().min(10).max(200),
          email: Email,
          displayName: DisplayName,
          password: Password,
          organizationName: z.string().trim().min(2).max(80),
        }),
        response: { 201: z.object({ organizationId: z.string().uuid() }), 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      await rateLimit(redis, req, "setup", config.loginRateLimit);
      const b = req.body;
      const orgSlug = slugify(b.organizationName) || "organisation";
      const passwordHash = await hashPassword(b.password);

      const result = await sql.begin(async (tx) => {
        // Serialise concurrent setup attempts.
        await tx`LOCK TABLE users IN EXCLUSIVE MODE`;
        const [row] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM users`;
        if ((row?.n ?? 0) > 0) throw new ApiError(409, "already_set_up", "Lodestar has already been set up. Sign in instead.");

        const consumed = await tx`
          UPDATE bootstrap_tokens SET consumed_at = now()
          WHERE token_hash = ${hashToken(b.bootstrapToken.trim())} AND consumed_at IS NULL AND expires_at > now()
          RETURNING id`;
        if (consumed.length === 0) {
          throw new ApiError(403, "invalid_bootstrap_token", "That setup token is invalid or expired. Check the API console for the current token.");
        }
        const userId = newId();
        const orgId = newId();
        await tx`INSERT INTO users (id, email, display_name, password_hash, platform_role)
                 VALUES (${userId}, ${b.email}, ${b.displayName}, ${passwordHash}, 'owner')`;
        await tx`INSERT INTO organizations (id, slug, name) VALUES (${orgId}, ${orgSlug}, ${b.organizationName})`;
        await tx`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'org_admin')`;
        return { userId, orgId };
      });

      await startSession(sql, config, req, reply, result.userId);
      req.auth = { userId: result.userId, sessionId: "", email: b.email, displayName: b.displayName, platformRole: "owner" };
      await audit(sql, req, {
        organizationId: result.orgId,
        action: "platform.bootstrap",
        targetType: "organization",
        targetId: result.orgId,
        outcome: "success",
        metadata: { organizationName: b.organizationName },
      });
      return reply.code(201).send({ organizationId: result.orgId });
    },
  );
};
