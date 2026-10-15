import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Sql } from "./db.js";
import { can, type OrgRole, type Permission, type PlatformRole, type Subject } from "./rbac.js";

/** Error with a stable machine-readable code, rendered as JSON by the error handler. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = "Resource") => new ApiError(404, "not_found", `${what} not found`);
export const forbidden = (perm?: Permission | string) =>
  new ApiError(403, "forbidden", perm ? `You don't have permission to do this (${perm}).` : "Forbidden");
export const unauthorized = () => new ApiError(401, "unauthenticated", "Sign in to continue.");

export const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    correlationId: z.string(),
    details: z.unknown().optional(),
  }),
});

export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  displayName: string;
  platformRole: PlatformRole;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/**
 * Resolves the caller's role in an organisation. Non-members get 404 (not
 * 403) so organisation IDs can't be probed across tenants.
 */
export async function orgSubject(sql: Sql, auth: AuthContext, orgId: string): Promise<Subject> {
  if (!z.string().uuid().safeParse(orgId).success) throw notFound("Organisation");
  const rows = await sql<{ exists: boolean; role: OrgRole | null }[]>`
    SELECT true AS exists, m.role
    FROM organizations o
    LEFT JOIN organization_memberships m ON m.organization_id = o.id AND m.user_id = ${auth.userId}
    WHERE o.id = ${orgId}`;
  const row = rows[0];
  if (!row) throw notFound("Organisation");
  const subject: Subject = { platformRole: auth.platformRole, orgRole: row.role };
  if (!can(subject, "org.read")) throw notFound("Organisation");
  return subject;
}

export function demand(s: Subject, p: Permission) {
  if (!can(s, p)) throw forbidden(p);
}

export function clientIp(req: FastifyRequest): string | null {
  return req.ip || null;
}

export function noContent(reply: FastifyReply) {
  return reply.code(204).send();
}
