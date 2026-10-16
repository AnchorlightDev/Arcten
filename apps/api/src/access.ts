/**
 * Arcten granular access control (spec §6).
 *
 * This sits alongside the coarse organisation roles in `rbac.ts`. The coarse
 * model still gates org-wide actions; this model adds fine-grained, resource-
 * scoped permissions granted through built-in or custom roles, directly to a
 * user or through a permission group, at any scope in the resource hierarchy:
 *
 *     organisation → project → (service | minecraft_server | minecraft_network)
 *
 * Grants on an ancestor apply to its descendants (inheritance). A grant on a
 * Minecraft network flows to its member servers when the grant opts in.
 *
 * Everything is resolved per request against current rows, so revoking a grant
 * or a group membership takes effect on the next check — there is no cached
 * permission set to invalidate.
 */
import type { Sql } from "./db.js";
import type { PlatformRole } from "./rbac.js";

// ── Permission catalogue (spec §6.5) ────────────────────────────────────────

export interface PermissionDef {
  key: string;
  group: string;
  label: string;
}

export const ACCESS_PERMISSIONS: readonly PermissionDef[] = [
  { key: "service.view", group: "Visibility", label: "View service" },
  { key: "service.metrics.view", group: "Visibility", label: "View metrics" },
  { key: "service.logs.view", group: "Visibility", label: "View logs" },

  { key: "service.start", group: "Lifecycle", label: "Start service" },
  { key: "service.stop", group: "Lifecycle", label: "Stop service" },
  { key: "service.restart", group: "Lifecycle", label: "Restart service" },
  { key: "service.console", group: "Lifecycle", label: "Execute console commands" },

  { key: "files.view", group: "Files", label: "View files" },
  { key: "files.edit", group: "Files", label: "Edit files" },
  { key: "files.upload", group: "Files", label: "Upload files" },
  { key: "files.delete", group: "Files", label: "Delete files" },
  { key: "sftp.access", group: "Files", label: "Access SFTP" },
  { key: "sftp.manage", group: "Files", label: "Manage SFTP credentials" },

  { key: "mc.plugins.manage", group: "Minecraft", label: "Install plugins or mods" },
  { key: "mc.players.manage", group: "Minecraft", label: "Manage players" },
  { key: "mc.allowlist.manage", group: "Minecraft", label: "Manage allowlists and bans" },
  { key: "proxy.backends.manage", group: "Minecraft", label: "Manage proxy backends" },
  { key: "network.manage", group: "Minecraft", label: "Manage Minecraft Networks" },

  { key: "service.settings.edit", group: "Configuration", label: "Edit service settings" },
  { key: "service.env.manage", group: "Configuration", label: "Manage environment variables" },
  { key: "service.secrets.manage", group: "Configuration", label: "View or change secrets" },
  { key: "secret.reveal", group: "Configuration", label: "Reveal secret values" },
  { key: "service.deploy", group: "Configuration", label: "Deploy new revisions" },
  { key: "domains.manage", group: "Networking", label: "Manage domains" },
  { key: "ports.allocate", group: "Networking", label: "Allocate additional ports" },

  { key: "backups.manage", group: "Backups", label: "Manage backups" },
  { key: "backups.restore", group: "Backups", label: "Restore backups" },

  { key: "service.members.manage", group: "Administration", label: "Manage service members" },
  { key: "service.delete", group: "Administration", label: "Delete services" },
  { key: "roles.manage", group: "Administration", label: "Manage roles and groups" },

  { key: "nodes.manage", group: "Infrastructure", label: "Manage nodes" },
  { key: "firewall.manage", group: "Infrastructure", label: "Manage firewall rules" },
  { key: "protection.manage", group: "Infrastructure", label: "Manage protection providers" },
] as const;

export const ACCESS_PERMISSION_KEYS: readonly string[] = ACCESS_PERMISSIONS.map((p) => p.key);
const PERMISSION_SET = new Set(ACCESS_PERMISSION_KEYS);

export function isValidPermission(key: string): boolean {
  return PERMISSION_SET.has(key);
}

const P = ACCESS_PERMISSION_KEYS;
const VIEW = ["service.view", "service.metrics.view", "service.logs.view"];

// ── Built-in roles (spec §6.2) ──────────────────────────────────────────────

export interface RoleDef {
  key: string;
  name: string;
  description: string;
  /** Scopes at which this role is normally assigned (hint for the UI). */
  scopes: readonly ScopeType[];
  permissions: readonly string[];
}

export type ScopeType = "organization" | "project" | "service" | "minecraft_server" | "minecraft_network";

