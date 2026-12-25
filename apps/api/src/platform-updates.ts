/**
 * Control-plane self-update.
 *
 *  1. The panel watches the update branch of the Arcten repository and records the newest commit.
 *  2. A platform administrator schedules a run (now or at a chosen time) for a specific commit.
 *  3. A host-side updater (deploy/docker/arcten-updater.sh on a systemd timer) polls the panel with its
 *     own token, claims the due run, deploys exactly that commit with the backed-up, health-gated
 *     upgrade script, and reports the result. The containers never get Docker or root access.
 *  4. When a run succeeds, the newest published agent release is rolled out to nodes (canary first).
 *     With agent auto-import on, signed agent packages from the repo's GitHub Releases are imported
 *     as they appear — still verified against the trusted signing keys.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { Sql } from "./db.js";
import type { MasterKey } from "./secrets.js";
import { branchHead, getAppConfig } from "./github.js";
import { lsRemoteHead } from "./auto-update.js";
import { apiJson, fetchPublicRelease } from "./github-releases.js";
import { compareVersions, isVersion } from "./release-format.js";
import { publishRelease, startRollout, trustedReleaseKeys } from "./updates.js";
import { newId } from "./security.js";
import { inWindow, nextWindowStart, type UpdateWindow } from "./update-window.js";

export interface PlatformUpdateSettings {
  repoFullName: string;              // owner/repo of the Arcten source
  branch: string;                    // branch the control plane tracks
  githubInstallationId: number | null; // set for a private repo reachable through the panel's GitHub App
  checkIntervalMinutes: number;
  autoImportAgentReleases: boolean;
  /** Schedule new commits on the tracked branch automatically, applied inside the maintenance window. */
  autoApply: boolean;
  windowStart: string;               // "HH:MM" local to windowTimeZone; equal start/end = any time
  windowEnd: string;
  windowTimeZone: string;
  autoImportBy: string | null;       // administrator recorded as publisher of auto-imported releases
  installedCommit: string | null;    // last commit the updater reported as deployed
  latest: { commit: string; message: string | null; checkedAt: string } | null;
  lastCheckError: string | null;
  lastCheckedAt: string | null;
}

const DEFAULTS: PlatformUpdateSettings = {
  repoFullName: "AnchorlightDev/Arcten", branch: "main", githubInstallationId: null, checkIntervalMinutes: 60,
  autoImportAgentReleases: false, autoApply: false, windowStart: "02:00", windowEnd: "05:00", windowTimeZone: "Australia/Sydney", autoImportBy: null, installedCommit: null, latest: null, lastCheckError: null, lastCheckedAt: null,
};

export interface UpdaterState { tokenHash: string | null; lastSeenAt: string | null; host: string | null; createdAt: string | null }

type Db = Sql | TransactionSql;

