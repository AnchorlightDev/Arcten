/**
 * Plugin updates for Minecraft servers: Arcten's own and those at a hosting provider.
 *
 * providerPluginChecker looks at each server a few times a day. It lists the plugins folder, reads the jars
 * that are new or have changed, works out where each one comes from (see @arcten/core/plugin-sites), and
 * asks that site for the newest version. It never changes anything on a server itself. For plugins set to
 * update by themselves it queues the new version, which then loads at the next restart.
 *
 * providerPluginInstaller carries out queued updates, most of them approved by a person. The new jar goes up before the old one is
 * removed, so a failure never leaves a server without the plugin. A server loads plugins when it starts, so
 * the update can end in a restart: after a warning now, or at the server's quiet time.
 *
 * The jar an update replaced is moved aside on the server, one per plugin, so a person can undo the update.
 * providerPluginWatcher reads the server's log once it has started with a new version and notes a plugin
 * that didn't load, or a server that didn't come back.
 *
 * Datapacks are kept in the same list and updated the same way, where datapacks.ts doesn't say otherwise.
 *
 * Every file the checker reads and the installer fetches is also looked through for signs of malware (see
 * @arcten/core/plugin-malware). Known malware is never installed.
 *
 * Both also look after the Arcten plugin and spark (see @arcten/core/companion): where a person turned that
 * on, the checker queues whichever is missing or out of date, and the installer puts it on the server.
 */
import { createHash, randomUUID } from "node:crypto";
import type postgres from "postgres";
import { COMPANION_FILE, COMPANION_VERSION, companionItems, companionJar, companionUnsupported, fetchSpark, isCompanionJar, isSparkJar } from "@arcten/core/companion";
import { isDatapack, isDatapackFile } from "@arcten/core/datapacks";
import { ownBuildByName, pluginGitHub, versionIn, type OwnBuilds } from "@arcten/core/plugin-github";
import { scanPlugin, SCAN_VERSION, type ScanResult } from "@arcten/core/plugin-malware";
import { ServerControl, serverAudit } from "@arcten/core/server-control";
import { ProviderRunnerClient, RunnerError, type RunnerFileEntry } from "@arcten/core/provider-runner";
import { SERVER_LOG } from "@arcten/core/provider-software";
import {
  fetchPlugin, hangarByChecksum, isPluginUpdate, MAX_PLUGIN_JAR_BYTES, modrinthByChecksum, newestPlugin, newJarName, pluginPlatform, pluginRefFromUrl,
  PluginSiteError, readPluginJar, type NewestPlugin, type PluginPlatform, type PluginRef,
} from "@arcten/core/plugin-sites";
import { approvedDatapack, findDatapackFolder, lookUpDatapacks, replaceDatapack } from "./datapacks.js";

const FOLDER = "/plugins";
/** Where the jar an update replaced is kept, so the update can be undone. Outside the plugins folder, so no server ever loads it. */
export const OLD_FOLDER = "/arcten-old-plugins";
/** Servers looked at per run, and jars read or looked up at once. The provider's service only runs four commands at a time, and countdowns need some of them. */
const BATCH = 2, AT_ONCE = 2;
const NEXT_CHECK = "6 hours", RETRY = "30 minutes";
/** An install that has got no further for this long was cut off, by the worker being stopped for instance. */
const STUCK_AFTER = "15 minutes";
/** A quiet time missed by more than this (the worker was off) isn't quiet any more. */
const QUIET_FOR = "1 hour";

const isJar = (e: RunnerFileEntry) => !e.isDirectory && /\.jar$/i.test(e.name);
const sum = (algorithm: "sha512" | "sha256", jar: Buffer) => createHash(algorithm).update(jar).digest("hex");

