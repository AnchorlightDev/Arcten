import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { nextCronRun } from "./cron.js";
import { diskSafetyReserveBytes } from "./storage.js";

type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;
const RUN_DISK_RESERVATION_BYTES = 1024 * 1024 * 1024;
const MAX_DISK_SAMPLE_AGE_MS = 2 * 60_000;

/** Dispatches due application commands against the service's current immutable image. */
export function scheduledServiceJobs(sql: postgres.Sql, publish: Publish, log: Log) {
  return async function tick() {
    const nodes = new Set<string>();
    let started = 0;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const due = await tx<{
        id: string; service_id: string; cron: string; time_zone: string; command: string; timeout_seconds: number; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null;
        enabled: boolean; max_concurrent_runs: number; next_run_at: Date; run_requested_at: Date | null;
        node_id: string | null; connected: boolean | null; desired_state: string; deleted_at: Date | null;
        revision_id: string | null; revision_number: number | null; image_ref: string | null; cpu_millis: number; memory_bytes: string;
        node_cpu_cores: number | null; node_memory_bytes: number | null; node_system_cpu: number; node_system_memory: string; cpu_overcommit: number; memory_overcommit: number;
        node_disk_free_bytes: string | null; node_disk_sampled_at: Date | null;
        node_disk_total_bytes: number | null;
      }[]>`
        SELECT j.id, j.service_id, j.cron, j.time_zone, j.command, j.timeout_seconds, j.persistent_mount_path, j.persistent_data_limit_bytes::text, j.persistent_data_limit_inodes, j.max_concurrent_runs, j.next_run_at, j.run_requested_at,
          s.node_id, n.connection_state = 'connected' AS connected, s.desired_state, s.deleted_at,
          r.id AS revision_id, r.number AS revision_number, r.image_ref, s.cpu_millis, s.memory_bytes,
          (n.facts->>'cpuCores')::double precision AS node_cpu_cores, (n.facts->>'memoryTotalBytes')::double precision AS node_memory_bytes,
          n.system_reserved_cpu_millis AS node_system_cpu, n.system_reserved_memory_bytes AS node_system_memory,
          n.cpu_overcommit_ratio AS cpu_overcommit, n.memory_overcommit_ratio AS memory_overcommit,
          (n.facts->>'diskTotalBytes')::double precision AS node_disk_total_bytes,
          disk.disk_free_bytes::text AS node_disk_free_bytes, disk.sampled_at AS node_disk_sampled_at
        FROM service_schedules j JOIN services s ON s.id = j.service_id
        LEFT JOIN nodes n ON n.id = s.node_id AND n.removed_at IS NULL
        LEFT JOIN LATERAL (SELECT disk_free_bytes, sampled_at FROM node_metrics WHERE node_id = n.id ORDER BY sampled_at DESC LIMIT 1) disk ON true
        LEFT JOIN service_revisions r ON r.id = s.current_revision_id
        WHERE ((j.enabled AND j.next_run_at <= now()) OR j.run_requested_at <= now())
          AND s.kind IN ('web_application', 'static_site', 'background_worker', 'scheduled_job')
        ORDER BY coalesce(j.run_requested_at, j.next_run_at) LIMIT 25 FOR UPDATE OF j SKIP LOCKED`;
      for (const job of due) {
        let scheduledDue = job.enabled && job.next_run_at <= new Date();
        const manualDue = !!job.run_requested_at && job.run_requested_at <= new Date();
        let next: Date | null = null;
        try { if (scheduledDue) next = nextCronRun(job.cron, new Date(), job.time_zone); }
        catch (error) {
          await tx`UPDATE service_schedules SET enabled = false, updated_at = now() WHERE id = ${job.id}`;
          log("disabled scheduled job with invalid cron expression", { scheduleId: job.id, error: (error as Error).message });
          if (!manualDue) continue;
          scheduledDue = false;
        }
        if (job.deleted_at || job.desired_state !== "running" || !job.node_id || !job.connected || !job.revision_id || !job.image_ref) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN now() + interval '5 minutes' ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          continue;
        }
        const [active] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_runs
          WHERE schedule_id = ${job.id} AND status IN ('queued','running')`;
        const [dataOperation] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${job.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${job.id} AND status = 'pending' LIMIT 1`;
        if (dataOperation) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN now() + interval '5 minutes' ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          continue;
        }
        if ((active?.count ?? 0) >= job.max_concurrent_runs) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN ${next} ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          continue;
        }
        if (!job.node_cpu_cores || !job.node_memory_bytes) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN now() + interval '5 minutes' ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          log("scheduled command deferred because the node has no capacity facts", { scheduleId: job.id, nodeId: job.node_id });
          continue;
        }
        const runCpu = Math.min(job.cpu_millis, Math.max(50, Math.floor(job.cpu_millis / 4)));
        const runMemory = Math.min(Number(job.memory_bytes), Math.max(32 * 1024 * 1024, Math.floor(Number(job.memory_bytes) / 4)));
        const diskSampleFresh = job.node_disk_sampled_at != null && Date.now() - job.node_disk_sampled_at.getTime() <= MAX_DISK_SAMPLE_AGE_MS;
        if (!diskSampleFresh || job.node_disk_free_bytes == null) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN now() + interval '5 minutes' ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          log("scheduled command deferred because the node has no fresh disk capacity sample", { scheduleId: job.id, nodeId: job.node_id });
          continue;
        }
        const [currentReservations] = await tx<{ cpu: number; memory: string; disk: string }[]>`SELECT
          coalesce(sum(cpu_millis), 0)::int AS cpu, coalesce(sum(memory_bytes), 0)::text AS memory,
          node_unused_disk_reservations(${job.node_id})::text AS disk
          FROM resource_reservations WHERE node_id = ${job.node_id}`;
        const cpuCapacity = Math.floor((job.node_cpu_cores * 1000 - job.node_system_cpu) * job.cpu_overcommit);
        const memoryCapacity = Math.floor((job.node_memory_bytes - Number(job.node_system_memory)) * job.memory_overcommit);
        const freeDisk = Number(job.node_disk_free_bytes) - Number(currentReservations?.disk ?? 0) - diskSafetyReserveBytes(job.node_disk_total_bytes);
        if (Number(currentReservations?.cpu ?? 0) + runCpu > cpuCapacity || Number(currentReservations?.memory ?? 0) + runMemory > memoryCapacity || freeDisk < RUN_DISK_RESERVATION_BYTES) {
          await tx`UPDATE service_schedules SET
            next_run_at = CASE WHEN ${scheduledDue} THEN now() + interval '5 minutes' ELSE next_run_at END,
            run_requested_at = CASE WHEN ${manualDue} THEN now() + interval '5 minutes' ELSE run_requested_at END
            WHERE id = ${job.id}`;
          log("scheduled command deferred because the node has insufficient reserved CPU, memory, or disk capacity", { scheduleId: job.id, nodeId: job.node_id });
          continue;
        }
        const runId = randomUUID();
        const operationId = randomUUID();
        await tx`INSERT INTO operations (id, node_id, kind, params, deadline_at)
          VALUES (${operationId}, ${job.node_id}, 'service.run-job', ${tx.json({
            serviceId: job.service_id, scheduleId: job.id, runId, revision: job.revision_number, image: job.image_ref,
            command: job.command, cpuMillis: runCpu, memoryBytes: runMemory, diskBytes: RUN_DISK_RESERVATION_BYTES, timeoutSeconds: job.timeout_seconds, persistentMountPath: job.persistent_mount_path,
            persistentDataLimitBytes: job.persistent_data_limit_bytes == null ? null : Number(job.persistent_data_limit_bytes), persistentDataLimitInodes: job.persistent_data_limit_inodes,
            $inject: { env: { serviceId: job.service_id, revisionId: job.revision_id } },
          } as never)}, now() + ${job.timeout_seconds + 90 + " seconds"}::interval)`;
        await tx`INSERT INTO service_schedule_runs (id, schedule_id, service_id, operation_id, revision_id, status)
          VALUES (${runId}, ${job.id}, ${job.service_id}, ${operationId}, ${job.revision_id}, 'queued')`;
        await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
          VALUES (${randomUUID()}, ${job.node_id}, 'scheduled_job_run', ${runId}, ${runCpu}, ${runMemory}, ${RUN_DISK_RESERVATION_BYTES})`;
        await tx`UPDATE service_schedules SET
          next_run_at = CASE WHEN ${scheduledDue} THEN ${next} ELSE next_run_at END,
          run_requested_at = NULL, updated_at = now() WHERE id = ${job.id}`;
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
