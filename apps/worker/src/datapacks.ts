/**
 * The datapack side of plugin updates (see provider-plugins.ts): where a server keeps them, their newest
 * versions, and putting one in place of another.
 *
 * A new version takes over the old one's file name. Minecraft remembers by that name which datapacks are on and
 * in what order, so under another name the update would count as a new datapack.
 */
import type postgres from "postgres";
import { datapackFolder, fetchDatapack, newestDatapack } from "@arcten/core/datapacks";
import { modrinthByChecksum, PluginSiteError } from "@arcten/core/plugin-sites";
import { RunnerError } from "@arcten/core/provider-runner";
import type { ServerControl } from "@arcten/core/server-control";

interface Target { connection_id: string | null; external_server_id: string }
const why = (err: unknown) => (err instanceof RunnerError ? err.message.slice(0, 200) : "");

/** The folder this server loads datapacks from. Throws when it can't be told. */
export async function findDatapackFolder(servers: ServerControl, b: Target): Promise<string> {
  const { stream } = await servers.downloadFile(b.connection_id, b.external_server_id, "/server.properties", 256 * 1024);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const folder = datapackFolder(Buffer.concat(chunks).toString("utf8"));
  if (!folder) throw new PluginSiteError("The world's name in server.properties isn't a plain folder, so Arcten doesn't look for datapacks.");
  return folder;
}

/** Match each datapack on a server to its Modrinth page and look up the newest version there. Returns what went wrong, if anything. */
export async function lookUpDatapacks(sql: postgres.Sql, b: { id: string; organization_id: string; game_version: string | null }, each: <T>(items: readonly T[], work: (item: T) => Promise<void>) => Promise<void>): Promise<string | null> {
  const packs = await sql<{ file_name: string; sha512: string | null; version: string | null; project_id: string | null; installed_version_id: string | null; matched_by: string | null; link: string | null }[]>`
    SELECT p.file_name, p.sha512, p.version, p.project_id, p.installed_version_id, p.matched_by, l.project_id AS link FROM external_server_plugins p
    LEFT JOIN external_plugin_links l ON l.organization_id = ${b.organization_id} AND l.plugin_name = lower(p.plugin_name) AND l.site = 'modrinth'
    WHERE p.binding_id = ${b.id} AND p.kind = 'datapack' AND p.plugin_name IS NOT NULL ORDER BY p.file_name`;
  let known: Awaited<ReturnType<typeof modrinthByChecksum>>;
  try {
    known = await modrinthByChecksum(packs.flatMap((p) => p.sha512 ?? []));
  } catch (err) {
    // What was found before stays until Modrinth answers again.
    if (err instanceof PluginSiteError) return err.message;
    throw err;
  }
  let problem: string | null = null;
  await each(packs, async (p) => {
    const file = p.sha512 ? known.get(p.sha512) : undefined;
    const project = p.link ?? file?.projectId ?? null, by = p.link ? "link" : "checksum";
    // Linked to another project than the one the file is from: its version there says nothing.
    const mine = file && (!p.link || file.projectId === p.link) ? file : null;
    const where = sql`WHERE binding_id = ${b.id} AND file_name = ${p.file_name}`;
    if (!project) {
      await sql`
        UPDATE external_server_plugins
        SET site = NULL, project_id = NULL, matched_by = NULL, installed_version_id = NULL, version = NULL, project_title = NULL, project_url = NULL, icon_url = NULL,
            latest_version = NULL, latest_version_id = NULL, update_available = false, installable = false, note = NULL, error = NULL ${where}`;
      return;
    }
    try {
      const newest = await newestDatapack(project, b.game_version);
      // A link can hold the project's name, while the file is known by the project's id. The page settles whether they are the same.
      const same = mine ?? (file && newest && newest.projectId === file.projectId ? file : null);
      const update = !!newest?.versionId && (same ? newest.versionId !== same.versionId && newest.publishedAt! > (same.publishedAt ?? "") : true);
      await sql`
        UPDATE external_server_plugins
        SET site = 'modrinth', project_id = ${project}, matched_by = ${by}, installed_version_id = ${same?.versionId ?? null}, version = ${same?.version ?? null},
            project_title = ${newest?.title ?? null}, project_url = ${newest?.url ?? null}, icon_url = ${newest?.icon ?? null}, latest_version = ${newest?.version ?? null},
            latest_version_id = ${newest?.versionId ?? null}, update_available = ${update}, installable = ${!!newest?.download},
            note = ${newest?.note ?? (update && !same ? "Modrinth doesn't know this exact file, so Arcten can't tell which version it is. It may be newer, or changed by hand." : null)},
            error = ${newest ? null : "The page this datapack was matched to is gone."} ${where}`;
    } catch (err) {
      if (!(err instanceof PluginSiteError)) throw err;
      problem = err.message;
      await sql`UPDATE external_server_plugins SET error = ${err.message} ${where}`;
    }
  });
  return problem;
}

/**
 * Put `zip`, or a file that is already on the server, in place of a datapack. The old one is moved to `aside`.
 * The new one goes in under a name Minecraft doesn't look at first, so the server is without the datapack for a
 * moment at most, and a running server keeps reading the old file it has open.
 */
export async function replaceDatapack(servers: ServerControl, b: Target, folder: string, name: string, from: Buffer | string, aside: string): Promise<void> {
  const at = `${folder}/${name}`, ready = typeof from === "string" ? from : `${at}.new`;
  const move = (a: string, z: string) => servers.moveFile(b.connection_id, b.external_server_id, a, z);
  const here = async () => (await servers.listFiles(b.connection_id, b.external_server_id, folder).catch(() => null))?.some((e) => e.name === name) ?? null;
  const tidyUp = async () => { if (typeof from !== "string") await servers.deleteFile(b.connection_id, b.external_server_id, ready).catch(() => {}); };
  if (typeof from !== "string") {
    try {
      await servers.uploadFile(b.connection_id, b.external_server_id, ready, from);
    } catch (err) {
      await tidyUp();
      throw err;
    }
  }
  try {
    await move(at, aside);
  } catch (err) {
    // It may have moved although the answer was lost. Only the folder can tell.
    const still = await here();
    if (still !== false) {
      if (still) await tidyUp();
      throw new PluginSiteError(still ? `The old file couldn't be moved aside, so nothing was changed. ${why(err)}`.trim()
        : `Arcten lost contact while it replaced ${name}. Check in Files that it is in ${folder} before the server restarts. The old one may be at ${aside}. ${why(err)}`.trim());
    }
  }
  try {
    await move(ready, at);
  } catch (err) {
    if (await here()) return;
    const back = await move(aside, at).then(() => true, () => here());
    if (back) await tidyUp();
    throw new PluginSiteError(back ? `The new file couldn't be put in place, so the old one was put back. ${why(err)}`.trim()
      : `${name} is missing now. Move it back from ${aside} to ${folder} in Files before the server restarts. ${why(err)}`.trim());
  }
}

/** The version a person approved, fetched and checked. */
export async function approvedDatapack(projectId: string, gameVersion: string | null, versionId: string, to: string): Promise<Buffer> {
  const newest = await newestDatapack(projectId, gameVersion);
  if (newest?.versionId !== versionId) throw new PluginSiteError(`${newest?.version ?? "Another version"} has replaced ${to} since this was approved. Approve it again to install that one.`);
  if (!newest.download) throw new PluginSiteError(newest.note ?? "Arcten can't download this datapack.");
  return fetchDatapack(newest.download);
}