/** Run `work` on every item, a few at a time. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

interface PluginRow {
  file_name: string; file_size: number | string | null; file_modified: string | null; sha512: string | null; sha256: string | null;
  plugin_name: string | null; version: string | null; website: string | null;
  site: PluginRef["site"] | null; project_id: string | null; installed_version_id: string | null; matched_by: "checksum" | "website" | "link" | "account" | null;
  auto_update: boolean; scan_version: number | null;
}

async function readJar(servers: ServerControl, connectionId: string | null, serverId: string, name: string, folder = FOLDER): Promise<Buffer> {
  const { stream } = await servers.downloadFile(connectionId, serverId, `${folder}/${name}`, MAX_PLUGIN_JAR_BYTES);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function providerPluginChecker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}, github = pluginGitHub(sql, null)) {
  const servers = new ServerControl(sql, runner, publish);
  /** A panel update restarts the worker, and may bring a new version of the Arcten plugin. */
  const started = new Date();

  const scanned = (scan: ScanResult) => sql`scan_version = ${SCAN_VERSION}, scan_result = ${scan.result}, scan_signs = ${scan.signs}`;

  /** Bring the list of plugins in line with the server's folder. Returns why some jars couldn't be read, if any. */
  async function readFolder(b: Due, platform: PluginPlatform, since: Date): Promise<string | null> {
    const files = await servers.listFiles(b.connection_id, b.external_server_id, FOLDER), jars = files.filter(isJar);
    // Plugins a schedule turned off, whose jar has since been deleted or renamed by hand. One noted just now may still be on its way there.
    await sql`DELETE FROM external_disabled_plugins WHERE binding_id = ${b.id} AND disabled_at < now() - interval '10 minutes' AND NOT (file_name || '.disabled' = ANY(${files.map((f) => f.name)}))`;
    return readFiles(b, "plugin", FOLDER, jars, since, (jar, name) => {
      const info = readPluginJar(jar, platform);
      return info && { name: info.name, version: info.version ?? versionIn(name), website: info.website };
    });
  }

  /** The same for the datapacks in the server's world. A world that isn't there yet has none. */
  async function readDatapacks(b: Due, since: Date): Promise<string | null> {
    let folder: string, files: RunnerFileEntry[] = [];
    try {
      folder = await findDatapackFolder(servers, b);
      files = await servers.listFiles(b.connection_id, b.external_server_id, folder);
    } catch (err) {
      // Anything else, a download that was cut off included, must not stop the plugins from being updated.
      if (!(err instanceof RunnerError && err.code === "not_found")) return `The datapacks couldn't be read. ${err instanceof RunnerError || err instanceof PluginSiteError ? err.message.slice(0, 200) : ""}`.trim();
      folder = "";
    }
    // A datapack has no name of its own. Its page gives it one, and its version.
    return readFiles(b, "datapack", folder, files.filter((e) => !e.isDirectory && isDatapackFile(e.name)), since, (zip, name) => (isDatapack(zip) ? { name, version: null, website: null } : null));
  }

  async function readFiles(b: Due, kind: "plugin" | "datapack", folder: string, jars: RunnerFileEntry[], since: Date, describe: (file: Buffer, name: string) => { name: string; version: string | null; website: string | null } | null): Promise<string | null> {
    const known = new Map((await sql<PluginRow[]>`SELECT * FROM external_server_plugins WHERE binding_id = ${b.id} AND kind = ${kind}`).map((p) => [p.file_name, p]));
    const names = jars.map((j) => j.name);
    // A file being replaced is out of its folder for a moment. When an update ran since this check began, the next check decides.
    await sql`
      DELETE FROM external_server_plugins WHERE binding_id = ${b.id} AND kind = ${kind} AND NOT (file_name = ANY(${names}))
        AND NOT EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = ${b.id} AND (u.status = 'installing' OR u.installed_at >= ${since}))`;
    let problem: string | null = null;
    await each(jars, async (j) => {
      const old = known.get(j.name);
      const same = old?.sha512 && old.scan_version === SCAN_VERSION && Number(old.file_size) === j.size && (old.file_modified === null || old.file_modified === j.modifiedAt);
      if (same) {
        if (old.file_modified !== j.modifiedAt) await sql`UPDATE external_server_plugins SET file_modified = ${j.modifiedAt} WHERE binding_id = ${b.id} AND file_name = ${j.name}`;
        return;
      }
      let jar: Buffer | null = null;
      if ((j.size ?? 0) <= MAX_PLUGIN_JAR_BYTES) {
        try {
          jar = await readJar(servers, b.connection_id, b.external_server_id, j.name, folder);
        } catch (err) {
          problem = `${j.name} couldn't be read. ${err instanceof RunnerError ? err.message.slice(0, 200) : ""}`.trim();
        }
      }
      const info = jar && describe(jar, j.name);
      const sha512 = jar && sum("sha512", jar), scan = jar && await scanPlugin(jar);
      if (old && sha512 !== null && sha512 === old.sha512) {
        await sql`UPDATE external_server_plugins SET file_size = ${j.size}, file_modified = ${j.modifiedAt}, ${scanned(scan!)} WHERE binding_id = ${b.id} AND file_name = ${j.name}`;
        return;
      }
      // A jar that changed is looked at afresh: what was known was about another file.
      await sql`DELETE FROM external_server_plugins WHERE binding_id = ${b.id} AND file_name = ${j.name}`;
      await sql`
        INSERT INTO external_server_plugins (binding_id, file_name, file_size, file_modified, sha512, sha256, plugin_name, version, website, error, auto_update, scan_version, scan_result, scan_signs)
        VALUES (${b.id}, ${j.name}, ${j.size}, ${j.modifiedAt}, ${sha512}, ${jar && sum("sha256", jar)}, ${info?.name ?? null}, ${info?.version ?? null}, ${info?.website ?? null},
                ${jar ? null : (j.size ?? 0) > MAX_PLUGIN_JAR_BYTES ? "This file is over 100 MB, so Arcten doesn't read it." : "This file couldn't be read."},
                ${old?.auto_update ?? (kind === "plugin" && b.plugin_auto_update)}, ${scan && SCAN_VERSION}, ${scan?.result ?? null}, ${scan?.signs ?? []})
        ON CONFLICT DO NOTHING`;
    });
    return problem;
  }

  /** Match each plugin to its page and look up the newest version there. */
  async function lookUp(b: Due, platform: PluginPlatform): Promise<string | null> {
    const plugins = await sql<(PluginRow & { link_site: PluginRef["site"] | null; link_project: string | null; spigot_id: string | null; spigot_version: string | null })[]>`
      SELECT p.*, l.site AS link_site, l.project_id AS link_project, i.project_id AS spigot_id, i.version_id AS spigot_version
      FROM external_server_plugins p
      LEFT JOIN external_plugin_links l ON l.organization_id = ${b.organization_id} AND l.plugin_name = lower(p.plugin_name)
      -- Arcten installed this very file from SpigotMC on one of its own servers. SpigotMC has no checksums to find that out by.
      LEFT JOIN mc_plugins i ON i.server_id = p.binding_id AND i.filename = p.file_name AND i.source = 'spigot' AND i.sha512 = p.sha512
      WHERE p.binding_id = ${b.id} AND p.kind = 'plugin' AND p.plugin_name IS NOT NULL ORDER BY p.file_name`;
    let problem: string | null = null;
    const failed = (err: unknown) => {
      if (!(err instanceof PluginSiteError)) throw err;
      return (problem = err.message);
    };
    let onModrinth: Awaited<ReturnType<typeof modrinthByChecksum>> | null = null;
    try { onModrinth = await modrinthByChecksum(plugins.flatMap((p) => p.sha512 ?? [])); } catch (err) { failed(err); }
    const reader = github(b.organization_id);
    // The Arcten plugin and spark are looked after separately.
    const ours = (p: PluginRow) => isCompanionJar(p.file_name) || isSparkJar(p.file_name);
    const unknown = plugins.filter((p) => !p.link_site && !p.spigot_id && !(p.sha512 && onModrinth?.has(p.sha512)) && !ours(p));
    let own: OwnBuilds | null = null;
    if (onModrinth && unknown.length) try { own = await reader.ownBuilds(unknown.flatMap((p) => p.sha256 ?? [])); } catch (err) { failed(err); }

    await each(plugins, async (p) => {
      let ref: PluginRef | null = null, by: PluginRow["matched_by"] = null;
      let installedId = p.installed_version_id, early: NewestPlugin | null = null;
      const target = {
        platform, gameVersion: b.game_version, currentFile: p.file_name, pluginName: p.plugin_name,
        installed: { version: p.version, versionId: p.site === "github" ? p.installed_version_id : null, sha256: p.sha256 },
      };
      const found = p.sha512 ? onModrinth?.get(p.sha512) : undefined;
      if (p.link_site && p.link_project) { ref = { site: p.link_site, projectId: p.link_project }; by = "link"; }
      else if (found) { ref = found; by = "checksum"; }
      else if (p.spigot_id) { ref = { site: "spigot", projectId: p.spigot_id }; by = "checksum"; }
      else if (onModrinth) {
        try {
          ref = p.sha256 ? await hangarByChecksum(p.sha256) : null;
          by = ref ? "checksum" : null;
        } catch (err) { failed(err); }
        const mine = own && !ours(p) ? own : null, exact = p.sha256 ? mine?.byChecksum.get(p.sha256) : undefined;
        if (!ref && exact) { ref = { site: "github", projectId: exact }; by = "checksum"; }
        if (!ref && (ref = pluginRefFromUrl(p.website))) by = "website";
        if (ref?.site === "github" && by === "website") {
          // Many plugins name their source code there, and publish their jars somewhere else.
          try {
            early = await newestPlugin(ref, target, reader);
            if (!early?.versionId) { early = null; ref = null; by = null; }
          } catch (err) { failed(err); }
        }
        const named = !ref && mine ? ownBuildByName(mine, p.file_name, p.plugin_name!) : null;
        if (named) { ref = { site: "github", projectId: named }; by = "account"; }
      }
      // A match made earlier stays when a site is down, and when Arcten installed this very file from it.
      if (!ref && (problem || p.installed_version_id) && p.site && p.project_id && p.matched_by !== "link") { ref = { site: p.site, projectId: p.project_id }; by = p.matched_by; }
      if (found && ref?.site === "modrinth") installedId = found.versionId;
      const moved = ref?.site !== p.site || ref?.projectId !== p.project_id;
      if (moved && !(found && ref?.site === "modrinth")) installedId = null;
      if (p.spigot_id && ref?.site === "spigot" && ref.projectId === p.spigot_id) installedId = p.spigot_version;
      if (!ref) {
        await sql`
          UPDATE external_server_plugins
          SET site = NULL, project_id = NULL, matched_by = NULL, installed_version_id = NULL, project_title = NULL, project_url = NULL, icon_url = NULL, latest_version = NULL,
              latest_version_id = NULL, update_available = false, installable = false, note = NULL, error = NULL
          WHERE binding_id = ${b.id} AND file_name = ${p.file_name}`;
        return;
      }
      try {
        const newest = early ?? await newestPlugin(ref, target, reader);
        if (ref.site === "github") installedId = newest?.installedId ?? null;
        // Some plugins never change the version inside the jar. When the site's own version is known, it decides.
        const update = newest?.update ?? (!!newest?.version && newest.versionId !== installedId && isPluginUpdate(p.version, newest.version));
        await sql`
          UPDATE external_server_plugins
          SET site = ${ref.site}, project_id = ${ref.projectId}, matched_by = ${by}, installed_version_id = ${installedId}, version = coalesce(version, ${newest?.installedVersion ?? null}),
              project_title = ${newest?.title ?? null}, project_url = ${newest?.url ?? null}, icon_url = ${newest?.icon ?? null}, latest_version = ${newest?.version ?? null}, latest_version_id = ${newest?.versionId ?? null},
              update_available = ${update}, installable = ${!!newest?.download}, note = ${newest?.note ?? null},
              error = ${newest ? null : "The page this plugin was matched to is gone."}
          WHERE binding_id = ${b.id} AND file_name = ${p.file_name}`;
      } catch (err) {
        await sql`
          UPDATE external_server_plugins
          SET site = ${ref.site}, project_id = ${ref.projectId}, matched_by = ${by}, installed_version_id = ${installedId}, error = ${failed(err)},
              ${moved ? sql`project_title = NULL, project_url = NULL, icon_url = NULL, latest_version = NULL, latest_version_id = NULL, installable = false, note = NULL,` : sql``}
              update_available = ${moved ? sql`false` : sql`update_available`}
          WHERE binding_id = ${b.id} AND file_name = ${p.file_name}`;
      }
    });
    return problem;
  }

  /** Queue the Arcten plugin or spark when a server that should have them doesn't. It never restarts a server by itself. */
  async function keepCompanion(b: Due): Promise<void> {
    if (!b.companion || companionUnsupported(b.external_software, b.game_version)) return;
    const plugins = await sql<PluginRow[]>`SELECT * FROM external_server_plugins WHERE binding_id = ${b.id}`;
    const items = companionItems({ software: b.external_software, version: b.game_version }, plugins);
    if (!items.length) return;
    // Not again straight after a try that failed or was cancelled. A newer version of the Arcten plugin is a first try.
    const tried = items.some((i) => i.site === "arcten") ? [{ site: "arcten", versionId: COMPANION_VERSION }] : [{ site: "spark" }];
    await sql`
      INSERT INTO external_plugin_updates (binding_id, organization_id, items, restart)
      SELECT ${b.id}, ${b.organization_id}, ${sql.json(items as never)}, 'none'
      WHERE NOT EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = ${b.id} AND u.created_at > now() - interval '5 hours'
                          AND u.created_at >= (SELECT enabled_at FROM external_server_companions a WHERE a.binding_id = u.binding_id)
                          AND u.items @> ${sql.json(tried)})
      ON CONFLICT DO NOTHING`;
  }

  /**
   * Queue the new versions of plugins that are set to update by themselves. They load at the server's next
   * restart. A version that failed or was cancelled is left for a person, so it isn't tried over and over.
   */
  async function queueAutomatic(b: Due): Promise<void> {
    const plugins = await sql<{ file_name: string; plugin_name: string; title: string | null; version: string | null; latest_version: string; latest_version_id: string; site: PluginRef["site"]; project_id: string }[]>`
      SELECT file_name, plugin_name, CASE WHEN kind = 'datapack' THEN project_title END AS title, version, latest_version, latest_version_id, site, project_id FROM external_server_plugins p
      WHERE binding_id = ${b.id} AND auto_update AND update_available AND installable AND plugin_name IS NOT NULL AND site IS NOT NULL AND latest_version_id IS NOT NULL
        -- A datapack Modrinth doesn't know may have been changed by hand. Replacing it is up to a person.
        AND (kind = 'plugin' OR installed_version_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = p.binding_id
                          AND u.items @> jsonb_build_array(jsonb_build_object('name', p.plugin_name, 'versionId', p.latest_version_id)))
      ORDER BY file_name`;
    if (!plugins.length) return;
    const items: UpdateItem[] = plugins.map((p) => ({
      file: p.file_name, name: p.plugin_name, ...(p.title ? { title: p.title } : {}), from: p.version, to: p.latest_version, versionId: p.latest_version_id, site: p.site, projectId: p.project_id, status: "waiting", newFile: null, error: null,
    }));
    await sql`
      INSERT INTO external_plugin_updates (binding_id, organization_id, items, restart) VALUES (${b.id}, ${b.organization_id}, ${sql.json(items as never)}, 'none')
      ON CONFLICT DO NOTHING`;
  }

  interface Due { companion: boolean; plugin_auto_update: boolean; id: string; organization_id: string; connection_id: string | null; external_server_id: string; external_software: string; game_version: string | null }

  return async function checkProviderPlugins(): Promise<Record<string, number>> {
    const due = await sql<Due[]>`
      SELECT b.id, b.organization_id, b.connection_id, b.external_server_id, b.external_software, coalesce(s.version, b.external_version) AS game_version,
             b.plugin_auto_update, EXISTS (SELECT 1 FROM external_server_companions a WHERE a.binding_id = b.id) AS companion
      FROM external_server_bindings b
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      LEFT JOIN external_server_plugin_checks k ON k.binding_id = b.id
      LEFT JOIN external_server_software s ON s.binding_id = b.id
      WHERE (b.connection_id IS NULL OR c.status = 'connected') AND b.last_seen_at > now() - interval '10 minutes'
        AND b.external_software ~* 'paper|purpur|spigot|bukkit|folia|velocity'
        AND (k.binding_id IS NULL OR k.check_after <= now()
          -- Not looked at since Arcten started, and without the Arcten plugin it comes with. That can't wait for the next
          -- check: a restart before then would load the old version again.
          OR (k.checked_at < ${started} AND EXISTS (SELECT 1 FROM external_server_companions a WHERE a.binding_id = b.id)
              AND NOT EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = b.id AND p.file_name = ${COMPANION_FILE})))
        AND NOT EXISTS (SELECT 1 FROM external_plugin_updates u WHERE u.binding_id = b.id AND u.status = 'installing')
      ORDER BY k.check_after NULLS FIRST LIMIT ${BATCH}`;
    let checked = 0, failed = 0;
    for (const b of due) {
      const platform = pluginPlatform(b.external_software);
      let error: string | null = null;
      const [clock] = await sql<{ now: Date }[]>`SELECT now() AS now`;
      try {
        if (platform) {
          const unread = await readFolder(b, platform, clock!.now);
          await keepCompanion(b);
          error = (await lookUp(b, platform)) ?? unread;
          // A proxy has no world.
          if (platform === "paper") {
            const packs = await readDatapacks(b, clock!.now);
            error = [error, (await lookUpDatapacks(sql, b, each)) ?? packs].find(Boolean) ?? null;
          }
          await queueAutomatic(b);
        }
      } catch (err) {
        error = err instanceof RunnerError ? (err.code === "not_found" ? "This server has no plugins folder yet. It is made the first time the server starts." : err.message.slice(0, 300)) : "The check failed.";
      }
      if (error) failed++; else checked++;
      // Someone may have asked for another check while this one ran. That request is kept.
      await sql`
        INSERT INTO external_server_plugin_checks (binding_id, checked_at, check_after, error)
        VALUES (${b.id}, now(), now() + ${error ? RETRY : NEXT_CHECK}::interval, ${error})
        ON CONFLICT (binding_id) DO UPDATE SET checked_at = now(), error = excluded.error,
          check_after = CASE WHEN external_server_plugin_checks.check_after BETWEEN ${clock!.now} AND now() THEN external_server_plugin_checks.check_after ELSE excluded.check_after END`;
    }
    return { checked, failed };
  };
}

