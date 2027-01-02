/**
 * Who may do what on one resource (spec S6): scope chains, effective permissions and the hasAccess check.
 * The permission and role catalogues themselves are in permissions.ts and roles.ts.
 */
import type postgres from "postgres";

import { ACCESS_PERMISSION_KEYS } from "./permissions.js";
import { builtinRole, can, type OrgRole, type PlatformRole, type ScopeType } from "./roles.js";

type Sql = postgres.Sql;

const PERMISSION_SET = new Set(ACCESS_PERMISSION_KEYS);

// ── Scope resolution and the effective-permission resolver ──────────────────

export interface Scope {
  type: ScopeType;
  id: string;
}

export interface GrantSource {
  roleKey: string | null;
  customRoleId: string | null;
  roleName: string;
  scopeType: ScopeType | "platform";
  scopeId: string | null;
  via: { kind: "direct" } | { kind: "group"; groupId: string; groupName: string };
  permissions: string[];
}

export interface EffectiveAccess {
  permissions: string[];
  sources: GrantSource[];
  platformWide: boolean;
}

export async function resolveScopeChain(
  sql: Sql,
  orgId: string,
  target: Scope,
): Promise<{ scopes: Scope[]; networkScopeId: string | null } | null> {
  switch (target.type) {
    case "organization":
      if (target.id !== orgId) return null;
      return { scopes: [{ type: "organization", id: orgId }], networkScopeId: null };

    case "project": {
      const [p] = await sql<{ id: string }[]>`
        SELECT id FROM projects WHERE id = ${target.id} AND organization_id = ${orgId}`;
      if (!p) return null;
      return { scopes: [{ type: "project", id: p.id }, { type: "organization", id: orgId }], networkScopeId: null };
    }

    case "service": {
      const [s] = await sql<{ project_id: string }[]>`
        SELECT project_id FROM services WHERE id = ${target.id} AND organization_id = ${orgId} AND deleted_at IS NULL`;
      if (!s) return null;
      return {
        scopes: [
          { type: "service", id: target.id },
          { type: "project", id: s.project_id },
          { type: "organization", id: orgId },
        ],
        networkScopeId: null,
      };
    }

    case "minecraft_network": {
      const [n] = await sql<{ project_id: string; org: string }[]>`
        SELECT n.project_id, p.organization_id AS org FROM minecraft_networks n
        JOIN projects p ON p.id = n.project_id
        WHERE n.id = ${target.id} AND p.organization_id = ${orgId} AND n.deleted_at IS NULL`;
      if (!n) return null;
      return {
        scopes: [
          { type: "minecraft_network", id: target.id },
          { type: "project", id: n.project_id },
          { type: "organization", id: orgId },
        ],
        networkScopeId: null,
      };
    }

    case "minecraft_server": {
      const [s] = await sql<{ project_id: string; network_id: string | null }[]>`
        SELECT s.project_id, s.network_id FROM minecraft_servers s
        JOIN projects p ON p.id = s.project_id
        WHERE s.id = ${target.id} AND p.organization_id = ${orgId} AND s.deleted_at IS NULL`;
      if (!s) return null;
      const scopes: Scope[] = [{ type: "minecraft_server", id: target.id }];
      if (s.network_id) scopes.push({ type: "minecraft_network", id: s.network_id });
      scopes.push({ type: "project", id: s.project_id }, { type: "organization", id: orgId });
      return { scopes, networkScopeId: s.network_id };
    }

    case "external_server": {
      const [b] = await sql<{ id: string }[]>`
        SELECT id FROM external_server_bindings WHERE id = ${target.id} AND organization_id = ${orgId} AND connection_id IS NOT NULL`;
      if (!b) return null;
      return { scopes: [{ type: "external_server", id: target.id }, { type: "organization", id: orgId }], networkScopeId: null };
    }

    default:
      return null;
  }
}

interface GrantRow {
  role_key: string | null;
  custom_role_id: string | null;
  custom_name: string | null;
  custom_permissions: string[] | null;
  scope_type: ScopeType;
  scope_id: string;
  inherit: boolean;
  group_id: string | null;
  group_name: string | null;
}

