import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import {
  ACCESS_PERMISSIONS,
  BUILTIN_ROLES,
  SCOPE_TYPES,
  builtinRole,
  effectiveAccess,
  hasAccess,
  isValidPermission,
  resolveScopeChain,
  type ScopeType,
} from "../access.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import type { Sql } from "../db.js";
import { Id, isoReq } from "../schemas.js";
import { newId } from "../security.js";

const OrgParams = z.object({ orgId: Id });
const RoleKey = z.string().regex(/^[a-z0-9]([a-z0-9_-]{0,46}[a-z0-9])?$/, "Use lowercase letters, numbers, - and _.");
const ScopeTypeSchema = z.enum(SCOPE_TYPES as unknown as [ScopeType, ...ScopeType[]]);
const PermissionList = z.array(z.string()).max(64).refine((ps) => ps.every(isValidPermission), "Unknown permission.");

/** Managing access config needs org-admin / platform, or an explicit roles.manage grant. */
async function requireManageAccess(sql: Sql, auth: AuthContext, orgId: string) {
  const s = await orgSubject(sql, auth, orgId);
  if ((s.platformRole !== "none" || s.orgRole === "org_admin") && (!s.tokenScopes?.length || s.tokenScopes.includes("roles.manage"))) return;
  const ok = await hasAccess(sql, {
    userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId, orgId,
    target: { type: "organization", id: orgId }, permission: "roles.manage",
  });
  if (!ok) throw forbidden("roles.manage");
}

/** Confirms a scope target exists within the organisation. */
async function assertScopeExists(sql: Sql, orgId: string, type: ScopeType, id: string) {
  const chain = await resolveScopeChain(sql, orgId, { type, id });
  if (!chain) throw notFound("Scope target");
}

