/**
 * Deployment orchestrator: queued → building → deploying → succeeded | failed.
 *
 * - One active deployment per service (enforced by a unique partial index).
 * - Build and deploy are durable agent operations; this loop only advances
 *   state from their recorded results, so a worker restart resumes cleanly.
 * - Secrets never pass through here: operations carry `$inject` placeholders
 *   that the gateway expands at dispatch.
 * - A failed build or deploy never touches the running revision.
 */
import type postgres from "postgres";
import { randomUUID } from "node:crypto";

type Sql = postgres.Sql;
type Publish = (nodeId: string) => Promise<void>;
type Log = (msg: string, extra?: Record<string, unknown>) => void;

interface DepRow {
  id: string; service_id: string; number: number; trigger: string; status: string; cancel_requested: boolean;
  commit_sha: string | null; from_revision_id: string | null; revision_id: string | null; scan_override: boolean;
  build_operation_id: string | null; deploy_operation_id: string | null;
  // service
  slug: string; kind: "web_application" | "static_site" | "background_worker" | "scheduled_job"; node_id: string | null; target_node_id: string | null; source_type: "github" | "git" | "image"; image_ref: string | null; repo_url: string | null; repo_full_name: string | null; github_installation_id: string | null;
  branch: string | null; dockerfile_path: string; build_context: string; port: number; port_auto: boolean; start_command: string | null;
  builder: "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust"; build_command: string | null; output_dir: string | null; runtime_version: string | null;
  cpu_millis: number; memory_bytes: string; writable_layer_bytes: string; persistent_mount_path: string | null;
  persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null; health_path: string; health_timeout_s: number; deploy_strategy: string; stabilisation_s: number; image_scan_policy: string; node_connection_state: string | null; node_name: string | null; deleted_at: Date | null; current_revision_id: string | null;
  wireguard_address: string | null;
}

const BUILD_TIMEOUT_S = 20 * 60;
const BUILD_MIN_CPU_MILLIS = Number(process.env.ARCTEN_BUILD_MIN_CPU_MILLIS) || 2000;
const BUILD_MIN_MEMORY_BYTES = (Number(process.env.ARCTEN_BUILD_MIN_MEMORY_MB) || 2048) * 1024 * 1024;

