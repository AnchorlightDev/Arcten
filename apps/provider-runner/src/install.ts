/**
 * Downloads the official Shockbyte CLI from npm on this server. Its licence lets us run unmodified copies
 * but not hand it out, so it is never part of an Arcten image. The lock file pins the exact address and
 * checksum of every package, so npm itself isn't needed: each one is downloaded, checked and unpacked, and
 * nothing in it runs.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

const ENTRY = "node_modules/@shockbyte/panel-cli/bin/run.js";

const exists = (file: string) => stat(file).then(() => true, () => false);

const REGISTRY = "https://registry.npmjs.org/";
const MAX_BYTES = 50 * 1024 * 1024;
const PARALLEL = 8;

type Locked = { resolved?: string; integrity?: string; optional?: boolean; dev?: boolean };
type Download = (url: string) => Promise<Buffer>;

const download: Download = async (url) => {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error(`${url} is too large`);
  return Buffer.from(await res.arrayBuffer());
};

function unpack(archive: Buffer, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-xzf", "-", "-C", dir, "--strip-components=1"], { stdio: ["pipe", "ignore", "pipe"], env: { PATH: process.env.PATH } });
    let problem = "";
    tar.stderr.on("data", (d: Buffer) => { problem = (problem + d).slice(0, 500); });
    tar.on("error", reject);
    tar.stdin.on("error", () => {}); // tar stopped early; its exit code says why
    tar.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed (${code}): ${problem.trim()}`))));
    tar.stdin.end(archive);
  });
}

/** Unpacks every package the lock file pins into `dir`, leaving out optional and development ones. */
async function installPackages(lock: Buffer, dir: string, get: Download) {
  const packages = Object.entries((JSON.parse(lock.toString()) as { packages: Record<string, Locked> }).packages)
    .filter(([where, p]) => where && !p.optional && !p.dev);
  const next = async (): Promise<void> => {
    for (let entry = packages.shift(); entry; entry = packages.shift()) {
      const [where, { resolved, integrity }] = entry;
      if (!/^node_modules\//.test(where) || where.split("/").includes("..")) throw new Error(`Unexpected location in the lock file: ${where}`);
      if (!resolved?.startsWith(REGISTRY) || !integrity?.startsWith("sha512-")) throw new Error(`${where} isn't pinned to the npm registry with a checksum.`);
      const archive = await get(resolved);
      if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== integrity) throw new Error(`${where} doesn't match its checksum.`);
      const target = path.join(dir, where);
      await mkdir(target, { recursive: true });
      await unpack(archive, target);
    }
  };
  // After a failure nothing new starts, and what's running ends first, so it can't write into a retry.
  const stopOnError = (err: unknown) => { packages.length = 0; throw err; };
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, () => next().catch(stopOnError)));
  for (const r of results) if (r.status === "rejected") throw r.reason;
}

/** Returns the path of the CLI's entry script, installing it first when needed. */
export async function installCli(manifestDir: string, installDir: string, get: Download = download): Promise<string> {
  const lock = await readFile(path.join(manifestDir, "package-lock.json"));
  const name = createHash("sha256").update(lock).digest("hex").slice(0, 16);
  const target = path.join(installDir, name);
  if (!(await exists(path.join(target, ENTRY)))) {
    // Built beside the target and renamed, so an interrupted download is never used.
    const work = path.join(installDir, ".installing");
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true, mode: 0o700 });
    for (const file of ["package.json", "package-lock.json"]) await copyFile(path.join(manifestDir, file), path.join(work, file));
    // The keychain add-on is optional, so it's left out. It would share one login between connections;
    // without it, each keeps its own file.
    await installPackages(lock, work, get);
    if (!(await exists(path.join(work, ENTRY)))) throw new Error("The downloaded package has no CLI entry script.");
    await rm(target, { recursive: true, force: true });
    await rename(work, target);
  }
  for (const other of await readdir(installDir)) {
    if (other !== name) await rm(path.join(installDir, other), { recursive: true, force: true });
  }
  return path.join(target, ENTRY);
}
