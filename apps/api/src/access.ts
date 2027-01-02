/**
 * Arcten granular access control (spec S6). It lives in @arcten/core, as the worker needs it too.
 */
export {
  ACCESS_PERMISSIONS,
  ACCESS_PERMISSION_KEYS,
  isValidPermission,
  type PermissionDef,
  BUILTIN_ROLES,
  builtinRole,
  type RoleDef,
  type ScopeType,
  SCOPE_TYPES,
} from "@arcten/core";
export * from "@arcten/core/access";
