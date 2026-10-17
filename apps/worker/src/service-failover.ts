import { randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import type postgres from "postgres";
import { diskSafetyReserveBytes } from "./storage.js";

type Sql = postgres.Sql;
type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;

interface LostService {
  id: string; organization_id: string; node_id: string; node_name: string; source_disconnected: boolean; disconnected_at: Date | null; ingress_fenced: boolean; ingress_fenced_source_ip: string | null; kind: string; internal_only: boolean;
  placement_node_id: string | null;
  cpu_millis: number; memory_bytes: string; disk_bytes: string; failover_delay_minutes: number; current_revision_id: string | null;
  image_ref: string | null; domains: string[] | null; domain_count: number; verified_domain_count: number; active_deployment: boolean; active_operation: boolean;
}
interface Candidate {
  id: string; name: string; roles: string[]; ingress_fenced: boolean; ingress_fenced_source_ip: string | null; cpu_cores: number | string | null; memory_total: number | string | null;
  system_cpu: number; system_memory: string; cpu_overcommit: number | string; memory_overcommit: number | string;
  reserved_cpu: number; reserved_memory: string; disk_free: string | null; reserved_disk: string;
  disk_total: number | string | null;
  service_ports_available: boolean;
}

function canFit(n: Candidate, cpu: number, memory: number, disk: number) {
  if (!n.ingress_fenced || n.ingress_fenced_source_ip !== process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() || !n.roles.some((r) => r === "web" || r === "general") || n.cpu_cores == null || n.memory_total == null || n.disk_free == null || !n.service_ports_available) return false;
  const freeCpu = Math.floor((Number(n.cpu_cores) * 1000 - n.system_cpu) * Number(n.cpu_overcommit)) - n.reserved_cpu;
  const freeMemory = Math.floor((Number(n.memory_total) - Number(n.system_memory)) * Number(n.memory_overcommit)) - Number(n.reserved_memory);
  const freeDisk = Number(n.disk_free) - Number(n.reserved_disk) - diskSafetyReserveBytes(n.disk_total == null ? null : Number(n.disk_total));
  return freeCpu >= cpu && freeMemory >= memory && freeDisk >= disk;
}

async function auditFailover(sql: Sql, organizationId: string, serviceId: string, action: string, metadata: Record<string, unknown>) {
  await sql`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
    VALUES (${randomUUID()}, ${organizationId}, 'Arcten worker', ${action}, 'service', ${serviceId},
      ${action.endsWith('.failed') || action.endsWith('.blocked') ? 'failure' : 'success'}, ${sql.json(metadata as never)})`;
}

/** Cold failover is permitted only when all public traffic is fenced through shared ingress. */
export function serviceFailoverWorker(sql: Sql, publish: Publish, log: Log) {
  return async function tick() {
    const lost = await sql<LostService[]>`
      SELECT s.id, s.organization_id, s.node_id, n.name AS node_name, n.ingress_fenced, host(n.ingress_fenced_source_ip) AS ingress_fenced_source_ip, s.kind, s.internal_only, s.placement_node_id,
        s.cpu_millis, s.memory_bytes, coalesce((SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'service' AND owner_id = s.id), 0)::text AS disk_bytes,
        s.failover_delay_minutes, s.current_revision_id, r.image_ref,
        n.connection_state = 'disconnected' AS source_disconnected, n.disconnected_at,
        (SELECT array_agg(d.hostname ORDER BY d.created_at) FROM domains d WHERE d.service_id = s.id) AS domains,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id) AS domain_count,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id AND d.dns_status = 'verified') AS verified_domain_count,
        EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying')) AS active_deployment,
        EXISTS (SELECT 1 FROM operations o WHERE o.node_id = s.node_id AND o.status IN ('queued', 'dispatched')
          AND o.params->>'serviceId' = s.id::text AND o.kind IN ('service.start', 'service.stop', 'service.restart', 'service.routes', 'service.deploy', 'service.failover.stop', 'service.failover.start', 'image.build')) AS active_operation
      FROM services s JOIN nodes n ON n.id = s.node_id LEFT JOIN service_revisions r ON r.id = s.current_revision_id
      LEFT JOIN LATERAL (
        SELECT min(m.sampled_at) FILTER (WHERE m.health_check_ok = false) AS unhealthy_since, max(m.sampled_at) AS latest_sample_at
        FROM service_metrics m
        WHERE m.service_id = s.id AND m.revision = r.number AND m.health_check_ok IS NOT NULL
          AND m.sampled_at > coalesce((SELECT max(ok.sampled_at) FROM service_metrics ok WHERE ok.service_id = s.id AND ok.revision = r.number AND ok.health_check_ok = true), '-infinity'::timestamptz)
          AND m.sampled_at > now() - interval '30 days'
      ) health ON true
      WHERE s.failover_enabled AND s.persistent_mount_path IS NULL AND s.desired_state = 'running' AND s.kind IN ('web_application', 'static_site')
        AND ((n.connection_state = 'disconnected' AND n.disconnected_at < now() - (s.failover_delay_minutes || ' minutes')::interval)
          OR (n.connection_state = 'connected' AND s.observed_state = 'unhealthy'
            AND health.unhealthy_since < now() - (s.failover_delay_minutes || ' minutes')::interval
            AND health.latest_sample_at > now() - interval '2 minutes'))
        AND NOT EXISTS (SELECT 1 FROM service_failovers f WHERE f.service_id = s.id AND f.source_node_id = s.node_id
          AND f.started_at >= CASE WHEN n.connection_state = 'disconnected' THEN n.disconnected_at ELSE health.unhealthy_since END AND NOT f.retry_requested)
      ORDER BY coalesce(n.disconnected_at, health.unhealthy_since) LIMIT 20`;
    let started = 0;
    let blocked = 0;
    const staged = await sql<{ id: string; service_id: string; source_node_id: string; target_node_id: string; revision_id: string; stage: string;
      operation_status: string | null; operation_error: string | null }[]>`
      SELECT f.id, f.service_id, f.source_node_id, f.target_node_id, f.revision_id, f.stage,
             o.status AS operation_status, o.error AS operation_error
      FROM service_failovers f LEFT JOIN operations o ON o.id = f.source_stop_operation_id
      WHERE f.status = 'queued' AND f.stage IN ('Stopping unhealthy source', 'Restoring source after failed recovery')
      ORDER BY f.started_at LIMIT 20`;
    for (const f of staged) {
      if (!f.operation_status || !["succeeded", "failed", "timed_out", "cancelled"].includes(f.operation_status)) continue;
      if (f.stage === "Stopping unhealthy source" && f.operation_status === "succeeded") {
        const deploymentId = randomUUID();
        const created = await sql.begin(async (tx) => {
          const [locked] = await tx<{ id: string; service_id: string; target_node_id: string; revision_id: string }[]>`
            SELECT id, service_id, target_node_id, revision_id FROM service_failovers
            WHERE id = ${f.id} AND status = 'queued' AND stage = 'Stopping unhealthy source' FOR UPDATE`;
          if (!locked?.target_node_id || !locked.revision_id) return false;
          const [service] = await tx<{ desired_state: string; node_id: string | null; current_revision_id: string | null; deleted_at: Date | null }[]>`
            SELECT desired_state, node_id, current_revision_id, deleted_at FROM services WHERE id = ${f.service_id} FOR UPDATE`;
          if (!service || service.deleted_at || service.desired_state !== "running" || service.node_id !== f.source_node_id || service.current_revision_id !== f.revision_id) {
            await tx`DELETE FROM resource_reservations WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
            await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.target_node_id}`;
            const restoreOperationId = randomUUID();
            await tx`UPDATE service_failovers SET status = 'queued', stage = 'Restoring source after failed recovery', source_stop_operation_id = NULL,
              error = 'The service changed after its source stopped; recovery deployment was cancelled.', finished_at = NULL WHERE id = ${f.id} AND status = 'queued'`;
            await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${restoreOperationId}, ${f.source_node_id}, 'service.failover.start', ${tx.json({ serviceId: f.service_id, failoverAttemptId: f.id } as never)}, NULL, now() + interval '2 minutes')`;
            await tx`UPDATE service_failovers SET source_stop_operation_id = ${restoreOperationId} WHERE id = ${f.id} AND status = 'queued'`;
            return "restore" as const;
          }
          await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, node_id, status, stage)
            VALUES (${deploymentId}, ${f.service_id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${f.service_id}),
              'failover', ${f.revision_id}, ${f.target_node_id}, 'queued', 'Health failover: starting the last healthy revision')`;
          await tx`UPDATE service_failovers SET deployment_id = ${deploymentId}, status = 'deploying', stage = 'Starting the last healthy revision'
            WHERE id = ${f.id} AND status = 'queued'`;
          return "deployment" as const;
        });
        if (created === "deployment") {
          await publish(f.target_node_id).catch((error) => log("health failover deployment dispatch failed", { service: f.service_id, nodeId: f.target_node_id, error: (error as Error).message }));
          started++;
        } else if (created === "restore") {
          await publish(f.source_node_id).catch(() => {});
          log("health failover deployment skipped because the service changed; source restoration queued", { service: f.service_id });
        } else {
          log("health failover row changed before deployment could be queued", { service: f.service_id });
        }
      } else if (f.stage === "Stopping unhealthy source") {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
          await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.target_node_id}`;
          await tx`UPDATE service_failovers SET status = 'needs_operator', stage = 'Could not confirm source stopped',
            error = ${f.operation_error ?? 'The source stop operation did not succeed; recovery was not started.'}, finished_at = now() WHERE id = ${f.id} AND status = 'queued'`;
          const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
          if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', 'service.failover.blocked', 'service', ${f.service_id}, 'failure',
              ${tx.json({ attemptId: f.id, sourceNodeId: f.source_node_id, reason: f.operation_error ?? 'The source stop operation did not succeed.' } as never)})`;
        });
        log("health failover halted because the source stop was not confirmed", { service: f.service_id, error: f.operation_error });
      } else {
        await sql.begin(async (tx) => {
          const status = f.operation_status === "succeeded" ? "failed" : "needs_operator";
          const error = f.operation_status === "succeeded" ? null : f.operation_error ?? "The failed recovery could not restore the source service; operator action is required.";
          await tx`UPDATE service_failovers SET status = ${status}, stage = ${f.operation_status === "succeeded" ? 'Recovery failed; source restored' : 'Could not restore source after failed recovery'},
            error = coalesce(${error}, error), finished_at = now() WHERE id = ${f.id} AND status = 'queued'`;
          const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
          if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', ${status === 'failed' ? 'service.failover.failed' : 'service.failover.blocked'}, 'service', ${f.service_id},
              ${status === 'failed' ? 'failure' : 'failure'}, ${tx.json({ attemptId: f.id, sourceNodeId: f.source_node_id, reason: error } as never)})`;
        });
        if (f.operation_status !== "succeeded") log("recovery failed and source restoration requires operator action", { service: f.service_id, error: f.operation_error });
      }
    }
    for (const s of lost) {
      let dnsReady = !!process.env.ARCTEN_SHARED_INGRESS_IP;
      for (const hostname of s.domains ?? []) {
        const a = await dns.resolve4(hostname).catch(() => [] as string[]);
        const aaaa = await dns.resolve6(hostname).catch(() => [] as string[]);
        if (a.length !== 1 || a[0] !== process.env.ARCTEN_SHARED_INGRESS_IP?.trim() || aaaa.length) dnsReady = false;
      }
      const why = !process.env.ARCTEN_SHARED_INGRESS_IP || !process.env.ARCTEN_INGRESS_SOURCE_IP
        ? "Shared ingress IPs are not configured on the worker."
        : !s.ingress_fenced || s.ingress_fenced_source_ip !== process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() ? "The source node has no valid attestation for the current ingress source IP."
        : !s.current_revision_id || !s.image_ref?.includes("@sha256:") ? "The current revision is not available from the shared image registry."
        : s.placement_node_id && s.placement_node_id !== s.node_id ? "The service is pinned to a different node; clear its placement pin before automatic recovery."
        : s.placement_node_id ? "The service is pinned to its disconnected source node; clear its placement pin before automatic recovery."
        : s.internal_only || s.domain_count < 1 || s.verified_domain_count < s.domain_count || !dnsReady ? "Point every domain at the shared ingress and remove any direct-node or IPv6 DNS records."
        : s.active_deployment || s.active_operation ? "A deployment or service operation was active when failover was considered; operator review is required."
        : null;
      if (why) {
        const id = randomUUID();
        const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                  VALUES (${id}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'Waiting for operator', ${why})
                  ON CONFLICT DO NOTHING RETURNING id`;
        if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId: id, sourceNodeId: s.node_id, reason: why });
        blocked++;
        log("service failover requires operator action", { service: s.id, reason: why });
        continue;
      }

      const candidates = await sql<Candidate[]>`
        SELECT n.id, n.name, n.roles, n.ingress_fenced, host(n.ingress_fenced_source_ip) AS ingress_fenced_source_ip,
          (n.facts->>'cpuCores')::numeric AS cpu_cores, (n.facts->>'memoryTotalBytes')::numeric AS memory_total,
          n.system_reserved_cpu_millis AS system_cpu, n.system_reserved_memory_bytes AS system_memory,
          n.cpu_overcommit_ratio AS cpu_overcommit, n.memory_overcommit_ratio AS memory_overcommit,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_memory,
          (SELECT disk_free_bytes FROM node_metrics m WHERE m.node_id = n.id AND m.sampled_at > now() - interval '2 minutes' ORDER BY m.sampled_at DESC LIMIT 1)::text AS disk_free,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_disk,
          (n.facts->>'diskTotalBytes')::numeric AS disk_total,
          NOT EXISTS (
            SELECT 1 FROM port_allocations source_port
            WHERE source_port.owner_type = 'service' AND source_port.owner_id = ${s.id} AND NOT source_port.pending_delete
              AND ((source_port.exposure = 'private' AND n.wireguard_address IS NULL) OR EXISTS (
                SELECT 1 FROM port_allocations target_port
                WHERE target_port.node_id = n.id AND target_port.port = source_port.port AND target_port.protocol = source_port.protocol
              ))
          ) AS service_ports_available
        FROM nodes n WHERE n.id <> ${s.node_id} AND (${s.placement_node_id}::uuid IS NULL OR n.id = ${s.placement_node_id}) AND n.connection_state = 'connected' AND n.removed_at IS NULL
          AND NOT n.maintenance AND NOT n.draining AND n.ingress_fenced AND n.public_ip IS NOT NULL
        ORDER BY n.name`;
      const target = candidates.find((n) => canFit(n, s.cpu_millis, Number(s.memory_bytes), Number(s.disk_bytes)));
      if (!target) {
        const id = randomUUID();
        const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                  VALUES (${id}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'No recovery capacity', 'No connected, fenced web node has enough reserved CPU, memory, disk capacity, or matching free service ports.')
                  ON CONFLICT DO NOTHING RETURNING id`;
        if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId: id, sourceNodeId: s.node_id, reason: 'No connected, fenced web node has enough reserved CPU, memory, disk capacity, or matching free service ports.' });
        blocked++;
        continue;
      }

      const attemptId = randomUUID();
      const deploymentId = randomUUID();
      try {
        await sql.begin(async (tx) => {
          // Lock both nodes in a stable order so simultaneous failovers cannot
          // deadlock while one treats the other's source as its target.
          for (const nodeId of [s.node_id, target.id].sort()) {
            const [locked] = await tx`SELECT id FROM nodes WHERE id = ${nodeId} FOR UPDATE`;
            if (!locked) throw new Error("A source or recovery node was removed before failover could start.");
          }
          // Recalculate capacity and fencing after the ordered node locks.
          const [node] = await tx<Candidate[]>`
            SELECT n.id, n.name, n.roles, n.ingress_fenced, host(n.ingress_fenced_source_ip) AS ingress_fenced_source_ip,
              (n.facts->>'cpuCores')::numeric AS cpu_cores, (n.facts->>'memoryTotalBytes')::numeric AS memory_total,
              n.system_reserved_cpu_millis AS system_cpu, n.system_reserved_memory_bytes AS system_memory,
              n.cpu_overcommit_ratio AS cpu_overcommit, n.memory_overcommit_ratio AS memory_overcommit,
              coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
              coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_memory,
              (SELECT disk_free_bytes FROM node_metrics m WHERE m.node_id = n.id AND m.sampled_at > now() - interval '2 minutes' ORDER BY m.sampled_at DESC LIMIT 1)::text AS disk_free,
              coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_disk,
              (n.facts->>'diskTotalBytes')::numeric AS disk_total,
              NOT EXISTS (
                SELECT 1 FROM port_allocations source_port
                WHERE source_port.owner_type = 'service' AND source_port.owner_id = ${s.id} AND NOT source_port.pending_delete
                  AND ((source_port.exposure = 'private' AND n.wireguard_address IS NULL) OR EXISTS (
                    SELECT 1 FROM port_allocations target_port
                    WHERE target_port.node_id = n.id AND target_port.port = source_port.port AND target_port.protocol = source_port.protocol
                  ))
              ) AS service_ports_available
            FROM nodes n WHERE n.id = ${target.id} AND n.connection_state = 'connected' AND n.removed_at IS NULL AND NOT n.maintenance AND NOT n.draining FOR UPDATE`;
          if (!node || !canFit(node, s.cpu_millis, Number(s.memory_bytes), Number(s.disk_bytes))) throw new Error("Recovery capacity changed before reservation.");
          const [source] = await tx<{ connection_state: string; disconnected_at: Date | null; ingress_fenced: boolean; ingress_fenced_source_ip: string | null }[]>`
            SELECT connection_state, disconnected_at, ingress_fenced, host(ingress_fenced_source_ip) AS ingress_fenced_source_ip
            FROM nodes WHERE id = ${s.node_id} AND removed_at IS NULL FOR UPDATE`;
          if (!source || s.source_disconnected && (source.connection_state !== "disconnected" || !source.disconnected_at || source.disconnected_at > new Date(Date.now() - s.failover_delay_minutes * 60_000)) || !s.source_disconnected && source.connection_state !== "connected") throw new Error("Source node state or confirmation window changed.");
          if (!source.ingress_fenced || source.ingress_fenced_source_ip !== process.env.ARCTEN_INGRESS_SOURCE_IP?.trim()) throw new Error("Source node fencing changed before recovery started.");
          const [service] = await tx<{ enabled: boolean; desired_state: string; observed_state: string; node_id: string | null; current_revision_id: string | null }[]>`
            SELECT failover_enabled AS enabled, desired_state, observed_state, node_id, current_revision_id FROM services WHERE id = ${s.id} AND deleted_at IS NULL FOR UPDATE`;
          if (!service || !service.enabled || service.desired_state !== "running" || service.node_id !== s.node_id || service.current_revision_id !== s.current_revision_id || !s.source_disconnected && service.observed_state !== "unhealthy") throw new Error("Service changed before recovery could start.");
          const active = await tx`SELECT 1 FROM service_failovers WHERE service_id = ${s.id} AND status IN ('queued', 'deploying')`;
          if (active.length) throw new Error("A recovery attempt is already in progress.");
          const dep = await tx`SELECT 1 FROM deployments WHERE service_id = ${s.id} AND status IN ('queued', 'building', 'deploying')`;
          if (dep.length) throw new Error("A deployment became active before recovery started.");
          const ops = await tx`SELECT 1 FROM operations WHERE node_id = ${s.node_id} AND status IN ('queued', 'dispatched') AND params->>'serviceId' = ${s.id}::text
                               AND kind IN ('service.start', 'service.stop', 'service.restart', 'service.routes', 'service.deploy', 'service.failover.stop', 'service.failover.start', 'image.build') LIMIT 1`;
          if (ops.length) throw new Error("A service operation is still active on the source node.");
          await tx`UPDATE operations SET status = 'cancelled', finished_at = now(), error = 'Cancelled because the service entered cold failover.'
                   WHERE node_id = ${s.node_id} AND status = 'queued' AND params->>'serviceId' = ${s.id}::text`;
          if (s.source_disconnected) {
            await tx`INSERT INTO service_failovers (id, service_id, source_node_id, target_node_id, revision_id, status, stage)
                     VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${target.id}, ${s.current_revision_id}, 'queued', 'Reserved recovery capacity')`;
          } else {
            const stopOperationId = randomUUID();
            await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                     VALUES (${stopOperationId}, ${s.node_id}, 'service.failover.stop', ${tx.json({ serviceId: s.id, failoverAttemptId: attemptId } as never)}, NULL, now() + interval '2 minutes')`;
            await tx`INSERT INTO service_failovers (id, service_id, source_node_id, target_node_id, revision_id, status, stage, source_stop_operation_id)
                     VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${target.id}, ${s.current_revision_id}, 'queued', 'Stopping unhealthy source', ${stopOperationId})`;
          }
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${randomUUID()}, ${target.id}, 'service_failover', ${attemptId}, ${s.cpu_millis}, ${s.memory_bytes}, ${s.disk_bytes})`;
          const servicePorts = await tx<{ port: number; protocol: "tcp" | "udp"; label: string; container_port: number; exposure: "public" | "private" }[]>`
            SELECT port, protocol, label, container_port, exposure FROM port_allocations
            WHERE owner_type = 'service' AND owner_id = ${s.id} AND node_id = ${s.node_id} AND NOT pending_delete FOR UPDATE`;
          for (const port of servicePorts) {
            await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id, label, container_port, exposure)
                     VALUES (${randomUUID()}, ${target.id}, ${port.port}, ${port.protocol}, 'service', ${s.id}, ${port.label}, ${port.container_port}, ${port.exposure})`;
          }
          if (s.source_disconnected) {
            await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, node_id, status, stage)
                     VALUES (${deploymentId}, ${s.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${s.id}),
                       'failover', ${s.current_revision_id}, ${target.id}, 'queued', 'Cold failover: starting on recovery node')`;
            await tx`UPDATE service_failovers SET deployment_id = ${deploymentId}, status = 'deploying', stage = 'Starting the last healthy revision'
                     WHERE id = ${attemptId}`;
          }
          await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${s.organization_id}, 'Arcten worker', 'service.failover.started', 'service', ${s.id}, 'success',
              ${tx.json({ attemptId, sourceNodeId: s.node_id, targetNodeId: target.id, revisionId: s.current_revision_id,
                mode: s.source_disconnected ? "disconnected-node" : "unhealthy-service", deploymentId: s.source_disconnected ? deploymentId : null } as never)})`;
        });
        await publish(s.source_disconnected ? target.id : s.node_id);
        started++;
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                    VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'Allocation conflict', 'A port or capacity allocation changed while recovery was being reserved. Reconcile the target node, then retry.')
                    ON CONFLICT DO NOTHING RETURNING id`;
          if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId, sourceNodeId: s.node_id, targetNodeId: target.id, reason: 'A port or capacity allocation changed while recovery was being reserved.' });
          blocked++;
        } else if ((error as Error).message === "Recovery capacity changed before reservation.") {
          const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                    VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'No recovery capacity', 'Recovery capacity or matching service-port availability changed before the reservation could be committed.')
                    ON CONFLICT DO NOTHING RETURNING id`;
          if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId, sourceNodeId: s.node_id, reason: 'Recovery capacity changed before the reservation could be committed.' });
          blocked++;
        } else if (!["A source or recovery node was removed before failover could start.", "A recovery attempt is already in progress.", "A deployment became active before recovery started.", "Source node recovered or confirmation window changed.", "Source node fencing changed before recovery started.", "Service changed before recovery could start.", "A service operation is still active on the source node."].includes((error as Error).message)) {
          throw error;
        }
      }
    }

    const volumeRestores = await sql<{ id: string; service_id: string; source_node_id: string; target_node_id: string; revision_id: string;
      operation_status: string | null; operation_error: string | null }[]>`
      SELECT f.id, f.service_id, f.source_node_id, f.target_node_id, f.revision_id,
             o.status AS operation_status, o.error AS operation_error
      FROM service_failovers f LEFT JOIN operations o ON o.id = f.restore_operation_id
      WHERE f.mode = 'persistent_recovery' AND f.status = 'queued' AND f.stage = 'Restoring persistent volume from recovery point'
      ORDER BY f.started_at LIMIT 20`;
    for (const f of volumeRestores) {
      if (!f.operation_status || !["succeeded", "failed", "timed_out", "cancelled"].includes(f.operation_status)) continue;
      if (f.operation_status === "succeeded") {
        const deploymentId = randomUUID();
        const queued = await sql.begin(async (tx) => {
          const [locked] = await tx<{ target_node_id: string; revision_id: string }[]>`
            SELECT target_node_id, revision_id FROM service_failovers
            WHERE id = ${f.id} AND mode = 'persistent_recovery' AND status = 'queued' AND stage = 'Restoring persistent volume from recovery point' FOR UPDATE`;
          if (!locked?.target_node_id || !locked.revision_id) return false;
          const [service] = await tx<{ node_id: string | null; current_revision_id: string | null; deleted_at: Date | null }[]>`
            SELECT node_id, current_revision_id, deleted_at FROM services WHERE id = ${f.service_id} FOR UPDATE`;
          const [node] = await tx<{ connection_state: string; removed_at: Date | null; maintenance: boolean; draining: boolean }[]>`
            SELECT connection_state, removed_at, maintenance, draining FROM nodes WHERE id = ${f.target_node_id} FOR UPDATE`;
          if (!service || service.deleted_at || service.node_id !== f.source_node_id || service.current_revision_id !== f.revision_id ||
              !node || node.connection_state !== "connected" || node.removed_at || node.maintenance || node.draining) {
            await tx`DELETE FROM resource_reservations WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
            await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.target_node_id}`;
            await tx`UPDATE service_failovers SET status = 'needs_operator', stage = 'Restored volume; deployment needs operator review',
              error = 'The service revision or recovery node changed after the volume was restored. The source volume remains untouched; review the restored target before deploying.', finished_at = now()
              WHERE id = ${f.id} AND status = 'queued'`;
            return false;
          }
          await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, node_id, status, stage)
            VALUES (${deploymentId}, ${f.service_id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${f.service_id}),
              'failover', ${f.revision_id}, ${f.target_node_id}, 'queued', 'Persistent recovery: starting the last healthy revision')`;
          await tx`UPDATE service_failovers SET deployment_id = ${deploymentId}, status = 'deploying', stage = 'Starting the last healthy revision'
            WHERE id = ${f.id} AND status = 'queued'`;
          return true;
        });
        if (queued) {
          await publish(f.target_node_id).catch((error) => log("persistent recovery deployment dispatch failed", { service: f.service_id, nodeId: f.target_node_id, error: (error as Error).message }));
          started++;
        }
      } else {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
          await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.target_node_id}`;
          const message = f.operation_error ?? "The off-node backup could not be restored. The source volume was left untouched.";
          await tx`UPDATE service_failovers SET status = 'needs_operator', stage = 'Persistent-volume restore failed', error = ${message}, finished_at = now()
            WHERE id = ${f.id} AND mode = 'persistent_recovery' AND status = 'queued'`;
          const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
          if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', 'service.failover.blocked', 'service', ${f.service_id}, 'failure',
              ${tx.json({ attemptId: f.id, sourceNodeId: f.source_node_id, targetNodeId: f.target_node_id, reason: message } as never)})`;
        });
      }
    }

    const done = await sql<{ id: string; service_id: string; deployment_id: string; source_node_id: string; target_node_id: string; source_connected: boolean; mode: string; deploy_status: string; deploy_error: string | null }[]>`
      SELECT f.id, f.service_id, f.deployment_id, f.source_node_id, f.target_node_id, f.mode, sn.connection_state = 'connected' AS source_connected,
             d.status AS deploy_status, d.error AS deploy_error
      FROM service_failovers f JOIN deployments d ON d.id = f.deployment_id LEFT JOIN nodes sn ON sn.id = f.source_node_id
      WHERE f.status = 'deploying' AND d.status IN ('succeeded', 'failed', 'cancelled')`;
    let completed = 0;
    let failed = 0;
    for (const f of done) {
      if (f.deploy_status === "succeeded") {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'service' AND owner_id = ${f.service_id}`;
          await tx`UPDATE resource_reservations SET owner_type = 'service', owner_id = ${f.service_id}
                   WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
          await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.source_node_id}`;
          const changed = await tx`UPDATE service_failovers SET status = 'succeeded', stage = 'Serving from recovery node', error = NULL, finished_at = now()
                   WHERE id = ${f.id} AND status = 'deploying' RETURNING service_id`;
          if (changed.length) {
            const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
            if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
              VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', 'service.failover.succeeded', 'service', ${f.service_id}, 'success',
                ${tx.json({ attemptId: f.id, targetNodeId: f.target_node_id, deploymentId: f.deployment_id } as never)})`;
          }
        });
        completed++;
        log("service failover completed", { service: f.service_id, target: f.target_node_id });
      } else {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
          await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${f.service_id} AND node_id = ${f.target_node_id}`;
          const reason = f.deploy_error ?? "The recovery node did not complete the deployment.";
          if (f.source_connected && f.mode !== "persistent_recovery") {
            const operationId = randomUUID();
            await tx`UPDATE service_failovers SET status = 'queued', stage = 'Restoring source after failed recovery', source_stop_operation_id = NULL,
                     error = ${reason}, finished_at = NULL WHERE id = ${f.id} AND status = 'deploying'`;
            await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                     VALUES (${operationId}, ${f.source_node_id}, 'service.failover.start', ${tx.json({ serviceId: f.service_id, failoverAttemptId: f.id } as never)}, NULL, now() + interval '2 minutes')`;
            await tx`UPDATE service_failovers SET source_stop_operation_id = ${operationId} WHERE id = ${f.id} AND status = 'queued'`;
          } else if (f.mode === "persistent_recovery") {
            await tx`UPDATE service_failovers SET status = 'needs_operator', stage = 'Recovery deployment failed; source remains fenced',
                     error = ${`${reason} The source volume was not changed and the service was not restarted there.`}, finished_at = now()
                     WHERE id = ${f.id} AND status = 'deploying'`;
          } else {
            await tx`UPDATE service_failovers SET status = 'needs_operator', stage = 'Recovery deployment failed; source node is offline',
                     error = ${`${reason} The source node is disconnected, so Arcten could not safely restart the original service.`}, finished_at = now()
                     WHERE id = ${f.id} AND status = 'deploying'`;
          }
          const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
          if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', 'service.failover.failed', 'service', ${f.service_id}, 'failure',
              ${tx.json({ attemptId: f.id, targetNodeId: f.target_node_id, deploymentId: f.deployment_id, restoringSource: f.source_connected } as never)})`;
        });
        if (f.source_connected) await publish(f.source_node_id).catch((error) => log("source restoration dispatch failed", { service: f.service_id, error: (error as Error).message }));
        failed++;
        log("service failover deployment failed", { service: f.service_id, target: f.target_node_id, sourceRestorationQueued: f.source_connected, error: f.deploy_error });
      }
    }
    return { started, blocked, completed, failed };
  };
}
