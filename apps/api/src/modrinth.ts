/**
 * Modrinth integration (spec §11.6): search for plugins/mods and resolve a
 * version to a verified download. The node downloads the jar itself and checks
 * the hash. Base URL is configurable for mirrors and tests.
 *
 * Loader + target directory by server software:
 *   paper / purpur → plugins/   (loaders: paper, spigot, bukkit, purpur)
 *   velocity       → plugins/   (loader: velocity)
 *   fabric         → mods/      (loader: fabric)
 *   forge          → mods/      (loader: forge)
 *   neoforge       → mods/      (loader: neoforge)
 *   vanilla        → unsupported (no plugin system)
 *   custom         → plugins/   (best guess)
 */
import { ApiError } from "./http.js";

export type McSoftware = "paper" | "purpur" | "vanilla" | "velocity" | "forge" | "fabric" | "neoforge" | "custom";

/** The in-container directory a server loads add-ons from. */
export function pluginDir(software: string): "plugins" | "mods" {
  return software === "fabric" || software === "forge" || software === "neoforge" ? "mods" : "plugins";
}

/** Modrinth loader facet values accepted for a server's software. */
export function modrinthLoaders(software: string): string[] {
  switch (software) {
    case "paper":
    case "purpur":
    case "custom":
      return ["paper", "purpur", "spigot", "bukkit"];
    case "velocity":
      return ["velocity"];
    case "fabric":
      return ["fabric"];
    case "forge":
      return ["forge"];
    case "neoforge":
      return ["neoforge"];
    default:
      return [];
  }
}

export function supportsPlugins(software: string): boolean {
  return software !== "vanilla";
}

const base = () => (process.env.ARCTEN_MODRINTH_API ?? "https://api.modrinth.com").replace(/\/$/, "");
const UA = { "user-agent": "Arcten/0.1 (self-hosted control plane)" };

async function get<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't reach Modrinth (${(e as Error).message}).`);
  }
  if (res.status === 404) throw new ApiError(404, "not_found", "Not found on Modrinth.");
  if (!res.ok) throw new ApiError(502, "upstream_error", `Modrinth returned HTTP ${res.status}.`);
  return (await res.json()) as T;
}

export interface PluginHit {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  downloads: number;
  iconUrl: string | null;
  projectType: string;
}

export async function searchPlugins(opts: { query: string; software: string; gameVersion?: string; limit?: number }): Promise<PluginHit[]> {
  const loaders = modrinthLoaders(opts.software);
  if (!loaders.length) return [];
  const facets: string[][] = [
    ["project_type:plugin", "project_type:mod"],
    loaders.map((l) => `categories:${l}`),
  ];
  if (opts.gameVersion) facets.push([`versions:${opts.gameVersion}`]);
  const qs = new URLSearchParams({ query: opts.query, limit: String(Math.min(opts.limit ?? 20, 50)), index: "relevance", facets: JSON.stringify(facets) });
  const r = await get<{ hits: { project_id: string; slug: string; title: string; description: string; downloads: number; icon_url: string | null; project_type: string }[] }>(`/v2/search?${qs}`);
  return r.hits.map((h) => ({ projectId: h.project_id, slug: h.slug, title: h.title, description: h.description, downloads: h.downloads, iconUrl: h.icon_url,
    // Modrinth files server plugins under project_type "mod" too; name them for what this server runs.
    projectType: h.project_type === "mod" && !["fabric", "forge", "neoforge"].includes(opts.software) ? "plugin" : h.project_type }));
}

export interface PluginVersion {
  id: string;
  projectId: string;
  name: string;
  versionNumber: string;
  versionType: "release" | "beta" | "alpha";
  gameVersions: string[];
  datePublished: string;
  file: { url: string; filename: string; sha512: string } | null;
}

