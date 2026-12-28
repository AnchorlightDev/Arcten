/**
 * Turns plugins on and off on a Minecraft server, for schedules.
 *
 * A plugin that is off keeps its jar in the plugins folder with ".disabled" after its name, so no server
 * loads it. Its settings and data stay where they are. Servers load plugins when they start, so a change
 * counts from the next restart.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { isCompanionJar, isSparkJar } from "@arcten/core/companion";
import { jarsToReplace } from "@arcten/core/plugin-jars";
import { RunnerError } from "@arcten/core/provider-runner";
import { type ServerControl, serverAudit } from "@arcten/core/server-control";

const FOLDER = "/plugins", OFF = ".disabled";
/** How long to wait for plugin updates that are being installed on the same server. */
const UPDATE_WAIT_MS = 2 * 60_000;

export interface PluginChange { name: string; enabled: boolean }
export interface SwitchTarget { id: string; organization_id: string; connection_id: string | null; external_server_id: string; external_name: string }
/** Why a plugin wasn't changed, in words for people. */
export class PluginSwitchError extends Error {}

export function pluginSwitch(sql: postgres.Sql, servers: ServerControl) {
  const list = async (b: SwitchTarget) => new Set((await servers.listFiles(b.connection_id, b.external_server_id, FOLDER)).filter((e) => !e.isDirectory).map((e) => e.name));

  async function rename(b: SwitchTarget, from: string, to: string) {
    try {
      await servers.moveFile(b.connection_id, b.external_server_id, `${FOLDER}/${from}`, `${FOLDER}/${to}`);
    } catch (err) {
      // It may have worked although the answer was lost. Only the folder can tell.
      const now = await list(b).catch(() => null);
      if (!now || now.has(from) || !now.has(to)) throw err;
    }
  }

  async function turnOff(b: SwitchTarget, name: string, files: Set<string>) {
    const rows = await sql<{ file_name: string }[]>`SELECT file_name FROM external_server_plugins WHERE binding_id = ${b.id} AND lower(plugin_name) = ${name.toLowerCase()}`;
    const jars = [...files].filter((f) => /\.jar$/i.test(f));
    // A jar replaced by hand since the last check has another version in its name.
    const here = new Set(rows.flatMap((r) => (files.has(r.file_name) ? [r.file_name] : jarsToReplace(r.file_name, jars))));
    if (!here.size) {
      const off = await sql<{ file_name: string }[]>`SELECT file_name FROM external_disabled_plugins WHERE binding_id = ${b.id} AND lower(plugin_name) = ${name.toLowerCase()}`;
      if (off.some((o) => files.has(o.file_name + OFF))) return;
      throw new PluginSwitchError(`${name} wasn't found on this server.`);
    }
    for (const file of here) {
      if (isCompanionJar(file) || isSparkJar(file)) throw new PluginSwitchError(`Arcten looks after ${name} itself, so it can't be turned off by a schedule.`);
      if (files.has(file + OFF)) {
        const [ours] = await sql`SELECT 1 FROM external_disabled_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
        if (!ours) throw new PluginSwitchError(`${file}${OFF} is already on the server beside ${file}. Remove one in Files first.`);
        // Arcten's own copy from the last time. Someone has put the jar back by hand since.
        await servers.deleteFile(b.connection_id, b.external_server_id, `${FOLDER}/${file}${OFF}`);
      }
      // Noted first: if this is cut short, the jar can still be found and turned on again.
      await sql`
        INSERT INTO external_disabled_plugins (binding_id, file_name, plugin_name, version, known)
        SELECT ${b.id}, ${file}, ${name}, max(p.version), coalesce(jsonb_agg(to_jsonb(p)) -> 0, '{}') FROM external_server_plugins p WHERE p.binding_id = ${b.id} AND p.file_name = ${file}
        ON CONFLICT (binding_id, file_name) DO UPDATE SET plugin_name = excluded.plugin_name, version = excluded.version, known = excluded.known, disabled_at = now()`;
      try {
        await rename(b, file, file + OFF);
      } catch (err) {
        // Still on, so it mustn't be listed as off. When the folder can't be read either, the note stays: the jar may have been renamed.
        const now = await list(b).catch(() => null);
        if (now?.has(file) && !now.has(file + OFF)) await sql`DELETE FROM external_disabled_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
        throw err;
      }
      files.delete(file); files.add(file + OFF);
      await sql`DELETE FROM external_server_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
    }
  }

  async function turnOn(b: SwitchTarget, name: string, files: Set<string>) {
    const [on] = await sql`SELECT 1 FROM external_server_plugins WHERE binding_id = ${b.id} AND lower(plugin_name) = ${name.toLowerCase()} AND file_name = ANY(${[...files]})`;
    // Another version may have been put on by hand. Two of them would clash.
    if (on) return;
    const off = await sql<{ file_name: string }[]>`SELECT file_name FROM external_disabled_plugins WHERE binding_id = ${b.id} AND lower(plugin_name) = ${name.toLowerCase()} ORDER BY disabled_at DESC, file_name`;
    if (!off.length) throw new PluginSwitchError(`${name} isn't a plugin Arcten turned off on this server, so it can't be turned on.`);
    // Only the one turned off last: an older version may still be there from an earlier time.
    const file = (off.find((o) => files.has(o.file_name) || files.has(o.file_name + OFF)) ?? off[0]!).file_name;
    if (!files.has(file)) {
      // The same goes for a version put on by hand that no check has seen yet.
      if (jarsToReplace(file, [...files]).length) return;
      if (!files.has(file + OFF)) throw new PluginSwitchError(`${file}${OFF} is no longer on the server, so ${name} can't be turned on.`);
      await rename(b, file + OFF, file);
      files.delete(file + OFF); files.add(file);
    }
    // What was known comes back with it: where it came from and whether it updates by itself.
    await sql`
      INSERT INTO external_server_plugins (binding_id, file_name, file_size, file_modified, sha512, sha256, plugin_name, version, website, site, project_id, matched_by,
                                           installed_version_id, project_title, project_url, icon_url, auto_update)
      SELECT d.binding_id, d.file_name, k.file_size, k.file_modified, k.sha512, k.sha256, d.plugin_name, d.version, k.website, k.site, k.project_id, k.matched_by,
             k.installed_version_id, k.project_title, k.project_url, k.icon_url, coalesce(k.auto_update, false)
      FROM external_disabled_plugins d, jsonb_populate_record(NULL::external_server_plugins, d.known) k WHERE d.binding_id = ${b.id} AND d.file_name = ${file}
      ON CONFLICT DO NOTHING`;
    await sql`DELETE FROM external_disabled_plugins WHERE binding_id = ${b.id} AND file_name = ${file}`;
  }

  /** Make the changes in order. Stops at the first that can't be made, and throws why. One that is already so counts as made. */
  return async function switchPlugins(b: SwitchTarget, changes: readonly PluginChange[], schedule: string): Promise<void> {
    for (const end = Date.now() + UPDATE_WAIT_MS; ;) {
      const [busy] = await sql`SELECT 1 FROM external_plugin_updates WHERE binding_id = ${b.id} AND status = 'installing'`;
      if (!busy) break;
      if (Date.now() > end) throw new PluginSwitchError("Plugin updates were being installed on this server, so its plugins were left alone.");
      await new Promise((r) => setTimeout(r, 2000));
    }
    const files = await list(b);
    try {
      for (const [n, c] of changes.entries()) {
        let error: string | null = null;
        try {
          await (c.enabled ? turnOn : turnOff)(b, c.name, files);
        } catch (err) {
          if (!(err instanceof PluginSwitchError || err instanceof RunnerError)) throw err;
          error = err.message.slice(0, 300);
        }
        const { action, targetType } = serverAudit(b.connection_id, `provider.plugin.${c.enabled ? "enable" : "disable"}`);
        await sql`
          INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
          VALUES (${randomUUID()}, ${b.organization_id}, 'Arcten worker', ${action}, ${targetType}, ${b.id}, ${error ? "failure" : "success"},
                  ${sql.json({ externalServerId: b.external_server_id, name: b.external_name, plugin: c.name, schedule, error })})`;
        if (error) throw new PluginSwitchError(n ? `${n} of ${changes.length} plugins were changed. ${error}` : error);
      }
    } finally {
      await sql`UPDATE external_server_plugin_checks SET check_after = now() WHERE binding_id = ${b.id}`;
    }
  };
}
