/**
 * Per-node SFTP gateway (spec §16).
 *
 * One SSH server on the node, shared by every service. The control plane
 * provisions credentials (`sftp.sync`); the agent authenticates against them and
 * serves SFTP confined to one service's storage root. There is no shell, no
 * command execution and no access outside the service directory.
 *
 * Passwords are verified as SHA-256 — the control plane issues high-entropy
 * system passwords, so there is nothing to brute-force, and the agent needs no
 * Argon2 build. Public keys are matched against the credential's authorized set.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Server, utils, type AuthContext, type Connection } from "ssh2";

const { OPEN_MODE, STATUS_CODE, flagsToString } = utils.sftp;
void OPEN_MODE;

/** A fresh Ed25519 host key in PEM, persisted by the agent so the fingerprint is stable. */
export function generateHostKey(): string {
  return utils.generateKeyPairSync("ed25519").private;
}

export interface SftpCredential {
  username: string;
  /** Hex SHA-256 of the password, or undefined for key-only credentials. */
  passwordSha256?: string | null;
  /** Authorized OpenSSH public keys. */
  publicKeys?: string[];
  serverId: string;
  readOnly: boolean;
  /** Epoch ms after which the credential is rejected, or null for no expiry. */
  expiresUnixMs?: number | null;
}

export interface SftpSession {
  id: string;
  username: string;
  serverId: string;
  remoteIp: string | null;
  startedUnixMs: number;
}

interface Handle {
  dir?: { entries: fs.Dirent[]; pos: number; path: string };
  file?: { fd: number };
  path: string;
}

export class SftpGateway {
  private server?: Server;
  private creds = new Map<string, SftpCredential>();
  private sessions = new Map<string, SftpSession>();
  private clients = new Map<string, { client: Connection; credential: SftpCredential; expiryTimer?: NodeJS.Timeout }>();
  private rootReal = new Map<string, string>();
  private boundPort = 0;

  constructor(
    private opts: {
      hostKeyPem: string;
      /** Absolute storage root for a service's files (e.g. the Minecraft data dir). */
      rootFor: (serverId: string) => string;
      maxSessionsPerCredential?: number;
      log?: (msg: string) => void;
    },
  ) {}

  /** Replaces the credential set. Sessions whose credential disappeared are closed. */
  configure(creds: SftpCredential[]): void {
    const next = new Map(creds.map((c) => [c.username, c]));
    for (const [id, active] of this.clients) {
      const replacement = next.get(active.credential.username);
      if (!replacement || !sameCredential(active.credential, replacement)) {
        this.opts.log?.(`Revoking active SFTP session for ${active.credential.username}`);
        if (active.expiryTimer) clearTimeout(active.expiryTimer);
        active.client.end();
        this.clients.delete(id);
      }
    }
    this.creds = next;
  }