function toVersion(v: { id: string; project_id: string; name: string; version_number: string; version_type: "release" | "beta" | "alpha"; game_versions: string[]; date_published: string; files: { url: string; filename: string; hashes: { sha512?: string }; primary: boolean }[] }): PluginVersion {
  const f = v.files.find((x) => x.primary) ?? v.files[0];
  return {
    id: v.id, projectId: v.project_id, name: v.name, versionNumber: v.version_number, versionType: v.version_type, gameVersions: v.game_versions, datePublished: v.date_published,
    file: f && f.hashes.sha512 ? { url: f.url, filename: f.filename, sha512: f.hashes.sha512 } : null,
  };
}

export async function listProjectVersions(projectId: string, software: string, gameVersion?: string): Promise<PluginVersion[]> {
  const loaders = modrinthLoaders(software);
  const qs = new URLSearchParams({ loaders: JSON.stringify(loaders) });
  if (gameVersion) qs.set("game_versions", JSON.stringify([gameVersion]));
  qs.set("include_changelog", "false");
  const r = await get<Parameters<typeof toVersion>[0][]>(`/v2/project/${encodeURIComponent(projectId)}/version?${qs}`);
  return r.map(toVersion);
}

/** Resolve the latest stable, exact-version Spark mod without installing dependencies or modpacks. */
export async function latestSparkMod(software: string, gameVersion: string): Promise<PluginVersion | null> {
  if (!(["fabric", "forge", "neoforge"] as string[]).includes(software) || !/^\d+\.\d+(?:\.\d+)?$/.test(gameVersion)) return null;
  const versions = await listProjectVersions("spark", software, gameVersion);
  return versions.find((version) => version.versionType === "release"
    && version.gameVersions.includes(gameVersion)
    && !!version.file
    && /^.+\.jar$/i.test(version.file.filename)
    && /^https:\/\/cdn\.modrinth\.com\//i.test(version.file.url)) ?? null;
}

export async function getVersion(versionId: string): Promise<PluginVersion> {
  const v = await get<Parameters<typeof toVersion>[0]>(`/v2/version/${encodeURIComponent(versionId)}`);
  return toVersion(v);
}

async function post<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, { method: "POST", headers: { ...UA, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't reach Modrinth (${(e as Error).message}).`);
  }
  if (!res.ok) throw new ApiError(502, "upstream_error", `Modrinth returned HTTP ${res.status}.`);
  return (await res.json()) as T;
}

type RawVersion = Parameters<typeof toVersion>[0];
export interface HashMatch { projectId: string; version: PluginVersion }

/** Which Modrinth versions these jar files are, by SHA-512. Unknown jars are simply absent. */
export async function identifyByHashes(hashes: string[]): Promise<Record<string, HashMatch>> {
  if (!hashes.length) return {};
  const r = await post<Record<string, RawVersion>>("/v2/version_files", { hashes, algorithm: "sha512" });
  return Object.fromEntries(Object.entries(r).map(([h, v]) => [h, { projectId: v.project_id, version: toVersion(v) }]));
}

/** The newest version compatible with this server for each jar (by SHA-512). */
export async function latestByHashes(hashes: string[], software: string, gameVersion: string): Promise<Record<string, HashMatch>> {
  const loaders = modrinthLoaders(software);
  if (!hashes.length || !loaders.length) return {};
  const body: Record<string, unknown> = { hashes, algorithm: "sha512", loaders };
  if (/^\d+\.\d+(?:\.\d+)?$/.test(gameVersion)) body.game_versions = [gameVersion];
  const r = await post<Record<string, RawVersion>>("/v2/version_files/update", body);
  return Object.fromEntries(Object.entries(r).map(([h, v]) => [h, { projectId: v.project_id, version: toVersion(v) }]));
}

/** Project titles and logos by id. */
export async function projectInfo(ids: string[]): Promise<Record<string, { title: string; iconUrl: string | null }>> {
  if (!ids.length) return {};
  const r = await get<{ id: string; title: string; icon_url?: string | null }[]>(`/v2/projects?ids=${encodeURIComponent(JSON.stringify([...new Set(ids)]))}`);
  return Object.fromEntries(r.map((p) => [p.id, { title: p.title, iconUrl: p.icon_url ?? null }]));
}
