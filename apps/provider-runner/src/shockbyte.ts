/**
 * Runs the official Shockbyte CLI. Every command line is written out in this file: callers choose an
 * action and pass IDs that must be UUIDs, never a command, flag or path. No shell is involved.
 *
 * Each connection has its own home folder, which is where the CLI saves that connection's login.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_CONSOLE_COMMAND, MAX_PROVIDER_FILE_BYTES, providerPath, type RunnerConsoleLine, type RunnerFileEntry, type RunnerLoginPrompt, type RunnerLoginState, type RunnerPowerAction, type RunnerServer } from "@arcten/core/provider-runner";
import { consoleText, RunnerFailure, safeText } from "./errors.js";
import { normalizeServer } from "./normalize.js";
import { isPublicIp, pingJava } from "./ping.js";

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const MAX_COMMANDS = 4;
const MAX_WAITING = 50;
const MAX_LOGINS = 5;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
/** The most console lines handed back at once. Older ones are dropped. */
const MAX_CONSOLE_LINES = 500;
const LOGIN_SECONDS = 10 * 60;
/** The most files and folders listed from one folder. */
const MAX_FILE_ENTRIES = 5000;
/** How long one upload or download may take. */
const TRANSFER_TIMEOUT_MS = 14 * 60_000;
const PENDING = ".pending";

const POWER_ARGS: Record<RunnerPowerAction, string[]> = {
  start: ["server", "start"],
  stop: ["server", "stop", "--yes"],
  restart: ["server", "restart", "--yes"],
};

interface Login {
  child: ChildProcess;
  cancelled: boolean;
  state: RunnerLoginState;
}

export interface ShockbyteOptions {
  loginsDir: string;
  /** Path of the CLI's entry script, or null while it is still being installed. */
  cliEntry: () => string | null;
  /** Where files wait on their way to or from a server. Emptied on start. Defaults to "transfers" beside the logins folder. */
  transfersDir?: string;
  promptTimeoutMs?: number;
  /** Replaced in tests. */
  ping?: typeof pingJava;
}

/** A build name that can't exist, used to have the CLI list the ones that do. */
const NO_SUCH_BUILD = "arcten-no-such-build";

export class Shockbyte {
  private logins = new Map<string, Login>();
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(private opts: ShockbyteOptions) {}

