import { execFile } from "node:child_process";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { VERSION } from "../app.js";
import { ErrorBody, requireAuth } from "../http.js";
import { ApiError } from "../http.js";

const ALLOWED_CONTAINERS = new Set([
  "arcten-api-1",
  "arcten-web-1",
  "arcten-worker-1",
  "arcten-agent-1",
  "arcten-postgres-1",
  "arcten-redis-1",
]);

function dockerLogs(container: string, tail: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", ["logs", "--tail", String(tail), "--timestamps", container], {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve((stdout + stderr).trim());
    });
  });
}

function dockerPs(): Promise<{ name: string; status: string; image: string; uptime: string }[]> {
  return new Promise((resolve, reject) => {
    execFile("docker", ["ps", "-a", "--filter", "name=arcten", "--format", "{{.Names}}\t{{.Status}}\t{{.Image}}\t{{.RunningFor}}"], {
      timeout: 10_000,
    }, (err, stdout) => {
      if (err) return reject(err);
      const rows = stdout.trim().split("\n").filter(Boolean).map((line) => {
        const parts = line.split("\t");
        return { name: parts[0] ?? "", status: parts[1] ?? "", image: parts[2] ?? "", uptime: parts[3] ?? "" };
      });
      resolve(rows);
    });
  });
}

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

  app.get(
    "/system/containers",
    {
      schema: {
        tags: ["System"],
        summary: "List platform containers and their status",
        response: {
          200: z.object({
            containers: z.array(z.object({
              name: z.string(),
              status: z.string(),
              image: z.string(),
              uptime: z.string(),
            })),
          }),
          403: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform admin access required");
      try {
        const containers = await dockerPs();
        return { containers };
      } catch (err) {
        req.log.warn({ err }, "Failed to list containers");
        return { containers: [] };
      }
    },
  );

  app.get(
    "/system/containers/:name/logs",
    {
      schema: {
        tags: ["System"],
        summary: "Read logs from a platform container",
        params: z.object({ name: z.string() }),
        querystring: z.object({ tail: z.coerce.number().int().min(10).max(2000).default(200) }),
        response: {
          200: z.object({ container: z.string(), lines: z.array(z.string()) }),
          403: ErrorBody, 404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform admin access required");

      const { name } = req.params;
      if (!ALLOWED_CONTAINERS.has(name)) throw new ApiError(404, "not_found", "Container not found");

      try {
        const output = await dockerLogs(name, req.query.tail);
        return { container: name, lines: output ? output.split("\n") : [] };
      } catch (err) {
        req.log.warn({ err, container: name }, "Failed to read container logs");
        return { container: name, lines: [`Error reading logs: ${(err as Error).message}`] };
      }
    },
  );
};