export async function effectiveAccess(
  sql: Sql,
  opts: { userId: string; platformRole: PlatformRole; orgId: string; target: Scope },
): Promise<EffectiveAccess | null> {
  const chain = await resolveScopeChain(sql, opts.orgId, opts.target);
  if (!chain) return null;

  if (opts.platformRole === "owner" || opts.platformRole === "admin") {
    return {
      permissions: [...ACCESS_PERMISSION_KEYS],
      platformWide: true,
      sources: [
        {
          roleKey: null, customRoleId: null,
          roleName: opts.platformRole === "owner" ? "Platform Owner" : "Platform Administrator",
          scopeType: "platform", scopeId: null, via: { kind: "direct" },
          permissions: [...ACCESS_PERMISSION_KEYS],
        },
      ],
    };
  }

  const scopePairs = chain.scopes.map((s) => `${s.type}:${s.id}`);
  const rows = await sql<GrantRow[]>`
    SELECT g.role_key, g.custom_role_id, cr.name AS custom_name, cr.permissions AS custom_permissions,
           g.scope_type, g.scope_id, g.inherit, g.group_id, pg.name AS group_name
    FROM role_grants g
    LEFT JOIN custom_roles cr ON cr.id = g.custom_role_id
    LEFT JOIN permission_groups pg ON pg.id = g.group_id
    WHERE g.organization_id = ${opts.orgId}
      AND (g.scope_type || ':' || g.scope_id) = ANY(${scopePairs})
      AND (
        g.user_id = ${opts.userId}
        OR g.group_id IN (SELECT group_id FROM permission_group_members WHERE user_id = ${opts.userId})
      )`;

  const permissions = new Set<string>();
  const sources: GrantSource[] = [];
  for (const r of rows) {
    if (
      r.scope_type === "minecraft_network" &&
      chain.networkScopeId === r.scope_id &&
      opts.target.type === "minecraft_server" &&
      !r.inherit
    ) {
      continue;
    }
    const def = r.role_key ? builtinRole(r.role_key) : null;
    const perms = r.role_key ? (def?.permissions ?? []) : (r.custom_permissions ?? []);
    for (const p of perms) if (PERMISSION_SET.has(p)) permissions.add(p);
    sources.push({
      roleKey: r.role_key,
      customRoleId: r.custom_role_id,
      roleName: r.role_key ? (def?.name ?? r.role_key) : (r.custom_name ?? "Custom role"),
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      via: r.group_id ? { kind: "group", groupId: r.group_id, groupName: r.group_name ?? "Group" } : { kind: "direct" },
      permissions: [...perms].filter((p) => PERMISSION_SET.has(p)),
    });
  }

  return { permissions: [...permissions], sources, platformWide: false };
}

export async function hasAccess(
  sql: Sql,
  opts: { userId: string; platformRole: PlatformRole; orgId: string; target: Scope; permission: string; tokenScopes?: readonly string[]; tokenOrganizationId?: string | null },
): Promise<boolean> {
  if (opts.tokenOrganizationId && opts.tokenOrganizationId !== opts.orgId) return false;
  if (opts.tokenScopes?.length && !opts.tokenScopes.includes(opts.permission)) return false;
  const eff = await effectiveAccess(sql, opts);
  return !!eff && eff.permissions.includes(opts.permission);
}

export interface AlertReader {
  userId: string; platformRole: PlatformRole; orgRole: OrgRole | null;
  tokenScopes?: readonly string[]; tokenOrganizationId?: string | null;
}

/** What alerts about a hosting provider and the servers there are about. People who may see providers see them. */
export const PROVIDER_TARGETS = ["external_server", "provider_connection"];

/** For alerts about something that isn't a workload, whether someone may see what they are about. */
export function canSeeTarget(subject: Omit<AlertReader, "userId">, type: string): boolean {
  if (PROVIDER_TARGETS.includes(type)) return can(subject, "providers.view");
  if (type === "node") return subject.platformRole !== "none";
  return type === "uptime_monitor" && can(subject, "org.read");
}

/** Whether someone may see an alert, as in the list on the Monitoring page. */
export async function canReadAlert(sql: Sql, who: AlertReader, orgId: string, alert: { target_type: string; target_id: string; organization_id: string | null }): Promise<boolean> {
  if (alert.organization_id === null) return who.platformRole !== "none";
  let target: Scope;
  if (alert.target_type === "service" || alert.target_type === "minecraft_server") target = { type: alert.target_type, id: alert.target_id };
  else if (alert.target_type === "database") {
    const [database] = await sql<{ project_id: string }[]>`SELECT project_id FROM managed_databases WHERE id = ${alert.target_id} AND organization_id = ${orgId} AND deleted_at IS NULL`;
    if (!database) return false;
    target = { type: "project", id: database.project_id };
  } else return canSeeTarget(who, alert.target_type);
  if ((who.platformRole !== "none" || who.orgRole === "org_admin") && (!who.tokenScopes?.length || who.tokenScopes.includes("service.view"))) return true;
  return hasAccess(sql, { userId: who.userId, platformRole: who.platformRole, tokenScopes: who.tokenScopes, tokenOrganizationId: who.tokenOrganizationId, orgId, target, permission: "service.view" });
}