async function getKey<T>(sql: Db, key: string, defaults: T): Promise<T> {
  const [row] = await sql<{ value: Partial<T> }[]>`SELECT value FROM platform_settings WHERE key = ${key}`;
  return { ...defaults, ...(row?.value ?? {}) };
}
async function putKey(sql: Db, key: string, value: unknown) {
  await sql`INSERT INTO platform_settings (key, value) VALUES (${key}, ${sql.json(value as never)})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

export const platformUpdateSettings = (sql: Db) => getKey<PlatformUpdateSettings>(sql, "platform_updates", DEFAULTS);
export async function patchPlatformUpdateSettings(sql: Db, patch: Partial<PlatformUpdateSettings>) {
  const next = { ...(await platformUpdateSettings(sql)), ...patch };
  await putKey(sql, "platform_updates", next);
  return next;
}
export const updaterState = (sql: Db) => getKey<UpdaterState>(sql, "platform_updater", { tokenHash: null, lastSeenAt: null, host: null, createdAt: null });
export const saveUpdaterState = (sql: Db, s: UpdaterState) => putKey(sql, "platform_updater", s);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const updaterTokenHash = sha256;

export async function verifyUpdaterToken(sql: Db, header: string | undefined): Promise<boolean> {
  const raw = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const st = await updaterState(sql);
  if (!raw || !st.tokenHash) return false;
  const a = Buffer.from(sha256(raw), "hex"), b = Buffer.from(st.tokenHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Resolve the newest commit on the tracked branch and record it. */
export async function checkForPlatformUpdate(sql: Sql, mk: MasterKey): Promise<PlatformUpdateSettings> {
  const s = await platformUpdateSettings(sql);
  const now = new Date().toISOString();
  try {
    let head: { sha: string; message: string | null };
    // Private repos are read through the panel's GitHub App. Use the configured installation, else
    // (or if that one is gone, e.g. after a reinstall) any linked installation on the repo's owner.
    const owner = s.repoFullName.split("/")[0]!;
    const linked = (await sql<{ id: string }[]>`SELECT id::text FROM github_installations WHERE lower(account_login) = lower(${owner}) ORDER BY updated_at DESC NULLS LAST`).map((r) => Number(r.id));
    const candidates = [...new Set([...(s.githubInstallationId ? [s.githubInstallationId] : []), ...linked])];
    const appCfg = candidates.length ? await getAppConfig(sql, mk) : null;
    let viaApp: { sha: string; message: string } | null = null;
    let appError: Error | null = null;
    for (const id of appCfg ? candidates : []) {
      try {
        viaApp = await branchHead(appCfg!, id, s.repoFullName, s.branch);
        if (id !== s.githubInstallationId) await patchPlatformUpdateSettings(sql, { githubInstallationId: id });
        break;
      } catch (err) { appError = err as Error; }
    }
    if (viaApp) {
      head = { sha: viaApp.sha, message: viaApp.message.split("\n")[0]!.slice(0, 300) };
    } else if (s.githubInstallationId || appError) {
      throw appError ?? new Error("The GitHub App isn't configured, so the private repository can't be read.");
    } else {
      const sha = await lsRemoteHead(`https://github.com/${s.repoFullName}.git`, s.branch);
      let message = s.latest?.commit === sha ? s.latest.message : null;
      if (message === null) {
        const c = await apiJson(`https://api.github.com/repos/${s.repoFullName}/commits/${sha}`).catch(() => null) as { commit?: { message?: string } } | null;
        message = c?.commit?.message ? c.commit.message.split("\n")[0]!.slice(0, 300) : null;
      }
      head = { sha, message };
    }
    return await patchPlatformUpdateSettings(sql, { latest: { commit: head.sha, message: head.message, checkedAt: now }, lastCheckError: null, lastCheckedAt: now });
  } catch (err) {
    return await patchPlatformUpdateSettings(sql, { lastCheckError: (err as Error).message.slice(0, 500), lastCheckedAt: now });
  }
}

/** Import signed agent packages from the repository's public GitHub Releases that aren't published yet. */
export async function importNewAgentReleases(sql: Sql, log: (msg: string, meta?: object) => void): Promise<number> {
  const s = await platformUpdateSettings(sql);
  if (!s.autoImportAgentReleases) return 0;
  const releases = await apiJson(`https://api.github.com/repos/${s.repoFullName}/releases?per_page=10`) as { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean }[];
  const keys = await trustedReleaseKeys(sql);
  let imported = 0;
  for (const r of releases) {
    if (r.draft || typeof r.tag_name !== "string" || !r.tag_name.startsWith("arcten-agent-") || typeof r.html_url !== "string") continue;
    const version = r.tag_name.slice("arcten-agent-".length);
    const [exists] = await sql`SELECT 1 FROM agent_releases WHERE version = ${version}`;
    if (exists) continue;
    try {
      const got = await fetchPublicRelease(r.html_url, keys);
      const pub = await publishRelease(sql, got.package, s.autoImportBy, got.notes ?? undefined);
      await sql`INSERT INTO audit_events (id, actor_label, action, target_type, target_id, outcome, metadata)
                VALUES (${newId()}, 'platform-updates', 'updates.release.autoimport', 'agent_release', ${pub.id}, 'success', ${sql.json({ version: pub.version, url: r.html_url } as never)})`.catch(() => {});
      imported++;
    } catch (err) {
      log("agent release auto-import failed", { tag: r.tag_name, err: (err as Error).message });
    }
  }
  return imported;
}

/** After a successful control-plane update: roll out the newest agent release that nodes don't all run yet. */
export async function rollOutNewestAgent(sql: Sql, userId: string | null): Promise<string | null> {
  const rels = await sql<{ id: string; version: string }[]>`SELECT id, version FROM agent_releases WHERE withdrawn_at IS NULL AND channel = 'stable'`;
  const newest = rels.filter((r) => isVersion(r.version)).sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!newest) return null;
  try {
    return (await startRollout(sql, newest.id, userId)).id;
  } catch (e) {
    if ((e as { code?: string }).code === "nothing_to_update") return null;
    throw e;
  }
}

const windowOf = (s: PlatformUpdateSettings): UpdateWindow => ({ start: s.windowStart, end: s.windowEnd, timeZone: s.windowTimeZone });

