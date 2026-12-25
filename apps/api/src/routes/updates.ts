import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, noContent, notFound, requireAuth, type AuthContext } from "../http.js";
import { fetchPublicRelease, ReleaseImportError } from "../github-releases.js";
import { RELEASE_FORMAT } from "../release-format.js";
import { Id, iso, isoReq } from "../schemas.js";
import { normaliseKey, publishRelease, saveUpdateSettings, startRollout, updateSettings } from "../updates.js";

const MiB = 1024 * 1024;

function requirePlatform(a: AuthContext) {
  if (a.platformRole === "none") throw new ApiError(403, "forbidden", "Only platform administrators can manage agent updates.");
}

const Settings = z.object({
  trustedKeys: z.array(z.object({ keyId: z.string(), label: z.string(), addedAt: z.string(), publicKeyPem: z.string() })),
  autoRollout: z.boolean(), batchPercent: z.number(), verifyTimeoutSeconds: z.number(),
});

const Release = z.object({
  id: Id, version: z.string(), channel: z.enum(["stable", "beta"]), keyId: z.string(), notes: z.string().nullable(),
  files: z.array(z.object({ name: z.string(), sha256: z.string(), sizeBytes: z.number() })),
  publishedBy: z.string().nullable(), createdAt: z.string(), withdrawnAt: z.string().nullable(),
  nodesOnVersion: z.number(),
});

const RolloutNode = z.object({
  nodeId: Id, nodeName: z.string(), position: z.number(), state: z.string(), fromVersion: z.string().nullable(), currentVersion: z.string().nullable(),
  connected: z.boolean(), error: z.string().nullable(), startedAt: z.string().nullable(), finishedAt: z.string().nullable(),
});
const Rollout = z.object({
  id: Id, releaseId: Id, version: z.string(), channel: z.string(), status: z.string(), pausedReason: z.string().nullable(), batchPercent: z.number(),
  counts: z.object({ total: z.number(), pending: z.number(), inProgress: z.number(), succeeded: z.number(), failed: z.number(), skipped: z.number() }),
  createdBy: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable(),
  nodes: z.array(RolloutNode).optional(),
});

