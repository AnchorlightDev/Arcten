/**
 * Client for the provider runner: the service that runs a hosting provider's official CLI for Arcten.
 * It listens on a Unix socket shared only with the API and worker containers. Node only, so it has its
 * own entry point and must not be exported from index.ts, which the web app bundles.
 */
import { request } from "node:http";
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
