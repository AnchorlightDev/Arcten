import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, requireAuth, type AuthContext } from "../http.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId } from "../security.js";
import {
  checkForPlatformUpdate, importNewAgentReleases, patchPlatformUpdateSettings, platformUpdateSettings, rollOutNewestAgent,
  saveUpdaterState, updaterState, updaterTokenHash, verifyUpdaterToken,
} from "../platform-updates.js";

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
      settings: { repoFullName: s.repoFullName, branch: s.branch, githubInstallationId: s.githubInstallationId, checkIntervalMinutes: s.checkIntervalMinutes, autoImportAgentReleases: s.autoImportAgentReleases },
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
      }),
      response: { 200: Overview },
    },
  }, async (req) => {
    const auth = requireAuth(req); requirePlatform(auth);
    const prev = await platformUpdateSettings(sql);
    const tracking = prev.repoFullName !== req.body.repoFullName || prev.branch !== req.body.branch;
    await patchPlatformUpdateSettings(sql, { ...req.body, autoImportBy: req.body.autoImportAgentReleases ? auth.userId : null, ...(tracking ? { latest: null, lastCheckedAt: null } : {}) });
    await audit(sql, req, { action: "platform_updates.settings", targetType: "platform", outcome: "success", metadata: req.body });
    if (tracking) await checkForPlatformUpdate(sql, mk);
    return overview();
  });

  app.post("/platform-updates/check", { schema: { tags: ["Platform updates"], summary: "Check the tracked branch (and agent releases) now", response: { 200: Overview } } }, async (req) => {
    requirePlatform(requireAuth(req));
    await checkForPlatformUpdate(sql, mk);
    await importNewAgentReleases(sql, (m, meta) => req.log.warn(meta ?? {}, m));
    return overview();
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
    const at = req.body.scheduledFor ? new Date(req.body.scheduledFor) : new Date();
    if (at.getTime() > Date.now() + 90 * 86_400_000) throw new ApiError(409, "too_far", "Schedule updates within the next 90 days.");
    const id = newId();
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
    const st = await updaterState(sql);
    await saveUpdaterState(sql, { ...st, lastSeenAt: new Date().toISOString(), host: req.body.host });
    if (req.body.installedCommit) {
      const s = await platformUpdateSettings(sql);
      if (s.installedCommit !== req.body.installedCommit) await patchPlatformUpdateSettings(sql, { installedCommit: req.body.installedCommit });
    }
    const [run] = await sql<{ id: string; branch: string; commit_sha: string }[]>`
      UPDATE platform_update_runs SET status = 'running', started_at = now(), updater_host = ${req.body.host}
      WHERE id = (SELECT id FROM platform_update_runs WHERE status = 'scheduled' AND scheduled_for <= now() ORDER BY scheduled_for LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, branch, commit_sha`;
    return { run: run ? { id: run.id, branch: run.branch, commitSha: run.commit_sha } : null };
  });

  app.post("/updater/runs/:runId/report", {
    config: { csrfExempt: true },
    bodyLimit: 256 * 1024,
    schema: {
      tags: ["Platform updates"], summary: "Host updater: report the result of a run", security: [], hide: true,
      params: z.object({ runId: Id }),
      body: z.object({ status: z.enum(["succeeded", "failed"]), deployedCommit: Sha.nullable().optional(), logTail: z.string().max(200_000).optional(), error: z.string().max(2000).optional() }),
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
      if (run.roll_out_agents) {
        try {
          await importNewAgentReleases(sql, (m, meta) => req.log.warn(meta ?? {}, m));
          const rolloutId = await rollOutNewestAgent(sql, run.requested_by);
          if (rolloutId) await sql`UPDATE platform_update_runs SET agent_rollout_id = ${rolloutId} WHERE id = ${run.id}`;
        } catch (err) {
          await sql`UPDATE platform_update_runs SET error = ${`Control plane updated, but the agent rollout didn't start: ${(err as Error).message}`.slice(0, 2000)} WHERE id = ${run.id}`;
        }
      }
    }
    await audit(sql, req, { action: `platform_updates.${req.body.status}`, targetType: "platform_update_run", targetId: run.id, outcome: req.body.status === "succeeded" ? "success" : "failure", actorLabel: "host-updater", metadata: { commit: run.commit_sha } });
    return { ok: true };
  });
};