  /** Create the logins folder and drop sign-ins that a restart interrupted. */
  async init(): Promise<void> {
    await mkdir(this.opts.loginsDir, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.opts.loginsDir)) {
      if (name.endsWith(PENDING)) await rm(path.join(this.opts.loginsDir, name), { recursive: true, force: true });
    }
    // Anything left here belongs to a transfer that a restart cut short.
    await rm(this.transfersDir, { recursive: true, force: true });
    await mkdir(this.transfersDir, { recursive: true, mode: 0o700 });
  }

  private get transfersDir(): string {
    return this.opts.transfersDir ?? path.join(path.dirname(this.opts.loginsDir), "transfers");
  }

  async connections(): Promise<string[]> {
    return (await readdir(this.opts.loginsDir)).filter((name) => UUID.test(name));
  }

  async account(connectionId: string): Promise<{ account: string | null }> {
    const out = (await this.run(connectionId, ["whoami"], 30_000)) as { user?: unknown };
    return { account: typeof out.user === "string" ? safeText(out.user, 120) : null };
  }

  async servers(connectionId: string, details: boolean): Promise<RunnerServer[]> {
    const out = (await this.run(connectionId, ["server", "list"], 45_000)) as { items?: unknown };
    if (!Array.isArray(out.items)) throw new RunnerFailure("provider_error", "Shockbyte returned a server list Arcten can't read.");
    const servers = out.items.map(normalizeServer).filter((s) => UUID.test(s.id));
    if (!details) return Promise.all(servers.map((s) => this.withPlayers(s)));
    // One server's details failing shouldn't hide the rest: fall back to what the list says.
    return Promise.all(servers.map((s) => this.server(connectionId, s.id).catch(() => this.withPlayers(s))));
  }

  async server(connectionId: string, serverId: string): Promise<RunnerServer> {
    return this.withPlayers(normalizeServer(await this.run(connectionId, ["server", "show", "--server", serverId], 30_000)));
  }

  /** Use the server's own player count when it answers, and Shockbyte's when it doesn't. */
  private async withPlayers(s: RunnerServer): Promise<RunnerServer> {
    if (s.status !== "online" || s.edition === "bedrock" || !s.address || !s.port || !isPublicIp(s.address)) return s;
    const players = await (this.opts.ping ?? pingJava)(s.address, s.port);
    return players ? { ...s, playersOnline: players.online, maxPlayers: players.max } : s;
  }

  async power(connectionId: string, serverId: string, action: RunnerPowerAction): Promise<void> {
    await this.run(connectionId, [...POWER_ARGS[action], "--server", serverId], 60_000);
  }

  /**
   * Recent console output, oldest first. The CLI always returns everything Shockbyte keeps, so `after`
   * is applied here: only lines with a higher number are passed on, and never more than MAX_CONSOLE_LINES.
   */
  async consoleHistory(connectionId: string, serverId: string, after: number | null): Promise<RunnerConsoleLine[]> {
    const out = (await this.run(connectionId, ["console", "history", "--server", serverId], 30_000)) as { items?: unknown };
    if (!Array.isArray(out.items)) throw new RunnerFailure("provider_error", "Shockbyte returned console output Arcten can't read.");
    const lines: RunnerConsoleLine[] = [];
    for (const item of out.items as { id?: unknown; output?: unknown; outputType?: unknown; timestamp?: unknown }[]) {
      if (!item || typeof item.id !== "number" || !Number.isSafeInteger(item.id) || typeof item.output !== "string") continue;
      if (after !== null && item.id <= after) continue;
      const time = typeof item.timestamp === "string" || typeof item.timestamp === "number" ? new Date(item.timestamp) : null;
      lines.push({
        id: item.id,
        at: time && !Number.isNaN(time.getTime()) ? time.toISOString() : null,
        stream: typeof item.outputType === "string" && /err/i.test(item.outputType) ? "stderr" : "stdout",
        text: consoleText(item.output),
      });
    }
    return lines.sort((a, b) => a.id - b.id).slice(-MAX_CONSOLE_LINES);
  }

  /**
   * Type a command into the server's console. The command is handed to the CLI as one argument, so
   * spaces in it can't start a new argument. One that begins with a dash is refused, because the CLI
   * would read it as one of its own options and not as a console command.
   */
  async consoleSend(connectionId: string, serverId: string, raw: string): Promise<void> {
    const command = raw.trim();
    if (!command || command.length > MAX_CONSOLE_COMMAND) throw new RunnerFailure("bad_request", `A console command must be 1 to ${MAX_CONSOLE_COMMAND} characters.`);
    if (/[\u0000-\u001f\u007f-\u009f]/.test(command)) throw new RunnerFailure("bad_request", "A console command can't contain line breaks or control characters.");
    if (command.startsWith("-")) throw new RunnerFailure("bad_request", "A console command can't start with a dash.");
    await this.run(connectionId, ["console", "send", command, "--server", serverId], 30_000);
  }

  loginState(connectionId: string): RunnerLoginState {
    return this.logins.get(connectionId)?.state ?? { state: "none", account: null, error: null };
  }

  /**
   * Start a sign-in and return the link and code to show. The person approves it on Shockbyte's own site
   * while the CLI waits. It runs in a temporary folder, so giving up leaves an existing login untouched.
   */
  async startLogin(connectionId: string): Promise<RunnerLoginPrompt> {
    const entry = this.entry();
    await this.cancelLogin(connectionId);
    const active = [...this.logins.values()].filter((l) => l.state.state === "pending").length;
    if (active >= MAX_LOGINS) throw new RunnerFailure("busy", "Too many sign-ins are in progress. Try again in a few minutes.");

    const home = this.home(connectionId) + PENDING;
    await rm(home, { recursive: true, force: true });
    await mkdir(home, { mode: 0o700 });
    const child = this.spawn(entry, home, ["login", "--device"]);
    const login: Login = { child, cancelled: false, state: { state: "pending", account: null, error: null } };
    this.logins.set(connectionId, login);

    const expiry = setTimeout(() => child.kill("SIGKILL"), LOGIN_SECONDS * 1000 + 30_000);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d: Buffer) => { if (stdout.length < 100_000) stdout += d; });

    return new Promise<RunnerLoginPrompt>((resolve, reject) => {
      const noPrompt = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new RunnerFailure("timeout", "Shockbyte took too long to start the sign-in."));
      }, this.opts.promptTimeoutMs ?? 30_000);
      child.stderr!.on("data", (d: Buffer) => {
        if (stderr.length > 100_000) return;
        stderr += d;
        const prompt = parsePrompt(stderr);
        if (!prompt) return;
        clearTimeout(noPrompt);
        resolve(prompt);
      });
      child.once("error", () => {
        clearTimeout(noPrompt);
        clearTimeout(expiry);
        login.state = { state: "error", account: null, error: "Could not run the Shockbyte CLI." };
        reject(new RunnerFailure("cli_unavailable", "Could not run the Shockbyte CLI."));
      });
      child.once("close", (exit) => {
        clearTimeout(noPrompt);
        clearTimeout(expiry);
        this.finishLogin(connectionId, login, home, exit, stdout).then(
          (state) => { login.state = state; },
          () => { login.state = { state: "error", account: null, error: "Could not save the Shockbyte login." }; },
        ).then(() => reject(new RunnerFailure("provider_error", login.state.error ?? "The sign-in did not start."))); // no effect once resolved
      });
    });
  }

  /** Sign out at Shockbyte and delete this connection's saved login. */
  async remove(connectionId: string): Promise<void> {
    await this.cancelLogin(connectionId);
    this.logins.delete(connectionId);
    await this.signOut(this.home(connectionId));
    await rm(this.home(connectionId) + PENDING, { recursive: true, force: true });
  }

  shutdown(): void {
    for (const login of this.logins.values()) login.child.kill("SIGKILL");
  }

  private async finishLogin(connectionId: string, login: Login, home: string, exit: number | null, stdout: string): Promise<RunnerLoginState> {
    const out = parseJson(stdout) as { ok?: unknown; user?: unknown; error?: { message?: unknown } } | null;
    if (exit !== 0 || out?.ok !== true) {
      await rm(home, { recursive: true, force: true });
      const message = typeof out?.error?.message === "string" ? safeText(out.error.message) : "";
      if (exit === null || /expired/i.test(message)) {
        return { state: "expired", account: null, error: "The sign-in code expired. Please start again." };
      }
      return { state: "error", account: null, error: message || "The Shockbyte sign-in failed." };
    }
    if (login.cancelled) {
      await this.signOut(home);
      return { state: "expired", account: null, error: "This sign-in was cancelled." };
    }
    await this.signOut(this.home(connectionId)); // the login this one replaces
    await rename(home, this.home(connectionId));
    return { state: "connected", account: typeof out.user === "string" ? safeText(out.user, 120) : null, error: null };
  }

  private async cancelLogin(connectionId: string): Promise<void> {
    const login = this.logins.get(connectionId);
    if (login?.state.state !== "pending") return;
    login.cancelled = true;
    login.child.kill("SIGKILL");
    // finishLogin still has to clean up the folder.
    while ((login.state as RunnerLoginState).state === "pending") await new Promise((r) => setTimeout(r, 20));
  }

  /** Best effort at Shockbyte's end; the local login is always deleted. */
  private async signOut(home: string): Promise<void> {
    if (!(await stat(home).catch(() => null))) return;
    await this.exec(home, ["logout", "--force"], 20_000).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }

  private home(connectionId: string): string {
    if (!UUID.test(connectionId)) throw new RunnerFailure("bad_request", "Invalid connection ID.");
    return path.join(this.opts.loginsDir, connectionId.toLowerCase());
  }

  private entry(): string {
    const entry = this.opts.cliEntry();
    if (!entry) throw new RunnerFailure("cli_unavailable", "The Shockbyte CLI is still being set up on this server. Try again in a minute.");
    return entry;
  }

  // --- Software ---

  /**
   * Move a server to the newest build of its version, or to the newest version of its software.
   * Shockbyte restarts the server to apply it. Both command lines are fixed: nothing in them comes
   * from the request but which of the two to run.
   */
  async updateSoftware(connectionId: string, serverId: string, to: string | null): Promise<void> {
    if (to !== "build" && to !== "version") throw new RunnerFailure("bad_request", "Unknown update.");
    // "--version latest" also takes the newest build of that version.
    await this.run(connectionId, ["server", "config", "set", to === "build" ? "--build" : "--version", "latest", "--yes", "--server", serverId], 75_000);
  }

  /**
   * The newest build Shockbyte offers for the version a server is set to, or null when it doesn't say.
   * The CLI has no command to list builds, but it names them when asked for one that doesn't exist, and
   * stops there. "--yes" is left out as well, so nothing could be saved even if it didn't stop.
   */
  async newestOfferedBuild(connectionId: string, serverId: string): Promise<number | null> {
    try {
      await this.run(connectionId, ["server", "config", "set", "--build", NO_SUCH_BUILD, "--server", serverId], 30_000);
    } catch (err) {
      const list = err instanceof RunnerFailure && new RegExp(`^Unknown build "${NO_SUCH_BUILD}"\\. Choose from: (.*)$`).exec(err.message)?.[1];
      if (!list) throw err;
      // Only the first 30 are named and a long message is cut short, so the newest is only certain when they come newest first.
      const builds = list.split(", ").slice(0, 10).map((b) => Number(/^\d{1,6}(?=\.?$)/.exec(b)?.[0] ?? NaN));
      return builds.every((b, i) => Number.isInteger(b) && (i === 0 || b < builds[i - 1]!)) ? builds[0]! : null;
    }
    throw new RunnerFailure("provider_error", "Shockbyte didn't say which builds it offers.");
  }

  // --- Files ---
  // Paths are checked by filePath() before they reach the CLI. They always start with "/", so the CLI
  // can't read one as an option.

  /** What is in a folder: folders first, then files, each by name. */
  async listFiles(connectionId: string, serverId: string, rawDir: string | null): Promise<RunnerFileEntry[]> {
    const dir = filePath(rawDir, { root: true });
    const out = (await this.run(connectionId, ["file", "ls", dir, "--server", serverId], 30_000)) as { items?: unknown };
    if (!Array.isArray(out.items)) throw new RunnerFailure("provider_error", "Shockbyte returned a file list Arcten can't read.");
    const entries: RunnerFileEntry[] = [];
    for (const item of out.items as Record<string, unknown>[]) {
      // A name Arcten couldn't use as a path later is left out, not shown as something that then fails.
      if (!item || typeof item.name !== "string" || providerPath(`/${item.name}`) === null || item.name.includes("/")) continue;
      const isDirectory = item.type === "directory" || item.type === "tree";
      entries.push({
        name: item.name,
        isDirectory,
        size: !isDirectory && typeof item.size === "number" && item.size >= 0 ? item.size : null,
        modifiedAt: fileTime(item.modified ?? item.modifiedAt ?? item.mtime ?? item.updatedAt),
      });
    }
    return entries
      .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, "en"))
      .slice(0, MAX_FILE_ENTRIES);
  }

  /** Delete a file, or a folder with everything in it. */
  async deleteFile(connectionId: string, serverId: string, rawPath: string | null): Promise<void> {
    await this.run(connectionId, ["file", "rm", filePath(rawPath), "--yes", "--server", serverId], 45_000);
  }

  async makeDirectory(connectionId: string, serverId: string, rawPath: string | null): Promise<void> {
    await this.run(connectionId, ["file", "mkdir", filePath(rawPath), "--server", serverId], 30_000);
  }

  async moveFile(connectionId: string, serverId: string, rawFrom: string | null, rawTo: string | null): Promise<void> {
    await this.run(connectionId, ["file", "mv", filePath(rawFrom), filePath(rawTo), "--server", serverId], 45_000);
  }

  /**
   * Fetch one file from the server into the transfers folder. The caller sends it on and then calls
   * done(), which deletes the copy. A file bigger than maxBytes is refused, and its download is stopped
   * as soon as it has grown past that. `head` sends on only that many bytes from the start.
   */
  async downloadFile(connectionId: string, serverId: string, rawPath: string | null, maxBytes: number, head = Infinity): Promise<{ file: string; size: number; done: () => Promise<void> }> {
    const remote = filePath(rawPath);
    const limit = Math.min(Math.max(0, maxBytes), MAX_PROVIDER_FILE_BYTES);
    const dir = await mkdtemp(path.join(this.transfersDir, "down-"));
    const done = () => rm(dir, { recursive: true, force: true });
    const file = path.join(dir, "file");
    try {
      // "file read --output" saves one file as it is. "file download" would zip a folder.
      await this.run(connectionId, ["file", "read", remote, "--output", file, "--yes", "--server", serverId], TRANSFER_TIMEOUT_MS, { file, maxBytes: limit });
      const size = (await stat(file)).size;
      if (size > limit) throw tooLarge(limit);
      // With `head`, only the start of the file is sent on: enough to read the top of a log.
      return { file, size: Math.min(size, head), done };
    } catch (err) {
      await done();
      throw err;
    }
  }

  /**
   * Put a file on the server, replacing one with the same name. The bytes are saved in the transfers
   * folder first, because the CLI uploads from a file. `declared` is the size the sender announced.
   */
  async uploadFile(connectionId: string, serverId: string, rawPath: string | null, body: Readable, declared: number | null): Promise<number> {
    const remote = filePath(rawPath);
    const name = path.posix.basename(remote);
    // The name is handed to the CLI as "--as=<name>". One starting with a dash is refused to be safe.
    if (name.startsWith("-")) throw new RunnerFailure("bad_request", "A file name can't start with a dash.");
    if (declared !== null && declared > MAX_PROVIDER_FILE_BYTES) throw tooLarge(MAX_PROVIDER_FILE_BYTES);
    this.requireLogin(connectionId);
    const dir = await mkdtemp(path.join(this.transfersDir, "up-"));
    const file = path.join(dir, "file");
    try {
      let bytes = 0;
      await pipeline(body, async function* (source) {
        for await (const chunk of source as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > MAX_PROVIDER_FILE_BYTES) throw tooLarge(MAX_PROVIDER_FILE_BYTES);
          yield chunk;
        }
      }, createWriteStream(file, { mode: 0o600 })).catch((err: unknown) => {
        throw err instanceof RunnerFailure ? err : new RunnerFailure("bad_request", "The upload was cut short.");
      });
      await this.run(connectionId, ["file", "upload", file, path.posix.dirname(remote), `--as=${name}`, "--yes", "--server", serverId], TRANSFER_TIMEOUT_MS);
      return bytes;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private requireLogin(connectionId: string): string {
    const home = this.home(connectionId);
    if (!existsSync(home)) throw new RunnerFailure("not_signed_in", "Sign in to Shockbyte to use this connection.");
    return home;
  }

  private async run(connectionId: string, args: string[], timeoutMs: number, watch?: SizeWatch): Promise<unknown> {
    return this.exec(this.requireLogin(connectionId), args, timeoutMs, watch);
  }

  private async exec(home: string, args: string[], timeoutMs: number, watch?: SizeWatch): Promise<unknown> {
    const entry = this.entry();
    await this.acquire();
    try {
      const { exit, stdout } = await this.collect(this.spawn(entry, home, args), timeoutMs, watch);
      const out = parseJson(stdout);
      if (exit === 0 && out) return out;
      const raw = (out as { error?: { message?: unknown } } | null)?.error?.message;
      const message = typeof raw === "string" ? safeText(raw) : "";
      if (exit === 2 && /log(ged)? in|login|session/i.test(message)) {
        throw new RunnerFailure("not_signed_in", "The Shockbyte sign-in has expired. Sign in again.");
      }
      if (/\bpath_not_found\b/.test(message)) {
        throw new RunnerFailure("not_found", "That file or folder isn't on the server. It may have been moved or deleted.");
      }
      throw new RunnerFailure("provider_error", message || "The Shockbyte CLI failed without saying why.");
    } finally {
      this.release();
    }
  }

  private spawn(entry: string, home: string, args: string[]): ChildProcess {
    return spawn(process.execPath, [entry, ...args, "--env", "shockbyte", "--json"], {
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
      // Only what the CLI needs: nothing from the runner's own environment.
      env: { HOME: home, PATH: process.env.PATH, NODE_NO_WARNINGS: "1", NO_COLOR: "1" },
    });
  }

  private collect(child: ChildProcess, timeoutMs: number, watch?: SizeWatch): Promise<{ exit: number | null; stdout: string }> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: RunnerFailure | null = null;
      const stop = (f: RunnerFailure) => { failure ??= f; child.kill("SIGKILL"); };
      const timer = setTimeout(() => stop(new RunnerFailure("timeout", "Shockbyte took too long to respond.")), timeoutMs);
      // A download is stopped as soon as it is too big, not after it has filled the disk.
      const watcher = watch && setInterval(() => {
        stat(watch.file).then((s) => { if (s.size > watch.maxBytes) stop(tooLarge(watch.maxBytes)); }, () => undefined);
      }, 250);
      child.once("close", () => clearInterval(watcher));
      child.once("error", () => clearInterval(watcher));
      child.stdout!.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_OUTPUT_BYTES) stop(new RunnerFailure("provider_error", "Shockbyte returned too much data."));
        else chunks.push(c);
      });
      child.stderr!.resume();
      child.once("error", () => { clearTimeout(timer); reject(new RunnerFailure("cli_unavailable", "Could not run the Shockbyte CLI.")); });
      child.once("close", (exit) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else resolve({ exit, stdout: Buffer.concat(chunks).toString("utf8") });
      });
    });
  }

  private async acquire(): Promise<void> {
    if (this.running < MAX_COMMANDS) { this.running++; return; }
    if (this.waiting.length >= MAX_WAITING) throw new RunnerFailure("busy", "Too many Shockbyte requests are running. Try again shortly.");
    await new Promise<void>((resolve) => this.waiting.push(resolve)); // release() hands its slot over
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }
}

