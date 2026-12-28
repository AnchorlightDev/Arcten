/**
 * Plugins on Modrinth, Hangar, SpigotMC, GitHub releases and PGM's download site: which plugin a jar is, what its newest version is, and
 * fetching that version safely.
 *
 * A plugin is only matched to a project when there is proof: the site knows the jar's checksum, the jar
 * names its own page, or a person linked it. Never by name alone, because anyone can publish a project
 * with somebody else's plugin name. The one exception is a GitHub account the organisation connected
 * itself (see plugin-github).
 */
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { commitIncludes, newestOnGitHub, publicGitHub, type GitHubReader } from "./plugin-github.js";
import { pluginKey } from "./plugin-jars.js";

export const PLUGIN_SITES = ["modrinth", "hangar", "spigot", "github", "pgm"] as const;
export type PluginSite = (typeof PLUGIN_SITES)[number];
export const PLUGIN_SITE_NAMES: Record<PluginSite, string> = { modrinth: "Modrinth", hangar: "Hangar", spigot: "SpigotMC", github: "GitHub", pgm: "PGM Downloads" };

/** What a server loads: Bukkit plugins (Paper, Purpur, Spigot and Folia) or Velocity ones. */
export type PluginPlatform = "paper" | "velocity";
export function pluginPlatform(software: string | null | undefined): PluginPlatform | null {
  const name = software ?? "";
  if (/velocity/i.test(name)) return "velocity";
  return /paper|purpur|spigot|bukkit|folia/i.test(name) ? "paper" : null;
}

/** The biggest plugin jar Arcten reads or installs by itself. */
export const MAX_PLUGIN_JAR_BYTES = 100 * 1024 * 1024;

// --- Reading a jar ---

export interface JarInfo { name: string; version: string | null; website: string | null }

/** Small text files from a zip, by name. Only the ones asked for are unpacked, and never more than 256 KiB of each. */
export function zipTexts(zip: Buffer, wanted: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  // The list of files is at the end, behind a comment of up to 64 KiB.
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 > zip.length) return found;
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0 && at + 46 <= zip.length && zip.readUInt32LE(at) === 0x02014b50; left--) {
    const method = zip.readUInt16LE(at + 10), packed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28), start = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    if (wanted.includes(name) && start + 30 <= zip.length) {
      const data = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
      const bytes = zip.subarray(data, data + packed);
      if (method === 0 && bytes.length <= 256 * 1024) found.set(name, bytes.toString("utf8"));
      if (method === 8) found.set(name, inflateRawSync(bytes, { maxOutputLength: 256 * 1024 }).toString("utf8"));
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return found;
}

