/**
 * Looks through the files on every Minecraft server for malware once a day, Arcten's own servers and those at a
 * hosting provider. Which files, and what for, is in @arcten/core/server-files. Plugins are left out where
 * provider-plugins.ts looks at them. It never changes anything on a server.
 *
 * A server can have hundreds of folders, and a provider takes a second or so for each. So a check runs for a few
 * minutes at a time, notes which folders are left, and goes on with them the next time.
 */
import { createHash } from "node:crypto";
import type postgres from "postgres";
import { MAX_NODE_FILE_BYTES, ServerControl } from "@arcten/core/server-control";
import { MAX_PLUGIN_JAR_BYTES, pluginPlatform } from "@arcten/core/plugin-sites";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { FILE_SCAN_VERSION, isCheckedFile, isCheckedFolder, scanFile } from "@arcten/core/server-files";

const NEXT_CHECK = "24 hours", RETRY = "30 minutes";
/** How long one run may take. It ends after the file it is at. */
const RUN_MS = 2 * 60_000;
/** Folders looked in per check. A server with more is said to be checked in part. */
const MAX_FOLDERS = 5000;
/** A node sends no more than this many of a folder's entries. */
const FULL_FOLDER = 2000;
/** A check that is still not done after this long begins again, as what it saw first is old by now. */
const TOO_OLD = "2 days";

interface Folder { path: string; world: boolean }
interface Due {
  id: string; connection_id: string | null; external_server_id: string; external_software: string | null;
  started_at: Date | null; folders: Folder[]; folders_seen: number; left_out: boolean;
}