/**
 * Automatic updates. Runs created here have no requester (requested_by IS NULL), which is how they're
 * told apart from runs an administrator scheduled by hand — those are never touched.
 *
 *  - A new commit on the tracked branch gets a run at the next window opening, unless that commit was
 *    already attempted (a failed or cancelled commit is not retried until a newer one lands).
 *  - A newer commit replaces the commit of an automatic run that hasn't started yet.
 *  - An automatic run whose time has come while outside the window (say the updater was offline) is
 *    pushed to the next opening, so automatic updates only ever start inside the window.
 */
export async function scheduleAutomaticUpdate(sql: Sql, now = new Date()): Promise<void> {
  const s = await platformUpdateSettings(sql);
  const auto = await sql<{ id: string; commit_sha: string; scheduled_for: Date }[]>`
    SELECT id, commit_sha, scheduled_for FROM platform_update_runs WHERE status = 'scheduled' AND requested_by IS NULL`;
  if (!s.autoApply) {
    // Turning automatic updates off withdraws the automatic runs that haven't started.
    if (auto.length) await sql`UPDATE platform_update_runs SET status = 'cancelled', finished_at = now(), error = 'Automatic updates were turned off.' WHERE status = 'scheduled' AND requested_by IS NULL`;
    return;
  }
  const w = windowOf(s);
  const latest = s.latest?.commit && s.latest.commit !== s.installedCommit ? s.latest : null;
  for (const run of auto) {
    if (latest && run.commit_sha !== latest.commit) {
      await sql`UPDATE platform_update_runs SET commit_sha = ${latest.commit}, commit_message = ${latest.message}, branch = ${s.branch} WHERE id = ${run.id} AND status = 'scheduled'`;
    }
    if (run.scheduled_for.getTime() <= now.getTime() && !inWindow(now, w)) {
      await sql`UPDATE platform_update_runs SET scheduled_for = ${nextWindowStart(now, w)} WHERE id = ${run.id} AND status = 'scheduled'`;
    }
  }
  if (!latest) {
    // No update available: cancel any stale auto-scheduled runs (the commit is now installed).
    if (auto.length) await sql`UPDATE platform_update_runs SET status = 'cancelled', finished_at = now(), error = 'The scheduled commit is already installed.' WHERE status = 'scheduled' AND requested_by IS NULL`;
    return;
  }
  if (auto.length) return;
  const [attempted] = await sql`SELECT 1 FROM platform_update_runs WHERE commit_sha = ${latest.commit} LIMIT 1`;
  if (attempted) return;
  const id = newId();
  try {
    await sql`INSERT INTO platform_update_runs (id, branch, commit_sha, commit_message, scheduled_for, roll_out_agents, requested_by)
              VALUES (${id}, ${s.branch}, ${latest.commit}, ${latest.message}, ${nextWindowStart(now, w)}, true, NULL)`;
    await sql`INSERT INTO audit_events (id, actor_label, action, target_type, target_id, outcome, metadata)
              VALUES (${newId()}, 'platform-updates', 'platform_updates.auto_schedule', 'platform_update_run', ${id}, 'success', ${sql.json({ commit: latest.commit } as never)})`.catch(() => {});
  } catch (e) {
    // Another update is already scheduled or running (one active run at a time); try again next tick.
    if ((e as { code?: string }).code !== "23505") throw e;
  }
}

/** Periodic background work, run from every API replica (claims are idempotent / cheap). */
export function startPlatformUpdateWatcher(deps: { sql: Sql; mk: MasterKey; log: { warn: (o: object, m: string) => void } }): () => void {
  const { sql, mk, log } = deps;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await scheduleAutomaticUpdate(sql).catch((err) => log.warn({ err: (err as Error).message }, "automatic update scheduling failed"));
      // Claim the check slot so replicas don't all hit GitHub.
      const claimed = await sql`
        UPDATE platform_settings SET value = jsonb_set(value, '{lastCheckedAt}', to_jsonb(now()::text))
        WHERE key = 'platform_updates'
          AND (value->>'lastCheckedAt' IS NULL OR (value->>'lastCheckedAt')::timestamptz < now() - make_interval(mins => coalesce((value->>'checkIntervalMinutes')::int, 60)))
        RETURNING key`;
      const [exists] = await sql`SELECT 1 FROM platform_settings WHERE key = 'platform_updates'`;
      if (!claimed.length && exists) return;
      await checkForPlatformUpdate(sql, mk);
      await importNewAgentReleases(sql, (m, meta) => log.warn(meta ?? {}, m));
      await scheduleAutomaticUpdate(sql);
    } catch (err) {
      log.warn({ err: (err as Error).message }, "platform update check failed");
    } finally {
      busy = false;
    }
  };
  void tick();
  const t = setInterval(() => void tick(), 60_000);
  t.unref();
  return () => clearInterval(t);
}