export const accessRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  // ── Catalogue ─────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/access/permissions",
    {
      schema: {
        tags: ["Access"],
        summary: "The permission catalogue and built-in roles",
        params: OrgParams,
        response: {
          200: z.object({
            permissions: z.array(z.object({ key: z.string(), group: z.string(), label: z.string() })),
            roles: z.array(z.object({ key: z.string(), name: z.string(), description: z.string(), scopes: z.array(z.string()), permissions: z.array(z.string()) })),
            scopeTypes: z.array(z.string()),
          }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      await orgSubject(sql, requireAuth(req), req.params.orgId);
      return {
        permissions: ACCESS_PERMISSIONS.map((p) => ({ ...p })),
        roles: BUILTIN_ROLES.map((r) => ({ key: r.key, name: r.name, description: r.description, scopes: [...r.scopes], permissions: [...r.permissions] })),
        scopeTypes: [...SCOPE_TYPES],
      };
    },
  );

  // ── Roles (built-in + custom) ───────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/access/roles",
    {
      schema: {
        tags: ["Access"],
        summary: "List built-in and custom roles",
        params: OrgParams,
        response: { 200: z.object({ roles: z.array(z.object({ id: z.string().nullable(), key: z.string(), name: z.string(), description: z.string(), builtIn: z.boolean(), permissions: z.array(z.string()), resourceVersion: z.number().nullable() })) }), 404: ErrorBody },
      },
    },
    async (req) => {
      await orgSubject(sql, requireAuth(req), req.params.orgId);
      const custom = await sql<{ id: string; key: string; name: string; description: string; permissions: string[]; resource_version: number }[]>`
        SELECT id, key, name, description, permissions, resource_version::int AS resource_version FROM custom_roles
        WHERE organization_id = ${req.params.orgId} ORDER BY lower(name)`;
      return {
        roles: [
          ...BUILTIN_ROLES.map((r) => ({ id: null, key: r.key, name: r.name, description: r.description, builtIn: true, permissions: [...r.permissions], resourceVersion: null })),
          ...custom.map((c) => ({ id: c.id, key: c.key, name: c.name, description: c.description, builtIn: false, permissions: c.permissions, resourceVersion: c.resource_version })),
        ],
      };
    },
  );

  app.post(
    "/organizations/:orgId/access/roles",
    {
      schema: {
        tags: ["Access"],
        summary: "Create a custom role",
        params: OrgParams,
        body: z.object({ key: RoleKey, name: z.string().min(1).max(80), description: z.string().max(400).default(""), permissions: PermissionList }),
        response: { 201: z.object({ id: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      if (builtinRole(req.body.key)) throw new ApiError(409, "reserved_key", "That key is a built-in role.");
      const id = newId();
      try {
        await sql`INSERT INTO custom_roles (id, organization_id, key, name, description, permissions, created_by)
                  VALUES (${id}, ${req.params.orgId}, ${req.body.key}, ${req.body.name}, ${req.body.description}, ${req.body.permissions}, ${auth.userId})`;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "role_exists", "A role with that key already exists.");
        throw err;
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "role.create", targetType: "custom_role", targetId: id, outcome: "success", metadata: { key: req.body.key, permissions: req.body.permissions } });
      return reply.code(201).send({ id });
    },
  );

  app.patch(
    "/organizations/:orgId/access/roles/:roleId",
    {
      schema: {
        tags: ["Access"],
        summary: "Update a custom role",
        params: z.object({ orgId: Id, roleId: Id }),
        body: z.object({ name: z.string().min(1).max(80).optional(), description: z.string().max(400).optional(), permissions: PermissionList.optional(), resourceVersion: z.number().int() }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const [updated] = await sql<{ id: string }[]>`
        UPDATE custom_roles SET
          name = ${req.body.name ?? sql`name`},
          description = ${req.body.description ?? sql`description`},
          permissions = ${req.body.permissions ?? sql`permissions`},
          resource_version = resource_version + 1,
          updated_at = now()
        WHERE id = ${req.params.roleId} AND organization_id = ${req.params.orgId} AND resource_version = ${req.body.resourceVersion}
        RETURNING id`;
      if (!updated) {
        const exists = await sql`SELECT 1 FROM custom_roles WHERE id = ${req.params.roleId} AND organization_id = ${req.params.orgId}`;
        throw exists.length ? new ApiError(409, "version_conflict", "This role was changed by someone else. Reload and try again.") : notFound("Role");
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "role.update", targetType: "custom_role", targetId: req.params.roleId, outcome: "success", metadata: { permissions: req.body.permissions } });
      return noContent(reply);
    },
  );

  app.delete(
    "/organizations/:orgId/access/roles/:roleId",
    {
      schema: {
        tags: ["Access"],
        summary: "Delete a custom role (refused while it is granted)",
        params: z.object({ orgId: Id, roleId: Id }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const inUse = await sql`SELECT 1 FROM role_grants WHERE custom_role_id = ${req.params.roleId} LIMIT 1`;
      if (inUse.length) throw new ApiError(409, "role_in_use", "Remove this role's grants before deleting it.");
      const res = await sql`DELETE FROM custom_roles WHERE id = ${req.params.roleId} AND organization_id = ${req.params.orgId} RETURNING id`;
      if (!res.length) throw notFound("Role");
      await audit(sql, req, { organizationId: req.params.orgId, action: "role.delete", targetType: "custom_role", targetId: req.params.roleId, outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Permission groups ───────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/access/groups",
    {
      schema: {
        tags: ["Access"],
        summary: "List permission groups and their members",
        params: OrgParams,
        response: { 200: z.object({ groups: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), members: z.array(z.object({ userId: z.string(), email: z.string(), displayName: z.string() })) })) }), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const groups = await sql<{ id: string; name: string; description: string }[]>`
        SELECT id, name, description FROM permission_groups WHERE organization_id = ${req.params.orgId} ORDER BY lower(name)`;
      const members = await sql<{ group_id: string; user_id: string; email: string; display_name: string }[]>`
        SELECT gm.group_id, gm.user_id, u.email, u.display_name FROM permission_group_members gm
        JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id IN (SELECT id FROM permission_groups WHERE organization_id = ${req.params.orgId})
        ORDER BY lower(u.display_name)`;
      return {
        groups: groups.map((g) => ({
          id: g.id, name: g.name, description: g.description,
          members: members.filter((m) => m.group_id === g.id).map((m) => ({ userId: m.user_id, email: m.email, displayName: m.display_name })),
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/access/groups",
    {
      schema: {
        tags: ["Access"],
        summary: "Create a permission group",
        params: OrgParams,
        body: z.object({ name: z.string().min(1).max(80), description: z.string().max(400).default("") }),
        response: { 201: z.object({ id: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const id = newId();
      try {
        await sql`INSERT INTO permission_groups (id, organization_id, name, description, created_by)
                  VALUES (${id}, ${req.params.orgId}, ${req.body.name}, ${req.body.description}, ${auth.userId})`;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "group_exists", "A group with that name already exists.");
        throw err;
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "group.create", targetType: "permission_group", targetId: id, outcome: "success", metadata: { name: req.body.name } });
      return reply.code(201).send({ id });
    },
  );

  app.patch(
    "/organizations/:orgId/access/groups/:groupId",
    {
      schema: {
        tags: ["Access"],
        summary: "Rename or re-describe a permission group",
        params: z.object({ orgId: Id, groupId: Id }),
        body: z.object({ name: z.string().min(1).max(80).optional(), description: z.string().max(400).optional() }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      try {
        const res = await sql`UPDATE permission_groups SET
            name = ${req.body.name ?? sql`name`}, description = ${req.body.description ?? sql`description`}, updated_at = now()
          WHERE id = ${req.params.groupId} AND organization_id = ${req.params.orgId} RETURNING id`;
        if (!res.length) throw notFound("Group");
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "group_exists", "A group with that name already exists.");
        throw err;
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "group.update", targetType: "permission_group", targetId: req.params.groupId, outcome: "success" });
      return noContent(reply);
    },
  );

  app.delete(
    "/organizations/:orgId/access/groups/:groupId",
    {
      schema: { tags: ["Access"], summary: "Delete a permission group and its grants", params: z.object({ orgId: Id, groupId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const res = await sql`DELETE FROM permission_groups WHERE id = ${req.params.groupId} AND organization_id = ${req.params.orgId} RETURNING id`;
      if (!res.length) throw notFound("Group");
      await audit(sql, req, { organizationId: req.params.orgId, action: "group.delete", targetType: "permission_group", targetId: req.params.groupId, outcome: "success" });
      return noContent(reply);
    },
  );

  app.put(
    "/organizations/:orgId/access/groups/:groupId/members/:userId",
    {
      schema: { tags: ["Access"], summary: "Add an organisation member to a group", params: z.object({ orgId: Id, groupId: Id, userId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const [group] = await sql`SELECT 1 FROM permission_groups WHERE id = ${req.params.groupId} AND organization_id = ${req.params.orgId}`;
      if (!group) throw notFound("Group");
      const [member] = await sql`SELECT 1 FROM organization_memberships WHERE organization_id = ${req.params.orgId} AND user_id = ${req.params.userId}`;
      if (!member) throw new ApiError(404, "not_member", "Only organisation members can be added to a group.");
      await sql`INSERT INTO permission_group_members (group_id, user_id) VALUES (${req.params.groupId}, ${req.params.userId}) ON CONFLICT DO NOTHING`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "group.member.add", targetType: "permission_group", targetId: req.params.groupId, outcome: "success", metadata: { userId: req.params.userId } });
      return noContent(reply);
    },
  );

  app.delete(
    "/organizations/:orgId/access/groups/:groupId/members/:userId",
    {
      schema: { tags: ["Access"], summary: "Remove a user from a group", params: z.object({ orgId: Id, groupId: Id, userId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const res = await sql`DELETE FROM permission_group_members
        WHERE group_id = ${req.params.groupId} AND user_id = ${req.params.userId}
          AND group_id IN (SELECT id FROM permission_groups WHERE organization_id = ${req.params.orgId}) RETURNING user_id`;
      if (!res.length) throw notFound("Group member");
      await audit(sql, req, { organizationId: req.params.orgId, action: "group.member.remove", targetType: "permission_group", targetId: req.params.groupId, outcome: "success", metadata: { userId: req.params.userId } });
      return noContent(reply);
    },
  );

  // ── Role grants ─────────────────────────────────────────────────────────────
  app.get(
    "/organizations/:orgId/access/grants",
    {
      schema: {
        tags: ["Access"],
        summary: "List role grants, optionally filtered to one scope",
        params: OrgParams,
        querystring: z.object({ scopeType: ScopeTypeSchema.optional(), scopeId: Id.optional() }),
        response: { 200: z.object({ grants: z.array(z.object({ id: z.string(), roleKey: z.string().nullable(), customRoleId: z.string().nullable(), roleName: z.string(), scopeType: z.string(), scopeId: z.string(), inherit: z.boolean(), subject: z.object({ kind: z.enum(["user", "group"]), id: z.string(), label: z.string() }), createdAt: z.string() })) }), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const { scopeType, scopeId } = req.query;
      const rows = await sql<{ id: string; role_key: string | null; custom_role_id: string | null; custom_name: string | null; scope_type: string; scope_id: string; inherit: boolean; user_id: string | null; group_id: string | null; user_label: string | null; group_label: string | null; created_at: Date }[]>`
        SELECT g.id, g.role_key, g.custom_role_id, cr.name AS custom_name, g.scope_type, g.scope_id, g.inherit,
               g.user_id, g.group_id, u.display_name AS user_label, pg.name AS group_label, g.created_at
        FROM role_grants g
        LEFT JOIN custom_roles cr ON cr.id = g.custom_role_id
        LEFT JOIN users u ON u.id = g.user_id
        LEFT JOIN permission_groups pg ON pg.id = g.group_id
        WHERE g.organization_id = ${req.params.orgId}
          ${scopeType ? sql`AND g.scope_type = ${scopeType}` : sql``}
          ${scopeId ? sql`AND g.scope_id = ${scopeId}` : sql``}
        ORDER BY g.created_at DESC`;
      return {
        grants: rows.map((r) => ({
          id: r.id, roleKey: r.role_key, customRoleId: r.custom_role_id,
          roleName: r.role_key ? (builtinRole(r.role_key)?.name ?? r.role_key) : (r.custom_name ?? "Custom role"),
          scopeType: r.scope_type, scopeId: r.scope_id, inherit: r.inherit,
          subject: r.user_id
            ? { kind: "user" as const, id: r.user_id, label: r.user_label ?? "User" }
            : { kind: "group" as const, id: r.group_id!, label: r.group_label ?? "Group" },
          createdAt: isoReq(r.created_at),
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/access/grants",
    {
      schema: {
        tags: ["Access"],
        summary: "Grant a role to a user or group at a scope",
        params: OrgParams,
        body: z.object({
          subject: z.object({ kind: z.enum(["user", "group"]), id: Id }),
          roleKey: RoleKey.optional(),
          customRoleId: Id.optional(),
          scopeType: ScopeTypeSchema,
          scopeId: Id,
          inherit: z.boolean().default(true),
        }).refine((b) => (b.roleKey == null) !== (b.customRoleId == null), { message: "Provide exactly one of roleKey or customRoleId." }),
        response: { 201: z.object({ id: Id }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const b = req.body;
      await assertScopeExists(sql, req.params.orgId, b.scopeType, b.scopeId);

      if (b.roleKey && !builtinRole(b.roleKey)) throw new ApiError(400, "unknown_role", "No such built-in role.");
      if (b.customRoleId) {
        const [cr] = await sql`SELECT 1 FROM custom_roles WHERE id = ${b.customRoleId} AND organization_id = ${req.params.orgId}`;
        if (!cr) throw notFound("Custom role");
      }
      if (b.subject.kind === "user") {
        const [m] = await sql`SELECT 1 FROM organization_memberships WHERE organization_id = ${req.params.orgId} AND user_id = ${b.subject.id}`;
        if (!m) throw new ApiError(404, "not_member", "Grant roles only to organisation members.");
      } else {
        const [g] = await sql`SELECT 1 FROM permission_groups WHERE id = ${b.subject.id} AND organization_id = ${req.params.orgId}`;
        if (!g) throw notFound("Group");
      }

      const id = newId();
      try {
        await sql`INSERT INTO role_grants (id, organization_id, user_id, group_id, role_key, custom_role_id, scope_type, scope_id, inherit, created_by)
                  VALUES (${id}, ${req.params.orgId},
                          ${b.subject.kind === "user" ? b.subject.id : null},
                          ${b.subject.kind === "group" ? b.subject.id : null},
                          ${b.roleKey ?? null}, ${b.customRoleId ?? null},
                          ${b.scopeType}, ${b.scopeId}, ${b.inherit}, ${auth.userId})`;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "grant_exists", "That role is already granted to this subject at this scope.");
        throw err;
      }
      await audit(sql, req, { organizationId: req.params.orgId, action: "grant.create", targetType: "role_grant", targetId: id, outcome: "success", metadata: { scopeType: b.scopeType, scopeId: b.scopeId, roleKey: b.roleKey, customRoleId: b.customRoleId, subject: b.subject } });
      return reply.code(201).send({ id });
    },
  );

  app.delete(
    "/organizations/:orgId/access/grants/:grantId",
    {
      schema: { tags: ["Access"], summary: "Revoke a role grant", params: z.object({ orgId: Id, grantId: Id }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await requireManageAccess(sql, auth, req.params.orgId);
      const res = await sql`DELETE FROM role_grants WHERE id = ${req.params.grantId} AND organization_id = ${req.params.orgId} RETURNING id`;
      if (!res.length) throw notFound("Grant");
      await audit(sql, req, { organizationId: req.params.orgId, action: "grant.revoke", targetType: "role_grant", targetId: req.params.grantId, outcome: "success" });
      return noContent(reply);
    },
  );

  // ── Effective permissions (spec §6.4) ───────────────────────────────────────
  app.get(
    "/organizations/:orgId/access/effective",
    {
      schema: {
        tags: ["Access"],
        summary: "A user's effective permissions on a resource, and what grants them",
        params: OrgParams,
        querystring: z.object({ userId: Id.optional(), scopeType: ScopeTypeSchema, scopeId: Id }),
        response: {
          200: z.object({
            userId: z.string(),
            permissions: z.array(z.string()),
            platformWide: z.boolean(),
            sources: z.array(z.object({ roleName: z.string(), scopeType: z.string(), scopeId: z.string().nullable(), via: z.string(), permissions: z.array(z.string()) })),
          }),
          403: ErrorBody, 404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const target = { type: req.query.scopeType, id: req.query.scopeId };
      // You may always inspect your own effective access; inspecting others needs roles.manage.
      const targetUser = req.query.userId ?? auth.userId;
      let ownSubject: Awaited<ReturnType<typeof orgSubject>> | null = null;
      if (targetUser !== auth.userId) await requireManageAccess(sql, auth, req.params.orgId);
      else ownSubject = await orgSubject(sql, auth, req.params.orgId);

      // Resolve the inspected user's platform role from the DB (not the caller's).
      const [u] = await sql<{ platform_role: "owner" | "admin" | "none" }[]>`SELECT platform_role FROM users WHERE id = ${targetUser}`;
      if (!u) throw notFound("User");
      const eff = await effectiveAccess(sql, { userId: targetUser, platformRole: u.platform_role, orgId: req.params.orgId, target });
      if (!eff) throw notFound("Scope target");
      let permissions = eff.permissions;
      let sources = eff.sources;
      let platformWide = eff.platformWide;
      if (ownSubject && (ownSubject.platformRole !== "none" || ownSubject.orgRole === "org_admin")) {
        permissions = ACCESS_PERMISSIONS
          .filter((permission) => ownSubject!.platformRole !== "none" || !["nodes.manage", "firewall.manage", "protection.manage"].includes(permission.key))
          .map((permission) => permission.key);
        if (ownSubject.tokenScopes?.length) permissions = permissions.filter((permission) => ownSubject!.tokenScopes!.includes(permission));
        sources = [{
          roleKey: null, customRoleId: null,
          roleName: ownSubject.platformRole !== "none" ? "Platform administrator" : "Organisation administrator",
          scopeType: ownSubject.platformRole !== "none" ? "platform" : "organization",
          scopeId: ownSubject.platformRole !== "none" ? null : req.params.orgId,
          via: { kind: "direct" },
          permissions,
        }, ...sources.map((source) => ({ ...source, permissions: source.permissions.filter((permission) => permissions.includes(permission)) }))];
      } else if (ownSubject?.tokenScopes?.length) {
        permissions = permissions.filter((permission) => ownSubject!.tokenScopes!.includes(permission));
        sources = sources.map((source) => ({ ...source, permissions: source.permissions.filter((permission) => ownSubject!.tokenScopes!.includes(permission)) }));
      }
      if (ownSubject?.platformRole === "none" && auth.apiTokenId) platformWide = false;
      return {
        userId: targetUser,
        permissions,
        platformWide,
        sources: sources.map((s) => ({ roleName: s.roleName, scopeType: s.scopeType, scopeId: s.scopeId, via: s.via.kind === "group" ? `Group: ${s.via.groupName}` : "Direct grant", permissions: s.permissions })),
      };
    },
  );
};
