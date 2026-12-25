/**
 * Shockbyte provider adapter: supports two connection modes:
 * 1. API mode (OAuth): uses the Shockbyte panel REST API with stored tokens
 * 2. CLI mode (legacy): wraps the @shockbyte/panel-cli via execFile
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
import { isFirewallChallenge, SHOCKBYTE_BLOCKED_MESSAGE, SHOCKBYTE_HEADERS } from "./shockbyte-auth.js";

const execFileAsync = promisify(execFile);

const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_PATH = /^[^\0]+$/;
const CLI_TIMEOUT_MS = 30_000;
const CLI_LONG_TIMEOUT_MS = 120_000;
const API_BASE = "https://panel.shockbyte.com/api/client";
const API_TIMEOUT_MS = 30_000;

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

export interface ConnectionContext {
  mode: "api" | "cli";
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  keycloakTokenUrl?: string;
  keycloakClientId?: string;
  cliPath?: string;
  env?: string;
}

export type OnTokenRefresh = (connectionId: string, tokens: { accessToken: string; refreshToken: string | null; expiresAt: string | null }) => Promise<void>;

const SHOCKBYTE_TOKEN_URL = "https://panel.shockbyte.com/oauth/token";

export class ShockbyteAdapter implements ProviderAdapter {
  readonly type = "shockbyte" as const;

  private connections = new Map<string, ConnectionContext>();
  private onTokenRefresh: OnTokenRefresh | null = null;
  private clientId: string | null = null;
  private clientSecret: string | null = null;

  setOAuthConfig(clientId: string | null, clientSecret: string | null): void {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
  }

  setOnTokenRefresh(cb: OnTokenRefresh): void {
    this.onTokenRefresh = cb;
  }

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

  private isTokenExpired(ctx: ConnectionContext): boolean {
    if (!ctx.expiresAt) return false;
    return new Date(ctx.expiresAt).getTime() < Date.now() + 60_000;
  }

  private async refreshAccessToken(connectionId: string): Promise<string> {
    const c = this.ctx(connectionId);
    if (!c.refreshToken) throw new ProviderError("PROVIDER_AUTH_REQUIRED", "No refresh token available");

    const tokenUrl = c.keycloakTokenUrl ?? SHOCKBYTE_TOKEN_URL;
    const clientId = c.keycloakClientId ?? this.clientId;
    if (!clientId) throw new ProviderError("PROVIDER_AUTH_REQUIRED", "OAuth client not configured");

    const body: Record<string, string> = {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: c.refreshToken,
    };
    if (this.clientSecret) body.client_secret = this.clientSecret;

    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { ...SHOCKBYTE_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(15_000),
    });

    if (isFirewallChallenge(res)) throw new ProviderError("PROVIDER_API_ERROR", SHOCKBYTE_BLOCKED_MESSAGE, true);
    if (!res.ok) {
      throw new ProviderError("PROVIDER_AUTH_REQUIRED", `Token refresh failed (HTTP ${res.status})`, false);
    }

    const tokens = await res.json() as { access_token: string; refresh_token?: string; expires_in?: number };
    const newExpiry = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null;

    c.accessToken = tokens.access_token;
    c.refreshToken = tokens.refresh_token ?? c.refreshToken;
    c.expiresAt = newExpiry ?? undefined;

    if (this.onTokenRefresh) {
      await this.onTokenRefresh(connectionId, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? c.refreshToken ?? null,
        expiresAt: newExpiry,
      });
    }

    return tokens.access_token;
  }

  private async getValidToken(connectionId: string): Promise<string> {
    const c = this.ctx(connectionId);
    if (!c.accessToken) throw new ProviderError("PROVIDER_AUTH_REQUIRED", "No access token");
    if (this.isTokenExpired(c) && c.refreshToken) {
      return this.refreshAccessToken(connectionId);
    }
    return c.accessToken;
  }

  // --- API mode helpers ---

  private async apiFetch<T>(
    connectionId: string,
    path: string,
    opts: { method?: string; body?: unknown; timeoutMs?: number; _retried?: boolean } = {},
  ): Promise<T> {
    const token = await this.getValidToken(connectionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? API_TIMEOUT_MS);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: opts.method ?? "GET",
        headers: {
          ...SHOCKBYTE_HEADERS,
          Authorization: `Bearer ${token}`,
          ...(opts.body ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });

      if (isFirewallChallenge(res)) throw new ProviderError("PROVIDER_API_ERROR", SHOCKBYTE_BLOCKED_MESSAGE, true);
      if (res.status === 401 && !opts._retried) {
        try {
          await this.refreshAccessToken(connectionId);
          clearTimeout(timer);
          return this.apiFetch<T>(connectionId, path, { ...opts, _retried: true });
        } catch {
          throw new ProviderError("PROVIDER_AUTH_REQUIRED", "Authentication expired and refresh failed", false);
        }
      }
      if (res.status === 401 || res.status === 403) {
        throw new ProviderError("PROVIDER_AUTH_REQUIRED", `Authentication required (HTTP ${res.status})`, false);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new ProviderError("PROVIDER_API_ERROR", `API error ${res.status}: ${text.slice(0, 200)}`, res.status >= 500);
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        return await res.json() as T;
      }
      return await res.text() as unknown as T;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if ((e as Error).name === "AbortError") {
        throw new ProviderError("PROVIDER_TIMEOUT", "API request timed out", true);
      }
      throw new ProviderError("PROVIDER_API_ERROR", `API request failed: ${(e as Error).message}`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  // --- CLI mode helpers ---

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
      const { stdout, stderr } = await execFileAsync(c.cliPath ?? "panel", fullArgs, {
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

  // --- Interface implementation ---

  getMetadata(): ProviderMetadata {
    return PROVIDER_REGISTRY.shockbyte;
  }

  getCapabilities(): ProviderCapabilities {
    return shockbyteVerifiedCapabilities();
  }

  async validateConnection(connectionId: string): Promise<{ valid: boolean; accountId: string | null; accountName: string | null; error: string | null }> {
    const c = this.ctx(connectionId);
    try {
      if (c.mode === "api" && c.accessToken) {
        const data = await this.apiFetch<{ attributes?: { email?: string; first_name?: string; last_name?: string; id?: number } }>(connectionId, "/account", {});
        const attrs = data.attributes ?? data as Record<string, unknown>;
        const email = (attrs.email as string) ?? null;
        const name = [attrs.first_name, attrs.last_name].filter(Boolean).join(" ") || email;
        return { valid: true, accountId: attrs.id?.toString() ?? email, accountName: name, error: null };
      }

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
    const c = this.ctx(connectionId);
    const start = Date.now();
    try {
      if (c.mode === "api" && c.accessToken) {
        await this.apiFetch(connectionId, "/account", { timeoutMs: 10_000 });
        return { healthy: true, latencyMs: Date.now() - start, error: null };
      }

      const result = await this.execCli(connectionId, ["whoami"], { timeoutMs: 10_000 });
      this.parseJson(result, "health-check");
      return { healthy: true, latencyMs: Date.now() - start, error: null };
    } catch (e) {
      return { healthy: false, latencyMs: Date.now() - start, error: e instanceof Error ? e.message : "Unknown error" };
    }
  }

  async listServers(connectionId: string): Promise<DiscoveredServer[]> {
    const c = this.ctx(connectionId);
    if (c.mode === "api" && c.accessToken) {
      const data = await this.apiFetch<{ data?: unknown[] }>(connectionId, "/", {});
      const servers = data.data ?? (Array.isArray(data) ? data : []);
      return servers.map((s) => {
        const attrs = (s as Record<string, unknown>).attributes ?? s;
        return this.mapDiscoveredServer(attrs as Record<string, unknown>);
      });
    }

    const result = await this.execCli(connectionId, ["server", "list"]);
    const data = this.parseJson<unknown[]>(result, "server list");
    return data.map((s) => this.mapDiscoveredServer(s as Record<string, unknown>));
  }

  async getServer(connectionId: string, externalServerId: string): Promise<ServerDetails | null> {
    const c = this.ctx(connectionId);
    try {
      if (c.mode === "api" && c.accessToken) {
        const data = await this.apiFetch<{ attributes?: Record<string, unknown> }>(connectionId,
          `/servers/${validateServerId(externalServerId)}`,
          {},
        );
        const attrs = data.attributes ?? data;
        return this.mapServerDetails(attrs as Record<string, unknown>);
      }

      const result = await this.execCli(connectionId, ["server", "show"], { serverId: externalServerId });
      const data = this.parseJson<Record<string, unknown>>(result, "server show");
      return this.mapServerDetails(data);
    } catch (e) {
      if (e instanceof ProviderError && (e.code === "PROVIDER_CLI_ERROR" || e.code === "PROVIDER_API_ERROR")) return null;
      throw e;
    }
  }

  async getServerStatus(connectionId: string, externalServerId: string): Promise<ExternalServerStatus> {
    const c = this.ctx(connectionId);
    if (c.mode === "api" && c.accessToken) {
      try {
        const data = await this.apiFetch<{ attributes?: { current_state?: string } }>(connectionId,
          `/servers/${validateServerId(externalServerId)}/resources`,
          {},
        );
        return this.mapServerStatus((data.attributes?.current_state) ?? "unknown");
      } catch {
        return "unknown";
      }
    }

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
    const c = this.ctx(connectionId);
    try {
      if (c.mode === "api" && c.accessToken) {
        const signal = action === "stop" ? "stop" : action === "restart" ? "restart" : "start";
        await this.apiFetch(connectionId,
          `/servers/${validateServerId(externalServerId)}/power`,
          { method: "POST", body: { signal }, timeoutMs: 60_000 },
        );
        return { success: true, error: null };
      }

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
    const c = this.ctx(connectionId);
    try {
      if (c.mode === "api" && c.accessToken) {
        await this.apiFetch(connectionId,
          `/servers/${validateServerId(externalServerId)}/command`,
          { method: "POST", body: { command } },
        );
        return { success: true, output: null, error: null };
      }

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
    const c = this.ctx(connectionId);
    if (c.mode === "api" && c.accessToken) {
      // The panel websocket is the primary console channel; for the REST path
      // we can only fetch current resource state, not console history.
      return { lines: [], timestamp: new Date().toISOString() };
    }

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
    const c = this.ctx(connectionId);
    const safePath = validatePath(dirPath);

    if (c.mode === "api" && c.accessToken) {
      const encoded = encodeURIComponent(safePath);
      const data = await this.apiFetch<{ data?: unknown[] }>(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/list?directory=${encoded}`,
        {},
      );
      const items = data.data ?? (Array.isArray(data) ? data : []);
      return items.map((f) => {
        const attrs = (f as Record<string, unknown>).attributes ?? f;
        const entry = attrs as Record<string, unknown>;
        return {
          name: String(entry.name ?? ""),
          path: `${safePath === "/" ? "" : safePath}/${entry.name ?? ""}`,
          isDirectory: entry.mime_type === "inode/directory" || entry.is_file === false,
          size: typeof entry.size === "number" ? entry.size : null,
          modifiedAt: typeof entry.modified_at === "string" ? entry.modified_at : null,
        };
      });
    }

    const result = await this.execCli(connectionId, ["file", "ls", safePath], { serverId: externalServerId });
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
    const c = this.ctx(connectionId);
    const safePath = validatePath(filePath);

    if (c.mode === "api" && c.accessToken) {
      const encoded = encodeURIComponent(safePath);
      const content = await this.apiFetch<string>(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/contents?file=${encoded}`,
        { timeoutMs: CLI_LONG_TIMEOUT_MS },
      );
      return typeof content === "string" ? content : JSON.stringify(content);
    }

    const result = await this.execCli(connectionId, ["file", "read", safePath], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to read file: ${result.stderr.trim()}`);
    try {
      return JSON.parse(result.stdout) as string;
    } catch {
      return result.stdout;
    }
  }

  async writeFile(connectionId: string, externalServerId: string, filePath: string, content: string): Promise<void> {
    const c = this.ctx(connectionId);
    const safePath = validatePath(filePath);

    if (c.mode === "api" && c.accessToken) {
      const encoded = encodeURIComponent(safePath);
      await this.apiFetch(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/write?file=${encoded}`,
        { method: "POST", body: content, timeoutMs: CLI_LONG_TIMEOUT_MS },
      );
      return;
    }

    const result = await this.execCli(connectionId, ["file", "write", safePath, content], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to write file: ${result.stderr.trim()}`);
  }

  async deleteFile(connectionId: string, externalServerId: string, filePath: string): Promise<void> {
    const c = this.ctx(connectionId);
    const safePath = validatePath(filePath);

    if (c.mode === "api" && c.accessToken) {
      await this.apiFetch(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/delete`,
        { method: "POST", body: { root: "/", files: [safePath] } },
      );
      return;
    }

    const result = await this.execCli(connectionId, ["file", "rm", safePath, "--yes"], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to delete file: ${result.stderr.trim()}`);
  }

  async createDirectory(connectionId: string, externalServerId: string, dirPath: string): Promise<void> {
    const c = this.ctx(connectionId);
    const safePath = validatePath(dirPath);

    if (c.mode === "api" && c.accessToken) {
      await this.apiFetch(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/create-folder`,
        { method: "POST", body: { root: "/", name: safePath } },
      );
      return;
    }

    const result = await this.execCli(connectionId, ["file", "mkdir", safePath], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to create directory: ${result.stderr.trim()}`);
  }

  async renameFile(connectionId: string, externalServerId: string, oldPath: string, newPath: string): Promise<void> {
    const c = this.ctx(connectionId);
    const safeOld = validatePath(oldPath);
    const safeNew = validatePath(newPath);

    if (c.mode === "api" && c.accessToken) {
      await this.apiFetch(connectionId,
        `/servers/${validateServerId(externalServerId)}/files/rename`,
        { method: "PUT", body: { root: "/", files: [{ from: safeOld, to: safeNew }] } },
      );
      return;
    }

    const result = await this.execCli(connectionId, ["file", "mv", safeOld, safeNew], { serverId: externalServerId });
    if (result.exitCode !== 0) throw new ProviderError("PROVIDER_CLI_ERROR", `Failed to rename file: ${result.stderr.trim()}`);
  }

  async listBackups(connectionId: string, externalServerId: string): Promise<BackupEntry[]> {
    const c = this.ctx(connectionId);
    if (c.mode === "api" && c.accessToken) {
      const data = await this.apiFetch<{ data?: unknown[] }>(connectionId,
        `/servers/${validateServerId(externalServerId)}/backups`,
        {},
      );
      const items = data.data ?? (Array.isArray(data) ? data : []);
      return items.map((b) => {
        const attrs = (b as Record<string, unknown>).attributes ?? b;
        const entry = attrs as Record<string, unknown>;
        return {
          id: String(entry.uuid ?? entry.id ?? ""),
          name: String(entry.name ?? ""),
          resourceType: "INSTANCE",
          status: entry.is_successful ? "completed" : entry.completed_at ? "failed" : "pending",
          size: typeof entry.bytes === "number" ? entry.bytes : null,
          createdAt: String(entry.created_at ?? new Date().toISOString()),
          completedAt: typeof entry.completed_at === "string" ? entry.completed_at : null,
        };
      });
    }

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
    const c = this.ctx(connectionId);

    if (c.mode === "api" && c.accessToken) {
      const data = await this.apiFetch<{ attributes?: { uuid?: string } }>(connectionId,
        `/servers/${validateServerId(externalServerId)}/backups`,
        { method: "POST", body: { name: safeName }, timeoutMs: CLI_LONG_TIMEOUT_MS },
      );
      const attrs = data.attributes ?? data as Record<string, unknown>;
      return { id: String((attrs as Record<string, unknown>).uuid ?? ""), status: "created" };
    }

    const result = await this.execCli(connectionId, ["backup", "create", "--name", safeName, "--yes"], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
    const data = this.parseJson<Record<string, unknown>>(result, "backup create");
    return { id: String(data.id ?? data.uuid ?? ""), status: String(data.status ?? "created") };
  }

  async restoreBackup(connectionId: string, externalServerId: string, backupId: string): Promise<{ success: boolean; error: string | null }> {
    if (!SAFE_ID.test(backupId)) throw new ProviderError("PROVIDER_INVALID_BACKUP_ID", "Invalid backup identifier");
    const c = this.ctx(connectionId);

    try {
      if (c.mode === "api" && c.accessToken) {
        await this.apiFetch(connectionId,
          `/servers/${validateServerId(externalServerId)}/backups/${backupId}/restore`,
          { method: "POST", timeoutMs: CLI_LONG_TIMEOUT_MS },
        );
        return { success: true, error: null };
      }

      const result = await this.execCli(connectionId, ["backup", "restore", backupId, "--yes"], { serverId: externalServerId, timeoutMs: CLI_LONG_TIMEOUT_MS });
      if (result.exitCode !== 0) return { success: false, error: result.stderr.trim() || "Backup restore failed" };
      return { success: true, error: null };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : "Backup restore failed" };
    }
  }

  async downloadBackupUrl(connectionId: string, externalServerId: string, backupId: string): Promise<string | null> {
    if (!SAFE_ID.test(backupId)) throw new ProviderError("PROVIDER_INVALID_BACKUP_ID", "Invalid backup identifier");
    const c = this.ctx(connectionId);

    try {
      if (c.mode === "api" && c.accessToken) {
        const data = await this.apiFetch<{ attributes?: { url?: string } }>(connectionId,
          `/servers/${validateServerId(externalServerId)}/backups/${backupId}/download`,
          {},
        );
        const attrs = data.attributes ?? data as Record<string, unknown>;
        return typeof (attrs as Record<string, unknown>).url === "string" ? (attrs as Record<string, unknown>).url as string : null;
      }

      const result = await this.execCli(connectionId, ["backup", "download", backupId], { serverId: externalServerId });
      const data = this.parseJson<Record<string, unknown>>(result, "backup download");
      return typeof data.url === "string" ? data.url : null;
    } catch {
      return null;
    }
  }

  // --- Mapping helpers ---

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
      externalId: String(data.identifier ?? data.id ?? data.serverId ?? data.server_id ?? ""),
      name: String(data.name ?? data.hostname ?? ""),
      gameType: String(data.gameType ?? data.game_type ?? data.game ?? "minecraft"),
      edition: this.detectEdition(data),
      software: typeof data.software === "string" ? data.software : typeof data.platform === "string" ? data.platform : null,
      version: typeof data.version === "string" ? data.version : typeof data.gameVersion === "string" ? data.gameVersion : null,
      status: this.mapServerStatus(data.status ?? data.state ?? data.current_state),
      address: typeof data.address === "string" ? data.address : typeof data.ip === "string" ? data.ip : null,
      port: typeof data.port === "number" ? data.port : typeof data.primaryPort === "number" ? data.primaryPort : null,
      location: typeof data.location === "string" ? data.location : typeof data.datacenter === "string" ? data.datacenter : null,
      allocatedMemoryBytes: this.parseMemory(data.memory ?? data.ram ?? data.allocatedMemory ?? (data.limits as Record<string, unknown>)?.memory),
      allocatedStorageBytes: this.parseBytes(data.storage ?? data.disk ?? data.allocatedStorage ?? (data.limits as Record<string, unknown>)?.disk),
      allocatedCpuMillis: typeof data.cpu === "number" ? Math.round(data.cpu * 1000) :
        typeof (data.limits as Record<string, unknown>)?.cpu === "number" ? Math.round(((data.limits as Record<string, unknown>).cpu as number) * 10) : null,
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
