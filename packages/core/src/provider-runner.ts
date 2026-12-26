/**
 * Client for the provider runner: the service that runs a hosting provider's official CLI for Arcten.
 * It listens on a Unix socket shared only with the API and worker containers. Node only, so it has its
 * own entry point and must not be exported from index.ts, which the web app bundles.
 */
import { request } from "node:http";
import { pipeline, type Readable } from "node:stream";
import type { ExternalServerStatus } from "./providers.js";

export const PROVIDER_RUNNER_SOCKET = "/run/arcten-providers/runner.sock";

export type RunnerPowerAction = "start" | "stop" | "restart";

export type RunnerErrorCode =
  | "bad_request"
  | "not_signed_in"
  | "cli_unavailable"
  | "busy"
  | "timeout"
  | "provider_error"
  /** A file is bigger than Arcten moves in one go. */
  | "too_large"
  /** The file or folder isn't on the server. */
  | "not_found"
  /** The runner itself could not be reached. */
  | "runner_unavailable";

export interface RunnerServer {
  id: string;
  name: string;
  game: string | null;
  software: string | null;
  version: string | null;
  edition: "java" | "bedrock" | "unknown";
  status: ExternalServerStatus;
  address: string | null;
  port: number | null;
  region: string | null;
  memoryMb: number | null;
  cpuCores: number | null;
  playersOnline: number | null;
  maxPlayers: number | null;
}

/** One line of a server's console, as the provider keeps it. */
export interface RunnerConsoleLine {
  /** The provider's own number for the line. Later lines have higher numbers. */
  id: number;
  /** When the line was written, as an ISO time, or null when the provider didn't say. */
  at: string | null;
  stream: "stdout" | "stderr";
  text: string;
}

/** What a software update moves a server to: the newest build of its version, or the newest version. */
export const RUNNER_SOFTWARE_TARGETS = ["build", "version"] as const;
export type RunnerSoftwareTarget = (typeof RUNNER_SOFTWARE_TARGETS)[number];

/** A file or folder on a server at a provider. */
export interface RunnerFileEntry {
  name: string;
  isDirectory: boolean;
  /** Size in bytes, or null for a folder or when the provider didn't say. */
  size: number | null;
  /** When it last changed, as an ISO time, or null when the provider didn't say. */
  modifiedAt: string | null;
}

/** The biggest file Arcten uploads to or downloads from a provider in one go. */
export const MAX_PROVIDER_FILE_BYTES = 256 * 1024 * 1024;
/** The longest path on a provider's server that Arcten accepts. */
export const MAX_PROVIDER_PATH = 1024;

/**
 * A path on a provider's server, checked and tidied: it starts at the server's root ("/"), has no "." or
 * ".." parts, no empty parts, no backslashes and no control characters. Returns null when it isn't one.
 * Because it always starts with "/", it can never be read as an option by the provider's CLI.
 */
export function providerPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > MAX_PROVIDER_PATH) return null;
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(raw)) return null;
  const trimmed = raw.length > 1 ? raw.replace(/\/$/, "") : raw;
  if (trimmed === "/") return "/";
  const parts = trimmed.slice(1).split("/");
  return parts.some((part) => part === "" || part === "." || part === "..") ? null : trimmed;
}

/** The longest console command Arcten passes on to a provider. */
export const MAX_CONSOLE_COMMAND = 500;

export interface RunnerLoginPrompt {
  verificationUri: string;
  userCode: string;
  expiresInSeconds: number;
}

export interface RunnerLoginState {
  state: "none" | "pending" | "connected" | "expired" | "error";
  account: string | null;
  error: string | null;
}

