/**
 * Resolves Minecraft server software to an exact download + checksum.
 * The node downloads the artifact itself and refuses it unless the checksum matches.
 *
 *   paper    → PaperMC Fill API v3   (sha256)
 *   velocity → PaperMC Fill API v3   (sha256; proxy, created through Minecraft Networks)
 *   purpur  → Purpur API v2         (md5: the only checksum Purpur publishes)
 *   vanilla → Mojang version manifest (sha1)
 *   custom  → operator-supplied https URL + sha256
 *
 * Upstream base URLs are configurable (mirrors, tests).
 */
import { createHash } from "node:crypto";
import { ApiError } from "./http.js";

export const SOFTWARE = ["paper", "purpur", "vanilla", "velocity", "fabric", "forge", "neoforge", "custom"] as const;
/** Server software that can sit behind a Velocity proxy (needs Paper's modern-forwarding support). */
export const BACKEND_SOFTWARE = ["paper", "purpur", "custom"] as const;
export type Software = (typeof SOFTWARE)[number];

export const SOFTWARE_INFO: Record<Software, { name: string; description: string }> = {
  paper: { name: "Paper", description: "High-performance fork of Spigot with plugin support. Recommended." },
  purpur: { name: "Purpur", description: "Paper fork with extra gameplay configuration. Plugin compatible." },
  vanilla: { name: "Vanilla", description: "Mojang's official server. No plugins. Can't sit behind a Velocity proxy." },
  velocity: { name: "Velocity", description: "PaperMC's modern proxy. Joins several servers into one network." },
  fabric: { name: "Fabric", description: "Lightweight mod loader with an official server launcher. Add compatible mods through the server files." },
  forge: { name: "Forge", description: "Install a standalone Forge server. Add compatible mods through the server files; modpacks are not installed." },
  neoforge: { name: "NeoForge", description: "Install a standalone NeoForge server. Add compatible mods through the server files; modpacks are not installed." },
  custom: { name: "Custom JAR", description: "Any server jar from an https:// URL you provide, verified by SHA-256." },
};

export interface Resolved {
  software: Software;
  version: string;
  build: string | null;
  url: string;
  checksum: string; // "<algo>:<hex>"
  javaVersion: number;
}

const bases = () => ({
  paper: (process.env.ARCTEN_PAPER_API ?? "https://fill.papermc.io").replace(/\/$/, ""),
  purpur: (process.env.ARCTEN_PURPUR_API ?? "https://api.purpurmc.org").replace(/\/$/, ""),
  fabric: (process.env.ARCTEN_FABRIC_META_API ?? "https://meta.fabricmc.net").replace(/\/$/, ""),
  forgePromotions: process.env.ARCTEN_FORGE_PROMOTIONS ?? "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json",
  forgeMaven: (process.env.ARCTEN_FORGE_MAVEN ?? "https://maven.minecraftforge.net").replace(/\/$/, ""),
  neoMaven: (process.env.ARCTEN_NEOFORGE_MAVEN ?? "https://maven.neoforged.net/releases").replace(/\/$/, ""),
  mojang: process.env.ARCTEN_MOJANG_MANIFEST ?? "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json",
});

const UA = { "user-agent": "Arcten/1.2.0 (https://anchorlight.dev; self-hosted control plane)" };
const cache = new Map<string, { at: number; value: unknown }>();

