/**
 * Datapacks in a server's world: finding their folder, checking that a file is one, and looking up the newest
 * version on Modrinth.
 *
 * A datapack doesn't say what it is called or which version it is. So Modrinth has to know the exact file, or a
 * person links it to its page. Datapacks that are folders rather than zips have no checksum and are left alone.
 */
import { newestFirst, PluginSiteError, site, SLUG, tidy, zipTexts, type NewestPlugin } from "./plugin-sites.js";

export const isDatapackFile = (name: string) => /\.zip$/i.test(name);

/**
 * Where a server loads datapacks from, going by its server.properties. Null when the world's name isn't a plain
 * folder inside the server.
 */
export function datapackFolder(properties: string): string | null {
  // As Java reads the file: the last of two settings counts, and a backslash goes before special characters.
  const written = [...properties.matchAll(/^[ \t]*level-name[ \t]*[=:][ \t]*(.*?)[ \t]*\r?$/gm)].at(-1)?.[1];
  const world = written?.replace(/\\(?:u([0-9a-f]{4})|(.))/gi, (_, code?: string, char?: string) => (code ? String.fromCharCode(parseInt(code, 16)) : char!)) || "world";
  const parts = world.replace(/^\.\//, "").split("/");
  if (/[\\\u0000-\u001f\u007f]/.test(world) || parts.some((p) => !p || p === "." || p === ".." || p.startsWith("-"))) return null;
  return `/${parts.join("/")}/datapacks`;
}

/** Whether a file is a zip with a datapack in it. Minecraft only looks for pack.mcmeta at the top. */
export function isDatapack(zip: Buffer): boolean {
  try {
    return zipTexts(zip, ["pack.mcmeta"]).has("pack.mcmeta");
  } catch {
    return false;
  }
}

/** The Modrinth project a web address points at, or null. */
export function datapackFromUrl(address: string): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  const parts = url.pathname.split("/").filter(Boolean);
  return /^https?:$/.test(url.protocol) && /^(www\.)?modrinth\.com$/.test(url.hostname) && ["datapack", "mod", "plugin", "project"].includes(parts[0] ?? "") && SLUG.test(parts[1] ?? "")
    ? parts[1]! : null;
}

/**
 * The newest finished version of a datapack for exactly this Minecraft version, or null when the project is gone.
 * `publishedAt` is what tells which of two versions is newer: some come out more than once under one number, for
 * different Minecraft versions. `projectId` is Modrinth's own id, whatever name was asked for. Throws PluginSiteError.
 */
export async function newestDatapack(projectId: string, gameVersion: string | null): Promise<(NewestPlugin & { projectId: string; publishedAt: string | null }) | null> {
  const id = encodeURIComponent(projectId), known = /^\d+\.\d+(\.\d+)?$/.test(gameVersion ?? "");
  const query = new URLSearchParams({ loaders: '["datapack"]', include_changelog: "false", game_versions: JSON.stringify([gameVersion]) });
  const [project, versions] = await Promise.all([site.modrinthProject(id), known ? site.modrinthVersions(id, query) : []]);
  if (!project) return null;
  const about = { projectId: project.id ?? projectId, title: tidy(project.title, 120) ?? projectId, url: `https://modrinth.com/datapack/${encodeURIComponent(project.slug ?? projectId)}`, icon: site.modrinthIcon(project.icon_url) };
  const v = newestFirst(versions ?? [])[0];
  if (!v) {
    return { ...about, version: null, versionId: null, publishedAt: null, download: null,
      note: known ? `It has no finished datapack for Minecraft ${gameVersion} yet.` : "Arcten doesn't know this server's Minecraft version yet, so it can't choose a version." };
  }
  const zips = v.files.filter((f) => isDatapackFile(f.filename)), file = zips.find((f) => f.primary) ?? zips[0];
  const ok = file?.hashes.sha512 && site.modrinthFile(file.url);
  return {
    ...about, version: tidy(v.version_number, 100), versionId: v.id, publishedAt: v.date_published,
    download: ok ? { url: file.url, fileName: file.filename, checksum: { algorithm: "sha512", value: file.hashes.sha512! } } : null,
    note: ok ? null : "Modrinth has no zip for it that Arcten can check.",
  };
}

/** Fetch a datapack and check that it is the file Modrinth describes. Throws PluginSiteError. */
export async function fetchDatapack(download: NonNullable<NewestPlugin["download"]>): Promise<Buffer> {
  const zip = await site.download("Modrinth", download.url, download.checksum);
  if (!isDatapack(zip)) throw new PluginSiteError("Modrinth sent something that isn't a datapack, so it wasn't installed.");
  return zip;
}
