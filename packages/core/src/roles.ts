/**
 * Arcten role definitions: organisation roles, platform roles, and built-in
 * resource-scoped roles. Shared by both the API and the web frontend.
 */
import type { OrgPermission } from "./permissions.js";

// ── Platform roles ─────────────────────────────────────────────────────────

export type PlatformRole = "owner" | "admin" | "none";

// ── Organisation roles ─────────────────────────────────────────────────────

export const ORG_ROLES = ["org_admin", "operator", "developer", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

const ORG_ROLE_PERMS: Record<OrgRole, readonly OrgPermission[]> = {
  org_admin: [
    "org.read", "org.members.manage", "org.audit.read", "project.read", "project.create",
    "project.update", "project.delete", "service.deploy", "service.operate", "secret.reveal",
    "backups.manage", "database.delete", "providers.view", "providers.operate", "providers.manage", "providers.import",
    "migrations.view", "migrations.manage", "migrations.cutover",
  ],
  operator: [
    "org.read", "org.audit.read", "project.read", "project.create", "project.update",
    "service.deploy", "service.operate", "backups.manage", "providers.view", "providers.import", "migrations.view",
  ],
  developer: ["org.read", "project.read", "service.deploy"],
  viewer: ["org.read", "project.read", "providers.view", "migrations.view"],
};

export const ROLE_LABELS: Record<OrgRole | PlatformRole, string> = {
  owner: "Platform Owner",
  admin: "Platform Administrator",
  none: "\u2014",
  org_admin: "Organisation Administrator",
  operator: "Operator",
  developer: "Developer",
  viewer: "Viewer",
};

export interface Subject {
  platformRole: PlatformRole;
  orgRole: OrgRole | null;
  tokenScopes?: readonly string[];
}

/** Managing providers includes running their servers, so a token made before providers.operate existed keeps working. */
const tokenAllows = (scopes: readonly string[], p: OrgPermission) => scopes.includes(p) || (p === "providers.operate" && scopes.includes("providers.manage"));

export function can(s: Subject, p: OrgPermission): boolean {
  if (s.tokenScopes?.length && !tokenAllows(s.tokenScopes, p)) return false;
  if (s.platformRole === "owner" || s.platformRole === "admin") return true;
  if (p === "node.manage") return false;
  return s.orgRole ? ORG_ROLE_PERMS[s.orgRole].includes(p) : false;
}

export function permissionsOf(s: Subject, allPermissions: readonly OrgPermission[]): OrgPermission[] {
  return [...allPermissions].filter((p) => can(s, p));
}

export function canAssignRole(s: Subject, role: OrgRole): boolean {
  return can(s, "org.members.manage") && (
    role !== "org_admin" || s.platformRole !== "none" || s.orgRole === "org_admin"
  );
}

// ── Resource-scoped built-in roles ─────────────────────────────────────────

export type ScopeType = "organization" | "project" | "service" | "minecraft_server" | "minecraft_network" | "external_server";

export const SCOPE_TYPES: readonly ScopeType[] = [
  "organization", "project", "service", "minecraft_server", "minecraft_network", "external_server",
];

export interface RoleDef {
  key: string;
  name: string;
  description: string;
  scopes: readonly ScopeType[];
  permissions: readonly string[];
}

const VIEW_PERMISSIONS = ["service.view", "service.metrics.view", "service.logs.view"];

export const BUILTIN_ROLES: readonly RoleDef[] = [
  {
    key: "org_admin",
    name: "Organisation Administrator",
    description: "Full control of everything inside the organisation.",
    scopes: ["organization"],
    permissions: [
      ...VIEW_PERMISSIONS,
      "service.start", "service.stop", "service.restart", "service.console",
      "files.view", "files.edit", "files.upload", "files.delete", "sftp.access", "sftp.manage",
      "mc.plugins.manage", "mc.players.manage", "mc.allowlist.manage", "proxy.backends.manage", "network.manage",
      "service.settings.edit", "service.env.manage", "service.secrets.manage", "secret.reveal", "service.deploy",
      "domains.manage", "ports.allocate",
      "backups.manage", "backups.restore",
      "service.members.manage", "service.delete", "roles.manage",
    ],
  },
  {
    key: "project_admin",
    name: "Project Administrator",
    description: "Full control of the services and networks in a project.",
    scopes: ["project"],
    permissions: [
      ...VIEW_PERMISSIONS,
      "service.start", "service.stop", "service.restart", "service.console",
      "files.view", "files.edit", "files.upload", "files.delete", "sftp.access", "sftp.manage",
      "mc.plugins.manage", "mc.players.manage", "mc.allowlist.manage", "proxy.backends.manage", "network.manage",
      "service.settings.edit", "service.env.manage", "service.secrets.manage", "secret.reveal", "service.deploy",
      "domains.manage", "ports.allocate",
      "backups.manage", "backups.restore",
      "service.members.manage", "service.delete",
    ],
  },
  {
    key: "service_admin",
    name: "Service Administrator",
    description: "Full control of a single service, including its members.",
    scopes: ["service", "minecraft_server"],
    permissions: [
      ...VIEW_PERMISSIONS,
      "service.start", "service.stop", "service.restart", "service.console",
      "files.view", "files.edit", "files.upload", "files.delete", "sftp.access", "sftp.manage",
      "mc.plugins.manage", "mc.players.manage", "mc.allowlist.manage",
      "service.settings.edit", "service.env.manage", "service.secrets.manage", "secret.reveal", "service.deploy",
      "domains.manage", "ports.allocate",
      "backups.manage", "backups.restore",
      "service.members.manage", "service.delete",
    ],
  },
  {
    key: "developer",
    name: "Developer",
    description: "Deploy, edit files and work on approved services. No secrets or deletion.",
    scopes: ["project", "service", "minecraft_server"],
    permissions: [
      ...VIEW_PERMISSIONS,
      "service.start", "service.stop", "service.restart",
      "files.view", "files.edit", "files.upload", "sftp.access",
      "mc.plugins.manage",
      "service.settings.edit", "service.env.manage", "service.deploy",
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
      ...VIEW_PERMISSIONS,
      "service.start", "service.stop", "service.restart", "service.console",
      "backups.manage", "backups.restore",
    ],
  },
  {
    key: "viewer",
    name: "Viewer",
    description: "Read-only: view the service, its metrics and logs.",
    scopes: ["organization", "project", "service", "minecraft_server", "minecraft_network"],
    permissions: VIEW_PERMISSIONS,
  },
] as const;

const BUILTIN_BY_KEY = new Map(BUILTIN_ROLES.map((r) => [r.key, r]));

export function builtinRole(key: string): RoleDef | undefined {
  return BUILTIN_BY_KEY.get(key);
}
