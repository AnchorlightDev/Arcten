/**
 * Arcten roles and permissions. All checks run on the server; the UI only
 * uses the permission list to decide which controls to show.
 */
export const PERMISSIONS = [
  "org.read",
  "org.members.manage",
  "org.audit.read",
  "project.read",
  "project.create",
  "project.update",
  "project.delete",
  "service.deploy",
  "service.operate",
  "secret.reveal",
  "backups.manage",
  "database.delete",
  "node.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ORG_ROLES = ["org_admin", "operator", "developer", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export type PlatformRole = "owner" | "admin" | "none";

const ORG_ROLE_PERMS: Record<OrgRole, readonly Permission[]> = {
  org_admin: [
    "org.read", "org.members.manage", "org.audit.read", "project.read", "project.create",
    "project.update", "project.delete", "service.deploy", "service.operate", "secret.reveal", "backups.manage", "database.delete",
  ],
  operator: ["org.read", "org.audit.read", "project.read", "project.create", "project.update", "service.deploy", "service.operate", "backups.manage"],
  // A developer can deploy but cannot reveal production secrets or delete databases.
  developer: ["org.read", "project.read", "service.deploy"],
  viewer: ["org.read", "project.read"],
};

export const ROLE_LABELS: Record<OrgRole | PlatformRole, string> = {
  owner: "Platform Owner",
  admin: "Platform Administrator",
  none: "—",
  org_admin: "Organisation Administrator",
  operator: "Operator",
  developer: "Developer",
  viewer: "Viewer",
};

export interface Subject {
  platformRole: PlatformRole;
  orgRole: OrgRole | null;
  /** When non-empty, API token permissions are an upper bound on the caller's role. */
  tokenScopes?: readonly string[];
}

export function can(s: Subject, p: Permission): boolean {
  if (s.tokenScopes?.length && !s.tokenScopes.includes(p)) return false;
  if (s.platformRole === "owner" || s.platformRole === "admin") return true;
  if (p === "node.manage") return false; // platform-level only
  return s.orgRole ? ORG_ROLE_PERMS[s.orgRole].includes(p) : false;
}

export function permissionsOf(s: Subject): Permission[] {
  return PERMISSIONS.filter((p) => can(s, p));
}

/** Who may grant a role: you can't hand out more than an org admin can. */
export function canAssignRole(s: Subject, role: OrgRole): boolean {
  return can(s, "org.members.manage") && (role !== "org_admin" || s.platformRole !== "none" || s.orgRole === "org_admin");
}
