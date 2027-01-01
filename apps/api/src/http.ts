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
  apiTokenId?: string;
  /** Empty/absent scopes are legacy unrestricted tokens; new tokens always carry explicit scopes. */
  tokenScopes?: string[];
  tokenOrganizationId?: string | null;
  /** What the request came through when it isn't the person's own session: a connected app, or an API token. */
  via?: { kind: "app" | "token"; name: string };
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
  if (auth.apiTokenId && auth.tokenOrganizationId && auth.tokenOrganizationId !== orgId) throw notFound("Organisation");
  const rows = await sql<{ exists: boolean; role: OrgRole | null }[]>`
    SELECT true AS exists, m.role
    FROM organizations o
    LEFT JOIN organization_memberships m ON m.organization_id = o.id AND m.user_id = ${auth.userId}
    WHERE o.id = ${orgId}`;
  const row = rows[0];
  if (!row) throw notFound("Organisation");
  const subject: Subject = { platformRole: auth.platformRole, orgRole: row.role, tokenScopes: auth.tokenScopes };
  if (!can(subject, "org.read")) throw notFound("Organisation");
  return subject;
}

/**
 * Destructive actions on production workloads need an explicit second
 * confirmation: clients re-send with `confirmed: true` after showing `message`.
 */
export function requireProductionConfirmation(environment: string | null | undefined, confirmed: boolean | undefined, message: string) {
  if (environment === "production" && confirmed !== true) throw new ApiError(409, "confirmation_required", message, { environment });
}

export function demand(s: Subject, p: Permission) {
  if (!can(s, p)) throw forbidden(p);
}

export function clientIp(req: FastifyRequest): string | null {
  return req.ip || null;
}

/**
 * Normalises an observed address into a usable node public IP, or null when it
 * isn't routable (loopback / unspecified). Private LAN addresses are kept — a
 * node on the same network is reached at exactly that address.
 */
export function reachableIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  let s = ip.trim();
  if (s.startsWith("::ffff:")) s = s.slice(7); // IPv4-mapped IPv6
  s = s.replace(/^\[|\]$/g, "");
  if (!s || s === "::1" || s === "::" || s === "0.0.0.0" || s.startsWith("127.")) return null;
  return s;
}

/** Extracts the IP from a gRPC peer string like "ipv4:203.0.113.10:54321" or "ipv6:[::1]:443". */
export function parsePeerIp(peer: string | undefined): string | null {
  if (!peer) return null;
  const raw = peer.replace(/^ipv[46]:/, "");
  const lastColon = raw.lastIndexOf(":");
  const host = lastColon > 0 && !raw.endsWith("]") ? raw.slice(0, lastColon) : raw;
  return reachableIp(host);
}

export function noContent(reply: FastifyReply) {
  return reply.code(204).send();
}