  /** SHA256 fingerprint of the host key, as shown by OpenSSH (`SHA256:...`). */
  fingerprint(): string {
    const parsed = utils.parseKey(this.opts.hostKeyPem);
    if (parsed instanceof Error) throw parsed;
    const key = Array.isArray(parsed) ? parsed[0]! : parsed;
    return "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  }

  activeSessions(): SftpSession[] {
    return [...this.sessions.values()];
  }

  port(): number {
    return this.boundPort;
  }

  /** Starts listening and resolves with the bound port (useful when `port` is 0). */
  listen(port: number, host = "0.0.0.0"): Promise<number> {
    const server = new Server({ hostKeys: [this.opts.hostKeyPem] }, (client, info) => this.onClient(client, info?.ip ?? null));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        const addr = server.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : port;
        resolve(this.boundPort);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  // ── Authentication ─────────────────────────────────────────────────────────

  private credFor(username: string): SftpCredential | null {
    const c = this.creds.get(username);
    if (!c) return null;
    if (c.expiresUnixMs && Date.now() > c.expiresUnixMs) return null;
    return c;
  }

  private authenticate(ctx: AuthContext): void {
    const cred = this.credFor(ctx.username);
    if (!cred) return ctx.reject(["password", "publickey"]);

    if (ctx.method === "password") {
      if (!cred.passwordSha256) return ctx.reject();
      const want = Buffer.from(cred.passwordSha256, "hex");
      const got = createHash("sha256").update(ctx.password).digest();
      return want.length === got.length && timingSafeEqual(want, got) ? ctx.accept() : ctx.reject();
    }

    if (ctx.method === "publickey") {
      for (const authorized of cred.publicKeys ?? []) {
        const parsed = utils.parseKey(authorized);
        if (parsed instanceof Error) continue;
        const key = Array.isArray(parsed) ? parsed[0]! : parsed;
        if (!key.getPublicSSH().equals(ctx.key.data)) continue;
        // No signature yet: the client is probing whether the key is acceptable.
        if (!ctx.signature || !ctx.blob) return ctx.accept();
        if (key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.accept();
        return ctx.reject();
      }
      return ctx.reject();
    }

    return ctx.reject(["password", "publickey"]);
  }

  private onClient(client: Connection, remoteIp: string | null): void {
    let cred: SftpCredential | null = null;
    client.on("authentication", (ctx) => {
      if (this.credFor(ctx.username)) cred = this.credFor(ctx.username);
      this.authenticate(ctx);
    });
    client.on("ready", () => {
      if (!cred) return client.end();
      const limit = this.opts.maxSessionsPerCredential ?? 10;
      const open = [...this.sessions.values()].filter((s) => s.username === cred!.username).length;
      if (open >= limit) return client.end();
      const session: SftpSession = { id: randomUUID(), username: cred.username, serverId: cred.serverId, remoteIp, startedUnixMs: Date.now() };
      this.sessions.set(session.id, session);
      const active: { client: Connection; credential: SftpCredential; expiryTimer?: NodeJS.Timeout } = {
        client, credential: { ...cred, publicKeys: [...(cred.publicKeys ?? [])] },
      };
      this.clients.set(session.id, active);
      const expire = () => {
        const expiry = active.credential.expiresUnixMs;
        if (expiry == null) return;
        const remaining = expiry - Date.now();
        if (remaining <= 0) {
          this.opts.log?.(`Closing expired SFTP session for ${active.credential.username}`);
          client.end();
          return;
        }
        // Node timers overflow above 2^31-1 ms; re-arm long expiries safely.
        active.expiryTimer = setTimeout(expire, Math.min(remaining, 2_147_000_000));
        active.expiryTimer.unref();
      };
      expire();
      client.on("close", () => {
        if (active.expiryTimer) clearTimeout(active.expiryTimer);
        this.sessions.delete(session.id);
        this.clients.delete(session.id);
      });

      client.on("session", (acceptSession) => {
        const sess = acceptSession();
        // No shells or command execution — this is a file gateway only.
        sess.on("exec", (_a, reject) => reject?.());
        sess.on("shell", (_a, reject) => reject?.());
        sess.on("sftp", (acceptSftp) => this.serveSftp(acceptSftp(), cred!));
      });
    });
  }

  // ── Path confinement ─────────────────────────────────────────────────────────

  private root(serverId: string): string {
    let real = this.rootReal.get(serverId);
    if (!real) {
      const r = this.opts.rootFor(serverId);
      real = fs.existsSync(r) ? fs.realpathSync(r) : path.resolve(r);
      this.rootReal.set(serverId, real);
    }
    return real;
  }

  /** Resolves a client path inside the service root, rejecting traversal and symlink escapes. */
  private resolve(cred: SftpCredential, reqPath: string): string {
    const root = this.root(cred.serverId);
    const rel = reqPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const full = path.resolve(root, rel);
    if (full !== root && !full.startsWith(root + path.sep)) throw new SftpError(STATUS_CODE.PERMISSION_DENIED, "Outside the service directory.");
    // If it (or any ancestor) resolves through a symlink out of the root, refuse.
    let probe = full;
    while (probe !== root && probe.length > root.length) {
      if (fs.existsSync(probe)) {
        const real = fs.realpathSync(probe);
        if (real !== root && !real.startsWith(root + path.sep)) throw new SftpError(STATUS_CODE.PERMISSION_DENIED, "Symlink escapes the service directory.");
        break;
      }
      probe = path.dirname(probe);
    }
    return full;
  }

  private rel(cred: SftpCredential, full: string): string {
    const root = this.root(cred.serverId);
    const r = path.relative(root, full).split(path.sep).join("/");
    return "/" + r;
  }

  // ── SFTP protocol ──────────────────────────────────────────────────────────

  private serveSftp(sftp: import("ssh2").SFTPWrapper, cred: SftpCredential): void {
    const handles = new Map<number, Handle>();
    let nextHandle = 0;
    const log = this.opts.log ?? (() => {});
    const writable = !cred.readOnly;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const handle of handles.values()) if (handle.file) {
        try { fs.closeSync(handle.file.fd); } catch { /* handle may already be closed */ }
      }
      handles.clear();
    };
    sftp.on("close", cleanup);
    sftp.on("error", cleanup);

    const alloc = (h: Handle) => {
      const id = nextHandle++;
      handles.set(id, h);
      const buf = Buffer.alloc(4);
      buf.writeUInt32BE(id, 0);
      return buf;
    };
    const get = (handle: Buffer) => handles.get(handle.readUInt32BE(0));
    const guard = (reqid: number, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        const e = err as SftpError;
        sftp.status(reqid, typeof e.code === "number" ? e.code : STATUS_CODE.FAILURE);
        if (!(err instanceof SftpError)) log(`sftp: ${(err as Error).message}`);
      }
    };
    const denyIfReadOnly = (reqid: number): boolean => {
      if (!writable) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
        return true;
      }
      return false;
    };

