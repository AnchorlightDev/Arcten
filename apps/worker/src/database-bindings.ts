import type postgres from "postgres";

type S = postgres.Sql;

/** Queue a fresh runtime deployment after a bound database endpoint changes. */
export async function databaseBindingRedeployer(sql: S): Promise<Record<string, number>> {
  const candidates = await sql<{ id: string }[]>`
    SELECT DISTINCT s.id FROM services s JOIN service_database_bindings b ON b.service_id = s.id
    WHERE b.needs_redeploy AND NOT b.redeploy_failed AND s.deleted_at IS NULL ORDER BY s.id LIMIT 50`;
  let queued = 0;
  let cleared = 0;
  for (const candidate of candidates) {
    const result = await sql.begin(async (tx) => {
      const [service] = await tx<{ id: string; current_revision_id: string | null; desired_state: string; kind: string; deleted_at: Date | null }[]>`
        SELECT id, current_revision_id, desired_state, kind, deleted_at FROM services WHERE id = ${candidate.id} FOR UPDATE`;
      if (!service || service.deleted_at) return "none" as const;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-database-bindings:${service.id}`}))`;
      const [pending] = await tx`SELECT 1 FROM service_database_bindings WHERE service_id = ${service.id} AND needs_redeploy AND NOT redeploy_failed LIMIT 1`;
      if (!pending) return "none" as const;

      // Scheduled commands resolve bindings on every one-shot run and have no
      // long-lived container to replace. An undeployed service will consume
      // the binding in its first deployment.
      if (service.kind === "scheduled_job" || !service.current_revision_id) {
        const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${service.id} AND status IN ('building', 'deploying', 'queued') LIMIT 1`;
        if (active) return "none" as const;
        await tx`UPDATE service_database_bindings SET needs_redeploy = false, redeploy_failed = false, updated_at = now() WHERE service_id = ${service.id}`;
        return "cleared" as const;
      }
      if (service.desired_state !== "running") return "none" as const;
      const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${service.id} AND status IN ('building', 'deploying', 'queued') LIMIT 1`;
      if (active) return "none" as const;

      const inserted = await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, stage, database_binding_update)
        VALUES (gen_random_uuid(), ${service.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${service.id}),
                'redeploy', ${service.current_revision_id}, 'Database endpoint changed; updating runtime environment', true)
        RETURNING id`;
      if (!inserted.length) return "none" as const;
      return "queued" as const;
    });
    if (result === "queued") queued++;
    if (result === "cleared") cleared++;
  }
  return { examined: candidates.length, queued, cleared };
}