async function getJson<T>(url: string): Promise<T> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value as T;
  let res: Response;
  try {
    res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't reach ${new URL(url).host} (${(e as Error).message}). Check the control plane's internet access, or use a Custom JAR.`);
  }
  if (res.status === 404) throw new ApiError(404, "version_not_found", "That version isn't available from the upstream project.");
  if (!res.ok) throw new ApiError(502, "upstream_error", `${new URL(url).host} returned HTTP ${res.status}.`);
  const value = (await res.json()) as T;
  cache.set(url, { at: Date.now(), value });
  return value;
}

/** Java major version a Minecraft release needs (Mojang's own requirements). */
export function javaFor(version: string): number {
  // Minecraft 26.x moved to calendar versioning and Paper 26.1+ requires Java 25.
  const calendar = /^(\d{2})\.(\d+)(?:\.(\d+))?/.exec(version);
  if (calendar && Number(calendar[1]) >= 26) return 25;
  const m = /^1\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!m) return 21; // post-1.x numbering or unknown: newest supported
  const minor = Number(m[1]);
  const patch = Number(m[2] ?? 0);
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21;
  if (minor >= 17) return 17;
  return 8;
}

const VERSION = /^[0-9][0-9A-Za-z.\-_]{0,30}$/;

export async function listVersions(software: Software): Promise<{ versions: { id: string; java: number }[]; latest: string | null }> {
  const b = bases();
  let ids: string[] = [];
  if (software === "fabric") {
    const releases = await getJson<{ version: string; stable: boolean }[]>(`${b.fabric}/v2/versions/game`);
    ids = releases.filter((release) => release.stable).map((release) => release.version);
  } else if (software === "forge") {
    const data = await getJson<{ promos?: Record<string, string> }>(b.forgePromotions);
    ids = [...new Set(Object.keys(data.promos ?? {}).flatMap((key) => {
      const match = /^(\d+\.\d+(?:\.\d+)?)-(?:recommended|latest)$/.exec(key);
      return match && isModernForgeGame(match[1]!) ? [match[1]!] : [];
    }))].sort(cmpVersionDesc);
  } else if (software === "neoforge") {
    const xml = await getText(`${b.neoMaven}/net/neoforged/neoforge/maven-metadata.xml`);
    const neoVersions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((match) => match[1]!)
      .filter((value) => /^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(value));
    const gameVersions = new Set<string>();
    for (const value of neoVersions) {
      const match = /^(\d+)\.(\d+)\./.exec(value);
      if (!match) continue;
      const game = Number(match[1]) >= 26 ? `${match[1]}.${match[2]}` : Number(match[2]) === 0 ? `1.${match[1]}` : `1.${match[1]}.${match[2]}`;
      gameVersions.add(game);
    }
    ids = [...gameVersions].sort(cmpVersionDesc);
  } else if (software === "paper" || software === "velocity") {
    const p = await getJson<{ versions: Record<string, string[]> }>(`${b.paper}/v3/projects/${software}`);
    ids = Object.values(p.versions ?? {}).flat();
    ids.sort(cmpVersionDesc);
  } else if (software === "purpur") {
    const p = await getJson<{ versions: string[] }>(`${b.purpur}/v2/purpur`);
    ids = [...(p.versions ?? [])].sort(cmpVersionDesc);
  } else if (software === "vanilla") {
    const m = await getJson<{ versions: { id: string; type: string }[] }>(b.mojang);
    ids = m.versions.filter((v) => v.type === "release").map((v) => v.id);
  } else {
    return { versions: [], latest: null };
  }
  // Velocity only publishes -SNAPSHOT builds; for game servers, snapshots and pre-releases are hidden.
  ids = ids.filter((v) => VERSION.test(v) && (software === "velocity" || !/pre|rc|snapshot/i.test(v)));
  return { versions: ids.slice(0, 80).map((id) => ({ id, java: software === "velocity" ? 21 : javaFor(id) })), latest: ids[0] ?? null };
}

export async function resolve(software: Software, version: string, custom?: { url: string; sha256: string }): Promise<Resolved> {
  const b = bases();
  if (software === "custom") {
    if (!custom) throw new ApiError(400, "validation_failed", "Provide the jar URL and its SHA-256.");
    return { software, version, build: null, url: custom.url, checksum: `sha256:${custom.sha256.toLowerCase()}`, javaVersion: javaFor(version) };
  }
  if (!VERSION.test(version)) throw new ApiError(400, "validation_failed", "Invalid Minecraft version.");
  if (software === "fabric") {
    const [loaders, installers] = await Promise.all([
      getJson<{ loader: { version: string; stable: boolean } }[]>(`${b.fabric}/v2/versions/loader/${encodeURIComponent(version)}`),
      getJson<{ version: string; stable: boolean }[]>(`${b.fabric}/v2/versions/installer`),
    ]);
    const loader = loaders.find((entry) => entry.loader.stable) ?? loaders[0];
    const installer = installers.find((entry) => entry.stable) ?? installers[0];
    if (!loader?.loader.version || !installer?.version || !/^[\w.-]{1,40}$/.test(loader.loader.version) || !/^[\w.-]{1,40}$/.test(installer.version)) {
      throw new ApiError(502, "upstream_error", `Fabric has no stable server loader for Minecraft ${version}.`);
    }
    const url = `${b.fabric}/v2/versions/loader/${encodeURIComponent(version)}/${encodeURIComponent(loader.loader.version)}/${encodeURIComponent(installer.version)}/server/jar`;
    const checksum = await calculateSha256(url);
    return { software, version, build: `${loader.loader.version}+${installer.version}`, url, checksum: `sha256:${checksum}`, javaVersion: javaFor(version) };
  }
  if (software === "forge") {
    if (!isModernForgeGame(version)) throw new ApiError(400, "unsupported_version", "Arcten currently provisions Forge server installers for Minecraft 1.17 and newer, plus calendar-version releases.");
    const data = await getJson<{ promos?: Record<string, string> }>(b.forgePromotions);
    const build = data.promos?.[`${version}-recommended`] ?? data.promos?.[`${version}-latest`];
    if (!build || !/^\d+\.\d+(?:\.\d+)?$/.test(build)) throw new ApiError(404, "version_not_found", `Forge has no promoted installer for Minecraft ${version}.`);
    const coordinate = `${version}-${build}`;
    const url = `${b.forgeMaven}/net/minecraftforge/forge/${coordinate}/forge-${coordinate}-installer.jar`;
    const checksum = await calculateSha256(url, "Forge");
    return { software, version, build, url, checksum: `sha256:${checksum}`, javaVersion: javaFor(version) };
  }
  if (software === "neoforge") {
    const xml = await getText(`${b.neoMaven}/net/neoforged/neoforge/maven-metadata.xml`);
    const parts = version.split(".");
    const expectedMajor = version.startsWith("1.") ? parts[1] : parts[0];
    const expectedMinor = version.startsWith("1.") ? (parts[2] ?? "0") : parts[1];
    const prefix = `${expectedMajor}.${expectedMinor}.`;
    if (!expectedMajor || !expectedMinor || !xml.includes(`<version>${prefix}`)) throw new ApiError(404, "version_not_found", `NeoForge has no installer for Minecraft ${version}.`);
    const neoVersion = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((entry) => entry[1]!)
      .filter((value) => value.startsWith(prefix) && /^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(value))
      .sort(cmpVersionDesc)[0];
    if (!neoVersion) throw new ApiError(404, "version_not_found", `NeoForge has no stable installer for Minecraft ${version}.`);
    const url = `${b.neoMaven}/net/neoforged/neoforge/${neoVersion}/neoforge-${neoVersion}-installer.jar`;
    const checksum = await calculateSha256(url, "NeoForge");
    return { software, version, build: neoVersion, url, checksum: `sha256:${checksum}`, javaVersion: javaFor(version) };
  }
  if (software === "paper" || software === "velocity") {
    const builds = await getJson<{ id: number; channel: string; downloads: Record<string, { url: string; checksums: { sha256: string } }> }[]>(
      `${b.paper}/v3/projects/${software}/versions/${encodeURIComponent(version)}/builds`,
    );
    const list = [...builds].sort((x, y) => y.id - x.id);
    const pick = list.find((x) => x.channel === "STABLE") ?? list[0];
    const dl = pick?.downloads?.["server:default"];
    if (!pick || !dl?.url || !/^[0-9a-f]{64}$/.test(dl.checksums?.sha256 ?? "")) throw new ApiError(502, "upstream_error", `PaperMC has no downloadable ${software === "velocity" ? "Velocity" : "Paper"} build for ${version}.`);
    return { software, version, build: String(pick.id), url: dl.url, checksum: `sha256:${dl.checksums.sha256}`, javaVersion: software === "velocity" ? 21 : javaFor(version) };
  }
  if (software === "purpur") {
    const v = await getJson<{ builds: { latest: string } }>(`${b.purpur}/v2/purpur/${encodeURIComponent(version)}`);
    const build = v.builds?.latest;
    if (!build || !/^\d+$/.test(build)) throw new ApiError(502, "upstream_error", `Purpur has no build for ${version}.`);
    const info = await getJson<{ md5: string }>(`${b.purpur}/v2/purpur/${encodeURIComponent(version)}/${build}`);
    if (!/^[0-9a-f]{32}$/.test(info.md5 ?? "")) throw new ApiError(502, "upstream_error", "Purpur didn't publish a checksum for that build.");
    return { software, version, build, url: `${b.purpur}/v2/purpur/${encodeURIComponent(version)}/${build}/download`, checksum: `md5:${info.md5}`, javaVersion: javaFor(version) };
  }
  // vanilla
  const m = await getJson<{ versions: { id: string; url: string }[] }>(b.mojang);
  const entry = m.versions.find((v) => v.id === version);
  if (!entry) throw new ApiError(404, "version_not_found", `Minecraft ${version} isn't in Mojang's version list.`);
  const meta = await getJson<{ downloads?: { server?: { url: string; sha1: string } }; javaVersion?: { majorVersion: number } }>(entry.url);
  const srv = meta.downloads?.server;
  if (!srv || !/^[0-9a-f]{40}$/.test(srv.sha1)) throw new ApiError(400, "no_server_jar", `Mojang doesn't publish a server jar for ${version}.`);
  const java = meta.javaVersion?.majorVersion;
  return { software, version, build: null, url: srv.url, checksum: `sha1:${srv.sha1}`, javaVersion: java && [8, 11, 17, 21, 25].includes(java) ? java : javaFor(version) };
}