export const updateRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  // ── Settings & trusted keys ────────────────────────────────────────────────

  app.get("/settings/updates", { schema: { tags: ["Agent updates"], summary: "Update policy and trusted release signing keys", response: { 200: Settings } } }, async (req) => {
    requirePlatform(requireAuth(req));
    return updateSettings(sql);
  });

  app.put("/settings/updates", {
    schema: { tags: ["Agent updates"], summary: "Change the update policy",
      body: z.object({ autoRollout: z.boolean(), batchPercent: z.number().int().min(1).max(100), verifyTimeoutSeconds: z.number().int().min(60).max(1800) }),
      response: { 200: Settings } },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const s = { ...(await updateSettings(sql)), ...req.body };
    await saveUpdateSettings(sql, s);
    await audit(sql, req, { action: "updates.settings.update", targetType: "platform", outcome: "success", metadata: req.body });
    return s;
  });

  app.post("/settings/updates/keys", {
    schema: { tags: ["Agent updates"], summary: "Trust a release signing key (Ed25519 public key, PEM)",
      body: z.object({ publicKeyPem: z.string().max(2000), label: z.string().trim().min(1).max(80) }), response: { 201: Settings, 400: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    requirePlatform(requireAuth(req));
    const { pem, keyId } = normaliseKey(req.body.publicKeyPem);
    const s = await updateSettings(sql);
    if (s.trustedKeys.some((k) => k.keyId === keyId)) throw new ApiError(409, "key_exists", "That key is already trusted.");
    s.trustedKeys.push({ keyId, publicKeyPem: pem, label: req.body.label, addedAt: new Date().toISOString() });
    await saveUpdateSettings(sql, s);
    await audit(sql, req, { action: "updates.key.add", targetType: "platform", outcome: "success", metadata: { keyId, label: req.body.label } });
    return reply.code(201).send(s);
  });

  app.delete("/settings/updates/keys/:keyId", {
    schema: { tags: ["Agent updates"], summary: "Stop trusting a release signing key here (nodes keep keys they pinned)", params: z.object({ keyId: z.string() }), response: { 200: Settings, 404: ErrorBody } },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const s = await updateSettings(sql);
    const before = s.trustedKeys.length;
    s.trustedKeys = s.trustedKeys.filter((k) => k.keyId !== req.params.keyId);
    if (s.trustedKeys.length === before) throw notFound("Key");
    await saveUpdateSettings(sql, s);
    await audit(sql, req, { action: "updates.key.remove", targetType: "platform", outcome: "success", metadata: { keyId: req.params.keyId } });
    return s;
  });

  // ── Releases ────────────────────────────────────────────────────────────────

  type RelRow = { id: string; version: string; channel: "stable" | "beta"; key_id: string; notes: string | null; publisher: string | null; created_at: Date; withdrawn_at: Date | null; files: { name: string; sha256: string; size_bytes: number }[]; on_version: string };
  const selectReleases = (where: ReturnType<typeof sql>) => sql<RelRow[]>`
    SELECT r.*, u.display_name AS publisher,
      (SELECT json_agg(json_build_object('name', name, 'sha256', sha256, 'size_bytes', size_bytes) ORDER BY name) FROM agent_release_files f WHERE f.release_id = r.id) AS files,
      (SELECT count(*) FROM nodes n WHERE n.removed_at IS NULL AND n.agent_version = r.version) AS on_version
    FROM agent_releases r LEFT JOIN users u ON u.id = r.published_by WHERE ${where} ORDER BY r.created_at DESC`;
  const toRelease = (r: RelRow) => ({
    id: r.id, version: r.version, channel: r.channel, keyId: r.key_id, notes: r.notes,
    files: (r.files ?? []).map((f) => ({ name: f.name, sha256: f.sha256, sizeBytes: f.size_bytes })),
    publishedBy: r.publisher, createdAt: isoReq(r.created_at), withdrawnAt: iso(r.withdrawn_at), nodesOnVersion: Number(r.on_version),
  });

  const PublishResult = z.object({ release: Release, rolloutId: Id.nullable(), rolloutNote: z.string().nullable() });
  async function publishAndRollout(req: FastifyRequest, reply: FastifyReply, auth: AuthContext, pkg: import("../release-format.js").ReleasePackage, notes: string | undefined, rollout: boolean | undefined) {
    const r = await publishRelease(sql, pkg, auth.userId, notes);
    const s = await updateSettings(sql);
    await audit(sql, req, { action: "updates.release.publish", targetType: "agent_release", targetId: r.id, outcome: "success", metadata: { version: r.version, channel: r.channel, keyId: r.keyId } });
    let rolloutId: string | null = null;
    let rolloutNote: string | null = null;
    if (rollout ?? s.autoRollout) {
      try {
        const ro = await startRollout(sql, r.id, auth.userId);
        rolloutId = ro.id;
        rolloutNote = `Rolling out to ${ro.nodes} node${ro.nodes === 1 ? "" : "s"}, canary first.`;
        await audit(sql, req, { action: "updates.rollout.start", targetType: "agent_rollout", targetId: ro.id, outcome: "success", metadata: { version: r.version, nodes: ro.nodes, automatic: true } });
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== "nothing_to_update") throw e;
        rolloutNote = e.message;
      }
    }
    const [rel] = await selectReleases(sql`r.id = ${r.id}`);
    return reply.code(201).send({ release: toRelease(rel!), rolloutId, rolloutNote });
  }

  app.get("/agent-releases", { schema: { tags: ["Agent updates"], summary: "Published agent releases", response: { 200: z.object({ items: z.array(Release) }) } } }, async (req) => {
    requirePlatform(requireAuth(req));
    return { items: (await selectReleases(sql`true`)).map(toRelease) };
  });

  app.post("/agent-releases/import-preview", {
    schema: {
      tags: ["Agent updates"], summary: "Preview a signed agent package from a public GitHub Release",
      body: z.object({ releaseUrl: z.string().min(1).max(2048) }),
      response: { 200: z.object({ version: z.string(), channel: z.enum(["stable", "beta"]), notes: z.string().nullable(), keyId: z.string(), assetName: z.string(), htmlUrl: z.string() }), 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    try {
      const result = await fetchPublicRelease(req.body.releaseUrl, (await updateSettings(sql)).trustedKeys.map((k) => k.publicKeyPem));
      const [existing] = await sql<{ version: string }[]>`SELECT version FROM agent_releases WHERE version = ${result.version}`;
      if (existing) throw new ApiError(409, "version_exists", `Version ${result.version} has already been published.`);
      return { version: result.version, channel: result.channel, notes: result.notes, keyId: result.keyId, assetName: result.assetName, htmlUrl: result.htmlUrl };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof ReleaseImportError) throw new ApiError(error.status, error.status === 400 ? "release_rejected" : error.status === 404 ? "release_not_found" : "github_unavailable", error.message);
      throw error;
    }
  });

  app.post("/agent-releases/import", {
    bodyLimit: 8 * 1024,
    schema: {
      tags: ["Agent updates"], summary: "Import and publish a signed package from a public GitHub Release",
      body: z.object({ releaseUrl: z.string().min(1).max(2048), notes: z.string().max(2000).optional(), rollout: z.boolean().optional() }),
      response: { 201: PublishResult, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody, 502: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    requirePlatform(auth);
    try {
      const result = await fetchPublicRelease(req.body.releaseUrl, (await updateSettings(sql)).trustedKeys.map((k) => k.publicKeyPem));
      return await publishAndRollout(req, reply, auth, result.package, req.body.notes, req.body.rollout);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof ReleaseImportError) throw new ApiError(error.status, error.status === 400 ? "release_rejected" : error.status === 404 ? "release_not_found" : "github_unavailable", error.message);
      throw error;
    }
  });

  app.post("/agent-releases", {
    bodyLimit: 40 * MiB,
    schema: {
      tags: ["Agent updates"], summary: "Publish a signed release package. With auto-rollout on, nodes start updating immediately.",
      body: z.object({
        package: z.object({ format: z.literal(RELEASE_FORMAT), manifest: z.string().max(64 * 1024), signature: z.string().max(200), keyId: z.string().max(64), files: z.record(z.string(), z.string()) }),
        notes: z.string().max(2000).optional(),
        rollout: z.boolean().optional(),
      }),
      response: { 201: PublishResult, 400: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    requirePlatform(auth);
    return publishAndRollout(req, reply, auth, req.body.package, req.body.notes, req.body.rollout);
  });

  app.post("/agent-releases/:releaseId/withdraw", {
    schema: { tags: ["Agent updates"], summary: "Withdraw a release: stops its rollout; nodes already on it stay until a newer release", params: z.object({ releaseId: Id }), response: { 204: z.null(), 404: ErrorBody } },
  }, async (req, reply) => {
    requirePlatform(requireAuth(req));
    const r = await sql`UPDATE agent_releases SET withdrawn_at = now() WHERE id = ${req.params.releaseId} AND withdrawn_at IS NULL RETURNING version`;
    if (!r.length) throw notFound("Release");
    await sql`UPDATE agent_rollouts SET status = 'cancelled', paused_reason = 'Release withdrawn', finished_at = now(), updated_at = now()
              WHERE release_id = ${req.params.releaseId} AND status IN ('running', 'paused')`;
    await audit(sql, req, { action: "updates.release.withdraw", targetType: "agent_release", targetId: req.params.releaseId, outcome: "success", metadata: { version: r[0]!.version } });
    return noContent(reply);
  });

  app.post("/agent-releases/:releaseId/rollouts", {
    schema: { tags: ["Agent updates"], summary: "Start a rollout (all eligible nodes, or specific nodes)", params: z.object({ releaseId: Id }),
      body: z.object({ nodeIds: z.array(Id).min(1).max(500).optional(), batchPercent: z.number().int().min(1).max(100).optional() }),
      response: { 201: z.object({ id: Id, nodes: z.number() }), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    requirePlatform(auth);
    const ro = await startRollout(sql, req.params.releaseId, auth.userId, req.body);
    await audit(sql, req, { action: "updates.rollout.start", targetType: "agent_rollout", targetId: ro.id, outcome: "success", metadata: { release: req.params.releaseId, nodes: ro.nodes } });
    return reply.code(201).send(ro);
  });

  // ── Rollouts ────────────────────────────────────────────────────────────────

  type RoRow = { id: string; release_id: string; version: string; channel: string; status: string; paused_reason: string | null; batch_percent: number; creator: string | null; created_at: Date; finished_at: Date | null; counts: Record<string, number> | null };
  const selectRollouts = (where: ReturnType<typeof sql>, limit = 50) => sql<RoRow[]>`
    SELECT ro.*, r.version, r.channel, u.display_name AS creator,
      (SELECT json_object_agg(state, c) FROM (SELECT state, count(*) AS c FROM agent_rollout_nodes WHERE rollout_id = ro.id GROUP BY state) x) AS counts
    FROM agent_rollouts ro JOIN agent_releases r ON r.id = ro.release_id LEFT JOIN users u ON u.id = ro.created_by
    WHERE ${where} ORDER BY ro.created_at DESC LIMIT ${limit}`;
  const toRollout = (r: RoRow) => {
    const c = r.counts ?? {};
    const n = (k: string) => Number(c[k] ?? 0);
    return {
      id: r.id, releaseId: r.release_id, version: r.version, channel: r.channel, status: r.status, pausedReason: r.paused_reason, batchPercent: r.batch_percent,
      counts: { total: Object.values(c).reduce((a, b) => a + Number(b), 0), pending: n("pending"), inProgress: n("updating") + n("verifying"), succeeded: n("succeeded"), failed: n("failed"), skipped: n("skipped") },
      createdBy: r.creator, createdAt: isoReq(r.created_at), finishedAt: iso(r.finished_at),
    };
  };

  app.get("/agent-rollouts", { schema: { tags: ["Agent updates"], summary: "Recent rollouts", response: { 200: z.object({ items: z.array(Rollout) }) } } }, async (req) => {
    requirePlatform(requireAuth(req));
    return { items: (await selectRollouts(sql`true`, 20)).map(toRollout) };
  });

  app.get("/agent-rollouts/:rolloutId", {
    schema: { tags: ["Agent updates"], summary: "A rollout with per-node progress", params: z.object({ rolloutId: Id }), response: { 200: Rollout, 404: ErrorBody } },
  }, async (req) => {
    requirePlatform(requireAuth(req));
    const [r] = await selectRollouts(sql`ro.id = ${req.params.rolloutId}`);
    if (!r) throw notFound("Rollout");
    const nodes = await sql<{ node_id: string; name: string; position: number; state: string; from_version: string | null; agent_version: string | null; connection_state: string; error: string | null; started_at: Date | null; finished_at: Date | null }[]>`
      SELECT rn.*, n.name, n.agent_version, n.connection_state FROM agent_rollout_nodes rn JOIN nodes n ON n.id = rn.node_id
      WHERE rn.rollout_id = ${r.id} ORDER BY rn.position`;
    return {
      ...toRollout(r),
      nodes: nodes.map((x) => ({ nodeId: x.node_id, nodeName: x.name, position: x.position, state: x.state, fromVersion: x.from_version, currentVersion: x.agent_version,
        connected: x.connection_state === "connected", error: x.error, startedAt: iso(x.started_at), finishedAt: iso(x.finished_at) })),
    };
  });

  app.post("/agent-rollouts/:rolloutId/:action", {
    schema: { tags: ["Agent updates"], summary: "pause | resume | cancel. Nodes mid-update finish; no new nodes start while paused.",
      params: z.object({ rolloutId: Id, action: z.enum(["pause", "resume", "cancel"]) }), response: { 204: z.null(), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    requirePlatform(requireAuth(req));
    const { rolloutId, action } = req.params;
    const r = action === "pause"
      ? await sql`UPDATE agent_rollouts SET status = 'paused', paused_reason = 'Paused by an administrator', updated_at = now() WHERE id = ${rolloutId} AND status = 'running' RETURNING id`
      : action === "resume"
        // Resuming retries failed nodes (e.g. after fixing a node), unless they were skipped.
        ? await sql.begin(async (tx) => {
            const x = await tx`UPDATE agent_rollouts SET status = 'running', paused_reason = NULL, updated_at = now() WHERE id = ${rolloutId} AND status = 'paused' RETURNING id`;
            if (x.length) await tx`UPDATE agent_rollout_nodes SET state = 'pending', error = NULL, started_at = NULL, finished_at = NULL, operation_id = NULL WHERE rollout_id = ${rolloutId} AND state = 'failed'`;
            return x;
          })
        : await sql`UPDATE agent_rollouts SET status = 'cancelled', paused_reason = 'Cancelled by an administrator', finished_at = now(), updated_at = now() WHERE id = ${rolloutId} AND status IN ('running', 'paused') RETURNING id`;
    if (!r.length) throw new ApiError(409, "invalid_state", `This rollout can't be ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"} right now.`);
    await audit(sql, req, { action: `updates.rollout.${action}`, targetType: "agent_rollout", targetId: rolloutId, outcome: "success" });
    return noContent(reply);
  });
};
