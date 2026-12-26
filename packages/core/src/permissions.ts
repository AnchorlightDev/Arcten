/**
 * Arcten granular permission catalogue.
 *
 * Every permission key, its group and human label live here. Both the API
 * server and the web frontend import from this module so the catalogue is
 * never duplicated.
 */

export interface PermissionDef {
  key: string;
  group: string;
  label: string;
}

export const ACCESS_PERMISSIONS: readonly PermissionDef[] = [
  // Visibility
  { key: "service.view", group: "Visibility", label: "View service" },
  { key: "service.metrics.view", group: "Visibility", label: "View metrics" },
  { key: "service.logs.view", group: "Visibility", label: "View logs" },

  // Lifecycle
  { key: "service.start", group: "Lifecycle", label: "Start service" },
  { key: "service.stop", group: "Lifecycle", label: "Stop service" },
  { key: "service.restart", group: "Lifecycle", label: "Restart service" },
  { key: "service.console", group: "Lifecycle", label: "Execute console commands" },

  // Files
  { key: "files.view", group: "Files", label: "View files" },
  { key: "files.edit", group: "Files", label: "Edit files" },
  { key: "files.upload", group: "Files", label: "Upload files" },
  { key: "files.delete", group: "Files", label: "Delete files" },
  { key: "sftp.access", group: "Files", label: "Access SFTP" },
  { key: "sftp.manage", group: "Files", label: "Manage SFTP credentials" },

  // Minecraft
  { key: "mc.plugins.manage", group: "Minecraft", label: "Install plugins or mods" },
  { key: "mc.players.manage", group: "Minecraft", label: "Manage players" },
  { key: "mc.allowlist.manage", group: "Minecraft", label: "Manage allowlists and bans" },
  { key: "proxy.backends.manage", group: "Minecraft", label: "Manage proxy backends" },
  { key: "network.manage", group: "Minecraft", label: "Manage Minecraft Networks" },

  // Configuration
  { key: "service.settings.edit", group: "Configuration", label: "Edit service settings" },
  { key: "service.env.manage", group: "Configuration", label: "Manage environment variables" },
  { key: "service.secrets.manage", group: "Configuration", label: "View or change secrets" },
  { key: "secret.reveal", group: "Configuration", label: "Reveal secret values" },
  { key: "service.deploy", group: "Configuration", label: "Deploy new revisions" },

  // Networking
  { key: "domains.manage", group: "Networking", label: "Manage domains" },
  { key: "ports.allocate", group: "Networking", label: "Allocate additional ports" },

  // Backups
  { key: "backups.manage", group: "Backups", label: "Manage backups" },
  { key: "backups.restore", group: "Backups", label: "Restore backups" },

  // Administration
  { key: "service.members.manage", group: "Administration", label: "Manage service members" },
  { key: "service.delete", group: "Administration", label: "Delete services" },
  { key: "roles.manage", group: "Administration", label: "Manage roles and groups" },

  // Infrastructure
  { key: "nodes.manage", group: "Infrastructure", label: "Manage nodes" },
  { key: "firewall.manage", group: "Infrastructure", label: "Manage firewall rules" },
  { key: "protection.manage", group: "Infrastructure", label: "Manage protection providers" },

  // External Hosting Providers
  { key: "providers.view", group: "Hosting Providers", label: "View hosting providers" },
  { key: "providers.operate", group: "Hosting Providers", label: "Run provider servers (power, console, restarts, updates)" },
  { key: "providers.manage", group: "Hosting Providers", label: "Connect and manage providers" },
  { key: "providers.import", group: "Hosting Providers", label: "Import external servers" },

  // Migrations
  { key: "migrations.view", group: "Migrations", label: "View migrations" },
  { key: "migrations.manage", group: "Migrations", label: "Create and manage migrations" },
  { key: "migrations.cutover", group: "Migrations", label: "Approve production cutover" },
] as const;

export const ACCESS_PERMISSION_KEYS: readonly string[] = ACCESS_PERMISSIONS.map((p) => p.key);

const PERMISSION_SET = new Set(ACCESS_PERMISSION_KEYS);

export function isValidPermission(key: string): boolean {
  return PERMISSION_SET.has(key);
}

export const PERMISSION_GROUPS: readonly string[] = [
  ...new Set(ACCESS_PERMISSIONS.map((p) => p.group)),
];

export function permissionsByGroup(): Map<string, readonly PermissionDef[]> {
  const map = new Map<string, PermissionDef[]>();
  for (const p of ACCESS_PERMISSIONS) {
    let group = map.get(p.group);
    if (!group) {
      group = [];
      map.set(p.group, group);
    }
    group.push(p);
  }
  return map;
}

// ── Organisation-level coarse permissions ──────────────────────────────────

export const ORG_PERMISSIONS = [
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
  "providers.view",
  "providers.operate",
  "providers.manage",
  "providers.import",
  "migrations.view",
  "migrations.manage",
  "migrations.cutover",
] as const;

export type OrgPermission = (typeof ORG_PERMISSIONS)[number];
