/**
 * Shockbyte provider adapter. Shockbyte has no public API, so everything goes through the provider
 * runner, which runs their official CLI and keeps each connection's login (see apps/provider-runner).
 */
import {
  PROVIDER_REGISTRY,
  shockbyteVerifiedCapabilities,
  type ExternalServerStatus,
  type ProviderCapabilities,
  type ProviderMetadata,
} from "@arcten/core";
import { RunnerError, type ProviderRunnerClient, type RunnerPowerAction, type RunnerServer } from "@arcten/core/provider-runner";
import {
  ProviderError,
  type BackupEntry,
  type ConsoleOutput,
  type DiscoveredServer,
  type FileEntry,
  type ProviderAdapter,
  type ServerDetails,
} from "./types.js";

const ERROR_CODES: Record<RunnerError["code"], string> = {
  bad_request: "PROVIDER_INVALID_REQUEST",
  not_signed_in: "PROVIDER_AUTH_REQUIRED",
  busy: "PROVIDER_BUSY",
  timeout: "PROVIDER_TIMEOUT",
  provider_error: "PROVIDER_ERROR",
  cli_unavailable: "PROVIDER_UNAVAILABLE",
  runner_unavailable: "PROVIDER_UNAVAILABLE",
};

/** Run a request on the runner, turning its errors into provider errors. */
export async function onRunner<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if (e instanceof RunnerError) throw new ProviderError(ERROR_CODES[e.code], e.message, ["busy", "timeout"].includes(e.code));
    throw e;
  }
}

function notYet(feature: string): never {
  throw new ProviderError("PROVIDER_UNSUPPORTED", `${feature} for Shockbyte servers isn't available in Arcten yet. Use the Shockbyte panel for now.`);
}

export class ShockbyteAdapter implements ProviderAdapter {
  readonly type = "shockbyte" as const;

  constructor(private runner: ProviderRunnerClient) {}

  getMetadata(): ProviderMetadata {
    return PROVIDER_REGISTRY.shockbyte;
  }

  getCapabilities(): ProviderCapabilities {
    return shockbyteVerifiedCapabilities();
  }

  /** Only a missing or expired sign-in makes a connection invalid; other failures say nothing about it and are thrown. */
  async validateConnection(connectionId: string) {
    try {
      const { account } = await onRunner(this.runner.account(connectionId));
      return { valid: true, accountId: null, accountName: account, error: null };
    } catch (e) {
      if (e instanceof ProviderError && e.code === "PROVIDER_AUTH_REQUIRED") {
        return { valid: false, accountId: null, accountName: null, error: e.message };
      }
      throw e;
    }
  }

  async getConnectionHealth(connectionId: string) {
    const start = Date.now();
    try {
      await onRunner(this.runner.account(connectionId));
      return { healthy: true, latencyMs: Date.now() - start, error: null };
    } catch (e) {
      return { healthy: false, latencyMs: Date.now() - start, error: e instanceof Error ? e.message : "Unknown error" };
    }
  }

  async listServers(connectionId: string): Promise<DiscoveredServer[]> {
    return (await onRunner(this.runner.listServers(connectionId, { details: true }))).map(toDiscovered);
  }

  async getServer(connectionId: string, externalServerId: string): Promise<ServerDetails | null> {
    const server = await onRunner(this.runner.getServer(connectionId, externalServerId));
    return { ...toDiscovered(server), uptimeSeconds: null, cpuPercent: null, memoryUsedBytes: null, diskUsedBytes: null };
  }

  async getServerStatus(connectionId: string, externalServerId: string): Promise<ExternalServerStatus> {
    return (await onRunner(this.runner.getServer(connectionId, externalServerId))).status;
  }

  startServer(connectionId: string, externalServerId: string) {
    return this.power(connectionId, externalServerId, "start");
  }
  stopServer(connectionId: string, externalServerId: string) {
    return this.power(connectionId, externalServerId, "stop");
  }
  restartServer(connectionId: string, externalServerId: string) {
    return this.power(connectionId, externalServerId, "restart");
  }

  private async power(connectionId: string, externalServerId: string, action: RunnerPowerAction) {
    try {
      await onRunner(this.runner.power(connectionId, externalServerId, action));
      return { success: true, error: null };
    } catch (e) {
      if (e instanceof ProviderError && e.code !== "PROVIDER_AUTH_REQUIRED") return { success: false, error: e.message };
      throw e;
    }
  }

  /** Shockbyte doesn't say what a command printed, so `output` is always null: the console history shows it. */
  async sendConsoleCommand(connectionId: string, externalServerId: string, command: string) {
    try {
      await onRunner(this.runner.consoleSend(connectionId, externalServerId, command));
      return { success: true, output: null, error: null };
    } catch (e) {
      // A refusal from Shockbyte (the server is off, say) is an answer to show, not a failed request.
      if (e instanceof ProviderError && e.code === "PROVIDER_ERROR") return { success: false, output: null, error: e.message };
      throw e;
    }
  }

  async getConsoleHistory(connectionId: string, externalServerId: string, after?: number): Promise<ConsoleOutput> {
    const lines = await onRunner(this.runner.consoleHistory(connectionId, externalServerId, after));
    return {
      lines: lines.map((l) => ({ seq: l.id, at: l.at, stream: l.stream, text: l.text })),
      nextSeq: lines.at(-1)?.id ?? after ?? 0,
    };
  }
  async listFiles(): Promise<FileEntry[]> { return notYet("File management"); }
  async readFile(): Promise<string> { return notYet("File management"); }
  async writeFile(): Promise<void> { return notYet("File management"); }
  async deleteFile(): Promise<void> { return notYet("File management"); }
  async createDirectory(): Promise<void> { return notYet("File management"); }
  async renameFile(): Promise<void> { return notYet("File management"); }
  async listBackups(): Promise<BackupEntry[]> { return notYet("Backups"); }
  async createBackup(): Promise<{ id: string; status: string }> { return notYet("Backups"); }
  async restoreBackup(): Promise<{ success: boolean; error: string | null }> { return notYet("Backups"); }
  async downloadBackupUrl(): Promise<string | null> { return notYet("Backups"); }
}

function toDiscovered(s: RunnerServer): DiscoveredServer {
  const allocatedMemoryBytes = s.memoryMb === null ? null : s.memoryMb * 1024 * 1024;
  const gameType = s.game?.toLowerCase() ?? "minecraft";
  return {
    externalId: s.id,
    name: s.name,
    gameType,
    edition: s.edition,
    software: s.software,
    version: s.version,
    status: s.status,
    address: s.address,
    port: s.port,
    location: s.region,
    allocatedMemoryBytes,
    allocatedStorageBytes: null,
    allocatedCpuMillis: s.cpuCores === null ? null : Math.round(s.cpuCores * 1000),
    playersOnline: s.playersOnline,
    playersMax: s.maxPlayers,
    metadata: { gameType, location: s.region, allocatedMemoryBytes, playersOnline: s.playersOnline, maxPlayers: s.maxPlayers },
  };
}