/** Generated launchers and provider installers have no published checksum endpoint.
 * Hash the official HTTPS artifact here; the node independently verifies its copy. */
async function calculateSha256(url: string, provider = "Fabric"): Promise<string> {
  const key = `artifact-sha256:${url}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000 && typeof hit.value === "string") return hit.value;
  let response: Response;
  try {
    response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't download the ${provider} server artifact (${(e as Error).message}).`);
  }
  if (response.status === 404) throw new ApiError(404, "version_not_found", `${provider} doesn't publish an installer for that version.`);
  if (!response.ok) throw new ApiError(502, "upstream_error", `${provider} returned HTTP ${response.status} while preparing the server artifact.`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > 128 * 1024 * 1024) throw new ApiError(502, "upstream_error", `${provider}'s server artifact exceeded the 128 MiB download limit.`);
  const reader = response.body?.getReader();
  if (!reader) throw new ApiError(502, "upstream_error", `${provider} returned an empty server artifact.`);
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > 128 * 1024 * 1024) {
      await reader.cancel();
      throw new ApiError(502, "upstream_error", `${provider}'s server artifact exceeded the 128 MiB download limit.`);
    }
    chunks.push(Buffer.from(next.value));
  }
  const bytes = Buffer.concat(chunks, total);
  if (!bytes.length || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ApiError(502, "upstream_error", `${provider} returned an invalid server artifact archive.`);
  }
  const checksum = createHash("sha256").update(bytes).digest("hex");
  cache.set(key, { at: Date.now(), value: checksum });
  return checksum;
}

async function getText(url: string): Promise<string> {
  let response: Response;
  try { response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10_000) }); }
  catch (e) { throw new ApiError(502, "upstream_unreachable", `Couldn't reach ${new URL(url).host} (${(e as Error).message}).`); }
  if (response.status === 404) throw new ApiError(404, "version_not_found", "That loader version catalogue is unavailable.");
  if (!response.ok) throw new ApiError(502, "upstream_error", `${new URL(url).host} returned HTTP ${response.status}.`);
  const value = await response.text();
  if (value.length > 8 * 1024 * 1024) throw new ApiError(502, "upstream_error", "The upstream version catalogue exceeded 8 MiB.");
  return value;
}

function isModernForgeGame(version: string) {
  const match = /^1\.(\d+)(?:\.(\d+))?$/.exec(version);
  if (match) return Number(match[1]) >= 17;
  const calendar = /^(\d{2})\.\d+(?:\.\d+)?$/.exec(version);
  return !!calendar && Number(calendar[1]) >= 26;
}

function cmpVersionDesc(a: string, b: string) {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
