/**
 * Plugin/mod update detection and application for Minecraft servers.
 *
 * Modrinth jars are recognised by SHA-512 (so a jar uploaded by hand is matched too); SpigotMC jars
 * are tracked from their Arcten install. A check records the newest compatible version per jar.
 * Updating installs the new jar beside the old one and then removes the old file: the running JVM
 * keeps its open copy, so the server is never disturbed and the new version loads on next restart.
 */
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";
import { getVersion, identifyByHashes, latestByHashes, pluginDir, projectInfo, supportsPlugins } from "./modrinth.js";
import { resolveSpigotDownload, spigotFilename, spigotLatestVersion, spigotResource } from "./spiget.js";
import type { Row } from "./routes/minecraft-common.js";

type RunOp = <T>(r: Row, kind: string, params: Record<string, unknown>, userId: string | null, opts?: { timeoutS?: number; scrub?: boolean }) => Promise<T>;
export interface ListedJar { name: string; size: number; modifiedUnixMs: number; sha512?: string }

export interface PluginRow {
  server_id: string; filename: string; sha512: string | null; source: "modrinth" | "spigot"; project_id: string; project_title: string | null; icon_url: string | null;
  version_id: string; version_number: string | null; latest_version_id: string | null; latest_version_number: string | null;
  auto_update: boolean; applied_at: Date | null; last_error: string | null; checked_at: Date | null;
}

export const hasUpdate = (p: PluginRow) => !!p.latest_version_id && p.latest_version_id !== p.version_id;