export function serverFileChecker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}, { runMs = RUN_MS, maxFolders = MAX_FOLDERS } = {}) {
  const servers = new ServerControl(sql, runner, publish);

  /** Look in one folder. Returns the folders in it to look in later, and whether something had to be left out. */
  async function checkFolder(b: Due, dir: Folder): Promise<{ folders: Folder[]; leftOut: boolean }> {
    const entries = await servers.listFiles(b.connection_id, b.external_server_id, dir.path);
    const at = (name: string) => `${dir.path === "/" ? "" : dir.path}/${name}`;
    const world = dir.world || entries.some((e) => !e.isDirectory && e.name === "level.dat");
    // Where the plugin checks look, they are the ones to tell people.
    const covered = dir.path === "/plugins" && pluginPlatform(b.external_software ?? "") !== null;
    const files = entries.filter((e) => !e.isDirectory && e.size !== 0 && isCheckedFile(e.name) && !(covered && /\.jar$/i.test(e.name)));
    // Deleted since, or moved.
    await sql`DELETE FROM external_server_files WHERE binding_id = ${b.id} AND regexp_replace(path, '/[^/]*$', '') = ${dir.path === "/" ? "" : dir.path} AND NOT (path = ANY(${files.map((f) => at(f.name))}))`;
    const known = new Map((await sql<{ path: string; file_size: string | null; file_modified: string | null; scan_version: number }[]>`
      SELECT path, file_size, file_modified, scan_version FROM external_server_files WHERE binding_id = ${b.id} AND path = ANY(${files.map((f) => at(f.name))}) AND sha512 IS NOT NULL`).map((f) => [f.path, f]));
    const most = b.connection_id ? MAX_PLUGIN_JAR_BYTES : Math.min(MAX_PLUGIN_JAR_BYTES, MAX_NODE_FILE_BYTES);
    for (const f of files) {
      const path = at(f.name), old = known.get(path);
      if (old && old.scan_version === FILE_SCAN_VERSION && f.size !== null && Number(old.file_size) === f.size && old.file_modified === f.modifiedAt) {
        await sql`UPDATE external_server_files SET seen_at = now() WHERE binding_id = ${b.id} AND path = ${path}`;
        continue;
      }
      let file: Buffer | null = null, error: string | null = null;
      if ((f.size ?? 0) > most) error = `This file is over ${Math.round(most / 1024 / 1024)} MB, so Arcten doesn't read it.`;
      else try {
        const { stream } = await servers.downloadFile(b.connection_id, b.external_server_id, path, most);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        file = Buffer.concat(chunks);
      } catch (err) {
        if (err instanceof RunnerError && err.code === "not_found") continue;
        // The whole server is out of reach: go on from here later.
        if (err instanceof RunnerError && ["runner_unavailable", "timeout", "busy"].includes(err.code)) throw err;
        error = "This file couldn't be read.";
      }
      const scan = file && await scanFile(path, file);
      await sql`
        INSERT INTO external_server_files (binding_id, path, file_size, file_modified, sha512, scan_version, scan_result, scan_signs, error)
        VALUES (${b.id}, ${path}, ${f.size}, ${f.modifiedAt}, ${file && createHash("sha512").update(file).digest("hex")}, ${FILE_SCAN_VERSION}, ${scan?.result ?? null}, ${scan?.signs ?? []}, ${error})
        ON CONFLICT (binding_id, path) DO UPDATE SET file_size = excluded.file_size, file_modified = excluded.file_modified, sha512 = excluded.sha512, scan_version = excluded.scan_version,
          scan_result = excluded.scan_result, scan_signs = excluded.scan_signs, error = excluded.error, seen_at = now()`;
    }
    return {
      folders: entries.filter((e) => e.isDirectory && isCheckedFolder(at(e.name), world)).map((e) => ({ path: at(e.name), world: world && /^(DIM-?\d+|dimensions)$/.test(e.name) || dir.world })),
      leftOut: entries.length >= FULL_FOLDER && !b.connection_id,
    };
  }

  return async function checkServerFiles(): Promise<Record<string, number>> {
    await sql`
      INSERT INTO external_server_file_checks (binding_id) SELECT id FROM external_server_bindings b
      WHERE b.connection_id IS NULL OR EXISTS (SELECT 1 FROM hosting_provider_connections c WHERE c.id = b.connection_id AND c.status = 'connected') ON CONFLICT DO NOTHING`;
    // One that is under way goes first, so a check doesn't take days when there are many servers.
    const [b] = await sql<Due[]>`
      SELECT b.id, b.connection_id, b.external_server_id, b.external_software, k.folders, k.folders_seen, k.left_out,
             CASE WHEN k.started_at > now() - ${TOO_OLD}::interval THEN k.started_at END AS started_at
      FROM external_server_file_checks k JOIN external_server_bindings b ON b.id = k.binding_id
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE k.check_after <= now() AND (b.connection_id IS NULL OR c.status = 'connected') AND b.last_seen_at > now() - interval '10 minutes'
      ORDER BY k.started_at NULLS LAST, k.check_after LIMIT 1`;
    if (!b) return { checked: 0 };
    if (!b.started_at) {
      b.folders = [{ path: "/", world: false }]; b.folders_seen = 0; b.left_out = false;
      const [row] = await sql<{ started_at: Date }[]>`
        UPDATE external_server_file_checks SET started_at = now(), folders = ${sql.json(b.folders as never)}, folders_seen = 0, left_out = false WHERE binding_id = ${b.id} RETURNING started_at`;
      if (!row) return { checked: 0 };
      b.started_at = row.started_at;
    }
    const end = Date.now() + runMs;
    try {
      do {
        const dir = b.folders[0];
        if (!dir) break;
        let found: Awaited<ReturnType<typeof checkFolder>> = { folders: [], leftOut: false };
        try {
          found = await checkFolder(b, dir);
        } catch (err) {
          if (!(err instanceof RunnerError)) throw err;
          // A folder that was deleted since, or one that can't be read, must not stop the rest. Without the main folder there is nothing to check.
          if (dir.path === "/" || ["runner_unavailable", "timeout", "busy"].includes(err.code)) throw err;
          if (err.code !== "not_found") found.leftOut = true;
        }
        const room = Math.max(0, maxFolders - b.folders_seen - b.folders.length);
        b.left_out ||= found.leftOut || found.folders.length > room;
        b.folders = [...b.folders.slice(1), ...found.folders.slice(0, room)];
        b.folders_seen++;
        await sql`UPDATE external_server_file_checks SET folders = ${sql.json(b.folders as never)}, folders_seen = ${b.folders_seen}, left_out = ${b.left_out}, error = NULL WHERE binding_id = ${b.id}`;
      } while (b.folders.length && Date.now() < end);
    } catch (err) {
      const why = err instanceof RunnerError ? err.message.slice(0, 300) : "The check failed.";
      await sql`UPDATE external_server_file_checks SET error = ${why}, check_after = now() + ${RETRY}::interval WHERE binding_id = ${b.id}`;
      if (!(err instanceof RunnerError)) throw err;
      return { checked: 0, failed: 1 };
    }
    if (b.folders.length) return { checked: 0, folders: b.folders_seen };
    // What this check didn't see is gone. A file in a folder that was left out may still be there, so its finding stays.
    if (!b.left_out) await sql`DELETE FROM external_server_files WHERE binding_id = ${b.id} AND seen_at < ${b.started_at}`;
    // Someone who asked for a check while this one ran gets another.
    await sql`
      UPDATE external_server_file_checks SET checked_at = now(), complete = ${!b.left_out}, started_at = NULL, folders = '[]', error = NULL,
        check_after = CASE WHEN asked_at > started_at THEN now() ELSE now() + ${NEXT_CHECK}::interval END WHERE binding_id = ${b.id}`;
    return { checked: 1, folders: b.folders_seen };
  };
}
