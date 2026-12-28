/**
 * Software updates for Minecraft servers: which Paper, Purpur or Velocity build a server
 * runs, and what the newest build is.
 *
 * The running build is read from the server's own files, because the provider only knows what was
 * asked for ("latest"), not which build that turned out to be:
 *   - Paper and Purpur record it in version_history.json each time they start. Newer versions keep that
 *     file in the .paper folder, older ones in the server's main folder,
 *   - Velocity names it in the first lines of logs/latest.log,
 *   - a log starts afresh every day, so on a server that has been up for longer the jar's name says it.
 * The newest build comes from the project's own website (PaperMC or Purpur).
 */
import { text as streamText } from "node:stream/consumers";
import { RunnerError, type RunnerFileEntry } from "./provider-runner.js";

export const SOFTWARE_PROJECTS = ["paper", "purpur", "velocity"] as const;
export type SoftwareProject = (typeof SOFTWARE_PROJECTS)[number];
export const SOFTWARE_PROJECT_NAMES: Record<SoftwareProject, string> = { paper: "Paper", purpur: "Purpur", velocity: "Velocity" };

/** Which project a provider's name for a server's software belongs to, or null when Arcten can't check it for updates. */
export function softwareProject(software: string | null | undefined): SoftwareProject | null {
  const name = (software ?? "").toLowerCase();
  if (name.includes("velocity")) return "velocity";
  if (name.includes("purpur")) return "purpur";
  return name.includes("paper") ? "paper" : null;
}

/** The version and build a server is running, such as Paper 1.21.4 build 232. */
export interface RunningSoftware { version: string; build: number }
/** The newest build of the running version, and the newest version of the project. Null when the project doesn't list it. */
export interface LatestSoftware { latestBuild: number | null; latestVersion: string | null }

/**
 * What a server calls its own build, as a version and a build number. Two forms are in use:
 * "1.21.4-232-12d8fe0 (MC: 1.21.4)" and the older "git-Paper-196 (MC: 1.20.1)".
 */
function parseBuildName(name: string): RunningSoftware | null {
  const modern = /^(\d+(?:\.\d+){1,2})-(\d{1,6})-/.exec(name);
  if (modern) return { version: modern[1]!, build: Number(modern[2]) };
  const old = /^git-[A-Za-z]+-(\d{1,6}) \(MC: (\d+(?:\.\d+){1,2})\)/.exec(name);
  return old ? { version: old[2]!, build: Number(old[1]) } : null;
}

/** The running build from a Paper or Purpur server's version_history.json, or null if it can't be read. */
export function parseVersionHistory(json: string): RunningSoftware | null {
  try {
    const current = (JSON.parse(json) as { currentVersion?: unknown }).currentVersion;
    return typeof current === "string" ? parseBuildName(current.trim()) : null;
  } catch {
    return null;
  }
}

/**
 * The running build from the start of a server's log, or null if it isn't named there.
 * Velocity: "Booting up Velocity 3.4.0-SNAPSHOT (git-9ee73b6e-b527)...".
 * Paper and Purpur: "This server is running Paper version 1.21.4-232-ver/1.21.4@12d8fe0 (...)".
 */
export function parseServerLog(project: SoftwareProject, log: string): RunningSoftware | null {
  if (project === "velocity") {
    const boot = /Booting up Velocity (\d+(?:\.\d+){1,2}(?:-[A-Za-z0-9]+)?) \(git-[0-9a-f]+-b(\d{1,6})\)/.exec(log);
    return boot ? { version: boot[1]!, build: Number(boot[2]) } : null;
  }
  const running = /This server is running \w+ version (\S+(?: \(MC: [\d.]+\))?)/.exec(log);
  return running ? parseBuildName(running[1]!) : null;
}

/**
 * The build named by the server's jar, such as "velocity-4.3.1-45.jar". Old jars can be left behind, so
 * with more than one there is no telling which of them is running, and the answer is null.
 */
export function parseJarNames(project: SoftwareProject, fileNames: string[]): RunningSoftware | null {
  const jars = fileNames.flatMap((name) => {
    const jar = /^([a-z]+)-(\d+(?:\.\d+){1,2}(?:-SNAPSHOT)?)-(\d{1,6})\.jar$/i.exec(name);
    return jar && jar[1]!.toLowerCase() === project ? [{ version: jar[2]!, build: Number(jar[3]) }] : [];
  });
  return jars.length === 1 ? jars[0]! : null;
}