export function pluginUpdates(sql: Sql, runOp: RunOp) {
  async function listJars(r: Row, userId: string | null): Promise<ListedJar[]> {
    const res = await runOp<{ plugins: ListedJar[] }>(r, "mc.plugins.list", { dir: pluginDir(r.software), hashes: true }, userId, { timeoutS: 30 });
    return res.plugins;
  }

  async function rows(serverId: string) {
    return sql<PluginRow[]>`SELECT * FROM mc_plugins WHERE server_id = ${serverId} ORDER BY filename`;
  }

  /** Records a jar Arcten just installed (keeps the auto-update choice of the jar it replaced). */
  async function record(r: Row, p: Omit<PluginRow, "server_id" | "auto_update" | "applied_at" | "last_error" | "checked_at" | "latest_version_id" | "latest_version_number"> & { autoUpdate?: boolean; replaced?: string }) {
    const [prev] = p.replaced ? await sql<{ auto_update: boolean }[]>`SELECT auto_update FROM mc_plugins WHERE server_id = ${r.id} AND filename = ${p.replaced}` : [];
    const auto = p.autoUpdate ?? prev?.auto_update ?? !!r.plugin_auto_update;
    if (p.replaced && p.replaced !== p.filename) await sql`DELETE FROM mc_plugins WHERE server_id = ${r.id} AND filename = ${p.replaced}`;
    await sql`
      INSERT INTO mc_plugins (server_id, filename, sha512, source, project_id, project_title, icon_url, version_id, version_number,
                              latest_version_id, latest_version_number, auto_update, applied_at, last_error, checked_at, updated_at)
      VALUES (${r.id}, ${p.filename}, ${p.sha512}, ${p.source}, ${p.project_id}, ${p.project_title}, ${p.icon_url}, ${p.version_id}, ${p.version_number},
              ${p.version_id}, ${p.version_number}, ${auto}, ${p.replaced ? new Date() : null}, NULL, now(), now())
      ON CONFLICT (server_id, filename) DO UPDATE SET sha512 = EXCLUDED.sha512, source = EXCLUDED.source, project_id = EXCLUDED.project_id,
        project_title = EXCLUDED.project_title, icon_url = EXCLUDED.icon_url, version_id = EXCLUDED.version_id, version_number = EXCLUDED.version_number,
        latest_version_id = EXCLUDED.latest_version_id, latest_version_number = EXCLUDED.latest_version_number,
        auto_update = EXCLUDED.auto_update, applied_at = EXCLUDED.applied_at, last_error = NULL, checked_at = now(), updated_at = now()`;
  }

  /** Re-identifies the server's jars and refreshes the newest version for each. Applies automatic updates. */
  async function check(r: Row, userId: string | null, opts: { applyAuto?: boolean } = {}) {
    if (!supportsPlugins(r.software)) return { checked: 0, updates: 0, applied: [] as string[], errors: [] as string[] };
    const jars = await listJars(r, userId);
    const names = new Set(jars.map((j) => j.name));
    const existing = await rows(r.id);
    const gone = existing.filter((p) => !names.has(p.filename)).map((p) => p.filename);
    if (gone.length) await sql`DELETE FROM mc_plugins WHERE server_id = ${r.id} AND filename IN ${sql(gone)}`;
    const byName = new Map(existing.map((p) => [p.filename, p]));
    const errors: string[] = [];

    // Modrinth: identify every jar that isn't a tracked SpigotMC jar.
    const hashed = jars.filter((j) => j.sha512 && byName.get(j.name)?.source !== "spigot");
    if (hashed.length) {
      try {
        const hashes = hashed.map((j) => j.sha512!);
        const [current, latest] = await Promise.all([identifyByHashes(hashes), latestByHashes(hashes, r.software, r.mc_version)]);
        const projects = await projectInfo(Object.values(current).map((m) => m.projectId)).catch(() => ({} as Awaited<ReturnType<typeof projectInfo>>));
        for (const j of hashed) {
          const cur = current[j.sha512!];
          if (!cur) {
            // No longer (or never) a Modrinth jar: forget a stale Modrinth record for this filename.
            if (byName.get(j.name)?.source === "modrinth") await sql`DELETE FROM mc_plugins WHERE server_id = ${r.id} AND filename = ${j.name}`;
            continue;
          }
          const next = latest[j.sha512!];
          const prev = byName.get(j.name);
          await sql`
            INSERT INTO mc_plugins (server_id, filename, sha512, source, project_id, project_title, icon_url, version_id, version_number,
                                    latest_version_id, latest_version_number, auto_update, checked_at, last_error)
            VALUES (${r.id}, ${j.name}, ${j.sha512!}, 'modrinth', ${cur.projectId}, ${projects[cur.projectId]?.title ?? prev?.project_title ?? null}, ${projects[cur.projectId]?.iconUrl ?? prev?.icon_url ?? null},
                    ${cur.version.id}, ${cur.version.versionNumber}, ${next?.version.id ?? cur.version.id}, ${next?.version.versionNumber ?? cur.version.versionNumber},
                    ${prev?.auto_update ?? !!r.plugin_auto_update}, now(), NULL)
            ON CONFLICT (server_id, filename) DO UPDATE SET sha512 = EXCLUDED.sha512, source = 'modrinth', project_id = EXCLUDED.project_id,
              project_title = EXCLUDED.project_title, icon_url = EXCLUDED.icon_url, version_id = EXCLUDED.version_id, version_number = EXCLUDED.version_number,
              latest_version_id = EXCLUDED.latest_version_id, latest_version_number = EXCLUDED.latest_version_number, checked_at = now(), last_error = NULL`;
        }
      } catch (e) {
        errors.push(`Modrinth: ${(e as Error).message}`);
      }
    }

    // SpigotMC: only jars Arcten installed (Spiget publishes no hashes to match others by).
    for (const p of existing.filter((x) => x.source === "spigot" && names.has(x.filename))) {
      try {
        const v = await spigotLatestVersion(Number(p.project_id));
        // Plugins installed before Arcten kept logos.
        const icon = p.icon_url ?? await spigotResource(Number(p.project_id)).then((x) => x.iconUrl, () => null);
        await sql`UPDATE mc_plugins SET icon_url = ${icon}, latest_version_id = ${v.id}, latest_version_number = ${v.name}, checked_at = now(), last_error = NULL
                  WHERE server_id = ${r.id} AND filename = ${p.filename}`;
      } catch (e) {
        const msg = (e as Error).message.slice(0, 500);
        errors.push(`${p.project_title ?? p.filename}: ${msg}`);
        await sql`UPDATE mc_plugins SET last_error = ${msg}, checked_at = now() WHERE server_id = ${r.id} AND filename = ${p.filename}`;
      }
    }
    await sql`UPDATE minecraft_servers SET plugins_checked_at = now() WHERE id = ${r.id}`;

    const after = await rows(r.id);
    const applied: string[] = [];
    if (opts.applyAuto) {
      for (const p of after.filter((x) => x.auto_update && hasUpdate(x))) {
        try { applied.push((await update(r, p, userId)).filename); }
        catch (e) {
          const msg = (e as Error).message.slice(0, 500);
          errors.push(`${p.project_title ?? p.filename}: ${msg}`);
          await sql`UPDATE mc_plugins SET last_error = ${msg} WHERE server_id = ${r.id} AND filename = ${p.filename}`;
        }
      }
    }
    return { checked: jars.length, updates: after.filter(hasUpdate).length - applied.length, applied, errors };
  }

  /** Installs the newest version of a tracked jar, then removes the old file. */
  async function update(r: Row, p: PluginRow, userId: string | null): Promise<{ filename: string; version: string }> {
    if (!hasUpdate(p)) throw new ApiError(409, "up_to_date", "This plugin is already on the newest version Arcten knows of. Check for updates first.");
    const dir = pluginDir(r.software);
    if (p.source === "modrinth") {
      const v = await getVersion(p.latest_version_id!);
      if (!v.file) throw new ApiError(409, "no_file", "The newest Modrinth version has no downloadable file with a checksum.");
      await runOp(r, "mc.plugins.install", { dir, url: v.file.url, checksum: `sha512:${v.file.sha512}`, filename: v.file.filename }, userId, { timeoutS: 120 });
      if (v.file.filename !== p.filename) await runOp(r, "mc.plugins.delete", { dir, filename: p.filename }, userId, { timeoutS: 15 });
      await record(r, { filename: v.file.filename, sha512: v.file.sha512, source: "modrinth", project_id: p.project_id, project_title: p.project_title, icon_url: p.icon_url,
        version_id: v.id, version_number: v.versionNumber, replaced: p.filename });
      return { filename: v.file.filename, version: v.versionNumber };
    }
    const id = Number(p.project_id);
    const [res, latest] = await Promise.all([spigotResource(id), spigotLatestVersion(id)]);
    if (!res.installable) throw new ApiError(409, "spigot_not_installable", res.reason ?? "This SpigotMC resource can't be downloaded automatically.");
    const dl = await resolveSpigotDownload(id);
    const filename = spigotFilename(res.name, latest.name, id);
    await runOp(r, "mc.plugins.install", { dir, url: dl.url, checksum: `sha512:${dl.sha512}`, filename }, userId, { timeoutS: 120 });
    if (filename !== p.filename) await runOp(r, "mc.plugins.delete", { dir, filename: p.filename }, userId, { timeoutS: 15 });
    await record(r, { filename, sha512: dl.sha512, source: "spigot", project_id: String(id), project_title: res.name, icon_url: res.iconUrl, version_id: latest.id, version_number: latest.name, replaced: p.filename });
    return { filename, version: latest.name };
  }

  return { listJars, rows, record, check, update };
}
