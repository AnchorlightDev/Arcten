/**
 * Downloads the official Shockbyte CLI from npm on this server. Its licence lets us run unmodified copies
 * but not hand it out, so it is never part of an Arcten image. The lock file pins the exact version and
 * checksum of every package, and install scripts are off.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const ENTRY = "node_modules/@shockbyte/panel-cli/bin/run.js";

const exists = (file: string) => stat(file).then(() => true, () => false);

/** Returns the path of the CLI's entry script, installing it first when needed. */
export async function installCli(manifestDir: string, installDir: string): Promise<string> {
  const lock = await readFile(path.join(manifestDir, "package-lock.json"));
  const name = createHash("sha256").update(lock).digest("hex").slice(0, 16);
  const target = path.join(installDir, name);
  if (!(await exists(path.join(target, ENTRY)))) {
    // Built beside the target and renamed, so an interrupted download is never used.
    const work = path.join(installDir, ".installing");
    await rm(work, { recursive: true, force: true });
    await mkdir(path.join(work, "home"), { recursive: true, mode: 0o700 });
    for (const file of ["package.json", "package-lock.json"]) await copyFile(path.join(manifestDir, file), path.join(work, file));
    await run("npm", ["ci", "--ignore-scripts", "--omit=optional", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: work,
      timeout: 5 * 60_000,
      maxBuffer: 5 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: path.join(work, "home"), npm_config_update_notifier: "false" },
    });
    // The keychain add-on would share one login between connections. Without it, each keeps its own file.
    await rm(path.join(work, "node_modules/@napi-rs"), { recursive: true, force: true });
    await rm(path.join(work, "home"), { recursive: true, force: true });
    if (!(await exists(path.join(work, ENTRY)))) throw new Error("The downloaded package has no CLI entry script.");
    await rm(target, { recursive: true, force: true });
    await rename(work, target);
  }
  for (const other of await readdir(installDir)) {
    if (other !== name) await rm(path.join(installDir, other), { recursive: true, force: true });
  }
  return path.join(target, ENTRY);
}