/** Where a server records its build: the file to read, the most of it to fetch, and how much of its start to look at. */
const VERSION_HISTORIES = ["/.paper/version_history.json", "/version_history.json"].map((path) => ({ path, maxBytes: 256 * 1024, head: 64 * 1024 }));
export const SERVER_LOG = { path: "/logs/latest.log", maxBytes: 64 * 1024 * 1024, head: 256 * 1024 };

/** The part of ServerControl (server-control.ts) that reads a server's files. */
export interface ServerFiles {
  downloadFile(connectionId: string | null, serverId: string, path: string, maxBytes?: number, head?: number): Promise<{ stream: NodeJS.ReadableStream }>;
  listFiles(connectionId: string | null, serverId: string, dir: string): Promise<RunnerFileEntry[]>;
}

/** Why the running build couldn't be worked out, in words for the panel. */
export class SoftwareUnknown extends Error {}

/**
 * Work out which build a server is running, by reading its files.
 * Throws SoftwareUnknown when the files don't say, and RunnerError when they can't be read at all.
 */
export async function detectRunningSoftware(servers: ServerFiles, connectionId: string | null, serverId: string, project: SoftwareProject): Promise<RunningSoftware> {
  // A missing file is an answer ("not recorded there"). Not being signed in, or the runner being down, is not.
  const orMissing = (err: unknown): null => {
    if (err instanceof RunnerError && ["not_found", "provider_error", "too_large"].includes(err.code)) return null;
    throw err;
  };
  const read = async (file: typeof SERVER_LOG): Promise<string | null> => {
    try {
      const { stream } = await servers.downloadFile(connectionId, serverId, file.path, file.maxBytes, file.head);
      return await streamText(stream);
    } catch (err) {
      return orMissing(err);
    }
  };
  for (const file of project === "velocity" ? [] : VERSION_HISTORIES) {
    const history = await read(file);
    const found = history === null ? null : parseVersionHistory(history);
    if (found) return found;
  }
  const log = await read(SERVER_LOG);
  const logged = log === null ? null : parseServerLog(project, log);
  if (logged) return logged;
  const entries = await servers.listFiles(connectionId, serverId, "/").catch(orMissing);
  const named = parseJarNames(project, (entries ?? []).filter((e) => !e.isDirectory).map((e) => e.name));
  if (named) return named;
  throw new SoftwareUnknown(log === null
    ? "Arcten couldn't find this server's record of its own version. Start the server once, then check again."
    : `This server's files don't say which ${SOFTWARE_PROJECT_NAMES[project]} build it runs.`);
}

// --- The newest build, from the project's own website ---

const bases = () => ({
  paper: (process.env.ARCTEN_PAPER_API ?? "https://fill.papermc.io").replace(/\/$/, ""),
  purpur: (process.env.ARCTEN_PURPUR_API ?? "https://api.purpurmc.org").replace(/\/$/, ""),
});
const USER_AGENT = "Arcten (https://anchorlight.dev; self-hosted control plane)";
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: unknown }>();

/** A project's website couldn't be reached or gave an answer Arcten can't use. */
export class UpstreamUnavailable extends Error {}

/** JSON from a project's website, remembered for ten minutes. Null when the project has no such page (a 404). */
async function getJson<T>(url: string): Promise<T | null> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T | null;
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new UpstreamUnavailable(`Arcten couldn't reach ${host} to look for updates.`);
  }
  if (res.status !== 404 && !res.ok) throw new UpstreamUnavailable(`${host} returned HTTP ${res.status} when Arcten looked for updates.`);
  const value = res.status === 404 ? null : ((await res.json().catch(() => { throw new UpstreamUnavailable(`${host} gave an answer Arcten couldn't read.`); })) as T);
  cache.set(url, { at: Date.now(), value });
  return value;
}

const UNFINISHED = /pre|rc|snapshot/i;

/** Positive when `a` is the newer version. "1.21.10" is newer than "1.21.9", and "3.5.0-SNAPSHOT" than "3.4.0-SNAPSHOT". A finished version is newer than its own snapshots. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((x) => Number(x) || 0);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  const unfinished = (v: string) => Number(UNFINISHED.test(v));
  return unfinished(b) - unfinished(a);
}

const VERSION = /^[0-9][0-9A-Za-z.\-_]{0,30}$/;
/** The newest finished version. Snapshots and pre-releases only count when asked for. */
const newest = (versions: string[], snapshots = false) =>
  versions
    .filter((v) => typeof v === "string" && VERSION.test(v) && (snapshots || !UNFINISHED.test(v)))
    .sort((a, b) => compareVersions(b, a))[0] ?? null;

