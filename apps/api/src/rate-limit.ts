import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Redis } from "ioredis";
import { ApiError } from "./http.js";

export interface RateLimitConfig {
  readLimit: number;
  writeLimit: number;
  windowSeconds: number;
}

const PREFIX = "arcten:rl:api:";

const EXEMPT = new Set([
  "/api/v1/health",
  "/api/v1/system/info",
]);

function key(identity: string, bucket: string, windowId: number) {
  return `${PREFIX}${bucket}:${identity}:${windowId}`;
}

function identity(req: FastifyRequest): string {
  if (req.auth?.apiTokenId) return `tok:${req.auth.apiTokenId}`;
  if (req.auth?.userId) return `usr:${req.auth.userId}`;
  return `ip:${req.ip}`;
}

export function rateLimitHook(redis: Redis | null, config: RateLimitConfig) {
  const { readLimit, writeLimit, windowSeconds } = config;

  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!redis) return;
    const url = req.routeOptions?.url ?? req.url;
    if (EXEMPT.has(url)) return;

    const isRead = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    const limit = isRead ? readLimit : writeLimit;
    const bucket = isRead ? "r" : "w";
    const windowId = Math.floor(Date.now() / (windowSeconds * 1000));
    const k = key(identity(req), bucket, windowId);

    try {
      const n = await redis.incr(k);
      if (n === 1) await redis.expire(k, windowSeconds + 5);

      reply.header("x-ratelimit-limit", limit);
      reply.header("x-ratelimit-remaining", Math.max(0, limit - n));

      if (n > limit) {
        const retryAfter = windowSeconds - Math.floor((Date.now() / 1000) % windowSeconds);
        reply.header("retry-after", retryAfter);
        throw new ApiError(429, "rate_limited", "API rate limit exceeded. Slow down and try again shortly.");
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      req.log.warn({ err }, "api rate limiter unavailable");
    }
  };
}
