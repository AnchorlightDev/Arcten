/**
 * Hosting provider abstractions: provider registry, capability model,
 * and adapter interface. Shared by the API, worker, and web frontend.
 */

export const PROVIDER_TYPES = ["shockbyte"] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const PROVIDER_CONNECTION_STATUSES = [
  "pending", "connected", "degraded", "authentication_required",
  "disconnected", "disabled",
] as const;
export type ProviderConnectionStatus = (typeof PROVIDER_CONNECTION_STATUSES)[number];

export const CONNECTOR_STATUSES = ["pending", "connected", "disconnected", "revoked"] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

export const PROVIDER_OPERATION_STATUSES = [
  "pending", "running", "completed", "failed", "cancelled", "timeout",
] as const;
export type ProviderOperationStatus = (typeof PROVIDER_OPERATION_STATUSES)[number];

export const EXTERNAL_SERVER_STATUSES = [
  "unknown", "offline", "starting", "online", "stopping",
  "restarting", "crashed", "unreachable", "maintenance",
  "authentication_required", "provider_unavailable", "connector_unavailable",
] as const;
export type ExternalServerStatus = (typeof EXTERNAL_SERVER_STATUSES)[number];

export const MIGRATION_STATUSES = [
  "planning", "preflight", "ready", "transferring", "validating",
  "awaiting_cutover", "cutting_over", "completed", "rolled_back",
  "failed", "cancelled",
] as const;
export type MigrationStatus = (typeof MIGRATION_STATUSES)[number];

export const MIGRATION_TYPES = ["cold", "pre_copy", "backup_based"] as const;
export type MigrationType = (typeof MIGRATION_TYPES)[number];

export const CAPABILITY_STATUSES = [
  "supported", "unsupported", "unverified", "temporarily_unavailable",
  "requires_authentication", "requires_server_online", "read_only",
  "permission_denied",
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

export interface CapabilityInfo {
  status: CapabilityStatus;
  reason?: string;
  remediation?: string;
}

export const CAPABILITY_GROUPS = [
  "discovery", "authentication", "power", "console", "monitoring",
  "files", "sftp", "backups", "schedules", "configuration",
  "plugins", "migration", "databases",
] as const;
export type CapabilityGroup = (typeof CAPABILITY_GROUPS)[number];

export interface ProviderCapabilities {
  discovery: CapabilityInfo;
  authentication: CapabilityInfo;
  power: {
    start: CapabilityInfo;
    stop: CapabilityInfo;
    restart: CapabilityInfo;
    kill: CapabilityInfo;
  };
  console: {
    history: CapabilityInfo;
    send: CapabilityInfo;
    stream: CapabilityInfo;
  };
  monitoring: {
    serverStatus: CapabilityInfo;
    resources: CapabilityInfo;
    players: CapabilityInfo;
  };
  files: {
    list: CapabilityInfo;
    read: CapabilityInfo;
    write: CapabilityInfo;
    upload: CapabilityInfo;
    download: CapabilityInfo;
    mkdir: CapabilityInfo;
    rename: CapabilityInfo;
    delete: CapabilityInfo;
    search: CapabilityInfo;
    zip: CapabilityInfo;
    unzip: CapabilityInfo;
  };
  sftp: CapabilityInfo;
  backups: {
    list: CapabilityInfo;
    create: CapabilityInfo;
    restore: CapabilityInfo;
    download: CapabilityInfo;
    delete: CapabilityInfo;
  };
  schedules: CapabilityInfo;
  configuration: CapabilityInfo;
  plugins: CapabilityInfo;
  migration: {
    fileExport: CapabilityInfo;
    backupExport: CapabilityInfo;
  };
  databases: {
    list: CapabilityInfo;
    create: CapabilityInfo;
    delete: CapabilityInfo;
    credentials: CapabilityInfo;
  };
}

export interface ProviderMetadata {
  type: ProviderType;
  displayName: string;
  description: string;
  documentationUrl: string;
  authenticationMethods: string[];
  supportedServiceTypes: string[];
  connectorRequired: boolean;
  cliPackage: string;
  cliMinVersion: string;
}

export const PROVIDER_REGISTRY: Record<ProviderType, ProviderMetadata> = {
  shockbyte: {
    type: "shockbyte",
    displayName: "Shockbyte",
    description: "Shockbyte game server hosting, managed through the official Shockbyte Panel CLI.",
    documentationUrl: "https://shockbyte.com/panel-cli",
    authenticationMethods: ["oauth"],
    supportedServiceTypes: ["minecraft"],
    connectorRequired: true,
    cliPackage: "@shockbyte/panel-cli",
    cliMinVersion: "0.12.0",
  },
};

export function defaultCapabilities(): ProviderCapabilities {
  const unverified: CapabilityInfo = { status: "unverified" };
  return {
    discovery: unverified,
    authentication: unverified,
    power: { start: unverified, stop: unverified, restart: unverified, kill: unverified },
    console: { history: unverified, send: unverified, stream: unverified },
    monitoring: { serverStatus: unverified, resources: unverified, players: unverified },
    files: { list: unverified, read: unverified, write: unverified, upload: unverified, download: unverified, mkdir: unverified, rename: unverified, delete: unverified, search: unverified, zip: unverified, unzip: unverified },
    sftp: unverified,
    backups: { list: unverified, create: unverified, restore: unverified, download: unverified, delete: unverified },
    schedules: { status: "unsupported", reason: "The Shockbyte CLI does not expose schedule management." },
    configuration: unverified,
    plugins: unverified,
    migration: { fileExport: unverified, backupExport: unverified },
    databases: { list: unverified, create: unverified, delete: unverified, credentials: unverified },
  };
}

export function shockbyteVerifiedCapabilities(): ProviderCapabilities {
  const supported: CapabilityInfo = { status: "supported" };
  const unsupported = (reason: string): CapabilityInfo => ({ status: "unsupported", reason });
  return {
    discovery: supported,
    authentication: supported,
    power: {
      start: supported,
      stop: supported,
      restart: supported,
      kill: unsupported("The Shockbyte CLI does not expose a force-kill operation."),
    },
    console: {
      history: supported,
      send: supported,
      stream: { status: "unverified", reason: "Socket.io streaming has not been verified in unattended mode." },
    },
    monitoring: {
      serverStatus: supported,
      resources: { status: "unverified", reason: "Resource metrics availability depends on `server show` output." },
      players: { status: "unverified", reason: "Player counts depend on `server show` output." },
    },
    files: {
      list: supported,
      read: supported,
      write: supported,
      upload: supported,
      download: supported,
      mkdir: supported,
      rename: supported,
      delete: supported,
      search: supported,
      zip: supported,
      unzip: supported,
    },
    sftp: unsupported("SFTP is available through Shockbyte's panel directly, not via the CLI."),
    backups: {
      list: supported,
      create: supported,
      restore: supported,
      download: supported,
      delete: unsupported("The Shockbyte CLI does not expose backup deletion."),
    },
    schedules: unsupported("The Shockbyte CLI does not expose schedule management."),
    configuration: supported,
    plugins: { status: "supported", reason: "File-based plugin management through the file operations." },
    migration: {
      fileExport: supported,
      backupExport: supported,
    },
    databases: {
      list: supported,
      create: supported,
      delete: supported,
      credentials: supported,
    },
  };
}

export function isCapabilitySupported(cap: CapabilityInfo): boolean {
  return cap.status === "supported";
}

export function isCapabilityAvailable(cap: CapabilityInfo): boolean {
  return cap.status === "supported" || cap.status === "read_only";
}