export const SCOPE_TYPES: readonly ScopeType[] = [
  "organization",
  "project",
  "service",
  "minecraft_server",
  "minecraft_network",
];

export const BUILTIN_ROLES: readonly RoleDef[] = [
  {
    key: "org_admin",
    name: "Organisation Administrator",
    description: "Full control of everything inside the organisation.",
    scopes: ["organization"],
    // Everything except platform infrastructure.
    permissions: P.filter((p) => p !== "nodes.manage" && p !== "firewall.manage" && p !== "protection.manage"),
  },
  {
    key: "project_admin",
    name: "Project Administrator",
    description: "Full control of the services and networks in a project.",
    scopes: ["project"],
    permissions: P.filter((p) => !["roles.manage", "nodes.manage", "firewall.manage", "protection.manage"].includes(p)),
  },
  {
    key: "service_admin",
    name: "Service Administrator",
    description: "Full control of a single service, including its members.",
    scopes: ["service", "minecraft_server"],
    permissions: [
      ...VIEW, "service.start", "service.stop", "service.restart", "service.console",
      "files.view", "files.edit", "files.upload", "files.delete", "sftp.access", "sftp.manage",
      "mc.plugins.manage", "mc.players.manage", "mc.allowlist.manage",
      "service.settings.edit", "service.env.manage", "service.secrets.manage", "secret.reveal", "service.deploy",
      "domains.manage", "ports.allocate", "backups.manage", "backups.restore",
      "service.members.manage", "service.delete",
    ],
  },
  {
    key: "developer",
    name: "Developer",
    description: "Deploy, edit files and work on approved services. No secrets or deletion.",
    scopes: ["project", "service", "minecraft_server"],
    permissions: [
      ...VIEW, "service.start", "service.stop", "service.restart",
      "files.view", "files.edit", "files.upload", "sftp.access",
      "mc.plugins.manage", "service.settings.edit", "service.env.manage", "service.deploy",
    ],
  },
  {
    key: "minecraft_moderator",
    name: "Minecraft Moderator",
    description: "Moderate players in-game: console, players, allowlists and bans.",
    scopes: ["minecraft_server", "minecraft_network", "service"],
    permissions: ["service.view", "service.logs.view", "service.console", "mc.players.manage", "mc.allowlist.manage"],
  },
  {
    key: "operator",
    name: "Operator",
    description: "Run services day to day: start, stop, restart, console and backups.",
    scopes: ["service", "minecraft_server", "project"],
    permissions: [
      ...VIEW, "service.start", "service.stop", "service.restart", "service.console",
      "backups.manage", "backups.restore",
    ],
  },
  {
    key: "viewer",
    name: "Viewer",
    description: "Read-only: view the service, its metrics and logs.",
    scopes: ["organization", "project", "service", "minecraft_server", "minecraft_network"],
    permissions: VIEW,
  },
] as const;

const BUILTIN_BY_KEY = new Map(BUILTIN_ROLES.map((r) => [r.key, r]));

export function builtinRole(key: string): RoleDef | undefined {
  return BUILTIN_BY_KEY.get(key);
}

// ── Scope resolution and the effective-permission resolver ──────────────────

export interface Scope {
  type: ScopeType;
  id: string;
}

/** One reason a permission is held, for the Effective Permissions view. */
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
  /** True when the user is a platform owner/admin (holds every permission). */
  platformWide: boolean;
}

/**
 * Builds the ancestry chain for a target resource, nearest first. Returns null
 * if the resource does not exist or is not in the given organisation.
 *
 * `networkInherit` marks the network link so the resolver can honour per-grant
 * inheritance from a network to its member servers.
 */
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

/**
 * Computes a user's effective permissions on a target resource: the union of
 * every grant (direct or via a group) on the resource or any ancestor, plus a
 * short-circuit for platform owners/admins.
 */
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
    // A network-scoped grant only reaches a member server when it opts in.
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

/** Does the user hold `permission` on the target resource? */
export async function hasAccess(
  sql: Sql,
  opts: { userId: string; platformRole: PlatformRole; orgId: string; target: Scope; permission: string; tokenScopes?: readonly string[]; tokenOrganizationId?: string | null },
): Promise<boolean> {
  if (opts.tokenOrganizationId && opts.tokenOrganizationId !== opts.orgId) return false;
  if (opts.tokenScopes?.length && !opts.tokenScopes.includes(opts.permission)) return false;
  const eff = await effectiveAccess(sql, opts);
  return !!eff && eff.permissions.includes(opts.permission);
}
