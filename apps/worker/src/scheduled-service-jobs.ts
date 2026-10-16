import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { nextCronRun } from "./cron.js";

type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;

/** Dispatches due application commands against the service's current immutable image. */
export function scheduledServiceJobs(sql: postgres.Sql, publish: Publish, log: Log) {
  return async function tick() {
    const nodes = new Set<string>();
    let started = 0;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const due = await tx<{
        id: string; service_id: string; cron: string; time_zone: string; command: string; timeout_seconds: number; persistent_mount_path: string | null;
        node_id: string | null; connected: boolean | null; desired_state: string; deleted_at: Date | null;
        revision_id: string | null; revision_number: number | null; image_ref: string | null; cpu_millis: number; memory_bytes: string;
        node_cpu_cores: number | null; node_memory_bytes: number | null; node_system_cpu: number; node_system_memory: string; cpu_overcommit: number; memory_overcommit: number; reserved_cpu: number; reserved_memory: string;
      }[]>`
        SELECT j.id, j.service_id, j.cron, j.time_zone, j.command, j.timeout_seconds, j.persistent_mount_path,
          s.node_id, n.connection_state = 'connected' AS connected, s.desired_state, s.deleted_at,
          r.id AS revision_id, r.number AS revision_number, r.image_ref, s.cpu_millis, s.memory_bytes,
          (n.facts->>'cpuCores')::double precision AS node_cpu_cores, (n.facts->>'memoryTotalBytes')::double precision AS node_memory_bytes,
          n.system_reserved_cpu_millis AS node_system_cpu, n.system_reserved_memory_bytes AS node_system_memory,
          n.cpu_overcommit_ratio AS cpu_overcommit, n.memory_overcommit_ratio AS memory_overcommit,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations WHERE node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations WHERE node_id = n.id), 0) AS reserved_memory
        FROM service_schedules j JOIN services s ON s.id = j.service_id
        LEFT JOIN nodes n ON n.id = s.node_id AND n.removed_at IS NULL LEFT JOIN service_revisions r ON r.id = s.current_revision_id
        WHERE j.enabled AND j.next_run_at <= now() AND s.kind IN ('web_application', 'static_site', 'background_worker', 'scheduled_job')
        ORDER BY j.next_run_at LIMIT 25 FOR UPDATE OF j SKIP LOCKED`;
      for (const job of due) {
        let next: Date;
        try { next = nextCronRun(job.cron, new Date(), job.time_zone); }
        catch (error) {
          await tx`UPDATE service_schedules SET enabled = false, updated_at = now() WHERE id = ${job.id}`;
          log("disabled scheduled job with invalid cron expression", { scheduleId: job.id, error: (error as Error).message });
          continue;
        }
        if (job.deleted_at || job.desired_state !== "running" || !job.node_id || !job.connected || !job.revision_id || !job.image_ref) {
          await tx`UPDATE service_schedules SET next_run_at = now() + interval '5 minutes' WHERE id = ${job.id}`;
          continue;
        }
        const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE service_id = ${job.service_id} AND status IN ('queued','running') LIMIT 1`;
        if (active) {
          await tx`UPDATE service_schedules SET next_run_at = ${next} WHERE id = ${job.id}`;
          continue;
        }
        if (!job.node_cpu_cores || !job.node_memory_bytes) {
          await tx`UPDATE service_schedules SET next_run_at = now() + interval '5 minutes' WHERE id = ${job.id}`;
          log("scheduled command deferred because the node has no capacity facts", { scheduleId: job.id, nodeId: job.node_id });
          continue;
        }
        const runCpu = Math.min(job.cpu_millis, Math.max(50, Math.floor(job.cpu_millis / 4)));
        const runMemory = Math.min(Number(job.memory_bytes), Math.max(32 * 1024 * 1024, Math.floor(Number(job.memory_bytes) / 4)));
        const cpuCapacity = Math.floor((job.node_cpu_cores * 1000 - job.node_system_cpu) * job.cpu_overcommit);
        const memoryCapacity = Math.floor((job.node_memory_bytes - Number(job.node_system_memory)) * job.memory_overcommit);
        if (Number(job.reserved_cpu) + runCpu > cpuCapacity || Number(job.reserved_memory) + runMemory > memoryCapacity) {
          await tx`UPDATE service_schedules SET next_run_at = now() + interval '5 minutes' WHERE id = ${job.id}`;
          log("scheduled command deferred because the node has insufficient reserved capacity", { scheduleId: job.id, nodeId: job.node_id });
          continue;
        }
        const runId = randomUUID();
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
          VALUES (${operationId}, ${job.node_id}, 'service.run-job', ${tx.json({
            serviceId: job.service_id, scheduleId: job.id, runId, revision: job.revision_number, image: job.image_ref,
            command: job.command, cpuMillis: runCpu, memoryBytes: runMemory, timeoutSeconds: job.timeout_seconds, persistentMountPath: job.persistent_mount_path,
            $inject: { env: { serviceId: job.service_id, revisionId: job.revision_id } },
          } as never)}, now() + ${job.timeout_seconds + 90 + " seconds"}::interval)`;
        await tx`INSERT INTO service_schedule_runs (id, schedule_id, service_id, operation_id, revision_id, status)
          VALUES (${runId}, ${job.id}, ${job.service_id}, ${operationId}, ${job.revision_id}, 'queued')`;
        await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes)
          VALUES (${randomUUID()}, ${job.node_id}, 'scheduled_job_run', ${runId}, ${runCpu}, ${runMemory})`;
        await tx`UPDATE service_schedules SET next_run_at = ${next}, updated_at = now() WHERE id = ${job.id}`;
        nodes.add(job.node_id); started++;
      }
    });

    const finished = await sql.begin(async (tx) => {
      const rows = await tx`
        UPDATE service_schedule_runs r SET
          status = CASE o.status WHEN 'succeeded' THEN 'succeeded' WHEN 'timed_out' THEN 'timed_out' ELSE 'failed' END,
          finished_at = now(), error = CASE WHEN o.status = 'succeeded' THEN NULL ELSE coalesce(o.error, o.status) END
        FROM operations o WHERE o.id = r.operation_id AND r.status IN ('queued','running')
          AND o.status IN ('succeeded','failed','timed_out','cancelled') RETURNING r.id`;
      if (rows.length) await tx`DELETE FROM resource_reservations WHERE owner_type = 'scheduled_job_run' AND owner_id = ANY(${rows.map((r) => r.id)}::uuid[])`;
      return rows;
    });
    const running = await sql`UPDATE service_schedule_runs r SET status = 'running'
      FROM operations o WHERE o.id = r.operation_id AND r.status = 'queued' AND o.status = 'dispatched' RETURNING r.id`;
    await sql`UPDATE services s SET observed_state = CASE
        WHEN s.desired_state = 'stopped' AND EXISTS (SELECT 1 FROM service_schedule_runs r WHERE r.service_id = s.id AND r.status IN ('queued','running')) THEN 'running'
        WHEN s.desired_state = 'stopped' THEN 'stopped'
        ELSE 'running' END, observed_at = now()
      WHERE s.kind = 'scheduled_job' AND s.deleted_at IS NULL AND s.current_revision_id IS NOT NULL`;

    for (const node of nodes) {
      try { await publish(node); }
      catch (error) { log("scheduled application command dispatch failed", { nodeId: node, error: (error as Error).message }); }
    }
    return { started, running: running.count, completed: finished.count, dispatchedNodes: nodes.size };
  };
}