/** One plugin in an approved update, as stored in external_plugin_updates.items. */
export interface UpdateItem {
  file: string; name: string; from: string | null; to: string; versionId: string; site: PluginRef["site"] | "arcten" | "spark"; projectId: string;
  status: "waiting" | "done" | "failed"; newFile: string | null; error: string | null;
  /** What people know a datapack as. Its `name` is its file name. */
  title?: string;
  /** Put the version from before the last update back, instead of installing one from a site. */
  undo?: boolean;
}

interface OpenUpdate {
  id: string; binding_id: string; organization_id: string; requested_by: string | null; items: UpdateItem[]; restart: "none" | "now" | "quiet"; countdown_seconds: number;
  connection_id: string | null; external_server_id: string; external_name: string; external_software: string | null; external_status: string | null; game_version: string | null;
}

export function providerPluginInstaller(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}, github = pluginGitHub(sql, null)) {
  const servers = new ServerControl(sql, runner, publish);

  /** Look through a new version before it goes on a server. Throws when it is malware, or looks like it and nobody chose this version. */
  async function screen(u: OpenUpdate, item: UpdateItem, file: Buffer): Promise<ScanResult> {
    const scan = await scanPlugin(file);
    if (scan.result !== "malware" && (scan.result !== "suspicious" || u.requested_by)) return scan;
    const [trusted] = await sql`SELECT 1 FROM trusted_plugin_files WHERE organization_id = ${u.organization_id} AND sha512 = ${sum("sha512", file)}`;
    if (trusted) return scan;
    throw new PluginSiteError(scan.result === "malware"
      ? `${item.to} contains malware, so it wasn't installed. ${scan.signs[0] ?? ""}`.trim()
      : `${item.to} has signs of malware, so it wasn't installed automatically. ${scan.signs[0] ?? ""} Look into it first. If it is fine, approve it yourself.`);
  }
  const scanned = (scan: ScanResult) => sql`scan_version = ${SCAN_VERSION}, scan_result = ${scan.result}, scan_signs = ${scan.signs}`;

  /** Put the new version of one plugin on the server and take the old one off. Returns the new file's name, or throws with the reason it wasn't done. */
  async function install(u: OpenUpdate, item: UpdateItem, platform: PluginPlatform, jars: Set<string>): Promise<string> {
    if (item.undo) return putBack(u, item, platform, jars);
    if (item.site === "arcten" || item.site === "spark") return installOwn(u, item, platform, jars);
    if (!jars.has(item.file)) throw new PluginSiteError(`${item.file} is no longer on the server.`);
    const [known] = await sql<{ installed_version_id: string | null; sha256: string | null }[]>`
      SELECT installed_version_id, sha256 FROM external_server_plugins WHERE binding_id = ${u.binding_id} AND file_name = ${item.file} AND site = ${item.site}`;
    const newest = await newestPlugin({ site: item.site, projectId: item.projectId }, {
      platform, gameVersion: u.game_version, currentFile: item.file, pluginName: item.name,
      installed: { version: item.from, versionId: known?.installed_version_id ?? null, sha256: known?.sha256 ?? null },
    }, github(u.organization_id));
    // Only the version the person saw and approved is installed.
    if (newest?.versionId !== item.versionId) throw new PluginSiteError(`${newest?.version ?? "Another version"} has replaced ${item.to} since this was approved. Approve it again to install that one.`);
    if (!newest.download) throw new PluginSiteError(newest.note ?? "Arcten can't download this plugin.");
    const { jar, info } = await fetchPlugin(item.site, newest.download, platform, item.name);
    const scan = await screen(u, item, jar);
    const wanted = newJarName(newest.download.fileName, item.file, item.to);
    const there = [...jars].find((j) => j.toLowerCase() === wanted.toLowerCase()), name = there ?? wanted;
    const kept = there ? await finish(u, there, jar, item) : await swap(u, name, jar, item.file, true);
    jars.delete(item.file);
    jars.add(name);
    await sql`DELETE FROM external_server_plugins WHERE binding_id = ${u.binding_id} AND file_name = ${name}`;
    await sql`
      UPDATE external_server_plugins
      SET file_name = ${name}, file_size = ${jar.length}, file_modified = NULL, sha512 = ${sum("sha512", jar)}, sha256 = ${sum("sha256", jar)},
          version = ${info.version ?? item.to}, website = ${info.website}, installed_version_id = ${item.versionId}, update_available = false, error = NULL, ${scanned(scan)}
      WHERE binding_id = ${u.binding_id} AND file_name = ${item.file}`;
    await remember(u, item, name, info.version ?? item.to, kept);
    return name;
  }

  /** Put the new version of a datapack on the server, or the one from before the last update back. */
  async function installDatapack(u: OpenUpdate, item: UpdateItem, folder: string, files: Set<string>): Promise<string> {
    if (!files.has(item.file)) throw new PluginSiteError(`${item.file} is no longer on the server.`);
    const plugin = item.name.toLowerCase(), aside = `${OLD_FOLDER}/${u.id.slice(0, 8)}-${item.file}`;
    if (item.undo) {
      const [old] = await sql<{ kept_path: string; sha512: string | null }[]>`SELECT kept_path, sha512 FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin} AND file_name = ${item.file}`;
      if (!old) throw new PluginSiteError(`Arcten has no older version of ${item.title ?? item.file} to put back.`);
      // Someone may have put their own file there since, under the same name. Undoing would delete it.
      if (old.sha512 !== sum("sha512", await readJar(servers, u.connection_id, u.external_server_id, item.file, folder))) {
        throw new PluginSiteError(`${item.file} is no longer the file that was installed, so there is nothing to undo.`);
      }
      const kept = await servers.listFiles(u.connection_id, u.external_server_id, OLD_FOLDER).catch((err) => { if (err instanceof RunnerError && err.code === "not_found") return []; throw err; });
      if (!kept.some((e) => `${OLD_FOLDER}/${e.name}` === old.kept_path)) {
        await sql`DELETE FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin}`;
        throw new PluginSiteError("The old version is no longer on the server, so it can't be put back.");
      }
      await replaceDatapack(servers, u, folder, item.file, old.kept_path, aside);
      await sql`DELETE FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin}`;
      await sql`
        UPDATE external_server_plugins SET file_size = NULL, file_modified = NULL, sha512 = NULL, sha256 = NULL, scan_version = NULL, scan_result = NULL, scan_signs = '{}', version = ${item.to}, installed_version_id = NULL
        WHERE binding_id = ${u.binding_id} AND file_name = ${item.file}`;
      // The newer one can be fetched again, so it only takes up room.
      await servers.deleteFile(u.connection_id, u.external_server_id, aside).catch(() => {});
      return item.file;
    }
    const zip = await approvedDatapack(item.projectId, u.game_version, item.versionId, item.to);
    const scan = await screen(u, item, zip);
    await replaceDatapack(servers, u, folder, item.file, zip, aside);
    await sql`
      UPDATE external_server_plugins
      SET file_size = ${zip.length}, file_modified = NULL, sha512 = ${sum("sha512", zip)}, sha256 = ${sum("sha256", zip)},
          version = ${item.to}, installed_version_id = ${item.versionId}, update_available = false, note = NULL, error = NULL, ${scanned(scan)}
      WHERE binding_id = ${u.binding_id} AND file_name = ${item.file}`;
    await remember(u, item, item.file, item.to, aside, sum("sha512", zip));
    return item.file;
  }

  /** Note where the replaced jar is. The one kept from the update before makes way for it. */
  async function remember(u: OpenUpdate, item: UpdateItem, name: string, version: string, kept: string | null, sha512: string | null = null): Promise<void> {
    const plugin = item.name.toLowerCase();
    const [older] = await sql<{ kept_path: string }[]>`DELETE FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin} RETURNING kept_path`;
    if (kept) {
      await sql`
        INSERT INTO external_plugin_previous (binding_id, plugin_name, file_name, version, previous_file, kept_path, previous_version, sha512)
        VALUES (${u.binding_id}, ${plugin}, ${name}, ${version}, ${item.file}, ${kept}, ${item.from}, ${sha512})`;
    }
    // A copy that can't be deleted only takes up room.
    if (older) await servers.deleteFile(u.connection_id, u.external_server_id, older.kept_path).catch(() => {});
  }

  /** Undo an update: move the jar it replaced back into the plugins folder, then take the newer one off. */
  async function putBack(u: OpenUpdate, item: UpdateItem, platform: PluginPlatform, jars: Set<string>): Promise<string> {
    const plugin = item.name.toLowerCase();
    const [old] = await sql<{ previous_file: string; kept_path: string }[]>`
      SELECT previous_file, kept_path FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin} AND file_name = ${item.file}`;
    if (!old || !jars.has(item.file)) throw new PluginSiteError(`${item.file} is no longer the version that was installed, so there is nothing to undo.`);
    const there = [...jars].find((j) => j.toLowerCase() === old.previous_file.toLowerCase());
    if (there) throw new PluginSiteError(`${there} is already on the server beside ${item.file}. Remove the one you don't want in Files first.`);
    const back = `${FOLDER}/${old.previous_file}`;
    try {
      await servers.moveFile(u.connection_id, u.external_server_id, old.kept_path, back);
    } catch (err) {
      // It may have moved although the answer was lost. Only the folder can tell.
      const now = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
      if (!now?.some((e) => e.name === old.previous_file)) {
        if (err instanceof RunnerError && err.code === "not_found") {
          await sql`DELETE FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin}`;
          throw new PluginSiteError("The old version is no longer on the server, so it can't be put back.");
        }
        throw err;
      }
    }
    try {
      await servers.deleteFile(u.connection_id, u.external_server_id, `${FOLDER}/${item.file}`);
    } catch (err) {
      const why = err instanceof RunnerError ? err.message.slice(0, 200) : "";
      const now = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
      if (!now || now.some((e) => e.name === item.file)) {
        const undone = now !== null && await servers.moveFile(u.connection_id, u.external_server_id, back, old.kept_path).then(() => true, () => false);
        throw new PluginSiteError(undone
          ? `The newer jar couldn't be removed, so the old one was put away again. ${why}`.trim()
          : `Both ${old.previous_file} and ${item.file} may be on the server now. Remove one in Files before it restarts. ${why}`.trim());
      }
    }
    jars.delete(item.file);
    jars.add(old.previous_file);
    await sql`DELETE FROM external_plugin_previous WHERE binding_id = ${u.binding_id} AND plugin_name = ${plugin}`;
    // The next check reads the old jar afresh. Until then the list shows its version and keeps the plugin's own settings.
    await sql`DELETE FROM external_server_plugins WHERE binding_id = ${u.binding_id} AND file_name = ${old.previous_file}`;
    await sql`
      UPDATE external_server_plugins
      SET file_name = ${old.previous_file}, file_size = NULL, file_modified = NULL, sha512 = NULL, sha256 = NULL, scan_version = NULL, scan_result = NULL, scan_signs = '{}', version = ${item.to}, installed_version_id = NULL
      WHERE binding_id = ${u.binding_id} AND file_name = ${item.file}`;
    return old.previous_file;
  }

  /**
   * Take a jar out of the plugins folder. With `keep` it is moved aside, and the answer says where to. A
   * server that won't move it has it deleted, as an update matters more than being able to undo it.
   */
  async function takeOff(u: OpenUpdate, name: string, keep: boolean): Promise<string | null> {
    if (keep) {
      const to = `${OLD_FOLDER}/${u.id.slice(0, 8)}-${name}`;
      try {
        await servers.moveFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`, to);
        return to;
      } catch {
        const aside = await servers.listFiles(u.connection_id, u.external_server_id, OLD_FOLDER).catch(() => null);
        if (aside?.some((e) => `${OLD_FOLDER}/${e.name}` === to)) {
          const left = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
          if (left && !left.some((e) => e.name === name)) return to;
        }
      }
    }
    await servers.deleteFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`);
    return null;
  }

  /** The Arcten plugin or spark. What is already there and up to date is left as it is. */
  async function installOwn(u: OpenUpdate, item: UpdateItem, platform: PluginPlatform, jars: Set<string>): Promise<string> {
    if (item.site === "spark") {
      const there = [...jars].find(isSparkJar);
      if (there) return there;
      const { fileName, version, jar } = await fetchSpark(platform);
      item.to = version;
      await swap(u, fileName, jar, null);
      jars.add(fileName);
      return fileName;
    }
    const unsupported = companionUnsupported(u.external_software, u.game_version);
    if (unsupported) throw new PluginSiteError(unsupported);
    // Always the version this Arcten comes with, also when it was updated after this was queued.
    item.to = COMPANION_VERSION;
    const old = [...jars].filter((j) => isCompanionJar(j) && j !== COMPANION_FILE);
    if (!jars.has(COMPANION_FILE)) {
      await swap(u, COMPANION_FILE, companionJar(), old[0] ?? null);
      jars.add(COMPANION_FILE);
      if (old[0]) jars.delete(old.shift()!);
    }
    for (const name of old) {
      await servers.deleteFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`);
      jars.delete(name);
    }
    return COMPANION_FILE;
  }

  /** The new jar is already there, put up by hand or by an update that was cut short. When it is the very same file, only the old one still has to go. */
  async function finish(u: OpenUpdate, there: string, jar: Buffer, item: UpdateItem): Promise<string | null> {
    const same = sum("sha512", await readJar(servers, u.connection_id, u.external_server_id, there)) === sum("sha512", jar);
    if (!same) throw new PluginSiteError(`${there} is already on the server beside ${item.file}, but it isn't the file the site offers. Remove the one you don't want in Files first.`);
    try {
      return await takeOff(u, item.file, true);
    } catch (err) {
      const left = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
      if (!left || left.some((e) => e.name === item.file)) throw new PluginSiteError(`${there} is in place, but the old ${item.file} couldn't be removed. Remove it in Files before the server restarts. ${err instanceof RunnerError ? err.message.slice(0, 200) : ""}`.trim());
      return null;
    }
  }

  /** Put a jar on the server, then take the one it replaces off. Undone when the old one won't go. With `keep`, returns where the old one is kept. */
  async function swap(u: OpenUpdate, name: string, jar: Buffer, old: string | null, keep = false): Promise<string | null> {
    try {
      await servers.uploadFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`, jar);
    } catch (err) {
      // It may have arrived, whole or in part. Left there, the server would load both versions.
      const left = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
      const gone = left !== null && (!left.some((e) => e.name === name)
        || await servers.deleteFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`).then(() => true, () => false));
      if (gone) throw err;
      const why = err instanceof RunnerError ? err.message.slice(0, 200) : "";
      throw new PluginSiteError((old
        ? `The upload failed. Both ${name} and ${old} may be on the server now. Remove one in Files before it restarts. ${why}`
        : `The upload failed, but part of ${name} may be on the server. Remove it in Files before it restarts. ${why}`).trim());
    }
    if (!old) return null;
    try {
      return await takeOff(u, old, keep);
    } catch (err) {
      const why = err instanceof RunnerError ? err.message.slice(0, 200) : "";
      // The delete may have worked although its answer was lost. Only the folder can tell.
      const left = await servers.listFiles(u.connection_id, u.external_server_id, FOLDER).catch(() => null);
      if (!left || left.some((e) => e.name === old)) {
        const undone = left !== null && await servers.deleteFile(u.connection_id, u.external_server_id, `${FOLDER}/${name}`).then(() => true, () => false);
        throw new PluginSiteError(undone
          ? `The old jar couldn't be removed, so the new one was taken off again. ${why}`.trim()
          : `Both ${name} and ${old} may be on the server now. Remove one in Files before it restarts. ${why}`.trim());
      }
      return null;
    }
  }

  /** Start the countdown that ends in the restart. Returns what to tell people when there is nothing to start. */
  async function startRestart(u: OpenUpdate): Promise<string | null> {
    if (u.external_status === "offline" || u.external_status === "stopping") return "The server is stopped, so the new versions load when it next starts.";
    const added = await sql`
      INSERT INTO external_server_restarts (binding_id, organization_id, source, requested_by, reason, countdown_seconds, restart_at)
      VALUES (${u.binding_id}, ${u.organization_id}, 'manual', ${u.requested_by}, 'plugin updates', ${u.countdown_seconds}, now() + make_interval(secs => ${u.countdown_seconds}))
      ON CONFLICT DO NOTHING`;
    return added.count ? null : "A restart was already counting down on this server. It loads the new versions.";
  }

  async function run(u: OpenUpdate) {
    const [mine] = await sql`UPDATE external_plugin_updates SET status = 'installing', started_at = now() WHERE id = ${u.id} AND status = 'queued' RETURNING id`;
    if (!mine) return;
    const items = u.items;
    /** Record how far it is, which also shows that it is still going. False when it has been given up on in the meantime. */
    const save = async () => {
      const [saved] = await sql<{ status: string }[]>`UPDATE external_plugin_updates SET items = ${sql.json(items as never)}, started_at = now() WHERE id = ${u.id} RETURNING status`;
      return saved?.status === "installing";
    };
    const platform = pluginPlatform(u.external_software);
    /** The files in a folder, read once, and only when an item needs it. Failing for one kind doesn't stop the other. */
    const listed = async (folder: string, wanted: (e: RunnerFileEntry) => boolean) =>
      ({ folder, files: new Set((await servers.listFiles(u.connection_id, u.external_server_id, folder)).filter(wanted).map((e) => e.name)) });
    let jars: ReturnType<typeof listed> | undefined, packs: ReturnType<typeof listed> | undefined;
    for (const item of items) {
      try {
        if (!platform) throw new PluginSiteError("This server's software doesn't use plugins.");
        if (isDatapackFile(item.file)) {
          const { folder, files } = await (packs ??= findDatapackFolder(servers, u).then((f) => listed(f, (e) => !e.isDirectory && isDatapackFile(e.name))));
          item.newFile = await installDatapack(u, item, folder, files);
        } else {
          item.newFile = await install(u, item, platform, (await (jars ??= listed(FOLDER, isJar))).files);
        }
        item.status = "done";
      } catch (err) {
        item.status = "failed";
        item.error = err instanceof PluginSiteError || err instanceof RunnerError ? err.message.slice(0, 400) : "The update failed.";
      }
      const going = await save();
      const { action, targetType } = serverAudit(u.connection_id, item.undo ? "provider.plugin.undo" : "provider.plugin.update");
      await sql`
        INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
        VALUES (${randomUUID()}, ${u.organization_id}, 'Arcten worker', ${action}, ${targetType}, ${u.binding_id}, ${item.status === "done" ? "success" : "failure"},
                ${sql.json({ externalServerId: u.external_server_id, name: u.external_name, plugin: item.name, site: item.site, from: item.from, to: item.to, oldFile: item.file, newFile: item.newFile, error: item.error })})`;
      if (!going) return;
    }
    const done = items.some((i) => i.status === "done");
    const note = done && u.restart === "now" ? await startRestart(u) : null;
    await sql`
      UPDATE external_plugin_updates SET status = ${!done ? "failed" : u.restart === "quiet" ? "waiting" : "done"}, installed_at = ${done ? sql`now()` : null}, note = ${note}
      WHERE id = ${u.id} AND status = 'installing'`;
    await sql`UPDATE external_server_plugin_checks SET check_after = now() WHERE binding_id = ${u.binding_id}`;
  }

  const open = (where: postgres.PendingQuery<postgres.Row[]>) => sql<OpenUpdate[]>`
    SELECT u.id, u.binding_id, u.organization_id, u.requested_by, u.items, u.restart, u.countdown_seconds,
           b.connection_id, b.external_server_id, b.external_name, b.external_software, b.external_status, coalesce(s.version, b.external_version) AS game_version
    FROM external_plugin_updates u
    JOIN external_server_bindings b ON b.id = u.binding_id
    LEFT JOIN external_server_software s ON s.binding_id = b.id
    WHERE ${where} ORDER BY u.created_at LIMIT 10`;

  return async function installProviderPlugins(): Promise<Record<string, number>> {
    const stuck = await sql`
      UPDATE external_plugin_updates SET status = 'failed',
        note = 'Arcten stopped part way through this update. Check the plugins folder in Files for two versions of the same plugin.'
          || CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(items) i WHERE lower(i->>'file') LIKE '%.zip')
                  THEN ' Check too that every datapack is in the world''s datapacks folder before the server restarts. If one is missing, move it back from arcten-old-plugins.' ELSE '' END
      WHERE status = 'installing' AND started_at < now() - ${STUCK_AFTER}::interval`;

    // The quiet time has come, or the server restarted by itself before it did.
    const restarted = await sql`
      UPDATE external_plugin_updates u SET status = 'done', note = 'The server restarted before its quiet time, which loaded the new versions.'
      WHERE u.status = 'waiting' AND EXISTS (SELECT 1 FROM external_server_restarts r WHERE r.binding_id = u.binding_id AND r.status = 'done' AND r.finished_at > u.installed_at)`;
    // Arcten sees its own servers start, whoever or whatever started them.
    await sql`
      UPDATE external_plugin_updates u SET status = 'done', note = 'The server restarted before its quiet time, which loaded the new versions.'
      FROM minecraft_servers m WHERE m.id = u.binding_id AND u.status = 'waiting' AND m.started_at > u.installed_at`;
    // The worker was off at the quiet time: wait for the next one, a day later.
    await sql`
      UPDATE external_plugin_updates SET restart_at = restart_at + make_interval(days => ceil(extract(epoch FROM now() - restart_at) / 86400)::int)
      WHERE status = 'waiting' AND restart_at < now() - ${QUIET_FOR}::interval`;
    const waiting = await open(sql`u.status = 'waiting' AND u.restart_at - make_interval(secs => u.countdown_seconds) <= now()`);
    for (const u of waiting) {
      const [mine] = await sql`UPDATE external_plugin_updates SET status = 'done' WHERE id = ${u.id} AND status = 'waiting' RETURNING id`;
      if (mine) await sql`UPDATE external_plugin_updates SET note = ${await startRestart(u)} WHERE id = ${u.id}`;
    }

    const queued = await open(sql`u.status = 'queued'`);
    for (const u of queued) await run(u);
    return { updated: queued.length, restarting: waiting.length, restarted: restarted.count, stuck: stuck.count };
  };
}

