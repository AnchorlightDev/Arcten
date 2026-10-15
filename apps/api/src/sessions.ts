import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { SESSION_COOKIE } from "./app.js";
import type { Config } from "./config.js";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";
import { newId, newToken } from "./security.js";

export async function startSession(
  sql: Sql,
  config: Config,
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<void> {
  const { raw, hash } = newToken("lss_");
  const ua = (req.headers["user-agent"] ?? "").slice(0, 400) || null;
  await sql`
    INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, expires_at)
    VALUES (${newId()}, ${userId}, ${hash}, ${req.ip || null}, ${ua},
            now() + ${config.sessionTtlMs + " milliseconds"}::interval)`;
  await sql`UPDATE users SET last_login_at = now(), failed_login_count = 0, locked_until = NULL WHERE id = ${userId}`;
  reply.setCookie(SESSION_COOKIE, raw, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.cookieSecure,
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply, config: Config) {
  reply.clearCookie(SESSION_COOKIE, { path: "/", httpOnly: true, sameSite: "lax", secure: config.cookieSecure });
}

/**
 * Per-IP sliding-minute limit on login/setup attempts, stored in Redis so it
 * holds across API replicas. If Redis is unavailable we fail open and rely on
 * the per-account lockout in PostgreSQL, logging the degradation.
 */
export async function rateLimit(redis: Redis | null, req: FastifyRequest, bucket: string, limit: number) {
  if (!redis) return;
  const key = `lodestar:rl:${bucket}:${req.ip}:${Math.floor(Date.now() / 60000)}`;
  try {
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 70);
    if (n > limit) {
      throw new ApiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    req.log.warn({ err }, "rate limiter unavailable; relying on account lockout");
  }
}
