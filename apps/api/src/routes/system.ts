import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { VERSION } from "../app.js";

export const systemRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, redis } = app.deps;

  app.get(
    "/health",
    {
      schema: {
        tags: ["System"],
        summary: "Liveness and dependency health",
        security: [],
        response: {
          200: z.object({
            status: z.enum(["ok", "degraded"]),
            version: z.string(),
            checks: z.object({ database: z.enum(["ok", "down"]), redis: z.enum(["ok", "down", "not_configured"]) }),
          }),
        },
      },
    },
    async () => {
      const database = await sql`SELECT 1`.then(() => "ok" as const, () => "down" as const);
      const r = !redis
        ? ("not_configured" as const)
        : await redis.ping().then(() => "ok" as const, () => "down" as const);
      return { status: database === "ok" && r === "ok" ? ("ok" as const) : ("degraded" as const), version: VERSION, checks: { database, redis: r } };
    },
  );
};