export class RunnerError extends Error {
  constructor(public code: RunnerErrorCode, message: string) {
    super(message);
  }
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export class ProviderRunnerClient {
  constructor(private socketPath: string = PROVIDER_RUNNER_SOCKET) {}

  startLogin(connectionId: string) {
    return this.call<RunnerLoginPrompt>("POST", `/shockbyte/${connectionId}/login`, 45_000);
  }
  loginState(connectionId: string) {
    return this.call<RunnerLoginState>("GET", `/shockbyte/${connectionId}/login`, 10_000);
  }
  account(connectionId: string) {
    return this.call<{ account: string | null }>("GET", `/shockbyte/${connectionId}/account`);
  }
  /** `details` also looks up each server's software, version and region, which takes a few seconds more. */
  listServers(connectionId: string, opts: { details?: boolean } = {}) {
    return this.call<{ servers: RunnerServer[] }>("GET", `/shockbyte/${connectionId}/servers${opts.details ? "?details=1" : ""}`)
      .then((r) => r.servers);
  }
  getServer(connectionId: string, serverId: string) {
    return this.call<RunnerServer>("GET", `/shockbyte/${connectionId}/servers/${serverId}`);
  }
  power(connectionId: string, serverId: string, action: RunnerPowerAction) {
    return this.call<{ ok: true }>("POST", `/shockbyte/${connectionId}/servers/${serverId}/${action}`);
  }
  /** Recent console output, oldest first. With `after`, only lines with a higher number. */
  consoleHistory(connectionId: string, serverId: string, after?: number) {
    return this.call<{ lines: RunnerConsoleLine[] }>("GET", `/shockbyte/${connectionId}/servers/${serverId}/console${after === undefined ? "" : `?after=${after}`}`, 45_000)
      .then((r) => r.lines);
  }
  /** Type a command into the server's console. The provider doesn't report what the command printed: read the history for that. */
  consoleSend(connectionId: string, serverId: string, command: string) {
    return this.call<{ ok: true }>("POST", `/shockbyte/${connectionId}/servers/${serverId}/console?command=${encodeURIComponent(command)}`, 45_000);
  }
  /**
   * Move a server to the newest build of its version ("build"), or to the newest version of its software
   * ("version"). The provider restarts the server to apply it, which disconnects players.
   */
  updateSoftware(connectionId: string, serverId: string, to: RunnerSoftwareTarget) {
    return this.call<{ ok: true }>("POST", `/shockbyte/${connectionId}/servers/${serverId}/software?to=${encodeURIComponent(to)}`, 90_000);
  }
  /** The newest build the provider offers for the version a server is set to, or null when it doesn't say. */
  newestOfferedBuild(connectionId: string, serverId: string) {
    return this.call<{ build: number | null }>("GET", `/shockbyte/${connectionId}/servers/${serverId}/software`, 45_000).then((r) => r.build);
  }
  /** What is in a folder on the server: folders first, then files, each by name. */
  listFiles(connectionId: string, serverId: string, dir: string) {
    return this.call<{ entries: RunnerFileEntry[] }>("GET", this.files(connectionId, serverId, "", { path: dir }), 45_000).then((r) => r.entries);
  }
  /** Delete a file, or a folder with everything in it. */
  deleteFile(connectionId: string, serverId: string, path: string) {
    return this.call<{ ok: true }>("DELETE", this.files(connectionId, serverId, "", { path }), 60_000);
  }
  makeDirectory(connectionId: string, serverId: string, path: string) {
    return this.call<{ ok: true }>("POST", this.files(connectionId, serverId, "/mkdir", { path }), 45_000);
  }
  /** Move or rename a file or folder. */
  moveFile(connectionId: string, serverId: string, from: string, to: string) {
    return this.call<{ ok: true }>("POST", this.files(connectionId, serverId, "/move", { path: from, to }), 60_000);
  }
  /**
   * Fetch one file from the server. The answer arrives once the runner has the whole file, so its size
   * is known. `maxBytes` refuses a bigger file. With `head`, only that many bytes from the start of the
   * file are sent, for reading the top of a log. The caller must read the stream or destroy it.
   */
  downloadFile(connectionId: string, serverId: string, path: string, maxBytes = MAX_PROVIDER_FILE_BYTES, head?: number): Promise<{ size: number; stream: Readable }> {
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(new RunnerError("runner_unavailable", "Arcten's provider service isn't running."));
      const req = request({
        socketPath: this.socketPath, method: "GET", path: this.files(connectionId, serverId, "/content", { path, max: String(maxBytes), ...(head === undefined ? {} : { head: String(head) }) }),
      }, (res) => {
        clearTimeout(timer);
        if (res.statusCode === 200) return resolve({ size: Number(res.headers["content-length"] ?? 0), stream: res });
        readError(res).then(reject, unavailable);
      });
      // Only the wait for the first byte is timed: a big file may take a while to send after that.
      const timer = setTimeout(() => { req.destroy(); reject(new RunnerError("timeout", "The provider took too long to respond.")); }, TRANSFER_TIMEOUT_MS);
      req.on("error", () => { clearTimeout(timer); unavailable(); });
      req.end();
    });
  }
  /** Put a file on the server, replacing one with the same name. */
  uploadFile(connectionId: string, serverId: string, path: string, body: Readable | Buffer, size: number): Promise<{ ok: true; bytes: number }> {
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(new RunnerError("runner_unavailable", "Arcten's provider service isn't running."));
      const req = request({
        socketPath: this.socketPath, method: "PUT", path: this.files(connectionId, serverId, "/content", { path }),
        headers: { "content-type": "application/octet-stream", "content-length": size }, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
        res.on("error", unavailable);
        res.on("end", () => {
          try {
            const answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok?: true; bytes?: number; error?: { code?: RunnerErrorCode; message?: string } };
            if (res.statusCode === 200) return resolve({ ok: true, bytes: answer.bytes ?? size });
            reject(new RunnerError(answer.error?.code ?? "provider_error", answer.error?.message ?? "The provider request failed."));
          } catch {
            unavailable();
          }
        });
      });
      req.on("error", (e) => {
        if (e.name === "TimeoutError" || e.name === "AbortError") reject(new RunnerError("timeout", "The provider took too long to respond."));
        else unavailable();
      });
      if (Buffer.isBuffer(body)) req.end(body);
      // If the sender goes away part way through, the request to the runner is dropped with it.
      else pipeline(body, req, (err) => { if (err) req.destroy(); });
    });
  }
  private files(connectionId: string, serverId: string, verb: string, query: Record<string, string>) {
    return `/shockbyte/${connectionId}/servers/${serverId}/files${verb}?${new URLSearchParams(query)}`;
  }
  /** Connections that have a saved login on the runner. */
  listConnections() {
    return this.call<{ connections: string[] }>("GET", "/shockbyte", 10_000).then((r) => r.connections);
  }
  /** Sign out at the provider and delete the saved login. */
  removeConnection(connectionId: string) {
    return this.call<{ ok: true }>("DELETE", `/shockbyte/${connectionId}`, 45_000);
  }

  private call<T>(method: string, path: string, timeoutMs = 100_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const unavailable = () => reject(new RunnerError("runner_unavailable", "Arcten's provider service isn't running."));
      const req = request({ socketPath: this.socketPath, method, path, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) req.destroy();
          else chunks.push(c);
        });
        res.on("error", unavailable);
        res.on("end", () => {
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            return unavailable();
          }
          if (res.statusCode === 200) return resolve(body as T);
          const error = (body as { error?: { code?: RunnerErrorCode; message?: string } }).error;
          reject(new RunnerError(error?.code ?? "provider_error", error?.message ?? "The provider request failed."));
        });
      });
      req.on("error", (e) => {
        if (e.name === "TimeoutError" || e.name === "AbortError") reject(new RunnerError("timeout", "The provider took too long to respond."));
        else unavailable();
      });
      req.end();
    });
  }
}

/** How long an upload or download may take. */
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

/** The error in a runner response that wasn't a 200. */
async function readError(res: Readable): Promise<RunnerError> {
  const chunks: Buffer[] = [];
  for await (const c of res) { if (chunks.length < 64) chunks.push(c as Buffer); }
  const error = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: RunnerErrorCode; message?: string } }).error;
  return new RunnerError(error?.code ?? "provider_error", error?.message ?? "The provider request failed.");
}