    sftp.on("REALPATH", (reqid, reqPath) =>
      guard(reqid, () => {
        const full = this.resolve(cred, reqPath === "" ? "." : reqPath);
        const name = this.rel(cred, full);
        sftp.name(reqid, [{ filename: name, longname: name, attrs: toAttrs(rawStat(full)) }]);
      }),
    );

    sftp.on("STAT", (reqid, p) => guard(reqid, () => sftp.attrs(reqid, toAttrs(rawStat(this.resolve(cred, p), true)))));
    sftp.on("LSTAT", (reqid, p) => guard(reqid, () => sftp.attrs(reqid, toAttrs(rawStat(this.resolve(cred, p))))));
    sftp.on("FSTAT", (reqid, handle) =>
      guard(reqid, () => {
        const h = get(handle);
        if (!h) throw new SftpError(STATUS_CODE.FAILURE, "Bad handle.");
        sftp.attrs(reqid, toAttrs(rawStat(h.path, true)));
      }),
    );

    sftp.on("OPENDIR", (reqid, p) =>
      guard(reqid, () => {
        const full = this.resolve(cred, p);
        if (!fs.statSync(full).isDirectory()) throw new SftpError(STATUS_CODE.FAILURE, "Not a directory.");
        const entries = fs.readdirSync(full, { withFileTypes: true }).filter((e) => !(full === this.root(cred.serverId) && e.name === ".arcten"));
        sftp.handle(reqid, alloc({ dir: { entries, pos: 0, path: full }, path: full }));
      }),
    );

    sftp.on("READDIR", (reqid, handle) =>
      guard(reqid, () => {
        const h = get(handle);
        if (!h?.dir) throw new SftpError(STATUS_CODE.FAILURE, "Bad handle.");
        if (h.dir.pos >= h.dir.entries.length) return sftp.status(reqid, STATUS_CODE.EOF);
        const batch = h.dir.entries.slice(h.dir.pos, h.dir.pos + 64);
        h.dir.pos += batch.length;
        sftp.name(
          reqid,
          batch.map((e) => {
            const st = rawStat(path.join(h.dir!.path, e.name));
            return { filename: e.name, longname: longname(e.name, st), attrs: toAttrs(st) };
          }),
        );
      }),
    );

    sftp.on("OPEN", (reqid, filename, flags, _attrs) =>
      guard(reqid, () => {
        const mode = flagsToString(flags) ?? "r";
        if (mode !== "r" && denyIfReadOnly(reqid)) return;
        const full = this.resolve(cred, filename);
        const fd = fs.openSync(full, mode);
        sftp.handle(reqid, alloc({ file: { fd }, path: full }));
      }),
    );

