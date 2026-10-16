import { randomUUID } from "node:crypto";
import { promises as dns } from "node:dns";
import type postgres from "postgres";

type Sql = postgres.Sql;
type Publish = (nodeId: string) => Promise<void>;
type Log = (message: string, extra?: Record<string, unknown>) => void;

interface LostService {
  id: string; organization_id: string; node_id: string; node_name: string; ingress_fenced: boolean; ingress_fenced_source_ip: string | null; kind: string; internal_only: boolean;
  placement_node_id: string | null;
  cpu_millis: number; memory_bytes: string; disk_bytes: string; failover_delay_minutes: number; current_revision_id: string | null;
  image_ref: string | null; domains: string[] | null; domain_count: number; verified_domain_count: number; active_deployment: boolean; active_operation: boolean;
}
interface Candidate {
  id: string; name: string; roles: string[]; ingress_fenced: boolean; ingress_fenced_source_ip: string | null; cpu_cores: number | string | null; memory_total: number | string | null;
  system_cpu: number; system_memory: string; cpu_overcommit: number | string; memory_overcommit: number | string;
  reserved_cpu: number; reserved_memory: string; disk_free: string | null; reserved_disk: string;
}

function canFit(n: Candidate, cpu: number, memory: number, disk: number) {
  if (!n.ingress_fenced || n.ingress_fenced_source_ip !== process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() || !n.roles.some((r) => r === "web" || r === "general") || n.cpu_cores == null || n.memory_total == null || n.disk_free == null) return false;
  const freeCpu = Math.floor((Number(n.cpu_cores) * 1000 - n.system_cpu) * Number(n.cpu_overcommit)) - n.reserved_cpu;
  const freeMemory = Math.floor((Number(n.memory_total) - Number(n.system_memory)) * Number(n.memory_overcommit)) - Number(n.reserved_memory);
  const freeDisk = Number(n.disk_free) - Number(n.reserved_disk);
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
        (SELECT array_agg(d.hostname ORDER BY d.created_at) FROM domains d WHERE d.service_id = s.id) AS domains,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id) AS domain_count,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id AND d.dns_status = 'verified') AS verified_domain_count,
        EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying')) AS active_deployment,
        EXISTS (SELECT 1 FROM operations o WHERE o.node_id = s.node_id AND o.status IN ('queued', 'dispatched')
          AND o.params->>'serviceId' = s.id::text AND o.kind IN ('service.start', 'service.stop', 'service.restart', 'service.routes', 'service.deploy', 'image.build')) AS active_operation
      FROM services s JOIN nodes n ON n.id = s.node_id LEFT JOIN service_revisions r ON r.id = s.current_revision_id
      WHERE s.failover_enabled AND s.desired_state = 'running' AND s.kind IN ('web_application', 'static_site')
        AND n.connection_state = 'disconnected' AND n.disconnected_at < now() - (s.failover_delay_minutes || ' minutes')::interval
        AND NOT EXISTS (SELECT 1 FROM service_failovers f WHERE f.service_id = s.id AND f.source_node_id = s.node_id AND f.started_at >= n.disconnected_at AND NOT f.retry_requested)
      ORDER BY n.disconnected_at LIMIT 20`;
    let started = 0;
    let blocked = 0;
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
        : s.active_deployment || s.active_operation ? "A deployment or service operation was still active when the node went offline; operator review is required."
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
          (SELECT disk_free_bytes FROM node_metrics m WHERE m.node_id = n.id ORDER BY m.created_at DESC LIMIT 1)::text AS disk_free,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_disk
        FROM nodes n WHERE n.id <> ${s.node_id} AND (${s.placement_node_id}::uuid IS NULL OR n.id = ${s.placement_node_id}) AND n.connection_state = 'connected' AND n.removed_at IS NULL
          AND NOT n.maintenance AND NOT n.draining AND n.ingress_fenced AND n.public_ip IS NOT NULL
        ORDER BY n.name`;
      const target = candidates.find((n) => canFit(n, s.cpu_millis, Number(s.memory_bytes), Number(s.disk_bytes)));
      if (!target) {
        const id = randomUUID();
        const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                  VALUES (${id}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'No recovery capacity', 'No connected, fenced web node has enough reserved CPU, memory, and disk capacity.')
                  ON CONFLICT DO NOTHING RETURNING id`;
        if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId: id, sourceNodeId: s.node_id, reason: 'No connected, fenced web node has enough reserved CPU, memory, and disk capacity.' });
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
              (SELECT disk_free_bytes FROM node_metrics m WHERE m.node_id = n.id ORDER BY m.created_at DESC LIMIT 1)::text AS disk_free,
              coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_disk
            FROM nodes n WHERE n.id = ${target.id} AND n.connection_state = 'connected' AND n.removed_at IS NULL AND NOT n.maintenance AND NOT n.draining FOR UPDATE`;
          if (!node || !canFit(node, s.cpu_millis, Number(s.memory_bytes), Number(s.disk_bytes))) throw new Error("Recovery capacity changed before reservation.");
          const [source] = await tx<{ connection_state: string; disconnected_at: Date | null; ingress_fenced: boolean; ingress_fenced_source_ip: string | null }[]>`
            SELECT connection_state, disconnected_at, ingress_fenced, host(ingress_fenced_source_ip) AS ingress_fenced_source_ip
            FROM nodes WHERE id = ${s.node_id} AND removed_at IS NULL FOR UPDATE`;
          if (!source || source.connection_state !== "disconnected" || !source.disconnected_at || source.disconnected_at > new Date(Date.now() - s.failover_delay_minutes * 60_000)) throw new Error("Source node recovered or confirmation window changed.");
          if (!source.ingress_fenced || source.ingress_fenced_source_ip !== process.env.ARCTEN_INGRESS_SOURCE_IP?.trim()) throw new Error("Source node fencing changed before recovery started.");
          const [service] = await tx<{ enabled: boolean; desired_state: string; node_id: string | null; current_revision_id: string | null }[]>`
            SELECT failover_enabled AS enabled, desired_state, node_id, current_revision_id FROM services WHERE id = ${s.id} AND deleted_at IS NULL FOR UPDATE`;
          if (!service || !service.enabled || service.desired_state !== "running" || service.node_id !== s.node_id || service.current_revision_id !== s.current_revision_id) throw new Error("Service changed before recovery could start.");
          const active = await tx`SELECT 1 FROM service_failovers WHERE service_id = ${s.id} AND status IN ('queued', 'deploying')`;
          if (active.length) throw new Error("A recovery attempt is already in progress.");
          const dep = await tx`SELECT 1 FROM deployments WHERE service_id = ${s.id} AND status IN ('queued', 'building', 'deploying')`;
          if (dep.length) throw new Error("A deployment became active before recovery started.");
          const ops = await tx`SELECT 1 FROM operations WHERE node_id = ${s.node_id} AND status IN ('queued', 'dispatched') AND params->>'serviceId' = ${s.id}::text
                               AND kind IN ('service.start', 'service.stop', 'service.restart', 'service.routes', 'service.deploy', 'image.build') LIMIT 1`;
          if (ops.length) throw new Error("A service operation is still active on the source node.");
          await tx`UPDATE operations SET status = 'cancelled', finished_at = now(), error = 'Cancelled because the service entered cold failover.'
                   WHERE node_id = ${s.node_id} AND status = 'queued' AND params->>'serviceId' = ${s.id}::text`;
          await tx`INSERT INTO service_failovers (id, service_id, source_node_id, target_node_id, revision_id, status, stage)
                   VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${target.id}, ${s.current_revision_id}, 'queued', 'Reserved recovery capacity')`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${randomUUID()}, ${target.id}, 'service_failover', ${attemptId}, ${s.cpu_millis}, ${s.memory_bytes}, ${s.disk_bytes})`;
          await tx`INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, node_id, status, stage)
                   VALUES (${deploymentId}, ${s.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${s.id}),
                     'failover', ${s.current_revision_id}, ${target.id}, 'queued', 'Cold failover: starting on recovery node')`;
          await tx`UPDATE service_failovers SET deployment_id = ${deploymentId}, status = 'deploying', stage = 'Starting the last healthy revision'
                   WHERE id = ${attemptId}`;
          await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
            VALUES (${randomUUID()}, ${s.organization_id}, 'Arcten worker', 'service.failover.started', 'service', ${s.id}, 'success',
              ${tx.json({ attemptId, sourceNodeId: s.node_id, targetNodeId: target.id, revisionId: s.current_revision_id, deploymentId } as never)})`;
        });
        await publish(target.id);
        started++;
      } catch (error) {
        if ((error as Error).message === "Recovery capacity changed before reservation.") {
          const inserted = await sql`INSERT INTO service_failovers (id, service_id, source_node_id, revision_id, status, stage, error)
                    VALUES (${attemptId}, ${s.id}, ${s.node_id}, ${s.current_revision_id}, 'needs_operator', 'No recovery capacity', 'Recovery capacity changed before the reservation could be committed.')
                    ON CONFLICT DO NOTHING RETURNING id`;
          if (inserted.length) await auditFailover(sql, s.organization_id, s.id, 'service.failover.blocked', { attemptId, sourceNodeId: s.node_id, reason: 'Recovery capacity changed before the reservation could be committed.' });
          blocked++;
        } else if (!["A source or recovery node was removed before failover could start.", "A recovery attempt is already in progress.", "A deployment became active before recovery started.", "Source node recovered or confirmation window changed.", "Source node fencing changed before recovery started.", "Service changed before recovery could start.", "A service operation is still active on the source node."].includes((error as Error).message)) {
          throw error;
        }
      }
    }

    const done = await sql<{ id: string; service_id: string; deployment_id: string; target_node_id: string; deploy_status: string; deploy_error: string | null }[]>`
      SELECT f.id, f.service_id, f.deployment_id, f.target_node_id, d.status AS deploy_status, d.error AS deploy_error
      FROM service_failovers f JOIN deployments d ON d.id = f.deployment_id
      WHERE f.status = 'deploying' AND d.status IN ('succeeded', 'failed', 'cancelled')`;
    let completed = 0;
    let failed = 0;
    for (const f of done) {
      if (f.deploy_status === "succeeded") {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'service' AND owner_id = ${f.service_id}`;
          await tx`UPDATE resource_reservations SET owner_type = 'service', owner_id = ${f.service_id}
                   WHERE owner_type = 'service_failover' AND owner_id = ${f.id}`;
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
          const changed = await tx`UPDATE service_failovers SET status = 'failed', stage = 'Recovery deployment failed', error = ${f.deploy_error ?? "The recovery node did not complete the deployment."}, finished_at = now()
                   WHERE id = ${f.id} AND status = 'deploying' RETURNING service_id`;
          if (changed.length) {
            const [org] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${f.service_id}`;
            if (org) await tx`INSERT INTO audit_events (id, organization_id, actor_label, action, target_type, target_id, outcome, metadata)
              VALUES (${randomUUID()}, ${org.organization_id}, 'Arcten worker', 'service.failover.failed', 'service', ${f.service_id}, 'failure',
                ${tx.json({ attemptId: f.id, targetNodeId: f.target_node_id, deploymentId: f.deployment_id } as never)})`;
          }
        });
        failed++;
        log("service failover deployment failed", { service: f.service_id, target: f.target_node_id, error: f.deploy_error });
      }
    }
    return { started, blocked, completed, failed };
  };
}
