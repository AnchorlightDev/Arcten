/**
 * Provider adapter interface: the contract every hosting provider adapter must implement.
 * Operations that the provider does not support return null or throw ProviderError.
 */
import type { Readable } from "node:stream";
import type {
  ProviderCapabilities,
  ProviderType,
  ProviderMetadata,
  ExternalServerStatus,
} from "@arcten/core";

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable: boolean = false,
  ) {
    super(message);
  }
}

/** HTTP status for each provider error; any other is a 502. */
export const PROVIDER_ERROR_STATUS: Record<string, number> = {
  PROVIDER_INVALID_REQUEST: 400,
  PROVIDER_NOT_FOUND: 404,
  PROVIDER_AUTH_REQUIRED: 409,
  PROVIDER_TOO_LARGE: 413,
  PROVIDER_NOT_TEXT: 415,
  PROVIDER_BUSY: 429,
  PROVIDER_UNSUPPORTED: 501,
  PROVIDER_UNAVAILABLE: 503,
  PROVIDER_TIMEOUT: 504,
};

export interface DiscoveredServer {
  externalId: string;
  name: string;
  gameType: string;
  edition: "java" | "bedrock" | "unknown";
  software: string | null;
  version: string | null;
  status: ExternalServerStatus;
  address: string | null;
  port: number | null;
  location: string | null;
  allocatedMemoryBytes: number | null;
  allocatedStorageBytes: number | null;
  allocatedCpuMillis: number | null;
  playersOnline: number | null;
  playersMax: number | null;
  metadata: Record<string, unknown>;
}

export interface ServerDetails extends DiscoveredServer {
  uptimeSeconds: number | null;
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  diskUsedBytes: number | null;
}

/** One console line, in the same shape as the console of a server on an Arcten node. */
export interface ConsoleLine {
  /** The provider's number for the line. Later lines have higher numbers. */
  seq: number;
  /** When it was written, or null when the provider didn't say. */
  at: string | null;
  stream: "stdout" | "stderr";
  text: string;
}

export interface ConsoleOutput {
  lines: ConsoleLine[];
  /** Pass this as `after` next time to get only newer lines. */
  nextSeq: number;
}

export interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number | null;
  modifiedAt: string | null;
}

export interface BackupEntry {
  id: string;
  name: string;
  resourceType: string;
  status: string;
  size: number | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ProviderAdapter {
  readonly type: ProviderType;

  getMetadata(): ProviderMetadata;
  getCapabilities(): ProviderCapabilities;

  validateConnection(connectionId: string): Promise<{ valid: boolean; accountId: string | null; accountName: string | null; error: string | null }>;
  getConnectionHealth(connectionId: string): Promise<{ healthy: boolean; latencyMs: number; error: string | null }>;

  listServers(connectionId: string): Promise<DiscoveredServer[]>;
  getServer(connectionId: string, externalServerId: string): Promise<ServerDetails | null>;
  getServerStatus(connectionId: string, externalServerId: string): Promise<ExternalServerStatus>;

  startServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }>;
  stopServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }>;
  restartServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }>;

  sendConsoleCommand(connectionId: string, externalServerId: string, command: string): Promise<{ success: boolean; output: string | null; error: string | null }>;
  /** Recent console output, oldest first. With `after`, only lines with a higher number. */
  getConsoleHistory(connectionId: string, externalServerId: string, after?: number): Promise<ConsoleOutput>;

  listFiles(connectionId: string, externalServerId: string, dirPath: string): Promise<FileEntry[]>;
  readFile(connectionId: string, externalServerId: string, filePath: string): Promise<string>;
  writeFile(connectionId: string, externalServerId: string, filePath: string, content: string): Promise<void>;
  deleteFile(connectionId: string, externalServerId: string, filePath: string): Promise<void>;
  createDirectory(connectionId: string, externalServerId: string, dirPath: string): Promise<void>;
  renameFile(connectionId: string, externalServerId: string, oldPath: string, newPath: string): Promise<void>;
  /** Fetch one file as it is. The caller must read the stream or destroy it. */
  downloadFile(connectionId: string, externalServerId: string, filePath: string): Promise<{ size: number; stream: Readable }>;
  /** Put a file on the server, replacing one with the same name. Returns its size in bytes. */
  uploadFile(connectionId: string, externalServerId: string, filePath: string, body: Readable | Buffer, size: number): Promise<number>;

  listBackups(connectionId: string, externalServerId: string): Promise<BackupEntry[]>;
  createBackup(connectionId: string, externalServerId: string, name: string): Promise<{ id: string; status: string }>;
  restoreBackup(connectionId: string, externalServerId: string, backupId: string): Promise<{ success: boolean; error: string | null }>;
  downloadBackupUrl(connectionId: string, externalServerId: string, backupId: string): Promise<string | null>;
}
