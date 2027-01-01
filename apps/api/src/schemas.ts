import { z } from "zod";
import { ORG_ROLES, PERMISSIONS } from "./rbac.js";
import { MAX_PASSWORD, MIN_PASSWORD, SLUG_RE } from "./security.js";

export const Id = z.string().uuid();
export const Timestamp = z.string().datetime({ offset: true });
export const Password = z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters.`).max(MAX_PASSWORD);
export const Email = z.string().trim().toLowerCase().email().max(254);
export const DisplayName = z.string().trim().min(1).max(80);
export const Slug = z.string().regex(SLUG_RE, "Lowercase letters, numbers and hyphens only.");
export const OrgRole = z.enum(ORG_ROLES);
export const PlatformRole = z.enum(["owner", "admin", "none"]);
export const Environment = z.enum(["development", "staging", "production"]);
export const Permission = z.enum(PERMISSIONS);

export const User = z.object({
  id: Id,
  email: z.string(),
  displayName: z.string(),
  platformRole: PlatformRole,
});

export const Organization = z.object({
  id: Id,
  slug: z.string(),
  name: z.string(),
  role: OrgRole.nullable(),
  permissions: z.array(Permission),
  brandColor: z.string().nullable(),
  logoUrl: z.string().nullable(),
  createdAt: Timestamp,
});

export const Project = z.object({
  id: Id,
  organizationId: Id,
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  environment: Environment,
  logoUrl: z.string().nullable(),
  resourceVersion: z.number().int(),
  createdBy: z.object({ id: Id, displayName: z.string() }).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export const Member = z.object({
  userId: Id,
  email: z.string(),
  displayName: z.string(),
  role: OrgRole,
  platformRole: PlatformRole,
  joinedAt: Timestamp,
  lastLoginAt: Timestamp.nullable(),
});

export const Invitation = z.object({
  id: Id,
  email: z.string(),
  role: OrgRole,
  invitedBy: z.string().nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  emailStatus: z.enum(["pending", "delivered", "failed", "cancelled", "expired", "not_sent"]),
});

export const AuditEvent = z.object({
  id: Id,
  occurredAt: Timestamp,
  actor: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  outcome: z.enum(["success", "failure", "denied"]),
  ipAddress: z.string().nullable(),
  correlationId: z.string().nullable(),
  /** What the person's action came through, when it wasn't their own session: an app they connected (such as Claude) or an API token. */
  via: z.object({ kind: z.enum(["app", "token"]), name: z.string() }).nullable(),
  metadata: z.record(z.string(), z.unknown()),
});

export const Session = z.object({
  id: Id,
  current: z.boolean(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp,
  expiresAt: Timestamp,
});

export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), total: z.number().int(), limit: z.number().int(), offset: z.number().int() });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export const iso = (d: Date | string | null): string | null => (d == null ? null : new Date(d).toISOString());
export const isoReq = (d: Date | string): string => new Date(d).toISOString();
