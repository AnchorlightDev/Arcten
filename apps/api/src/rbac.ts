/**
 * Arcten roles and permissions. Re-exports from @arcten/core with the
 * local type aliases this codebase already uses.
 */
export {
  ORG_PERMISSIONS as PERMISSIONS,
  type OrgPermission as Permission,
} from "@arcten/core";

export {
  ORG_ROLES,
  type OrgRole,
  type PlatformRole,
  ROLE_LABELS,
  type Subject,
  can,
  canAssignRole,
} from "@arcten/core";

import { can, ORG_PERMISSIONS, type OrgPermission, type Subject } from "@arcten/core";

export function permissionsOf(s: Subject): OrgPermission[] {
  return [...ORG_PERMISSIONS].filter((p) => can(s, p));
}