/** A plain top-level value from a plugin.yml, such as name or version. */
function yamlValue(yaml: string, key: string): string | null {
  const raw = new RegExp(`^${key}[ \\t]*:[ \\t]*(.+?)[ \\t]*\\r?$`, "m").exec(yaml)?.[1];
  if (!raw) return null;
  const quoted = /^(["'])(.*?)\1/.exec(raw);
  return tidy(quoted ? quoted[2]! : raw.replace(/\s+#.*$/, ""));
}
export const tidy = (v: unknown, max = 200): string | null =>
  (typeof v === "string" && v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max)) || null;

/** The version from a plugin.yml, unless the build forgot to fill it in ("${project.version}"). */
const realVersion = (v: string | null) => (v && !/[$@]\{|^@.*@$/.test(v) ? v.slice(0, 100) : null);

/** What a plugin jar says it is, or null when it isn't a plugin for this platform. */
export function readPluginJar(jar: Buffer, platform: PluginPlatform): JarInfo | null {
  let texts: Map<string, string>;
  try {
    texts = zipTexts(jar, platform === "velocity" ? ["velocity-plugin.json"] : ["paper-plugin.yml", "plugin.yml"]);
  } catch {
    return null; // Not a zip, or a damaged one.
  }
  if (platform === "velocity") {
    try {
      const j = JSON.parse(texts.get("velocity-plugin.json") ?? "null") as { id?: unknown; name?: unknown; version?: unknown; url?: unknown } | null;
      const name = tidy(j?.name, 100) ?? tidy(j?.id, 100);
      return name ? { name, version: realVersion(tidy(j?.version, 100)), website: tidy(j?.url) } : null;
    } catch {
      return null;
    }
  }
  const yaml = texts.get("paper-plugin.yml") ?? texts.get("plugin.yml");
  const name = yaml ? yamlValue(yaml, "name") : null;
  return yaml && name ? { name: name.slice(0, 100), version: realVersion(yamlValue(yaml, "version")), website: yamlValue(yaml, "website") } : null;
}

// --- Versions ---

/**
 * Positive when version `a` is newer than `b`, 0 when they are the same, and null when they can't be
 * compared ("LATEST"). Text after the numbers only matters for unfinished versions: "2.0-SNAPSHOT" comes before "2.0".
 */
export function comparePluginVersions(a: string | null, b: string | null): number | null {
  const parse = (v: string | null) => /^v?(\d+(?:\.\d+)*)(.*)$/i.exec((v ?? "").trim());
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  const nx = x[1]!.split(".").map(Number), ny = y[1]!.split(".").map(Number);
  for (let i = 0; i < Math.max(nx.length, ny.length); i++) {
    const d = (nx[i] ?? 0) - (ny[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return Number(unfinishedVersion(y[2]!)) - Number(unfinishedVersion(x[2]!));
}
export const unfinishedVersion = (v: string) => /snapshot|alpha|beta|nightly|\bdev\b|[-.]pre|[-.]rc/i.test(v);

// --- Projects ---

export interface PluginRef { site: PluginSite; projectId: string }

export const SLUG = /^[\w.\-]{1,64}$/;

/** The project a web address points at, or null when it isn't a plugin's page on one of the sites. */
export function pluginRefFromUrl(address: string | null | undefined): PluginRef | null {
  let url: URL;
  try { url = new URL(address ?? ""); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "modrinth.com" && ["plugin", "mod", "project"].includes(parts[0] ?? "") && SLUG.test(parts[1] ?? "")) return { site: "modrinth", projectId: parts[1]! };
  if (host === "hangar.papermc.io" && parts.length >= 2 && SLUG.test(parts[0]!) && SLUG.test(parts[1]!)) return { site: "hangar", projectId: parts[1]! };
  if (host === "github.com" && /^[a-z\d][a-z\d-]{0,38}$/i.test(parts[0] ?? "")) {
    const repo = (parts[1] ?? "").replace(/\.git$/i, "");
    return /^[\w.-]{1,100}$/.test(repo) && !/^\.+$/.test(repo) ? { site: "github", projectId: `${parts[0]}/${repo}` } : null;
  }
  // The site has no page per project, so its download links stand for the project.
  if (host === "dl.pgm.fyi" && ["download", "projects", "artifacts"].includes(parts[0] ?? "") && /^[a-z\d][a-z\d_-]{0,63}$/.test(parts[1] ?? "")) return { site: "pgm", projectId: parts[1]! };
  const spigot = host === "spigotmc.org" && parts[0] === "resources" ? /(?:^|\.)(\d{1,9})$/.exec(parts[1] ?? "") : null;
  return spigot ? { site: "spigot", projectId: spigot[1]! } : null;
}

/** A site couldn't be reached, or gave an answer Arcten can't use. The message is for the panel. */
export class PluginSiteError extends Error {}

type ApiSite = Exclude<PluginSite, "github">;
const bases = () => ({
  modrinth: (process.env.ARCTEN_MODRINTH_API ?? "https://api.modrinth.com").replace(/\/$/, ""),
  hangar: (process.env.ARCTEN_HANGAR_API ?? "https://hangar.papermc.io").replace(/\/$/, ""),
  spigot: (process.env.ARCTEN_SPIGET_API ?? "https://api.spiget.org").replace(/\/$/, ""),
  pgm: (process.env.ARCTEN_PGM_API ?? "https://dl.pgm.fyi").replace(/\/$/, ""),
});
const HEADERS = { "user-agent": "Arcten (https://anchorlight.dev; self-hosted control plane)" };

/** JSON from a site, or null when it has no such page (a 404). */
async function ask<T>(site: ApiSite, path: string, body?: unknown): Promise<T | null> {
  const name = PLUGIN_SITE_NAMES[site];
  let res: Response;
  try {
    res = await fetch(bases()[site] + path, {
      headers: body === undefined ? HEADERS : { ...HEADERS, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new PluginSiteError(`Arcten couldn't reach ${name}.`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new PluginSiteError(`${name} returned HTTP ${res.status}.`);
  return (await res.json().catch(() => { throw new PluginSiteError(`${name} gave an answer Arcten couldn't read.`); })) as T;
}

/** Which Modrinth projects and versions these files are, by SHA-512. Files Modrinth doesn't know are absent. */
export async function modrinthByChecksum(sha512: string[]): Promise<Map<string, PluginRef & { versionId: string; version: string | null; publishedAt: string | null }>> {
  if (!sha512.length) return new Map();
  const found = (await ask<Record<string, { id?: string; project_id?: string; version_number?: string; date_published?: string }>>("modrinth", "/v2/version_files", { hashes: sha512, algorithm: "sha512" })) ?? {};
  return new Map(Object.entries(found).flatMap(([hash, v]) => (v?.id && v.project_id && SLUG.test(v.project_id) ? [[hash, { site: "modrinth" as const, projectId: v.project_id, versionId: v.id, version: tidy(v.version_number, 100), publishedAt: v.date_published ?? null }]] : [])));
}

/** Which Hangar project a jar belongs to, by SHA-256. */
export async function hangarByChecksum(sha256: string): Promise<PluginRef | null> {
  const slug = (await ask<{ namespace?: { slug?: string } }>("hangar", `/api/v1/versions/hash/${sha256}`))?.namespace?.slug;
  return slug && SLUG.test(slug) ? { site: "hangar", projectId: slug } : null;
}

export interface NewestPlugin {
  title: string;
  /** The project's page, for people. */
  url: string;
  /** The project's logo, or null. */
  icon: string | null;
  /** The newest finished version for this server, or null when there is none. */
  version: string | null;
  versionId: string | null;
  /** Where to fetch it, or null when Arcten can't: `note` then says why. */
  download: { url: string; fileName: string; checksum: { algorithm: "sha512" | "sha256"; value: string } | null; headers?: Record<string, string> } | null;
  note: string | null;
  /** From GitHub: which release file the server's jar is. */
  installedId?: string | null;
  installedVersion?: string | null;
  /** From GitHub and PGM Downloads: whether the newest one is an update for the server's jar. Elsewhere the versions decide. */
  update?: boolean;
}

/** For which server a newest version is wanted. */
export interface PluginTarget {
  platform: PluginPlatform;
  /** The server's Minecraft version, or null when it isn't known. Not used for proxies. */
  gameVersion: string | null;
  /** The jar the server has now: a version can come with several files, and the one named most alike is taken. */
  currentFile: string;
  pluginName?: string | null;
  /** What is known about that jar. Only GitHub and PGM Downloads need it: builds there don't always have a version to compare. */
  installed?: { version: string | null; versionId: string | null; sha256: string | null };
}

const none = (target: PluginTarget) => (target.platform === "paper" && target.gameVersion ? `It has no finished version for Minecraft ${target.gameVersion} yet.` : "It has no finished version yet.");
const ownHost = (url: string, host: string) => { try { const u = new URL(url); return u.protocol === "https:" && u.hostname === host; } catch { return false; } };
/** A logo's address, only when it is on the site's own image host: the panel loads nothing from anywhere else. */
const iconOn = (url: string | null | undefined, host: string) => (url && url.length <= 500 && ownHost(url, host) ? url : null);

interface ModrinthVersion { id: string; version_number: string; version_type: string; date_published: string; files: { url: string; filename: string; primary: boolean; hashes: { sha512?: string } }[] }
/** Finished versions, the newest first. */
export const newestFirst = (versions: ModrinthVersion[]) => versions.filter((x) => x.version_type === "release").sort((a, b) => b.date_published.localeCompare(a.date_published));
/** What looking up datapacks shares with plugins. */
export const site = {
  modrinthProject: (id: string) => ask<{ id?: string; title?: string; slug?: string; icon_url?: string | null }>("modrinth", `/v2/project/${id}`),
  modrinthVersions: (id: string, query: URLSearchParams) => ask<ModrinthVersion[]>("modrinth", `/v2/project/${id}/version?${query}`),
  modrinthIcon: (url: string | null | undefined) => iconOn(url, "cdn.modrinth.com"),
  modrinthFile: (url: string) => ownHost(url, "cdn.modrinth.com") || !!process.env.ARCTEN_MODRINTH_API,
  download: (from: string, url: string, sum: { algorithm: string; value: string } | null) => downloadJar(from, url, sum),
};

/** The newest finished version of a project that works on a server, or null when the project is gone. Throws PluginSiteError. */
export async function newestPlugin(ref: PluginRef, target: PluginTarget, github: GitHubReader = publicGitHub): Promise<NewestPlugin | null> {
  if (ref.site === "github") return newestOnGitHub(github, ref.projectId, target);
  if (ref.site === "pgm") return newestOnPgm(ref.projectId, target);
  const id = encodeURIComponent(ref.projectId);
  const gameVersion = target.platform === "paper" && /^\d+\.\d+(\.\d+)?$/.test(target.gameVersion ?? "") ? target.gameVersion! : null;

  if (ref.site === "modrinth") {
    const query = new URLSearchParams({
      loaders: JSON.stringify(target.platform === "velocity" ? ["velocity"] : ["paper", "purpur", "spigot", "bukkit", "folia"]), include_changelog: "false",
      ...(gameVersion ? { game_versions: JSON.stringify([gameVersion]) } : {}),
    });
    const [project, versions] = await Promise.all([site.modrinthProject(id), site.modrinthVersions(id, query)]);
    if (!project) return null;
    const v = newestFirst(versions ?? [])[0];
    const about = { title: tidy(project.title, 120) ?? ref.projectId, url: `https://modrinth.com/plugin/${encodeURIComponent(project.slug ?? ref.projectId)}`, icon: site.modrinthIcon(project.icon_url) };
    if (!v) return { ...about, version: null, versionId: null, download: null, note: none(target) };
    const jars = v.files.filter((f) => /\.jar$/i.test(f.filename));
    const key = pluginKey(target.currentFile);
    const file = jars.find((f) => key !== null && pluginKey(f.filename) === key) ?? jars.find((f) => f.primary) ?? jars[0];
    const ok = file?.hashes.sha512 && site.modrinthFile(file.url);
    return {
      ...about, version: tidy(v.version_number, 100), versionId: v.id,
      download: ok ? { url: file.url, fileName: file.filename, checksum: { algorithm: "sha512", value: file.hashes.sha512! } } : null,
      note: ok ? null : "Modrinth has no file for it that Arcten can check.",
    };
  }

  if (ref.site === "hangar") {
    const platform = target.platform === "velocity" ? "VELOCITY" : "PAPER";
    type Download = { fileInfo?: { name?: string; sha256Hash?: string } | null; externalUrl?: string | null; downloadUrl?: string | null };
    type Page = { result?: { id: number; name: string; createdAt: string; channel?: { name?: string }; downloads?: Record<string, Download> }[] };
    const list = (channel?: string) => ask<Page>("hangar", `/api/v1/projects/${id}/versions?${new URLSearchParams({
      limit: "25", platform, ...(gameVersion ? { platformVersion: gameVersion } : {}), ...(channel ? { channel } : {}),
    })}`);
    const [project, released] = await Promise.all([ask<{ name?: string; avatarUrl?: string | null; namespace?: { owner?: string; slug?: string } }>("hangar", `/api/v1/projects/${id}`), list("Release")]);
    if (!project) return null;
    // Projects can name their channels as they like. Without a "Release" one, anything that isn't marked as unfinished counts.
    const versions = released?.result?.length ? released.result
      : ((await list())?.result ?? []).filter((x) => !unfinishedVersion(x.name) && !/snapshot|alpha|beta|dev|nightly|pre|test/i.test(x.channel?.name ?? ""));
    const v = versions.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const about = { title: tidy(project.name, 120) ?? ref.projectId, url: `https://hangar.papermc.io/${encodeURIComponent(project.namespace?.owner ?? "")}/${encodeURIComponent(project.namespace?.slug ?? ref.projectId)}`, icon: iconOn(project.avatarUrl, "hangarcdn.papermc.io") };
    if (!v) return { ...about, version: null, versionId: null, download: null, note: none(target) };
    const file = v.downloads?.[platform];
    const ok = file?.downloadUrl && file.fileInfo?.sha256Hash && file.fileInfo.name && (ownHost(file.downloadUrl, "hangarcdn.papermc.io") || process.env.ARCTEN_HANGAR_API);
    return {
      ...about, version: tidy(v.name, 100), versionId: String(v.id),
      download: ok ? { url: file.downloadUrl!, fileName: file.fileInfo!.name!, checksum: { algorithm: "sha256", value: file.fileInfo!.sha256Hash! } } : null,
      note: ok ? null : "It is hosted on another site. Download it from the plugin's page, then use Install a plugin.",
    };
  }

  type Resource = { name?: string; premium?: boolean; external?: boolean; file?: { type?: string }; icon?: { url?: string } };
  const [r, v] = await Promise.all([
    ask<Resource>("spigot", `/v2/resources/${id}?fields=id,name,premium,external,file,icon`), ask<{ id: number; name?: string }>("spigot", `/v2/resources/${id}/versions/latest`),
  ]);
  if (!r) return null;
  const about = { title: tidy(r.name, 120) ?? ref.projectId, url: `https://www.spigotmc.org/resources/${id}/`, icon: r.icon?.url ? iconOn(`https://www.spigotmc.org/${r.icon.url.replace(/^\/+/, "")}`, "www.spigotmc.org") : null };
  if (!v) return { ...about, version: null, versionId: null, download: null, note: "It has no version yet." };
  const version = tidy(v.name, 100);
  const note = r.premium ? "It is a paid plugin. Download it from SpigotMC while signed in, then use Install a plugin."
    : r.external || r.file?.type !== ".jar" ? "It is hosted on another site. Download it from the plugin's page, then use Install a plugin." : null;
  return {
    ...about, version, versionId: String(v.id), note,
    // SpigotMC publishes no checksums, so only the plugin's name can be checked once it is here.
    download: note ? null : { url: `${bases().spigot}/v2/resources/${id}/download`, fileName: target.currentFile, checksum: null },
  };
}

/**
 * The newest build on PGM's download site. Every build there has the same version and is told apart by its commit,
 * which the jar names too: "0.16-SNAPSHOT (git-e7f1de6)". Many servers run a PGM of their own, so a build is only
 * offered when it has everything the server's one has.
 */
async function newestOnPgm(project: string, target: PluginTarget): Promise<NewestPlugin | null> {
  type Build = { commit: string; timestamp: number; filename: string; sha256: string };
  const [projects, list] = await Promise.all([
    ask<{ id?: string; displayName?: string; repo?: string }[]>("pgm", "/projects"),
    ask<{ timestamp?: number; filename?: string; commitUrl?: string; sha256?: string }[]>("pgm", `/projects/${encodeURIComponent(project)}/artifacts`),
  ]);
  if (!Array.isArray(projects) || (list && !Array.isArray(list))) throw new PluginSiteError("PGM Downloads gave an answer Arcten couldn't read.");
  const about = projects.find((p) => p.id === project);
  if (!about) return null;
  const builds = (list ?? []).flatMap((b): Build[] => {
    const commit = /\/commit\/([0-9a-f]{40})$/.exec(b.commitUrl ?? "")?.[1];
    return commit && Number.isFinite(b.timestamp) && /^[\w][\w.-]{0,150}\.jar$/.test(b.filename ?? "") && /^[0-9a-f]{64}$/i.test(b.sha256 ?? "")
      ? [{ commit, timestamp: b.timestamp!, filename: b.filename!, sha256: b.sha256!.toLowerCase() }] : [];
  }).sort((a, b) => b.timestamp - a.timestamp);
  const page = { title: tidy(about.displayName, 120) ?? project, url: "https://dl.pgm.fyi/", icon: null };
  const newest = builds[0];
  if (!newest) return { ...page, version: null, versionId: null, download: null, update: false, note: "It has no build yet." };

  const have = target.installed, commit = /\bgit-([0-9a-f]{7,40})\b/i.exec(have?.version ?? "")?.[1]?.toLowerCase();
  const current = builds.find((b) => b.sha256 === have?.sha256) ?? builds.find((b) => commit && b.commit.startsWith(commit));
  // The site only keeps the last few builds. GitHub knows whether another one is older, or somebody's own.
  const repo = /^[\w.-]+\/[\w.-]+$/.test(about.repo ?? "") ? about.repo! : null;
  const update = current ? current.commit !== newest.commit : commit && repo ? await commitIncludes(repo, commit, newest.commit) : null;
  const note = !have || current || update ? null
    : update === false ? `This server has a build of its own (${commit!.slice(0, 7)}) with changes the newest one doesn't have, so Arcten doesn't replace it.`
    : "Arcten can't tell which build this server has, so it doesn't replace it. To move to the newest one, use Install a plugin once.";
  return {
    ...page, version: `build ${newest.commit.slice(0, 7)}`, versionId: newest.sha256, update: !!update, note,
    download: note ? null : { url: `${bases().pgm}/artifacts/${encodeURIComponent(project)}/${newest.filename}`, fileName: newest.filename, checksum: { algorithm: "sha256", value: newest.sha256 } },
  };
}

/** Whether `newest` is an update for a jar that says it is `installed`. False when the versions can't be compared. */
export const isPluginUpdate = (installed: string | null, newest: string | null) => (comparePluginVersions(newest, installed) ?? 0) > 0;

/** Fetch a plugin and check it is the file the site describes, and the plugin that was asked for. Throws PluginSiteError. */
export async function fetchPlugin(site: PluginSite, download: NonNullable<NewestPlugin["download"]>, platform: PluginPlatform, pluginName: string): Promise<{ jar: Buffer; info: JarInfo }> {
  const from = PLUGIN_SITE_NAMES[site];
  // SpigotMC's mirror and GitHub send downloads on to another address.
  const jar = await downloadJar(from, download.url, download.checksum, site === "spigot" || site === "github", download.headers);
  const info = readPluginJar(jar, platform);
  if (!info) throw new PluginSiteError(`${from} sent something that isn't a plugin for this server, so it wasn't installed.`);
  if (info.name.toLowerCase() !== pluginName.toLowerCase()) throw new PluginSiteError(`The file from ${from} is a different plugin (${info.name}), so it wasn't installed. Check which page this plugin is linked to.`);
  return { jar, info };
}

/** Fetch a jar and check it against its checksum, when there is one. `from` names the site in messages. */
export async function downloadJar(from: string, url: string, sum: { algorithm: string; value: string } | null | undefined, redirects = false, headers: Record<string, string> = {}): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  try {
    const res = await fetch(url, { headers: { ...HEADERS, ...headers }, redirect: redirects ? "follow" : "error", signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) throw new PluginSiteError(`${from} didn't provide the file (HTTP ${res.status}).`);
    if (!res.url.startsWith("https:") && !url.startsWith("http:")) throw new PluginSiteError(`${from} sent the download on to an address that isn't secure, so it wasn't fetched.`);
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_PLUGIN_JAR_BYTES) throw new PluginSiteError("That file is over 100 MB, the most Arcten installs by itself.");
      chunks.push(chunk);
    }
  } catch (err) {
    throw err instanceof PluginSiteError ? err : new PluginSiteError(`The download from ${from} failed.`);
  }
  const jar = Buffer.concat(chunks);
  if (sum && createHash(sum.algorithm).update(jar).digest("hex") !== sum.value.toLowerCase()) throw new PluginSiteError(`The file from ${from} doesn't match its checksum, so it wasn't installed.`);
  return jar;
}

/**
 * The name a new version is saved under. Never the old jar's own name: a running server still has that
 * file open, and writing over it can crash the server.
 */
export function newJarName(fileName: string, oldName: string, version: string): string {
  const clean = fileName.replace(/[^\w.\-+()[\] ]/g, "_").replace(/^[.\-\s]+/, "").slice(0, 150);
  if (/\.jar$/i.test(clean) && clean.toLowerCase() !== oldName.toLowerCase()) return clean;
  const key = oldName.replace(/\.jar$/i, "").replace(/[-_ +]v?\d[\w.\-+]*$/i, "") || "plugin";
  const name = `${key}-${version.replace(/[^\w.\-+]/g, "_").slice(0, 40)}.jar`;
  return name.toLowerCase() === oldName.toLowerCase() ? `${key}-${version.replace(/[^\w.\-+]/g, "_").slice(0, 40)}-new.jar` : name;
}