interface Watched {
  binding_id: string; plugin_name: string; file_name: string; connection_id: string | null; external_server_id: string;
}

/** What a server's log says about a plugin that didn't load, or null when it says nothing of the kind. Only errors count, so a player can't fake one in chat. */
export function pluginLoadProblem(log: string, name: string, file: string): string | null {
  const plugin = name.toLowerCase(), jar = file.toLowerCase();
  for (const raw of log.split("\n")) {
    const m = /^\[[^\]]*\] \[[^\]]*\/(?:ERROR|WARN)\]:? (.*)$/.exec(raw.trimEnd());
    if (!m) continue;
    const line = m[1]!.toLowerCase();
    if (line.includes(`error occurred while enabling ${plugin} v`)) return "It stopped with an error while it was starting.";
    if (/could not load|unable to load|can't load|can't create|failed to load/.test(line)
      && (line.includes(jar) || new RegExp(`\\bplugin '?${plugin.replace(/[^\w]/g, "\\$&")}(?![\\w-])`).test(line))) return "The server couldn't load it.";
  }
  return null;
}

/** Look at each server once after it has started with an updated plugin. */
export function providerPluginWatcher(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}) {
  const servers = new ServerControl(sql, runner, publish);
  return async function watchUpdatedPlugins(): Promise<Record<string, number>> {
    // Restarted with the new version, and not seen online since.
    const lost = await sql`
      UPDATE external_plugin_previous p SET problem = 'The server hasn''t come back since this version was installed.'
      FROM external_server_bindings b
      WHERE b.id = p.binding_id AND p.checked_at IS NULL AND p.problem IS NULL AND b.last_seen_at > now() - interval '10 minutes'
        AND b.external_status IN ('crashed', 'offline', 'starting', 'restarting')
        AND EXISTS (SELECT 1 FROM external_server_restarts r WHERE r.binding_id = b.id AND r.status = 'done' AND r.finished_at > p.replaced_at
                      AND r.finished_at BETWEEN now() - interval '6 hours' AND now() - interval '10 minutes' AND (b.online_since IS NULL OR b.online_since < r.finished_at))`;
    const due = await sql<Watched[]>`
      SELECT p.binding_id, p.plugin_name, p.file_name, b.connection_id, b.external_server_id
      FROM external_plugin_previous p JOIN external_server_bindings b ON b.id = p.binding_id
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      WHERE p.checked_at IS NULL AND b.external_status = 'online' AND b.last_seen_at > now() - interval '10 minutes' AND (b.connection_id IS NULL OR c.status = 'connected')
        -- Plugins are loaded by now. Just after a restart was asked for, a provider can still report the server as it was before.
        -- A quick restart can also go by between two looks at the server, so one Arcten made counts by itself.
        AND ((b.online_since > p.replaced_at AND b.online_since < now() - interval '3 minutes')
          OR EXISTS (SELECT 1 FROM external_server_restarts r WHERE r.binding_id = b.id AND r.status = 'done' AND r.finished_at > p.replaced_at AND r.finished_at < now() - interval '5 minutes'))
        AND NOT EXISTS (SELECT 1 FROM external_server_restarts r WHERE r.binding_id = b.id AND r.finished_at > now() - interval '3 minutes')
      ORDER BY p.binding_id LIMIT 50`;
    let checked = 0, broken = 0;
    for (const id of new Set(due.map((d) => d.binding_id))) {
      const here = due.filter((d) => d.binding_id === id), first = here[0]!;
      let log = "";
      try {
        const { stream } = await servers.downloadFile(first.connection_id, first.external_server_id, SERVER_LOG.path, SERVER_LOG.maxBytes, SERVER_LOG.head);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        log = Buffer.concat(chunks).toString("utf8");
      } catch (err) {
        // No log to go by. Anything else may work next time.
        if (!(err instanceof RunnerError) || !["not_found", "too_large"].includes(err.code)) continue;
      }
      for (const p of here) {
        const problem = pluginLoadProblem(log, p.plugin_name, p.file_name);
        await sql`UPDATE external_plugin_previous SET checked_at = now(), problem = ${problem} WHERE binding_id = ${id} AND plugin_name = ${p.plugin_name} AND file_name = ${p.file_name}`;
        checked++;
        if (problem) broken++;
      }
    }
    return { checked, broken, lost: lost.count };
  };
}