/** A file the CLI is writing, and how big it may get. */
interface SizeWatch { file: string; maxBytes: number }

const tooLarge = (maxBytes: number) =>
  new RunnerFailure("too_large", `That file is bigger than ${Math.floor(maxBytes / (1024 * 1024)) || 1} MB, the most Arcten moves in one go.`);

/** A path on the game server, checked. The server's root itself is only allowed where it makes sense. */
function filePath(raw: string | null, opts: { root?: boolean } = {}): string {
  const checked = providerPath(raw);
  if (checked === null) throw new RunnerFailure("bad_request", "That isn't a valid path on the server.");
  if (checked === "/" && !opts.root) throw new RunnerFailure("bad_request", "Name a file or folder, not the server's root.");
  return checked;
}

/** A time from the provider as an ISO time. It may be seconds, milliseconds or text. */
function fileTime(raw: unknown): string | null {
  const at = typeof raw === "number" ? new Date(raw < 1e11 ? raw * 1000 : raw) : typeof raw === "string" ? new Date(raw) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

function parseJson(stdout: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The link must be Shockbyte's own sign-in site, since Arcten shows it as something to trust. */
export function parsePrompt(stderr: string): RunnerLoginPrompt | null {
  const uri = /^\s*(https:\/\/auth\.shockbyte\.com\/\S+)\s*$/m.exec(stderr)?.[1];
  const code = /enter the code:\s+([A-Z0-9]{3,12}(?:-[A-Z0-9]{3,12})*)\s*\n/i.exec(stderr)?.[1];
  return uri && code ? { verificationUri: uri, userCode: code, expiresInSeconds: LOGIN_SECONDS } : null;
}
