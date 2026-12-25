import type postgres from "postgres";

/**
 * Redeploy running services whose environment variables changed. Runs from a flag on the service rather
 * than straight from the save, so it waits for a deployment already in progress and then starts from
 * whichever revision that one left live. Several quick saves become one redeploy.
 */
export async function envRedeployer(sql: postgres.Sql): Promise<Record<string, number>> {
  const candidates = await sql<{ id: string }[]>`
    SELECT id FROM services WHERE env_redeploy IS NOT NULL AND deleted_at IS NULL ORDER BY env_changed_at LIMIT 50`;
  let queued = 0;
  let cleared = 0;
  for (const { id } of candidates) {
    const result = await sql.begin(async (tx) => {
      const [s] = await tx<{ env_redeploy: string | null; env_redeploy_by: string | null; desired_state: string; revision_id: string | null; commit_sha: string | null; applied: boolean }[]>`
        SELECT s.env_redeploy, s.env_redeploy_by, s.desired_state, r.id AS revision_id, r.commit_sha,
               coalesce(r.created_at > s.env_changed_at, false) AS applied
        FROM services s LEFT JOIN service_revisions r ON r.id = s.current_revision_id
        WHERE s.id = ${id} FOR UPDATE OF s`;
      if (!s?.env_redeploy) return "none" as const;
      const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${id} AND status IN ('queued', 'building', 'deploying') LIMIT 1`;
      if (active) return "none" as const;

      const clear = () => tx`UPDATE services SET env_redeploy = NULL, env_redeploy_by = NULL WHERE id = ${id}`;
      // Never deployed: the first deployment picks the variables up. Applied: another deployment already did.
      if (!s.revision_id || (s.applied && s.env_redeploy === "runtime")) {
        await clear();
        return "cleared" as const;
      }
      // Don't start a stopped service. The flag stays, so the change applies once it's started again.
      if (s.desired_state !== "running") return "none" as const;

      // Build-time variables are baked into the image, so rebuild the commit that's running, not the latest one.
      const rebuild = s.env_redeploy === "build" && s.commit_sha !== null;
      await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, commit_sha, requested_by, stage)
        VALUES (gen_random_uuid(), ${id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${id}),
                ${rebuild ? "config" : "redeploy"}, ${rebuild ? null : s.revision_id}, ${rebuild ? s.commit_sha : null}, ${s.env_redeploy_by},
                'Environment variables changed')`;
      await clear();
      return "queued" as const;
    }).catch((err: { code?: string }) => {
      if (err.code === "23514") return "none" as const; // a failover is in progress: try again afterwards
      throw err;
    });
    if (result === "queued") queued++;
    if (result === "cleared") cleared++;
  }
  return { examined: candidates.length, queued, cleared };
}
