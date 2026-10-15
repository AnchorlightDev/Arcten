import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, noContent, requireAuth } from "../http.js";
import { generateRecoveryCodes, generateTotpSecret, otpauthUri, verifyTotp } from "../mfa.js";
import { openValue, sealValue } from "../secrets.js";
import { hashToken, newId, verifyPassword } from "../security.js";

const aad = (userId: string) => `mfa:${userId}`;

/** Loads the user's TOTP secret, confirmed or not. */
async function loadSecret(sql: import("../db.js").Sql, mk: import("../secrets.js").MasterKey, userId: string) {
  const [row] = await sql<{ secret_cipher: Buffer; key_version: number; confirmed_at: Date | null }[]>`
    SELECT secret_cipher, key_version, confirmed_at FROM mfa_credentials WHERE user_id = ${userId} AND kind = 'totp'`;
  if (!row) return null;
  return { secret: openValue(mk, row.secret_cipher, row.key_version, aad(userId)), confirmed: row.confirmed_at != null };
}

/** Verifies a TOTP code or burns a recovery code. Used at login and for sensitive changes. */
export async function verifySecondFactor(
  sql: import("../db.js").Sql,
  mk: import("../secrets.js").MasterKey,
  userId: string,
  code: string | undefined,
): Promise<boolean> {
  if (!code) return false;
  const loaded = await loadSecret(sql, mk, userId);
  if (loaded?.confirmed && verifyTotp(loaded.secret, code)) return true;
  // Otherwise try it as a one-time recovery code.
  const res = await sql`UPDATE mfa_recovery_codes SET used_at = now()
    WHERE user_id = ${userId} AND code_hash = ${hashToken(code.trim().toLowerCase())} AND used_at IS NULL RETURNING id`;
  return res.length > 0;
}

export async function hasConfirmedMfa(sql: import("../db.js").Sql, userId: string): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM mfa_credentials WHERE user_id = ${userId} AND kind = 'totp' AND confirmed_at IS NOT NULL`;
  return !!row;
}

export const mfaRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;

  app.get(
    "/auth/mfa",
    { schema: { tags: ["Authentication"], summary: "Your MFA status", response: { 200: z.object({ enrolled: z.boolean(), confirmed: z.boolean(), recoveryCodesRemaining: z.number() }), 401: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const [cred] = await sql<{ confirmed_at: Date | null }[]>`SELECT confirmed_at FROM mfa_credentials WHERE user_id = ${auth.userId} AND kind = 'totp'`;
      const [rc] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = ${auth.userId} AND used_at IS NULL`;
      return { enrolled: !!cred, confirmed: !!cred?.confirmed_at, recoveryCodesRemaining: rc?.n ?? 0 };
    },
  );

  app.post(
    "/auth/mfa/setup",
    { schema: { tags: ["Authentication"], summary: "Begin TOTP enrolment (not active until confirmed)", response: { 200: z.object({ secret: z.string(), otpauthUri: z.string() }), 401: ErrorBody, 409: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (await hasConfirmedMfa(sql, auth.userId)) throw new ApiError(409, "mfa_enabled", "MFA is already enabled. Disable it first to re-enrol.");
      const secret = generateTotpSecret();
      const sealed = sealValue(mk, secret, aad(auth.userId));
      // Replace any prior unconfirmed attempt.
      await sql`DELETE FROM mfa_credentials WHERE user_id = ${auth.userId} AND kind = 'totp' AND confirmed_at IS NULL`;
      await sql`INSERT INTO mfa_credentials (id, user_id, kind, secret_cipher, key_version) VALUES (${newId()}, ${auth.userId}, 'totp', ${sealed.cipher}, ${sealed.version})`;
      await audit(sql, req, { action: "mfa.setup.begin", targetType: "user", targetId: auth.userId, outcome: "success" });
      return { secret, otpauthUri: otpauthUri(secret, auth.email) };
    },
  );

  app.post(
    "/auth/mfa/confirm",
    { schema: { tags: ["Authentication"], summary: "Confirm enrolment with a code; returns one-time recovery codes", body: z.object({ code: z.string().min(6).max(20) }), response: { 200: z.object({ recoveryCodes: z.array(z.string()) }), 400: ErrorBody, 401: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const loaded = await loadSecret(sql, mk, auth.userId);
      if (!loaded) throw new ApiError(400, "no_enrolment", "Start enrolment first.");
      if (loaded.confirmed) throw new ApiError(400, "already_confirmed", "MFA is already confirmed.");
      if (!verifyTotp(loaded.secret, req.body.code)) throw new ApiError(400, "bad_code", "That code is incorrect or expired.");

      const codes = generateRecoveryCodes();
      await sql.begin(async (tx) => {
        await tx`UPDATE mfa_credentials SET confirmed_at = now() WHERE user_id = ${auth.userId} AND kind = 'totp'`;
        await tx`DELETE FROM mfa_recovery_codes WHERE user_id = ${auth.userId}`;
        for (const c of codes) await tx`INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES (${newId()}, ${auth.userId}, ${hashToken(c)})`;
      });
      await audit(sql, req, { action: "mfa.enable", targetType: "user", targetId: auth.userId, outcome: "success" });
      return { recoveryCodes: codes };
    },
  );

  app.post(
    "/auth/mfa/recovery-codes",
    { schema: { tags: ["Authentication"], summary: "Regenerate recovery codes (invalidates old ones)", body: z.object({ code: z.string().min(6).max(20) }), response: { 200: z.object({ recoveryCodes: z.array(z.string()) }), 400: ErrorBody, 401: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (!(await hasConfirmedMfa(sql, auth.userId))) throw new ApiError(400, "mfa_disabled", "Enable MFA first.");
      if (!(await verifySecondFactor(sql, mk, auth.userId, req.body.code))) throw new ApiError(400, "bad_code", "That code is incorrect.");
      const codes = generateRecoveryCodes();
      await sql.begin(async (tx) => {
        await tx`DELETE FROM mfa_recovery_codes WHERE user_id = ${auth.userId}`;
        for (const c of codes) await tx`INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES (${newId()}, ${auth.userId}, ${hashToken(c)})`;
      });
      await audit(sql, req, { action: "mfa.recovery.regenerate", targetType: "user", targetId: auth.userId, outcome: "success" });
      return { recoveryCodes: codes };
    },
  );

  app.delete(
    "/auth/mfa",
    { schema: { tags: ["Authentication"], summary: "Disable MFA (requires your password)", body: z.object({ password: z.string().min(1).max(256) }), response: { 204: z.null(), 400: ErrorBody, 401: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const [u] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${auth.userId}`;
      if (!u || !(await verifyPassword(u.password_hash, req.body.password))) throw new ApiError(400, "bad_password", "Password is incorrect.");
      await sql.begin(async (tx) => {
        await tx`DELETE FROM mfa_credentials WHERE user_id = ${auth.userId}`;
        await tx`DELETE FROM mfa_recovery_codes WHERE user_id = ${auth.userId}`;
      });
      await audit(sql, req, { action: "mfa.disable", targetType: "user", targetId: auth.userId, outcome: "success" });
      return noContent(reply);
    },
  );
};