export function deploymentOrchestrator(sql: Sql, publish: Publish, log: Log) {
  const select = sql`
    SELECT d.*, s.slug, s.kind, coalesce(d.node_id, s.node_id) AS target_node_id, s.source_type, s.image_ref, s.repo_url, s.repo_full_name, s.github_installation_id, s.branch, s.dockerfile_path, s.build_context,
           s.port, s.port_auto, s.start_command, s.builder, s.build_command, s.output_dir, s.runtime_version,
           s.cpu_millis, s.memory_bytes, s.writable_layer_bytes, s.persistent_mount_path,
           s.persistent_data_limit_bytes, s.persistent_data_limit_inodes,
           s.health_path, s.health_timeout_s, s.deploy_strategy, s.stabilisation_s, s.image_scan_policy, s.deleted_at, s.current_revision_id,
           host(n.wireguard_address) AS wireguard_address, n.connection_state AS node_connection_state, n.name AS node_name
    FROM deployments d JOIN services s ON s.id = d.service_id LEFT JOIN nodes n ON n.id = coalesce(d.node_id, s.node_id)`;

  async function op(nodeId: string, kind: string, params: Record<string, unknown>, deadlineS: number) {
    const id = randomUUID();
    await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
              VALUES (${id}, ${nodeId}, ${kind}, ${sql.json(params as never)}, now() + ${deadlineS + " seconds"}::interval)`;
    await publish(nodeId);
    return id;
  }

  async function finish(d: { id: string }, status: "succeeded" | "failed" | "cancelled", stage: string, extra: { error?: string | null; previousKept?: boolean | null } = {}) {
    const [done] = await sql<{ service_id: string; created_at: Date; database_binding_update: boolean }[]>`UPDATE deployments SET status = ${status}, stage = ${stage}, error = ${extra.error ?? null},
              previous_kept = ${extra.previousKept ?? null}, finished_at = now() WHERE id = ${d.id}
              RETURNING service_id, created_at, database_binding_update`;
    if (!done) return;
    if (status === "succeeded") {
      await sql`UPDATE service_database_bindings SET needs_redeploy = false, redeploy_failed = false, updated_at = now()
                WHERE service_id = ${done.service_id} AND updated_at <= ${done.created_at}`;
    } else if (done.database_binding_update) {
      await sql`UPDATE service_database_bindings SET needs_redeploy = true, redeploy_failed = true, updated_at = now()
                WHERE service_id = ${done.service_id} AND updated_at <= ${done.created_at}`;
    }
  }

  async function startDeploy(d: DepRow, revisionId: string) {
    const [rev] = await sql<{ number: number; image_ref: string; image_digest: string }[]>`SELECT number, image_ref, image_digest FROM service_revisions WHERE id = ${revisionId}`;
    const domains = await sql<{ id: string; hostname: string; https: boolean; redirect_to: string | null; cloudflare_proxy_requested: boolean; exposure: string }[]>`
      SELECT id, hostname, https, redirect_to, cloudflare_proxy_requested, exposure FROM domains WHERE service_id = ${d.service_id} ORDER BY created_at`;
    const [cloudflareRangeSetting] = await sql<{ value: { ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
    const cfRanges = cloudflareRangeSetting?.value.fetchedAt != null && cloudflareRangeSetting.value.fetchedAt <= Date.now() && Date.now() - cloudflareRangeSetting.value.fetchedAt < 24 * 60 * 60_000
      ? cloudflareRangeSetting.value.ranges ?? [] : [];
    const [edge] = await sql<{ value: unknown }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const portRows = await sql<{ port: number; container_port: number; protocol: "tcp" | "udp"; exposure: "public" | "private" }[]>`
      SELECT port, container_port, protocol, exposure FROM port_allocations
      WHERE owner_type = 'service' AND owner_id = ${d.service_id} AND node_id = ${d.target_node_id} AND NOT pending_delete ORDER BY protocol, port`;
    const ports = portRows.map((p) => ({ container: p.container_port, host: p.port, protocol: p.protocol,
      hostIp: p.exposure === "public" ? "0.0.0.0" : d.wireguard_address ?? "127.0.0.1" }));
    const opId = await op(d.target_node_id!, "service.deploy", {
      serviceId: d.service_id, slug: d.slug, kind: d.kind, deploymentId: d.id, revision: rev!.number, image: rev!.image_ref,
      port: d.port, cpuMillis: d.cpu_millis, memoryBytes: Number(d.memory_bytes), diskBytes: Number(d.writable_layer_bytes),
      persistentMountPath: d.persistent_mount_path,
      persistentDataLimitBytes: d.persistent_data_limit_bytes == null ? null : Number(d.persistent_data_limit_bytes),
      persistentDataLimitInodes: d.persistent_data_limit_inodes,
      startCommand: d.start_command,
      healthPath: d.health_path, healthTimeoutSeconds: d.health_timeout_s,
      strategy: d.deploy_strategy, stabilisationSeconds: d.stabilisation_s, scanPolicy: d.scan_override ? "warn" : d.image_scan_policy,
      ports, detectPort: d.port_auto && (d.kind === "web_application" || d.kind === "static_site"),
      domains: domains.map((x) => ({ id: x.id, hostname: x.hostname, https: x.https, redirectTo: x.redirect_to, tunnel: x.exposure === "tunnel",
        cloudflareProxied: x.cloudflare_proxy_requested, cloudflareSourceRanges: x.cloudflare_proxy_requested ? cfRanges : [] })),
      edge: { ...(edge!.value as Record<string, unknown>), trustedIngressIp: process.env.ARCTEN_INGRESS_SOURCE_IP?.trim() || null },
      $inject: { ...(d.kind === "scheduled_job" ? {} : { env: { serviceId: d.service_id, revisionId } }), ...(d.source_type === "image" && rev!.image_ref.includes("@sha256:") ? { registry: { host: rev!.image_ref.split("/")[0]!, serviceId: d.service_id } } : {}) },
    }, d.health_timeout_s + d.stabilisation_s + 1500);
    await sql`UPDATE deployments SET status = 'deploying', revision_id = ${revisionId}, deploy_operation_id = ${opId},
              stage = ${`Starting revision ${rev!.number}`}, started_at = coalesce(started_at, now()) WHERE id = ${d.id}`;
  }

  async function newRevisionFromImage(d: DepRow, fromId: string) {
    const id = randomUUID();
    const envKeys = (await sql<{ key: string }[]>`SELECT key FROM service_env_vars WHERE service_id = ${d.service_id} AND NOT build_time ORDER BY key`).map((x) => x.key);
    await sql`INSERT INTO service_revisions (id, service_id, number, image_ref, image_digest, commit_sha, commit_message, commit_author, config)
              SELECT ${id}, service_id, (SELECT coalesce(max(number), 0) + 1 FROM service_revisions WHERE service_id = ${d.service_id}),
                     image_ref, image_digest, commit_sha, commit_message, commit_author,
                     ${sql.json({ port: d.port, cpuMillis: d.cpu_millis, memoryBytes: Number(d.memory_bytes), healthPath: d.health_path, healthTimeoutSeconds: d.health_timeout_s, startCommand: d.start_command, envKeys, redeployOf: fromId } as never)}
              FROM service_revisions WHERE id = ${fromId}`;
    await sql`UPDATE deployments SET commit_sha = r.commit_sha, commit_message = r.commit_message, commit_author = r.commit_author
              FROM service_revisions r WHERE r.id = ${fromId} AND deployments.id = ${d.id}`;
    return id;
  }

  async function advanceQueued() {
    const rows = await sql<DepRow[]>`${select} WHERE d.status = 'queued' ORDER BY d.created_at LIMIT 20`;
    for (const d of rows) {
      if (d.cancel_requested || d.deleted_at) {
        await finish(d, "cancelled", d.deleted_at ? "Service deleted" : "Cancelled");
        continue;
      }
      if (!d.target_node_id) {
        await finish(d, "failed", "No node", { error: "This service isn't placed on a node.", previousKept: !!d.current_revision_id });
        continue;
      }
      if (d.node_connection_state !== "connected") {
        // Never start a build or deploy against an offline node: wait in the queue until it reconnects.
        const stage = `Waiting for ${d.node_name ?? "the node"} to come online`;
        await sql`UPDATE deployments SET stage = ${stage} WHERE id = ${d.id} AND status = 'queued' AND stage IS DISTINCT FROM ${stage}`;
        continue;
      }
      try {
        if (d.from_revision_id) {
          // Redeploy/rollback: reuse the exact image and env snapshot. No build.
          await sql.begin(async (tx) => {
            const r = await tx`UPDATE deployments SET status = 'deploying', started_at = now() WHERE id = ${d.id} AND status = 'queued' RETURNING id`;
            if (!r.length) throw new Error("raced");
          });
          let revisionId = d.from_revision_id;
          if (d.trigger === "redeploy" || d.trigger === "config") {
            // Redeploy = same image, *current* configuration: a new revision whose env snapshot is taken fresh.
            // Rollback = the old revision exactly as it ran (its own env snapshot).
            revisionId = await newRevisionFromImage(d, d.from_revision_id);
          }
          await startDeploy(d, revisionId);
        } else if (d.source_type === "image") {
          if (!d.image_ref || !/@sha256:[0-9a-f]{64}$/.test(d.image_ref)) throw new Error("Prebuilt image must be pinned by sha256 digest.");
          const claimed = await sql`UPDATE deployments SET status = 'deploying', stage = 'Pulling prebuilt image', started_at = now()
                                    WHERE id = ${d.id} AND status = 'queued' RETURNING id`;
          if (!claimed.length) continue;
          const revisionId = randomUUID();
          const imageDigest = d.image_ref.slice(d.image_ref.lastIndexOf("@") + 1);
          const envKeys = (await sql<{ key: string }[]>`SELECT key FROM service_env_vars WHERE service_id = ${d.service_id} AND NOT build_time ORDER BY key`).map((x) => x.key);
          await sql`INSERT INTO service_revisions (id, service_id, number, image_ref, image_digest, commit_sha, commit_message, commit_author, config)
                    VALUES (${revisionId}, ${d.service_id}, (SELECT coalesce(max(number), 0) + 1 FROM service_revisions WHERE service_id = ${d.service_id}),
                            ${d.image_ref}, ${imageDigest}, NULL, NULL, NULL,
                            ${sql.json({ port: d.port, cpuMillis: d.cpu_millis, memoryBytes: Number(d.memory_bytes), healthPath: d.health_path, healthTimeoutSeconds: d.health_timeout_s, startCommand: d.start_command, envKeys } as never)})`;
          await startDeploy(d, revisionId);
        } else {
          const claimed = await sql`UPDATE deployments SET status = 'building', stage = 'Waiting for the node', started_at = now()
                                    WHERE id = ${d.id} AND status = 'queued' RETURNING id`;
          if (!claimed.length) continue;
          const ref = d.commit_sha ?? d.branch!;
          const opId = await op(d.target_node_id, "image.build", {
            serviceId: d.service_id, deploymentId: d.id, slug: d.slug, repoUrl: d.repo_url, ref,
            dockerfilePath: d.dockerfile_path, buildContext: d.build_context, buildArgs: {}, timeoutSeconds: BUILD_TIMEOUT_S,
            // Builds get their own floor: a 0.5 vCPU service shouldn't compile on half a core.
            cpuMillis: Math.max(d.cpu_millis, BUILD_MIN_CPU_MILLIS), memoryBytes: Math.max(Number(d.memory_bytes), BUILD_MIN_MEMORY_BYTES),
            builder: d.builder, buildCommand: d.build_command, startCommand: d.start_command, outputDir: d.output_dir, runtimeVersion: d.runtime_version,
            $inject: {
              buildArgs: { serviceId: d.service_id },
              registry: true,
              ...(d.github_installation_id ? { gitToken: { installationId: Number(d.github_installation_id), repoFullName: d.repo_full_name } } : {}),
            },
          }, BUILD_TIMEOUT_S + 300);
          await sql`UPDATE deployments SET build_operation_id = ${opId}, stage = ${`Building ${ref.length === 40 ? ref.slice(0, 12) : ref}`} WHERE id = ${d.id}`;
        }
        log("deployment started", { deployment: d.id, service: d.service_id, trigger: d.trigger });
      } catch (err) {
        // Another deployment for this service is active (unique index) or a race: retry next tick.
        if ((err as { code?: string }).code === "23505" || (err as Error).message === "raced") {
          await sql`UPDATE deployments SET status = 'queued' WHERE id = ${d.id} AND status IN ('building','deploying') AND build_operation_id IS NULL AND deploy_operation_id IS NULL`.catch(() => {});
          continue;
        }
        throw err;
      }
    }
  }

  async function advanceBuilding() {
    const rows = await sql<(DepRow & { op_status: string; op_result: Record<string, string> | null; op_error: string | null })[]>`
      SELECT q.*, o.status AS op_status, o.result AS op_result, o.error AS op_error
      FROM (${select} WHERE d.status = 'building') q JOIN operations o ON o.id = q.build_operation_id
      WHERE o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled') OR q.cancel_requested`;
    for (const d of rows) {
      if (d.cancel_requested) {
        await finish(d, "cancelled", "Cancelled during build", { previousKept: !!d.current_revision_id });
        continue;
      }
      if (d.op_status !== "succeeded") {
        const error = d.op_status === "timed_out" ? "The build didn't finish in time (or the node went offline)." : d.op_error ?? "Build failed";
        await finish(d, "failed", "Build failed", { error, previousKept: !!d.current_revision_id });
        log("build failed", { deployment: d.id, error });
        continue;
      }
      const r = d.op_result!;
      const revisionId = randomUUID();
      const envKeys = (await sql<{ key: string }[]>`SELECT key FROM service_env_vars WHERE service_id = ${d.service_id} AND NOT build_time ORDER BY key`).map((x) => x.key);
      await sql`INSERT INTO service_revisions (id, service_id, number, image_ref, image_digest, commit_sha, commit_message, commit_author, config)
                VALUES (${revisionId}, ${d.service_id}, (SELECT coalesce(max(number), 0) + 1 FROM service_revisions WHERE service_id = ${d.service_id}),
                        ${r.imageRef!}, ${r.imageDigest!}, ${r.commitSha ?? null}, ${r.commitMessage ?? null}, ${r.commitAuthor ?? null},
                        ${sql.json({ port: d.port, cpuMillis: d.cpu_millis, memoryBytes: Number(d.memory_bytes), healthPath: d.health_path, healthTimeoutSeconds: d.health_timeout_s, startCommand: d.start_command, envKeys } as never)})`;
      await sql`UPDATE deployments SET commit_sha = coalesce(commit_sha, ${r.commitSha ?? null}), commit_message = coalesce(commit_message, ${r.commitMessage ?? null}),
                commit_author = coalesce(commit_author, ${r.commitAuthor ?? null}) WHERE id = ${d.id}`;
      await startDeploy(d, revisionId);
    }
  }

  async function advanceDeploying() {
    const rows = await sql<(DepRow & { op_status: string; op_result: { previousKept?: boolean; port?: number } | null; op_error: string | null })[]>`
      SELECT q.*, o.status AS op_status, o.result AS op_result, o.error AS op_error
      FROM (${select} WHERE d.status = 'deploying') q JOIN operations o ON o.id = q.deploy_operation_id
      WHERE o.status IN ('succeeded', 'failed', 'timed_out', 'cancelled')`;
    for (const d of rows) {
      if (d.op_status === "succeeded") {
        await sql.begin(async (tx) => {
          await tx`UPDATE services SET current_revision_id = ${d.revision_id}, node_id = ${d.target_node_id}, observed_state = 'running', observed_at = now(), desired_state = 'running', updated_at = now()
                   WHERE id = ${d.service_id}`;
          await tx`UPDATE deployments SET status = 'succeeded', stage = ${d.kind === "background_worker" ? "Worker running" : d.kind === "scheduled_job" ? "Job image ready" : "Live"}, finished_at = now() WHERE id = ${d.id}`;
          await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${d.service_id} AND pending_delete`;
          // A live deployment applied every binding change made before it was queued. Without this the
          // "waiting for a deployment" banner (and "Automatic redeploy failed") never clears.
          await tx`UPDATE service_database_bindings SET needs_redeploy = false, redeploy_failed = false, updated_at = now()
                   WHERE service_id = ${d.service_id} AND updated_at <= (SELECT created_at FROM deployments WHERE id = ${d.id})`;
          // Automatic port detection found the app on another port: remember it, so the next deploy
          // passes it as PORT straight away and the settings page shows the real port.
          const detected = d.op_result?.port;
          if (d.port_auto && Number.isInteger(detected) && detected! >= 1 && detected! <= 65535 && detected !== d.port) {
            await tx`UPDATE services SET port = ${detected!}, resource_version = resource_version + 1, updated_at = now() WHERE id = ${d.service_id} AND port_auto`;
          }
        });
        log("deployment succeeded", { deployment: d.id });
      } else {
        // Timed out = we can't be sure what happened on the node; say so.
        const kept = d.op_status === "timed_out" ? null : (d.op_result?.previousKept ?? !!d.current_revision_id);
        const error = d.op_status === "timed_out" ? "No result from the node before the deadline. Check the node; the previous revision was not intentionally changed." : d.op_error ?? "Deploy failed";
        await finish(d, "failed", "Deploy failed", { error, previousKept: kept });
        log("deployment failed", { deployment: d.id, error });
      }
    }
  }

  return async function tick() {
    await advanceQueued();
    await advanceBuilding();
    await advanceDeploying();
  };
}
