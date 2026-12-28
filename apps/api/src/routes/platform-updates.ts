import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, requireAuth, type AuthContext } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId } from "../security.js";
import { RELEASE_FORMAT } from "../release-format.js";
import { publishRelease } from "../updates.js";
import { isValidTimeZone, isValidWindowTime } from "../update-window.js";
import {
  checkForPlatformUpdate, importNewAgentReleases, patchPlatformUpdateSettings, platformUpdateSettings, rollOutNewestAgent,
  saveUpdaterState, scheduleAutomaticUpdate, updaterState, updaterTokenHash, verifyUpdaterToken,
} from "../platform-updates.js";
import { getAppConfig, listRepoBranches } from "../github.js";

function requirePlatform(a: AuthContext) {
  if (a.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can manage platform updates.");
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const Run = z.object({
  id: Id, branch: z.string(), commitSha: z.string(), commitMessage: z.string().nullable(), scheduledFor: z.string(),
  status: z.enum(["scheduled", "running", "succeeded", "failed", "cancelled"]), rollOutAgents: z.boolean(), agentRolloutId: z.string().nullable(),
  requestedBy: z.string().nullable(), updaterHost: z.string().nullable(), logTail: z.string().nullable(), error: z.string().nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), finishedAt: z.string().nullable(),
});
type RunRow = {
  id: string; branch: string; commit_sha: string; commit_message: string | null; scheduled_for: Date; status: z.infer<typeof Run>["status"];
  roll_out_agents: boolean; agent_rollout_id: string | null; requester: string | null; updater_host: string | null; log_tail: string | null;
  error: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
};
const toRun = (r: RunRow): z.infer<typeof Run> => ({
  id: r.id, branch: r.branch, commitSha: r.commit_sha, commitMessage: r.commit_message, scheduledFor: isoReq(r.scheduled_for), status: r.status,
  rollOutAgents: r.roll_out_agents, agentRolloutId: r.agent_rollout_id, requestedBy: r.requester, updaterHost: r.updater_host, logTail: r.log_tail,
  error: r.error, createdAt: isoReq(r.created_at), startedAt: iso(r.started_at), finishedAt: iso(r.finished_at),
});

const Overview = z.object({
  settings: z.object({
    repoFullName: z.string(), branch: z.string(), githubInstallationId: z.number().nullable(), checkIntervalMinutes: z.number(), autoImportAgentReleases: z.boolean(),
    autoApply: z.boolean(), windowStart: z.string(), windowEnd: z.string(), windowTimeZone: z.string(),
  }),
  installedCommit: z.string().nullable(),
  latest: z.object({ commit: z.string(), message: z.string().nullable(), checkedAt: z.string() }).nullable(),
  updateAvailable: z.boolean(),
  lastCheckError: z.string().nullable(),
  updater: z.object({ configured: z.boolean(), lastSeenAt: z.string().nullable(), host: z.string().nullable(), online: z.boolean() }),
  runs: z.array(Run),
});

export const platformUpdateRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const selectRuns = sql`SELECT r.*, u.display_name AS requester FROM platform_update_runs r LEFT JOIN users u ON u.id = r.requested_by`;

  async function overview(): Promise<z.infer<typeof Overview>> {
    const s = await platformUpdateSettings(sql);
    const up = await updaterState(sql);
    const runs = await sql<RunRow[]>`${selectRuns} ORDER BY r.created_at DESC LIMIT 20`;
    return {
      settings: {
        repoFullName: s.repoFullName, branch: s.branch, githubInstallationId: s.githubInstallationId, checkIntervalMinutes: s.checkIntervalMinutes, autoImportAgentReleases: s.autoImportAgentReleases,
        autoApply: s.autoApply, windowStart: s.windowStart, windowEnd: s.windowEnd, windowTimeZone: s.windowTimeZone,
      },
      installedCommit: s.installedCommit, latest: s.latest, lastCheckError: s.lastCheckError,
      updateAvailable: !!s.latest && s.latest.commit !== s.installedCommit,
      updater: { configured: !!up.tokenHash, lastSeenAt: up.lastSeenAt, host: up.host, online: !!up.lastSeenAt && Date.now() - Date.parse(up.lastSeenAt) < 5 * 60_000 },
      runs: runs.map(toRun),
    };
  }

  // ── Administrator endpoints ─────────────────────────────────────────────────

  app.get("/platform-updates", { schema: { tags: ["Platform updates"], summary: "Control-plane version, available update, updater status and recent runs", response: { 200: Overview } } }, async (req) => {
    requirePlatform(requireAuth(req));
    return overview();
  });

  app.put("/platform-updates/settings", {
    schema: {
      tags: ["Platform updates"], summary: "Change which repository/branch the control plane tracks",
      body: z.object({
        repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/), branch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/).refine((b) => !b.includes("..")),
        githubInstallationId: z.number().int().positive().nullable(), checkIntervalMinutes: z.number().int().min(5).max(1440), autoImportAgentReleases: z.boolean(),
        autoApply: z.boolean().optional(),
        windowStart: z.string().refine(isValidWindowTime, "Use 24-hour HH:MM.").optional(),
        windowEnd: z.string().refine(isValidWindowTime, "Use 24-hour HH:MM.").optional(),
        windowTimeZone: z.string().max(64).refine(isValidTimeZone, "Unknown time zone.").optional(),
      }),
      response: { 200: Overview },
    },
  }, async (req) => {
    const auth = requireAuth(req); requirePlatform(auth);
    const prev = await platformUpdateSettings(sql);
    const tracking = prev.repoFullName !== req.body.repoFullName || prev.branch !== req.body.branch;
    const given = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined)) as Partial<typeof req.body>;
    await patchPlatformUpdateSettings(sql, { ...given, autoImportBy: req.body.autoImportAgentReleases ? auth.userId : null, ...(tracking ? { latest: null, lastCheckedAt: null } : {}) });
    await audit(sql, req, { action: "platform_updates.settings", targetType: "platform", outcome: "success", metadata: req.body });
    if (tracking) await checkForPlatformUpdate(sql, mk);
    await scheduleAutomaticUpdate(sql);
    return overview();
  });

  app.post("/platform-updates/check", { schema: { tags: ["Platform updates"], summary: "Check the tracked branch (and agent releases) now", response: { 200: Overview } } }, async (req) => {
    requirePlatform(requireAuth(req));
    await checkForPlatformUpdate(sql, mk);
    await importNewAgentReleases(sql, (m, meta) => req.log.warn(meta ?? {}, m));
    return overview();
  });

  app.get("/platform-updates/branches", {
    schema: {
      tags: ["Platform updates"], summary: "List branches of the tracked repository",
      response: { 200: z.object({ branches: z.array(z.object({ name: z.string(), isDefault: z.boolean() })) }) },
    },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const s = await platformUpdateSettings(sql);
    if (!s.githubInstallationId) throw new ApiError(400, "no_installation", "A GitHub App installation is required to list branches.");
    const cfg = await getAppConfig(sql, mk);
    if (!cfg) throw new ApiError(400, "no_github_app", "No GitHub App is configured.");
    const branches = await listRepoBranches(cfg, s.githubInstallationId, s.repoFullName);
    return { branches };
  });

  app.post("/platform-updates/runs", {
    schema: {
      tags: ["Platform updates"], summary: "Schedule a control-plane update (defaults: newest commit, now)",
      body: z.object({ commitSha: Sha.optional(), scheduledFor: z.string().datetime({ offset: true }).optional(), rollOutAgents: z.boolean().default(true) }),
      response: { 201: Run, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req); requirePlatform(auth);
    const s = await platformUpdateSettings(sql);
    const commit = req.body.commitSha ?? s.latest?.commit;
    if (!commit) throw new ApiError(409, "no_commit", "No commit is known for the tracked branch yet. Check for updates first.");
    if (commit === s.installedCommit) throw new ApiError(409, "already_installed", "That commit is already installed.");
    const at = req.body.scheduledFor ? new Date(req.body.scheduledFor) : new Date();
    if (at.getTime() > Date.now() + 90 * 86_400_000) throw new ApiError(409, "too_far", "Schedule updates within the next 90 days.");
    const id = newId();
    // A hand-scheduled update takes the place of a pending automatic one.
    await sql`UPDATE platform_update_runs SET status = 'cancelled', finished_at = now(), error = 'Replaced by a manually scheduled update.'
              WHERE status = 'scheduled' AND requested_by IS NULL`;
    try {
      await sql`INSERT INTO platform_update_runs (id, branch, commit_sha, commit_message, scheduled_for, roll_out_agents, requested_by)
                VALUES (${id}, ${s.branch}, ${commit}, ${commit === s.latest?.commit ? s.latest.message : null}, ${at}, ${req.body.rollOutAgents}, ${auth.userId})`;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ApiError(409, "update_pending", "An update is already scheduled or running. Cancel it first.");
      throw e;
    }
    await audit(sql, req, { action: "platform_updates.schedule", targetType: "platform_update_run", targetId: id, outcome: "success", metadata: { commit, scheduledFor: at.toISOString() } });
    const [row] = await sql<RunRow[]>`${selectRuns} WHERE r.id = ${id}`;
    return reply.code(201).send(toRun(row!));
  });

  app.post("/platform-updates/runs/:runId/cancel", {
    schema: { tags: ["Platform updates"], summary: "Cancel a scheduled update (a running one can't be stopped)", params: z.object({ runId: Id }), response: { 200: Run, 409: ErrorBody } },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const r = await sql`UPDATE platform_update_runs SET status = 'cancelled', finished_at = now() WHERE id = ${req.params.runId} AND status = 'scheduled' RETURNING id`;
    if (!r.length) throw new ApiError(409, "not_cancellable", "Only scheduled updates can be cancelled.");
    await audit(sql, req, { action: "platform_updates.cancel", targetType: "platform_update_run", targetId: req.params.runId, outcome: "success" });
    const [row] = await sql<RunRow[]>`${selectRuns} WHERE r.id = ${req.params.runId}`;
    return toRun(row!);
  });

  app.post("/platform-updates/updater-token", {
    schema: { tags: ["Platform updates"], summary: "Create (or replace) the host updater's token. Shown once.", response: { 200: z.object({ token: z.string() }) } },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const token = `arcupd_${randomBytes(32).toString("base64url")}`;
    await saveUpdaterState(sql, { tokenHash: updaterTokenHash(token), lastSeenAt: null, host: null, createdAt: new Date().toISOString() });
    await audit(sql, req, { action: "platform_updates.updater_token", targetType: "platform", outcome: "success" });
    return { token };
  });

  // ── Host updater endpoints (updater token, not a user session) ─────────────

  async function requireUpdater(header: string | undefined) {
    if (!(await verifyUpdaterToken(sql, header))) throw new ApiError(401, "unauthorized", "Invalid updater token.");
  }

  app.post("/updater/claim", {
    config: { csrfExempt: true },
    schema: {
      tags: ["Platform updates"], summary: "Host updater: claim a due update", security: [], hide: true,
      body: z.object({ host: z.string().max(200), installedCommit: Sha.nullable().optional() }),
      response: { 200: z.object({ run: z.object({ id: Id, branch: z.string(), commitSha: z.string() }).nullable() }) },
    },
  }, async (req) => {
    await requireUpdater(req.headers.authorization);
    // Refresh automatic runs first so one never starts outside its maintenance window.
    await scheduleAutomaticUpdate(sql).catch((err) => req.log.warn({ err: (err as Error).message }, "automatic update scheduling failed"));
    const st = await updaterState(sql);
    await saveUpdaterState(sql, { ...st, lastSeenAt: new Date().toISOString(), host: req.body.host });
    if (req.body.installedCommit) {
      const s = await platformUpdateSettings(sql);
      if (s.installedCommit !== req.body.installedCommit) await patchPlatformUpdateSettings(sql, { installedCommit: req.body.installedCommit });
    }
    // The updater holds a host lock while it works and only claims when it's idle, so a run this host
    // still has as 'running' was orphaned (the process stopped, or its report never got through while
    // the panel restarted). Settle it from what's actually installed instead of leaving it spinning.
    if (req.body.installedCommit) {
      const settled = await sql<{ id: string; roll_out_agents: boolean; requested_by: string | null }[]>`
        UPDATE platform_update_runs SET status = 'succeeded', finished_at = now(),
                  error = 'The updater stopped before reporting, but this commit is installed.'
                WHERE status = 'running' AND updater_host = ${req.body.host} AND commit_sha = ${req.body.installedCommit}
                RETURNING id, roll_out_agents, requested_by`;
      // The report usually goes missing because the panel was restarting; the nodes still need the new agent.
      for (const run of settled) if (run.roll_out_agents) await rollOutAfterUpdate(run, req.log);
    }
    await sql`UPDATE platform_update_runs SET status = 'failed', finished_at = now(),
                error = 'The updater stopped before reporting, and this commit isn''t installed. Check the host log, then schedule it again.'
              WHERE status = 'running' AND updater_host = ${req.body.host}`;
    const [run] = await sql<{ id: string; branch: string; commit_sha: string }[]>`
      UPDATE platform_update_runs SET status = 'running', started_at = now(), updater_host = ${req.body.host}
      WHERE id = (SELECT id FROM platform_update_runs WHERE status = 'scheduled' AND scheduled_for <= now() ORDER BY scheduled_for LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, branch, commit_sha`;
    return { run: run ? { id: run.id, branch: run.branch, commitSha: run.commit_sha } : null };
  });

  /** After a successful control-plane update: update every node (not held back) to the newest agent release. */
  async function rollOutAfterUpdate(run: { id: string; requested_by: string | null }, log: { warn: (o: object, m: string) => void }) {
    try {
      await importNewAgentReleases(sql, (m, meta) => log.warn(meta ?? {}, m));
      const rolloutId = await rollOutNewestAgent(sql, run.requested_by);
      if (rolloutId) await sql`UPDATE platform_update_runs SET agent_rollout_id = ${rolloutId} WHERE id = ${run.id}`;
    } catch (err) {
      await sql`UPDATE platform_update_runs SET error = ${`Control plane updated, but the agent rollout didn't start: ${(err as Error).message}`.slice(0, 2000)} WHERE id = ${run.id}`;
    }
  }

  // The host updater signs the agent it just built with the host's release key and publishes it here.
  // The package is verified against the trusted keys exactly like an uploaded one, so this token alone
  // can't get unsigned code onto nodes.
  app.post("/updater/agent-releases", {
    config: { csrfExempt: true },
    bodyLimit: 40 * 1024 * 1024,
    schema: {
      tags: ["Platform updates"], summary: "Host updater: publish a host-signed agent release", security: [], hide: true,
      body: z.object({
        package: z.object({ format: z.literal(RELEASE_FORMAT), manifest: z.string().max(64 * 1024), signature: z.string().max(200), keyId: z.string().max(64), files: z.record(z.string(), z.string()) }),
        notes: z.string().max(2000).optional(),
        rollout: z.boolean().default(false),
      }),
      response: { 200: z.object({ version: z.string(), created: z.boolean(), rolloutId: z.string().nullable() }), 400: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    await requireUpdater(req.headers.authorization);
    let version: string;
    try { version = (JSON.parse(req.body.package.manifest) as { version?: unknown }).version as string; } catch { version = ""; }
    if (typeof version !== "string" || !version) throw new ApiError(400, "release_rejected", "The release manifest has no version.");
    const [exists] = await sql`SELECT 1 FROM agent_releases WHERE version = ${version}`;
    let created = false;
    if (!exists) {
      const pub = await publishRelease(sql, req.body.package, null, req.body.notes);
      created = true;
      await audit(sql, req, { action: "updates.release.host_publish", targetType: "agent_release", targetId: pub.id, outcome: "success", actorLabel: "host-updater", metadata: { version } });
    }
    const rolloutId = req.body.rollout ? await rollOutNewestAgent(sql, null) : null;
    return { version, created, rolloutId };
  });

  // Live progress: the host updater sends the tail of its log every few seconds while it works.
  app.put("/updater/runs/:runId/log", {
    config: { csrfExempt: true },
    bodyLimit: 256 * 1024,
    schema: {
      tags: ["Platform updates"], summary: "Host updater: replace the running update's live log tail", security: [], hide: true,
      params: z.object({ runId: Id }),
      body: z.object({ logTail: z.string().max(200_000) }),
      response: { 200: z.object({ ok: z.boolean() }) },
    },
  }, async (req) => {
    await requireUpdater(req.headers.authorization);
    const r = await sql`UPDATE platform_update_runs SET log_tail = ${req.body.logTail.slice(-60_000)} WHERE id = ${req.params.runId} AND status = 'running' RETURNING id`;
    return { ok: r.length > 0 };
  });

  app.post("/updater/runs/:runId/report", {
    config: { csrfExempt: true },
    bodyLimit: 256 * 1024,
    schema: {
      tags: ["Platform updates"], summary: "Host updater: report the result of a run", security: [], hide: true,
      params: z.object({ runId: Id }),
      body: z.object({ status: z.enum(["succeeded", "failed"]), deployedCommit: Sha.nullable().optional(), logTail: z.string().max(200_000).optional(), error: z.string().max(2000).nullable().optional() }),
      response: { 200: z.object({ ok: z.boolean() }), 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    await requireUpdater(req.headers.authorization);
    const [run] = await sql<{ id: string; roll_out_agents: boolean; requested_by: string | null; commit_sha: string }[]>`
      UPDATE platform_update_runs SET status = ${req.body.status}, finished_at = now(), log_tail = ${req.body.logTail?.slice(-60_000) ?? null}, error = ${req.body.error ?? null}
      WHERE id = ${req.params.runId} AND status = 'running' RETURNING id, roll_out_agents, requested_by, commit_sha`;
    if (!run) {
      const [alreadyReported] = await sql<{ status: string }[]>`SELECT status FROM platform_update_runs WHERE id = ${req.params.runId}`;
      if (alreadyReported?.status === req.body.status) return { ok: true };
      throw new ApiError(404, "not_found", "No running update with that id.");
    }
    if (req.body.status === "succeeded" && req.body.deployedCommit && req.body.deployedCommit !== run.commit_sha) {
      await sql`UPDATE platform_update_runs SET status = 'failed', finished_at = now(), error = 'Updater reported a different commit than the scheduled one.' WHERE id = ${run.id}`;
      throw new ApiError(409, "commit_mismatch", "The updater reported a commit other than the scheduled commit; the run is marked failed.");
    }
    if (req.body.status === "succeeded") {
      await patchPlatformUpdateSettings(sql, { installedCommit: req.body.deployedCommit ?? run.commit_sha });
      if (run.roll_out_agents) await rollOutAfterUpdate(run, req.log);
    }
    await audit(sql, req, { action: `platform_updates.${req.body.status}`, targetType: "platform_update_run", targetId: run.id, outcome: req.body.status === "succeeded" ? "success" : "failure", actorLabel: "host-updater", metadata: { commit: run.commit_sha } });
    return { ok: true };
  });
};
