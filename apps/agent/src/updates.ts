/**
 * Self-update for the agent.
 *
 * Layout under the state directory:
 *   releases/<version>/arcten-agent.mjs, agent.proto   verified files
 *   releases/current -> <version>                        what the launcher runs
 *   releases/previous                                    path to roll back to ("builtin" = the installed copy)
 *   releases/pending.json                                an update waiting to prove itself
 *   releases/pending.attempts                            launcher's start counter for the pending version
 *   releases/rolled-back.json                            last automatic rollback (reported to the control plane)
 *   release-keys.json                                    pinned release signing keys (SPKI PEM)
 *
 * Flow: the running agent verifies and stages a release, flips `current`, and exits. The launcher
 * starts the new version, which must reconnect to the control plane within the confirm window.
 * If it doesn't, it rolls itself back. If it can't even start, the launcher rolls back after 3 tries.
 * Workloads (containers) are never touched by any of this.
 */
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { compareVersions, verifyPackage, type ReleasePackage } from "./release-format.js";

export const RESTART_EXIT_CODE = 75;
export const CONFIRM_WITHIN_SECONDS = 120;

function syncFile(file: string) {
  const fd = openSync(file, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDirectory(directory: string) {
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeAtomic(file: string, contents: string, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, contents, { mode, flag: "wx" });
    syncFile(tmp);
    renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

interface Pending { version: string; from: string; stagedAt: string; confirmWithinSeconds: number }
export interface RollbackRecord { from: string; to: string; reason: string; at: string }

export class Updater {
  readonly dir: string;
  constructor(private stateDir: string, private currentVersion: string, private env: NodeJS.ProcessEnv = process.env) {
    this.dir = path.join(stateDir, "releases");
  }

  /** Whether this agent is supervised by the launcher (required to restart into a new version). */
  get supported(): boolean {
    return this.env.ARCTEN_AGENT_LAUNCHER === "1";
  }

  trustedKeys(): string[] {
    try {
      const v = JSON.parse(readFileSync(path.join(this.stateDir, "release-keys.json"), "utf8"));
      return Array.isArray(v) ? v.filter((k) => typeof k === "string") : [];
    } catch {
      return [];
    }
  }

  private saveKeys(keys: string[]) {
    writeAtomic(path.join(this.stateDir, "release-keys.json"), JSON.stringify([...new Set(keys)], null, 2));
  }

  /** Trust-on-first-use: keys from enrollment or the first welcome are pinned; later ones need a signed release to add. */
  pinIfNone(keys: string[]): boolean {
    if (this.trustedKeys().length || !keys.length) return false;
    this.saveKeys(keys);
    return true;
  }

  /** Verifies and stages a release, then points `current` at it. The caller restarts the process. */
  stage(pkg: ReleasePackage): { version: string; from: string } {
    if (!this.supported) throw new Error("This agent isn't running under the Arcten launcher, so it can't restart itself. Re-run the installer on this node to enable automatic updates.");
    const { manifest, files } = verifyPackage(pkg, this.trustedKeys());
    if (compareVersions(manifest.version, this.currentVersion) <= 0) {
      throw new Error(`Refusing to install ${manifest.version}: this node already runs ${this.currentVersion}.`);
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = path.join(this.dir, manifest.version);
    const tmp = `${target}.staging`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { mode: 0o700 });
    for (const [name, buf] of Object.entries(files)) {
      const file = path.join(tmp, name);
      writeFileSync(file, buf, { mode: name.endsWith(".mjs") ? 0o700 : 0o600, flag: "wx" });
      syncFile(file);
    }
    syncDirectory(tmp);
    rmSync(target, { recursive: true, force: true });
    syncDirectory(this.dir);
    renameSync(tmp, target);
    syncDirectory(this.dir);

    // Remember where we came from, then flip `current` atomically.
    const prev = this.currentTarget();
    writeAtomic(path.join(this.dir, "previous"), prev ?? "builtin");
    const pending: Pending = { version: manifest.version, from: this.currentVersion, stagedAt: new Date().toISOString(), confirmWithinSeconds: CONFIRM_WITHIN_SECONDS };
    writeAtomic(path.join(this.dir, "pending.json"), JSON.stringify(pending));
    writeAtomic(path.join(this.dir, "pending.attempts"), "0");
    if (manifest.addTrustedKeys?.length) this.saveKeys([...this.trustedKeys(), ...manifest.addTrustedKeys]);
    this.point(target);
    this.prune(manifest.version, prev);
    return { version: manifest.version, from: this.currentVersion };
  }

  /** An update for this exact version that hasn't been confirmed yet. */
  pendingForMe(): Pending | null {
    try {
      const p = JSON.parse(readFileSync(path.join(this.dir, "pending.json"), "utf8")) as Pending;
      return p.version === this.currentVersion ? p : null;
    } catch {
      return null;
    }
  }

  /** Called once the new version has connected to the control plane. */
  confirm() {
    const p = this.pendingForMe();
    rmSync(path.join(this.dir, "pending.json"), { force: true });
    rmSync(path.join(this.dir, "pending.attempts"), { force: true });
    if (p) writeAtomic(path.join(this.dir, "last-update.json"), JSON.stringify({ version: p.version, from: p.from, confirmedAt: new Date().toISOString() }));
  }

  /** Puts the previous version back. The caller must exit so the launcher starts it. */
  rollback(reason: string): RollbackRecord {
    const p = this.pendingForMe();
    let prev = "builtin";
    try { prev = readFileSync(path.join(this.dir, "previous"), "utf8").trim() || "builtin"; } catch { /* builtin */ }
    if (prev !== "builtin") {
      const resolved = path.resolve(prev);
      if (!this.validReleaseTarget(resolved)) prev = "builtin";
      else prev = resolved;
    }
    if (prev === "builtin") rmSync(path.join(this.dir, "current"), { force: true });
    else this.point(prev);
    const rec: RollbackRecord = { from: this.currentVersion, to: p?.from ?? (prev === "builtin" ? "installed" : path.basename(prev)), reason, at: new Date().toISOString() };
    writeAtomic(path.join(this.dir, "rolled-back.json"), JSON.stringify(rec));
    rmSync(path.join(this.dir, "pending.json"), { force: true });
    rmSync(path.join(this.dir, "pending.attempts"), { force: true });
    return rec;
  }

  lastRollback(): RollbackRecord | null {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, "rolled-back.json"), "utf8"));
    } catch {
      return null;
    }
  }

  private currentTarget(): string | null {
    try {
      const target = path.resolve(this.dir, readlinkSync(path.join(this.dir, "current")));
      return this.validReleaseTarget(target) ? target : null;
    } catch {
      return null;
    }
  }

  private validReleaseTarget(target: string): boolean {
    const resolved = path.resolve(target);
    if (path.dirname(resolved) !== path.resolve(this.dir) || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(path.basename(resolved))) return false;
    try {
      if (!lstatSync(resolved).isDirectory() || lstatSync(resolved).isSymbolicLink()) return false;
      for (const name of ["arcten-agent.mjs", "agent.proto"]) {
        const file = lstatSync(path.join(resolved, name));
        if (!file.isFile() || file.isSymbolicLink()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private point(target: string) {
    const link = path.join(this.dir, "current");
    const tmp = `${link}.tmp`;
    rmSync(tmp, { force: true });
    symlinkSync(target, tmp);
    renameSync(tmp, link);
    syncDirectory(this.dir);
  }

  /** Keep the new and previous versions; remove older staged copies. */
  private prune(keep: string, prev: string | null) {
    const keepDirs = new Set([path.join(this.dir, keep), prev ?? ""]);
    try {
      for (const d of readdirSync(this.dir)) {
        const full = path.join(this.dir, d);
        if (/^\d+\.\d+\.\d+/.test(d) && !d.endsWith(".staging") && !keepDirs.has(full) && existsSync(full)) rmSync(full, { recursive: true, force: true });
      }
    } catch { /* best effort */ }
  }
}

