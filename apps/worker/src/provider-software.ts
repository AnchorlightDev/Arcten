/**
 * Looks for software updates for Minecraft servers: Arcten's own and those at a hosting provider.
 *
 * A few servers are checked on each run: the ones never checked, the ones someone asked to check now,
 * and the ones last checked more than six hours ago. A check reads the server's own files to see which
 * build it runs, then asks the project's website (PaperMC or Purpur) for the newest build. When that is
 * newer, a provider is asked what it offers: it can be some days behind, and an update installs its newest.
 * Arcten's own servers get the build from the project itself.
 */
import type postgres from "postgres";
import { ProviderRunnerClient, RunnerError } from "@arcten/core/provider-runner";
import { ServerControl } from "@arcten/core/server-control";
import { detectRunningSoftware, latestSoftware, softwareProject, SoftwareUnknown, UpstreamUnavailable, type LatestSoftware, type RunningSoftware, type SoftwareProject } from "@arcten/core/provider-software";

/** Each check runs the provider's CLI once or twice, so only a few are done per run. */
const BATCH = 3;
const NEXT_CHECK = "6 hours";
/** After a failed check. The reason is usually short-lived: the server has never started, or a website is down. */
const RETRY = "30 minutes";
/** After an update is requested, the server needs a moment to restart and record its new build. */
const AFTER_UPDATE = "2 minutes";

interface Due {
  id: string; connection_id: string | null; external_server_id: string; external_software: string | null;
  /** One of Arcten's own servers: the version and build its jar was downloaded as, once that jar is in use. */
  own_version: string | null; own_build: string | null;
  /** An update was asked for in the last 15 minutes, and this is what the server ran before it. */
  updating: boolean | null; update_from_version: string | null; update_from_build: number | null;
}

export function providerSoftwareWorker(sql: postgres.Sql, runner = new ProviderRunnerClient(process.env.ARCTEN_PROVIDER_RUNNER_SOCKET), publish: (nodeId: string) => Promise<unknown> = async () => {}) {
  const servers = new ServerControl(sql, runner, publish);

  /** The build a server runs. Its own files say so best. Arcten also knows which jar it gave its own servers. */
  async function runningOn(b: Due, project: SoftwareProject): Promise<RunningSoftware> {
    try {
      return await detectRunningSoftware(servers, b.connection_id, b.external_server_id, project);
    } catch (err) {
      if (err instanceof SoftwareUnknown && b.own_version && /^\d{1,6}$/.test(b.own_build ?? "")) return { version: b.own_version, build: Number(b.own_build) };
      throw err;
    }
  }

  async function check(b: Due): Promise<"checked" | "failed"> {
    const project = softwareProject(b.external_software);
    if (!project) return "failed";
    let running: RunningSoftware | null = null;
    let latest: LatestSoftware | null = null;
    let projectBuild: number | null = null;
    let error: string | null = null;
    try {
      running = await runningOn(b, project);
      const released = await latestSoftware(project, running.version);
      projectBuild = released.latestBuild;
      let latestBuild = released.latestBuild;
      if (b.connection_id && latestBuild !== null && latestBuild > running.build) {
        const offered = await runner.newestOfferedBuild(b.connection_id, b.external_server_id);
        if (offered === null) throw new SoftwareUnknown("A newer build is out, but the provider didn't say whether it offers it.");
        latestBuild = Math.min(latestBuild, offered);
      }
      latest = { ...released, latestBuild };
    } catch (err) {
      if (err instanceof SoftwareUnknown || err instanceof UpstreamUnavailable) error = err.message;
      else if (err instanceof RunnerError) error = err.message.slice(0, 300);
      else throw err;
    }
    // A server that hasn't finished restarting after an update still shows its old build: look again soon.
    const stillOld = b.updating === true && running !== null && running.build === b.update_from_build && running.version === b.update_from_version;
    const wait = stillOld ? AFTER_UPDATE : error ? RETRY : NEXT_CHECK;
    await sql`
      INSERT INTO external_server_software (binding_id, project, version, build, latest_build, project_build, latest_version, checked_at, check_after, error)
      VALUES (${b.id}, ${project}, ${running?.version ?? null}, ${running?.build ?? null}, ${latest?.latestBuild ?? null}, ${projectBuild}, ${latest?.latestVersion ?? null},
              now(), now() + ${wait}::interval, ${error})
      ON CONFLICT (binding_id) DO UPDATE
      SET project = excluded.project, checked_at = now(), check_after = excluded.check_after, error = excluded.error,
          -- What was known is kept when a check can't tell: one bad answer must not hide an update.
          version = coalesce(excluded.version, CASE WHEN external_server_software.project = excluded.project THEN external_server_software.version END),
          build = coalesce(excluded.build, CASE WHEN external_server_software.project = excluded.project THEN external_server_software.build END),
          latest_build = CASE WHEN ${latest !== null} THEN excluded.latest_build WHEN external_server_software.project = excluded.project THEN external_server_software.latest_build END,
          project_build = CASE WHEN ${latest !== null} THEN excluded.project_build WHEN external_server_software.project = excluded.project THEN external_server_software.project_build END,
          latest_version = CASE WHEN ${latest !== null} THEN excluded.latest_version WHEN external_server_software.project = excluded.project THEN external_server_software.latest_version END`;
    return error ? "failed" : "checked";
  }

  return async function checkProviderSoftware(): Promise<Record<string, number>> {
    const due = await sql<Due[]>`
      SELECT b.id, b.connection_id, b.external_server_id, b.external_software,
             m.mc_version AS own_version, m.build AS own_build,
             s.update_requested_at > now() - interval '15 minutes' AS updating, s.update_from_version, s.update_from_build
      FROM external_server_bindings b
      LEFT JOIN hosting_provider_connections c ON c.id = b.connection_id
      LEFT JOIN minecraft_servers m ON m.id = b.id AND m.applied_at IS NOT NULL AND (m.config_changed_at IS NULL OR m.config_changed_at <= m.applied_at)
      LEFT JOIN external_server_software s ON s.binding_id = b.id
      WHERE (b.connection_id IS NULL OR c.status = 'connected') AND b.last_seen_at > now() - interval '10 minutes'
        AND b.external_software ~* 'paper|purpur|velocity'
        -- Never checked, due, or checked while the server ran other software (it was Paper and is Velocity now).
        AND (s.binding_id IS NULL OR s.check_after <= now() OR NOT coalesce(b.external_software ~* s.project, true))
      ORDER BY s.check_after NULLS FIRST LIMIT ${BATCH}`;
    let checked = 0, failed = 0;
    for (const b of due) {
      try {
        if ((await check(b)) === "checked") checked++; else failed++;
      } catch {
        // Something unexpected. Put the server to the back of the queue so it can't hold up the others.
        failed++;
        await sql`
          INSERT INTO external_server_software (binding_id, check_after) VALUES (${b.id}, now() + ${RETRY}::interval)
          ON CONFLICT (binding_id) DO UPDATE SET check_after = excluded.check_after`;
      }
    }
    return { checked, failed };
  };
}
