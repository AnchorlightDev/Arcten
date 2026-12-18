import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type { Sql } from "./db.js";
import type { MasterKey } from "./secrets.js";
import { ApiError, requireAuth } from "./http.js";
import { hasConfirmedMfa, verifySecondFactor } from "./routes/mfa.js";

const PREFIX = "arcten:stepup:";
const WINDOW_S = 15 * 60;

function stepUpKey(sessionId: string) {
  return `${PREFIX}${sessionId}`;
}

export async function verifyStepUp(
  sql: Sql,
  mk: MasterKey,
  redis: Redis | null,
  req: FastifyRequest,
  code: string,
): Promise<void> {
  const auth = requireAuth(req);
  if (!(await verifySecondFactor(sql, mk, auth.userId, code))) {
    throw new ApiError(400, "bad_code", "That code is incorrect or expired.");
  }
  if (redis) {
    const k = stepUpKey(auth.sessionId);
    await redis.set(k, String(Date.now()), "EX", WINDOW_S);
  }
}

export async function requireStepUp(
  sql: Sql,
  redis: Redis | null,
  req: FastifyRequest,
): Promise<void> {
  const auth = requireAuth(req);
  if (!(await hasConfirmedMfa(sql, auth.userId))) return;
  if (!redis) return;
  const ts = await redis.get(stepUpKey(auth.sessionId));
  if (!ts) {
    throw new ApiError(403, "step_up_required", "This action requires a recent MFA verification. Submit your TOTP code to continue.");
  }
  const age = Date.now() - Number(ts);
  if (age > WINDOW_S * 1000) {
    throw new ApiError(403, "step_up_required", "Your MFA verification has expired. Submit a new TOTP code to continue.");
  }
}