interface PaperBuild { id: number; channel?: string; downloads?: Record<string, { url?: string; checksums?: { sha256?: string } }> }

/** The build PaperMC wants people to run. A stable one is preferred. A version that has none yet (a new release) offers its newest build. */
async function newestPaperBuild(project: "paper" | "velocity", version: string): Promise<PaperBuild | null> {
  const builds = await getJson<PaperBuild[]>(`${bases().paper}/v3/projects/${project}/versions/${encodeURIComponent(version)}/builds`);
  const known = (Array.isArray(builds) ? builds : []).filter((x) => Number.isInteger(x?.id)).sort((x, y) => y.id - x.id);
  return known.find((x) => x.channel === "STABLE") ?? known[0] ?? null;
}

/** Where to download a build, and the checksum its project publishes for it. */
export interface SoftwareBuild { build: number; url: string; /** "<algorithm>:<hex>" */ checksum: string }

/** The newest build of `version`, ready to download. Null when the project has none, or doesn't publish a checksum for it. Throws UpstreamUnavailable. */
export async function resolveBuild(project: SoftwareProject, version: string): Promise<SoftwareBuild | null> {
  if (!VERSION.test(version)) return null;
  if (project === "purpur") {
    const base = `${bases().purpur}/v2/purpur/${encodeURIComponent(version)}`;
    const build = (await getJson<{ builds?: { latest?: string } }>(base))?.builds?.latest;
    if (!build || !/^\d{1,6}$/.test(build)) return null;
    const md5 = (await getJson<{ md5?: string }>(`${base}/${build}`))?.md5;
    return md5 && /^[0-9a-f]{32}$/.test(md5) ? { build: Number(build), url: `${base}/${build}/download`, checksum: `md5:${md5}` } : null;
  }
  const build = await newestPaperBuild(project, version);
  const file = build?.downloads?.["server:default"], sha256 = file?.checksums?.sha256;
  return build && file?.url && sha256 && /^[0-9a-f]{64}$/.test(sha256) ? { build: build.id, url: file.url, checksum: `sha256:${sha256}` } : null;
}

/** The newest build of `version`, and the newest version of the project. Throws UpstreamUnavailable. */
export async function latestSoftware(project: SoftwareProject, version: string): Promise<LatestSoftware> {
  if (!VERSION.test(version)) return { latestBuild: null, latestVersion: null };
  const b = bases();
  if (project === "purpur") {
    const [all, one] = await Promise.all([
      getJson<{ versions?: string[] }>(`${b.purpur}/v2/purpur`),
      getJson<{ builds?: { latest?: string } }>(`${b.purpur}/v2/purpur/${encodeURIComponent(version)}`),
    ]);
    const latest = one?.builds?.latest;
    return { latestBuild: latest && /^\d{1,6}$/.test(latest) ? Number(latest) : null, latestVersion: newest(all?.versions ?? []) };
  }
  const [all, build] = await Promise.all([
    getJson<{ versions?: Record<string, string[]> }>(`${b.paper}/v3/projects/${project}`),
    newestPaperBuild(project, version),
  ]);
  const versions = Object.values(all?.versions ?? {}).flat();
  // For a long time Velocity only published snapshots, so they are used when there is nothing else.
  return { latestBuild: build?.id ?? null, latestVersion: newest(versions) ?? (project === "velocity" ? newest(versions, true) : null) };
}

/** What to tell someone about a server's software, from what it runs and what is newest. */
export function softwareUpdate(running: RunningSoftware | null, latest: LatestSoftware) {
  const buildsBehind = running && latest.latestBuild !== null ? Math.max(0, latest.latestBuild - running.build) : 0;
  const newerVersion = running && latest.latestVersion && compareVersions(latest.latestVersion, running.version) > 0 ? latest.latestVersion : null;
  return { updateAvailable: buildsBehind > 0, buildsBehind, newerVersion };
}

/** For tests: forget what the projects' websites said. */
export function clearSoftwareCache() { cache.clear(); }