    sftp.on("READ", (reqid, handle, offset, length) =>
      guard(reqid, () => {
        const h = get(handle);
        if (!h?.file) throw new SftpError(STATUS_CODE.FAILURE, "Bad handle.");
        const buf = Buffer.alloc(length);
        const read = fs.readSync(h.file.fd, buf, 0, length, offset);
        if (read === 0) return sftp.status(reqid, STATUS_CODE.EOF);
        sftp.data(reqid, buf.subarray(0, read));
      }),
    );

    sftp.on("WRITE", (reqid, handle, offset, data) =>
      guard(reqid, () => {
        if (denyIfReadOnly(reqid)) return;
        const h = get(handle);
        if (!h?.file) throw new SftpError(STATUS_CODE.FAILURE, "Bad handle.");
        fs.writeSync(h.file.fd, data, 0, data.length, offset);
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );

    sftp.on("CLOSE", (reqid, handle) =>
      guard(reqid, () => {
        const h = get(handle);
        if (h?.file) fs.closeSync(h.file.fd);
        handles.delete(handle.readUInt32BE(0));
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );

    sftp.on("MKDIR", (reqid, p) =>
      guard(reqid, () => {
        if (denyIfReadOnly(reqid)) return;
        fs.mkdirSync(this.resolve(cred, p), { recursive: false });
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );
    sftp.on("RMDIR", (reqid, p) =>
      guard(reqid, () => {
        if (denyIfReadOnly(reqid)) return;
        fs.rmdirSync(this.resolve(cred, p));
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );
    sftp.on("REMOVE", (reqid, p) =>
      guard(reqid, () => {
        if (denyIfReadOnly(reqid)) return;
        fs.unlinkSync(this.resolve(cred, p));
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );
    sftp.on("RENAME", (reqid, from, to) =>
      guard(reqid, () => {
        if (denyIfReadOnly(reqid)) return;
        fs.renameSync(this.resolve(cred, from), this.resolve(cred, to));
        sftp.status(reqid, STATUS_CODE.OK);
      }),
    );
    // Permission/time changes are accepted but ignored; the gateway owns file modes.
    sftp.on("SETSTAT", (reqid) => sftp.status(reqid, writable ? STATUS_CODE.OK : STATUS_CODE.PERMISSION_DENIED));
    sftp.on("FSETSTAT", (reqid) => sftp.status(reqid, writable ? STATUS_CODE.OK : STATUS_CODE.PERMISSION_DENIED));
    // No symlinks in or out.
    sftp.on("SYMLINK", (reqid) => sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED));
    sftp.on("READLINK", (reqid) => sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED));
  }
}

function sameCredential(a: SftpCredential, b: SftpCredential): boolean {
  return a.username === b.username && a.serverId === b.serverId && a.readOnly === b.readOnly &&
    (a.passwordSha256 ?? null) === (b.passwordSha256 ?? null) &&
    (a.expiresUnixMs ?? null) === (b.expiresUnixMs ?? null) &&
    [...(a.publicKeys ?? [])].sort().join("\n") === [...(b.publicKeys ?? [])].sort().join("\n");
}

class SftpError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

function rawStat(full: string, follow = false): fs.Stats {
  try {
    return follow ? fs.statSync(full) : fs.lstatSync(full);
  } catch {
    throw new SftpError(STATUS_CODE.NO_SUCH_FILE, "No such file.");
  }
}

/** fs.Stats → ssh2 Attributes (numeric mode, seconds for times). */
function toAttrs(s: fs.Stats): import("ssh2").Attributes {
  return { mode: s.mode, uid: s.uid, gid: s.gid, size: s.size, atime: Math.floor(s.atimeMs / 1000), mtime: Math.floor(s.mtimeMs / 1000) };
}

function longname(name: string, s: fs.Stats): string {
  const type = s.isDirectory() ? "d" : "-";
  const size = String(s.size).padStart(10);
  return `${type}rw-r--r-- 1 arcten arcten ${size} ${name}`;
}
