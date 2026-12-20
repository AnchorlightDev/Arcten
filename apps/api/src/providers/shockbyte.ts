/**
 * Shockbyte provider adapter: wraps the official @shockbyte/panel-cli to
 * execute structured provider operations. All CLI interactions go through
 * execCli(), which enforces argument validation, timeouts and output parsing.
 *
 * The adapter never constructs shell commands from user input. Server IDs
 * are validated as safe identifiers before being passed as arguments.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  PROVIDER_REGISTRY,
  shockbyteVerifiedCapabilities,
  type ExternalServerStatus,
  type ProviderCapabilities,
  type ProviderMetadata,
} from "@arcten/core";
import {
  ProviderError,
  type BackupEntry,
  type ConsoleOutput,
  type DiscoveredServer,
  type FileEntry,
  type ProviderAdapter,
  type ServerDetails,
} from "./types.js";

const execFileAsync = promisify(execFile);

const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_PATH = /^[^\0]+$/;
const CLI_TIMEOUT_MS = 30_000;
const CLI_LONG_TIMEOUT_MS = 120_000;

function validateServerId(id: string): string {
  if (!SAFE_ID.test(id)) throw new ProviderError("PROVIDER_INVALID_SERVER_ID", `Invalid server identifier: ${id}`);
  return id;
}

function validatePath(p: string): string {
  if (!SAFE_PATH.test(p) || p.includes("..")) throw new ProviderError("PROVIDER_INVALID_PATH", `Invalid file path: ${p}`);
  return p;
}

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ConnectionContext {
  cliPath: string;
  env?: string;
}

export class ShockbyteAdapter implements ProviderAdapter {
  readonly type = "shockbyte" as const;

  private connections = new Map<string, ConnectionContext>();

  registerConnection(connectionId: string, ctx: ConnectionContext): void {
    this.connections.set(connectionId, ctx);
  }

  removeConnection(connectionId: string): void {
    this.connections.delete(connectionId);
  }

  private ctx(connectionId: string): ConnectionContext {
    const c = this.connections.get(connectionId);
    if (!c) throw new ProviderError("CONNECTOR_OFFLINE", `No active connection context for ${connectionId}`);
    return c;
  }

  private async execCli(
    connectionId: string,
    args: string[],
    opts: { timeoutMs?: number; serverId?: string } = {},
  ): Promise<CliResult> {
    const c = this.ctx(connectionId);
    const fullArgs = [...args, "--json"];
    if (c.env) fullArgs.push("--env", c.env);
    if (opts.serverId) fullArgs.push("--server", validateServerId(opts.serverId));
    const timeout = opts.timeoutMs ?? CLI_TIMEOUT_MS;

    try {
      const { stdout, stderr } = await execFileAsync(c.cliPath, fullArgs, {
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { code?: string; killed?: boolean; stdout?: string; stderr?: string; status?: number };
      if (e.killed || e.code === "ETIMEDOUT") {
        throw new ProviderError("PROVIDER_TIMEOUT", "CLI command timed out", true);
      }
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.status ?? 1 };
    }
  }

  private parseJson<T>(result: CliResult, label: string): T {
    if (result.exitCode !== 0) {
      const msg = result.stderr.trim() || result.stdout.trim() || "CLI returned a non-zero exit code";
      if (msg.includes("not logged in") || msg.includes("session expired") || msg.includes("401")) {
        throw new ProviderError("PROVIDER_AUTH_REQUIRED", `Authentication required: ${msg}`);
      }
      throw new ProviderError("PROVIDER_CLI_ERROR", `${label}: ${msg}`, result.exitCode === 1);
    }
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new ProviderError("PROVIDER_INVALID_RESPONSE", `Failed to parse CLI output for ${label}`);
    }
  }

  getMetadata(): ProviderMetadata {
    return PROVIDER_REGISTRY.shockbyte;
  }

  getCapabilities(): ProviderCapabilities {
    return shockbyteVerifiedCapabilities();
  }

  async validateConnection(connectionId: string): Promise<{ valid: boolean; accountId: string | null; accountName: string | null; error: string | null }> {
    try {
      const result = await this.execCli(connectionId, ["whoami"]);
      const data = this.parseJson<{ id?: string; email?: string; name?: string; username?: string }>(result, "whoami");
      return {
        valid: true,
        accountId: data.id ?? data.email ?? null,
        accountName: data.name ?? data.username ?? data.email ?? null,
        error: null,
      };
    } catch (e) {
      const msg = e instanceof ProviderError ? e.message : "Connection validation failed";
      return { valid: false, accountId: null, accountName: null, error: msg };
    }
  }

  async getConnectionHealth(connectionId: string): Promise<{ healthy: boolean; latencyMs: number; error: string | null }> {
    const start = Date.now();
    try {
      const result = await this.execCli(connectionId, ["whoami"], { timeoutMs: 10_000 });
      this.parseJson(result, "health-check");
      return { healthy: true, latencyMs: Date.now() - start, error: null };
    } catch (e) {
      return { healthy: false, latencyMs: Date.now() - start, error: e instanceof Error ? e.message : "Unknown error" };
    }
  }

  async listServers(connectionId: string): Promise<DiscoveredServer[]> {
    const result = await this.execCli(connectionId, ["server", "list"]);
    const data = this.parseJson<unknown[]>(result, "server list");
    return data.map((s) => this.mapDiscoveredServer(s as Record<string, unknown>));
  }

  async getServer(connectionId: string, externalServerId: string): Promise<ServerDetails | null> {
    try {
      const result = await this.execCli(connectionId, ["server", "show"], { serverId: externalServerId });
      const data = this.parseJson<Record<string, unknown>>(result, "server show");
      return this.mapServerDetails(data);
    } catch (e) {
      if (e instanceof ProviderError && e.code === "PROVIDER_CLI_ERROR") return null;
      throw e;
    }
  }

  async getServerStatus(connectionId: string, externalServerId: string): Promise<ExternalServerStatus> {
    const server = await this.getServer(connectionId, externalServerId);
    return server?.status ?? "unknown";
  }

  async startServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }> {
    return this.powerAction(connectionId, externalServerId, "start");
  }

  async stopServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }> {
    return this.powerAction(connectionId, externalServerId, "stop");
  }

  async restartServer(connectionId: string, externalServerId: string): Promise<{ success: boolean; error: string | null }> {
    return this.powerAction(connectionId, externalServerId, "restart");
  }

  private async powerAction(connectionId: string, externalServerId: string, action: "start" | "stop" | "restart"): Promise<{ success: boolean; error: string | null }> {
    try {
      const result = await this.execCli(connectionId, ["server", action], { serverId: externalServerId, timeoutMs: 60_000 });
      if (result.exitCode !== 0) {
        return { success: false, error: result.stderr.trim() || `Failed to ${action} server` };
      }
      return { success: true, error: null };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : `Failed to ${action} server` };
    }
  }

  async sendConsoleCommand(connectionId: string, externalServerId: string, command: string): Promise<{ success: boolean; output: string | null; error: string | null }> {
    if (!command.trim()) return { success: false, output: null, error: "Empty command" };
    try {
      const result = await this.execCli(connectionId, ["console", "send", command], { serverId: externalServerId });
      if (result.exitCode !== 0) {
        return { success: false, output: null, error: result.stderr.trim() || "Failed to send console command" };
      }
      return { success: true, output: result.stdout, error: null };
    } catch (e) {
      return { success: false, output: null, error: e instanceof Error ? e.message : "Console command failed" };
    }
  }

  async getConsoleHistory(connectionId: string, externalServerId: string): Promise<ConsoleOutput> {
    const result = await this.execCli(connectionId, ["console", "history"], { serverId: externalServerId });
    const data = this.parseJson<unknown>(result, "console history");
    if (Array.isArray(data)) {
      return { lines: data.map((l) => typeof l === "string" ? l : JSON.stringify(l)), timestamp: new Date().toISOString() };
    }
    const obj = data as Record<string, unknown>;
    const lines = Array.isArray(obj.lines) ? obj.lines.map((l: unknown) => String(l)) : [result.stdout];
    return { lines, timestamp: new Date().toISOString() };
  }

  async listFiles(connectionId: string, externalServerId: string, dirPath: string): Promise<FileEntry[]> {
    const result = await this.execCli(connectionId, ["file", "ls", validatePath(dirPath)], { serverId: externalServerId });
    const data = this.parseJson<unknown[]>(result, "file ls");
    return data.map((f) => {
      const entry = f as Record<string, unknown>;
      return {
        name: String(entry.name ?? entry.filename ?? ""),
        path: String(entry.path ?? entry.name ?? ""),
        isDirectory: entry.type === "directory" || entry.isDirectory === true || entry.is_directory === true,
        size: typeof entry.size === "number" ? entry.size : null,
        modifiedAt: typeof entry.modifiedAt === "string" ? entry.modifiedAt : typeof entry.modified_at === "string" ? entry.modified_at : null,
      };
    });
  }

  async readFile(connectionId: string, externalServerId: string, filePath: string): Promise<string> {
    const result = await this.execCli(connectionId, ["file", "read", validatePath(filePath)], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to read file: ${result.stderr.trim()}`);
    try {
      return JSON.parse(result.stdout) as string;
    } catch {
      return result.stdout;
    }
  }

  async writeFile(connectionId: string, externalServerId: string, filePath: string, content: string): Promise<void> {
    const result = await this.execCli(connectionId, ["file", "write", validatePath(filePath), content], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to write file: ${result.stderr.trim()}`);
  }

  async deleteFile(connectionId: string, externalServerId: string, filePath: string): Promise<void> {
    const result = await this.execCli(connectionId, ["file", "rm", validatePath(filePath), "--yes"], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to delete file: ${result.stderr.trim()}`);
  }

  async createDirectory(connectionId: string, externalServerId: string, dirPath: string): Promise<void> {
    const result = await this.execCli(connectionId, ["file", "mkdir", validatePath(dirPath)], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to create directory: ${result.stderr.trim()}`);
  }

  async renameFile(connectionId: string, externalServerId: string, oldPath: string, newPath: string): Promise<void> {
    const result = await this.execCli(connectionId, ["file", "mv", validatePath(oldPath), validatePath(newPath)], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to rename file: ${result.stderr.trim()}`);
  }

  async listBackups(connectionId: string, externalServerId: string): Promise<BackupEntry[]> {
    const result = await this.execCli(connectionId, ["backup", "list"], { serverId: externalServerId });
    const data = this.parseJson<unknown[]>(result, "backup list");
    return data.map((b) => {
      const entry = b as Record<string, unknown>;
      return {
        id: String(entry.id ?? entry.uuid ?? ""),
        name: String(entry.name ?? ""),
        resourceType: String(entry.resourceType ?? entry.resource_type ?? "INSTANCE"),
        status: String(entry.status ?? "unknown"),
        size: typeof entry.size === "number" ? entry.size : null,
        createdAt: String(entry.createdAt ?? entry.created_at ?? new Date().toISOString()),
        completedAt: typeof entry.completedAt === "string" ? entry.completedAt : typeof entry.completed_at === "string" ? entry.completed_at : null,
      };
    });
  }

  async createBackup(connectionId: string, externalServerId: string, name: string): Promise<{ id: string; status: string }> {
    const safeName = name.replace(/[^\w\s.-]/g, "").slice(0, 80);
    const result = await this.execCli(connectionId, ["backup", "create", "--name", safeName, "--yes"], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    const data = this.parseJson<Record<string, unknown>>(result, "backup create");
    return { id: String(data.id ?? data.uuid ?? ""), status: String(data.status ?? "created") };
  }

  async restoreBackup(connectionId: string, externalServerId: string, backupId: string): Promise<{ success: boolean; error: string | null }> {
    if (!SAFE_ID.test(backupId)) throw new ProviderError("PROVIDER_INVALID_BACKUP_ID", "Invalid backup identifier");
    try {
      const result = await this.execCli(connectionId, ["backup", "restore", backupId, "--yes"], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
      if (result.exitCode !== 0) return { success: false, error: result.stderr.trim() || "Backup restore failed" };
      return { success: true, error: null };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : "Backup restore failed" };
    }
  }

  async downloadBackupUrl(connectionId: string, externalServerId: string, backupId: string): Promise<string | null> {
    if (!SAFE_ID.test(backupId)) throw new ProviderError("PROVIDER_INVALID_BACKUP_ID", "Invalid backup identifier");
    try {
      const result = await this.execCli(connectionId, ["backup", "download", backupId], { serverId: externalServerId });
      const data = this.parseJson<Record<string, unknown>>(result, "backup download");
      return typeof data.url === "string" ? data.url : null;
    } catch {
      return null;
    }
  }

  private mapServerStatus(raw: unknown): ExternalServerStatus {
    const s = String(raw ?? "unknown").toLowerCase();
    const map: Record<string, ExternalServerStatus> = {
      running: "online",
      online: "online",
      starting: "starting",
      stopping: "stopping",
      stopped: "offline",
      offline: "offline",
      crashed: "crashed",
      installing: "starting",
      suspended: "maintenance",
    };
    return map[s] ?? "unknown";
  }

  private mapDiscoveredServer(data: Record<string, unknown>): DiscoveredServer {
    return {
      externalId: String(data.id ?? data.serverId ?? data.server_id ?? ""),
      name: String(data.name ?? data.hostname ?? ""),
      gameType: String(data.gameType ?? data.game_type ?? data.game ?? "minecraft"),
      edition: this.detectEdition(data),
      software: typeof data.software === "string" ? data.software : typeof data.platform === "string" ? data.platform : null,
      version: typeof data.version === "string" ? data.version : typeof data.gameVersion === "string" ? data.gameVersion : null,
      status: this.mapServerStatus(data.status ?? data.state),
      address: typeof data.address === "string" ? data.address : typeof data.ip === "string" ? data.ip : null,
      port: typeof data.port === "number" ? data.port : typeof data.primaryPort === "number" ? data.primaryPort : null,
      location: typeof data.location === "string" ? data.location : typeof data.datacenter === "string" ? data.datacenter : null,
      allocatedMemoryBytes: this.parseMemory(data.memory ?? data.ram ?? data.allocatedMemory),
      allocatedStorageBytes: this.parseBytes(data.storage ?? data.disk ?? data.allocatedStorage),
      allocatedCpuMillis: typeof data.cpu === "number" ? Math.round(data.cpu * 1000) : null,
      playersOnline: typeof data.playersOnline === "number" ? data.playersOnline : typeof data.players === "number" ? data.players : null,
      playersMax: typeof data.playersMax === "number" ? data.playersMax : typeof data.maxPlayers === "number" ? data.maxPlayers : null,
      metadata: data,
    };
  }

  private mapServerDetails(data: Record<string, unknown>): ServerDetails {
    const base = this.mapDiscoveredServer(data);
    return {
      ...base,
      uptimeSeconds: typeof data.uptime === "number" ? data.uptime : null,
      cpuPercent: typeof data.cpuUsage === "number" ? data.cpuUsage : typeof data.cpu_usage === "number" ? data.cpu_usage : null,
      memoryUsedBytes: this.parseBytes(data.memoryUsage ?? data.memory_usage ?? data.usedMemory),
      diskUsedBytes: this.parseBytes(data.diskUsage ?? data.disk_usage ?? data.usedStorage),
    };
  }

  private detectEdition(data: Record<string, unknown>): "java" | "bedrock" | "unknown" {
    const indicators = [data.edition, data.software, data.platform, data.game, data.gameType, data.game_type].map((v) => String(v ?? "").toLowerCase());
    if (indicators.some((v) => v.includes("bedrock") || v === "bds")) return "bedrock";
    if (indicators.some((v) => ["paper", "purpur", "spigot", "vanilla", "fabric", "forge", "neoforge", "velocity", "bungeecord", "waterfall", "java"].includes(v))) return "java";
    return "unknown";
  }

  private parseMemory(raw: unknown): number | null {
    if (typeof raw === "number") return raw > 100_000 ? raw : raw * 1024 * 1024;
    if (typeof raw === "string") {
      const m = /^(\d+(?:\.\d+)?)\s*(gb|gib|mb|mib|kb|kib|b)?$/i.exec(raw.trim());
      if (!m) return null;
      const v = Number(m[1]);
      const u = (m[2] ?? "mb").toLowerCase();
      if (u.startsWith("g")) return Math.round(v * 1024 * 1024 * 1024);
      if (u.startsWith("m")) return Math.round(v * 1024 * 1024);
      if (u.startsWith("k")) return Math.round(v * 1024);
      return Math.round(v);
    }
    return null;
  }

  private parseBytes(raw: unknown): number | null {
    if (typeof raw === "number") return raw;
    if (typeof raw === "string") return this.parseMemory(raw);
    return null;
  }
}
