import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasAccess } from "../access.js";
import { computeServiceStatus, SERVICE_STATUSES, type ServiceStatus as CoreServiceStatus } from "@arcten/core/service-status";
import { isDeploymentStatus, pipelineView, type DeploymentStage, type DeploymentStatus, type PipelineStepState } from "@arcten/core/deployment";
import { emitServiceUpdate, emitDeploymentUpdate } from "../event-bus.js";
import { requireStepUp } from "../step-up.js";
import { ApiError, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth, type AuthContext, requireProductionConfirmation } from "../http.js";
import { isValidTimeZone, nextCronRun } from "../cron.js";
import { diskSafetyReserveBytes, place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { firstFreePort, livePortsInUse, portConflict } from "../port-finder.js";
import { openValue, sealValue } from "../secrets.js";
import { getBackupStorage } from "../backup-storage.js";
import { toCapacity } from "./nodes.js";
import { getTunnelSettings, publishThroughTunnel, repairTunnelRule, unpublishFromTunnel } from "../cloudflare-tunnel.js";
import { allCloudflareAddresses, Cloudflare, getCloudflareConfig, proxiedRecordTargets } from "../cloudflare.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const ServiceSlug = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/, "Lowercase letters, numbers and hyphens (max 40).");
const Hostname = z.string().trim().toLowerCase().regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter a full hostname such as app.example.com");
const RelPath = z.string().trim().min(1).max(200).refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "Relative path inside the repository");
const EnvKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Letters, digits and underscores; can't start with a digit");
const RESERVED_ENV = new Set(["PORT", "HOSTNAME", "PATH", "HOME"]);

function isPrivateDatabaseAddress(address: string | null): boolean {
  if (!address) return false;
  const p = address.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    (p[0] === 10 || p[0] === 192 && p[1] === 168 || p[0] === 172 && p[1]! >= 16 && p[1]! <= 31);
}

function validatePersistentMountPath(value?: string | null) {
  if (value == null) return;
  const parts = value.split("/").slice(1);
  const protectedRoot = /^\/(proc|sys|dev|run|etc|usr|bin|sbin|lib|lib64)(\/|$)/;
  if (value.length < 2 || !/^\/[A-Za-z0-9._/-]+$/.test(value) || value === "/" || parts.some((part) => !part || part === "." || part === "..") || protectedRoot.test(value)) {
    throw new ApiError(400, "invalid_persistent_mount_path", "Use a clean absolute container path outside operating-system directories, for example /app/data.");
  }
}

const Source = z.discriminatedUnion("type", [
  z.object({ type: z.literal("github"), installationId: z.number().int().positive(), repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/), branch: z.string().min(1).max(200) }),
  z.object({ type: z.literal("git"), repoUrl: z.string().url().refine((u) => u.startsWith("https://") || process.env.ARCTEN_ALLOW_LOCAL_GIT === "1", "Use an https:// URL"), branch: z.string().min(1).max(200) }),
  z.object({ type: z.literal("image"), imageRef: z.string().max(512).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/, "Use a fully qualified image pinned by sha256 digest") }),
]);

const ServiceStatus = z.enum(SERVICE_STATUSES);

const PipelineStepOut = z.object({
  stage: z.string(),
  label: z.string(),
  state: z.enum(["pending", "running", "done", "failed", "skipped"]),
});

const ServiceOut = z.object({
  id: Id, projectId: Id, projectName: z.string(), organizationId: Id, kind: z.string(), name: z.string(), slug: z.string(),
  status: ServiceStatus, desiredState: z.enum(["running", "stopped"]), observedState: z.string(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean() }).nullable(),
  source: z.object({ type: z.enum(["github", "git", "image"]), repoUrl: z.string().nullable(), repoFullName: z.string().nullable(), githubInstallationId: z.number().nullable(), imageRef: z.string().nullable(), branch: z.string().nullable(), dockerfilePath: z.string(), buildContext: z.string(), autoDeploy: z.boolean(), autoUpdateIntervalMinutes: z.number().int().nullable(), autoUpdateCheckedAt: z.string().nullable(), autoUpdateLastError: z.string().nullable(), builder: z.enum(["auto", "dockerfile", "node", "static", "python", "php", "go", "java", "ruby", "dotnet", "rust"]), buildCommand: z.string().nullable(), outputDir: z.string().nullable(), runtimeVersion: z.string().nullable() }),
  port: z.number().nullable(), portAuto: z.boolean(), startCommand: z.string().nullable(), cpuMillis: z.number(), memoryBytes: z.number(), diskBytes: z.number(),
  persistentMountPath: z.string().nullable(), persistentDataLimitBytes: z.number().nullable(), persistentDataLimitInodes: z.number().int().nullable(),
  healthPath: z.string(), healthTimeoutSeconds: z.number(),
  deployStrategy: z.enum(["blue_green", "recreate"]), stabilisationSeconds: z.number().int(), imageScanPolicy: z.enum(["block", "warn"]),
  currentRevision: z.object({ id: Id, number: z.number(), imageDigest: z.string(), commitSha: z.string().nullable(), commitMessage: z.string().nullable(), createdAt: z.string() }).nullable(),
  lastDeployment: z.object({ id: Id, number: z.number(), status: z.string(), trigger: z.string(), createdAt: z.string(), finishedAt: z.string().nullable(),
    stage: z.string().nullable(), error: z.string().nullable(), previousKept: z.boolean().nullable(), pipeline: z.array(PipelineStepOut) }).nullable(),
  domains: z.array(z.string()),
  envPendingRedeploy: z.boolean(),
  /** Why a redeploy is pending: environment variables edited, or a bound database's endpoint changed. */
  envPendingReasons: z.array(z.enum(["env", "database_binding"])),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

const DeploymentOut = z.object({
  id: Id, serviceId: Id, number: z.number(), trigger: z.string(), status: z.string(), stage: z.string().nullable(),
  commitSha: z.string().nullable(), commitMessage: z.string().nullable(), commitAuthor: z.string().nullable(),
  revision: z.object({ id: Id, number: z.number(), imageDigest: z.string() }).nullable(),
  fromRevisionNumber: z.number().nullable(),
  error: z.string().nullable(), previousKept: z.boolean().nullable(), requestedBy: z.string().nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), finishedAt: z.string().nullable(), durationSeconds: z.number().nullable(),
  scanOverride: z.boolean(),
  pipeline: z.array(PipelineStepOut),
});

const STAGE_MAP: Record<string, DeploymentStage> = {
  queued: "source",
  "fetching source": "source", "cloning": "source", "pulling source": "source",
  "building image": "build", building: "build", "build": "build",
  "security scan": "scan", scanning: "scan", "scan": "scan",
  "pushing image": "push", pushing: "push", "push": "push",
  "deploying container": "deploy", deploying: "deploy", "starting container": "deploy", "deploy": "deploy",
  "health check": "health", "waiting for health": "health", "health": "health",
  live: "live", running: "live", succeeded: "live",
};

function parseStage(stage: string | null): DeploymentStage | null {
  if (!stage) return null;
  return STAGE_MAP[stage.toLowerCase()] ?? null;
}

const Revision = z.object({ id: Id, number: z.number(), imageDigest: z.string(), commitSha: z.string().nullable(), commitMessage: z.string().nullable(), createdAt: z.string(), current: z.boolean() });

const EnvVar = z.object({ key: z.string(), isSecret: z.boolean(), buildTime: z.boolean(), value: z.string().nullable(), updatedAt: z.string(), updatedBy: z.string().nullable() });

const DomainOut = z.object({
  id: Id, hostname: z.string(), https: z.boolean(), redirectTo: z.string().nullable(), exposure: z.enum(["direct", "tunnel"]),
  dnsStatus: z.enum(["pending", "verified", "mismatch"]), dnsDetail: z.string().nullable(), dnsCheckedAt: z.string().nullable(),
  expectedIp: z.string().nullable(), createdAt: z.string(),
  /** Cloudflare Tunnel the domain is published through (exposure "tunnel"). */
  tunnelId: z.string().nullable(),
});

const OrgParams = z.object({ orgId: Id });
const SvcParams = z.object({ orgId: Id, serviceId: Id });

type SvcRow = {
  id: string; project_id: string; project_name: string; organization_id: string; kind: string; name: string; slug: string;
  desired_state: "running" | "stopped"; observed_state: string; node_id: string | null; node_name: string | null; node_connected: boolean | null;
  source_type: "github" | "git" | "image"; repo_url: string | null; repo_full_name: string | null; github_installation_id: string | null;
  branch: string | null; dockerfile_path: string; build_context: string; auto_deploy: boolean; auto_update_interval_minutes: number | null; auto_update_checked_at: Date | null; auto_update_last_error: string | null; port: number | null; start_command: string | null;
  image_ref: string | null; builder: "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust"; build_command: string | null; output_dir: string | null; runtime_version: string | null;
  cpu_millis: number; memory_bytes: string; writable_layer_bytes: string; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null;
  persistent_data_limit_inodes: number | null; failover_enabled: boolean; health_path: string; health_timeout_s: number; deploy_strategy: "blue_green" | "recreate"; stabilisation_s: number; image_scan_policy: "block" | "warn"; port_auto: boolean; resource_version: string;
  created_at: Date; updated_at: Date; current_revision_id: string | null;
  rev_number: number | null; rev_digest: string | null; rev_commit: string | null; rev_message: string | null; rev_created: Date | null;
  dep_id: string | null; dep_number: number | null; dep_status: string | null; dep_trigger: string | null; dep_created: Date | null; dep_finished: Date | null; dep_stage: string | null; dep_error: string | null; dep_previous_kept: boolean | null;
  domains: string[] | null; env_changed: Date | null; database_binding_pending: boolean | null;
};

function status(r: SvcRow): CoreServiceStatus {
  return computeServiceStatus({
    observedState: r.observed_state as any,
    lastDeploymentStatus: r.dep_status as any,
    hasCurrentRevision: !!r.current_revision_id,
    nodeConnected: r.node_connected,
  });
}

function toService(r: SvcRow): z.infer<typeof ServiceOut> {
  return {
    id: r.id, projectId: r.project_id, projectName: r.project_name, organizationId: r.organization_id, kind: r.kind, name: r.name, slug: r.slug,
    status: status(r), desiredState: r.desired_state, observedState: r.observed_state,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected } : null,
    source: { type: r.source_type, repoUrl: r.repo_url, repoFullName: r.repo_full_name, githubInstallationId: r.github_installation_id ? Number(r.github_installation_id) : null, imageRef: r.image_ref, branch: r.branch, dockerfilePath: r.dockerfile_path, buildContext: r.build_context, autoDeploy: r.auto_deploy, autoUpdateIntervalMinutes: r.auto_update_interval_minutes, autoUpdateCheckedAt: r.auto_update_checked_at ? r.auto_update_checked_at.toISOString() : null, autoUpdateLastError: r.auto_update_last_error, builder: r.builder, buildCommand: r.build_command, outputDir: r.output_dir, runtimeVersion: r.runtime_version },
    port: r.port, portAuto: r.port_auto, startCommand: r.start_command, cpuMillis: r.cpu_millis, memoryBytes: Number(r.memory_bytes), diskBytes: Number(r.writable_layer_bytes),
    persistentMountPath: r.persistent_mount_path, persistentDataLimitBytes: r.persistent_data_limit_bytes == null ? null : Number(r.persistent_data_limit_bytes),
    persistentDataLimitInodes: r.persistent_data_limit_inodes, healthPath: r.health_path, healthTimeoutSeconds: r.health_timeout_s,
    deployStrategy: r.deploy_strategy, stabilisationSeconds: r.stabilisation_s, imageScanPolicy: r.image_scan_policy,
    currentRevision: r.current_revision_id && r.rev_number != null
      ? { id: r.current_revision_id, number: r.rev_number, imageDigest: r.rev_digest!, commitSha: r.rev_commit, commitMessage: r.rev_message, createdAt: isoReq(r.rev_created!) }
      : null,
    lastDeployment: r.dep_id ? { id: r.dep_id, number: r.dep_number!, status: r.dep_status!, trigger: r.dep_trigger!, createdAt: isoReq(r.dep_created!), finishedAt: iso(r.dep_finished),
      stage: r.dep_stage, error: r.dep_error, previousKept: r.dep_previous_kept,
      pipeline: pipelineView(isDeploymentStatus(r.dep_status!) ? r.dep_status! : "queued", parseStage(r.dep_stage)).steps } : null,
    domains: r.domains ?? [],
    envPendingRedeploy: !!r.database_binding_pending || !!(r.env_changed && r.rev_created && r.env_changed > r.rev_created),
    envPendingReasons: [
      ...(r.env_changed && r.rev_created && r.env_changed > r.rev_created ? ["env" as const] : []),
      ...(r.database_binding_pending ? ["database_binding" as const] : []),
    ],
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

export const serviceRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, mk } = app.deps;
  const bus = () => app.agent.bus;

  async function ensurePersistentQuotaSupport(nodeId: string) {
    const [node] = await sql<{ facts: Record<string, unknown> | null }[]>`SELECT facts FROM nodes WHERE id = ${nodeId}`;
    if (node?.facts?.persistentVolumeQuotaSupported !== true) {
      const reason = typeof node?.facts?.persistentVolumeQuotaReason === "string" ? node.facts.persistentVolumeQuotaReason : "Install or update the node agent and configure its data filesystem for XFS project quotas.";
      throw new ApiError(409, "persistent_quota_unsupported", `This node cannot enforce persistent data quotas: ${reason}`);
    }
  }

  async function serviceAccessAllowed(auth: AuthContext, orgId: string, serviceId: string, permission: string, knownSubject?: Awaited<ReturnType<typeof orgSubject>>) {
    const subject = knownSubject ?? await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return true;
    return hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId,
      orgId, target: { type: "service", id: serviceId }, permission });
  }

  async function requireServiceAccess(auth: AuthContext, orgId: string, serviceId: string, permission: string) {
    if (await serviceAccessAllowed(auth, orgId, serviceId, permission)) return;
    throw forbidden(permission);
  }

  async function requireProjectAccess(auth: AuthContext, orgId: string, projectId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId,
      orgId, target: { type: "project", id: projectId }, permission })) return;
    throw forbidden(permission);
  }

  const selectServices = (where: ReturnType<typeof sql>) => sql<SvcRow[]>`
    SELECT s.*, p.name AS project_name, p.environment AS project_environment, n.name AS node_name, (n.connection_state = 'connected') AS node_connected,
      r.number AS rev_number, r.image_digest AS rev_digest, r.commit_sha AS rev_commit, r.commit_message AS rev_message, r.created_at AS rev_created,
      d.id AS dep_id, d.number AS dep_number, d.status AS dep_status, d.trigger AS dep_trigger, d.created_at AS dep_created, d.finished_at AS dep_finished,
      d.stage AS dep_stage, d.error AS dep_error, d.previous_kept AS dep_previous_kept,
      (SELECT array_agg(hostname ORDER BY created_at) FROM domains WHERE service_id = s.id) AS domains,
      greatest(s.env_changed_at, (SELECT max(updated_at) FROM service_env_vars WHERE service_id = s.id)) AS env_changed,
      (SELECT bool_or(needs_redeploy) FROM service_database_bindings WHERE service_id = s.id) AS database_binding_pending
    FROM services s
    JOIN projects p ON p.id = s.project_id
    LEFT JOIN nodes n ON n.id = s.node_id
    LEFT JOIN service_revisions r ON r.id = s.current_revision_id
    LEFT JOIN LATERAL (SELECT * FROM deployments WHERE service_id = s.id ORDER BY number DESC LIMIT 1) d ON true
    WHERE s.deleted_at IS NULL AND ${where}
    ORDER BY p.name, s.name`;

  async function load(orgId: string, serviceId: string) {
    const [r] = await selectServices(sql`s.id = ${serviceId} AND s.organization_id = ${orgId}`);
    if (!r) throw notFound("Service");
    return r;
  }

  async function edgeSettings() {
    const [row] = await sql<{ value: { image: string; httpPort: number; httpsPort: number; acmeEmail: string | null; acmeStaging: boolean; rateLimitAverage?: number; rateLimitBurst?: number } }[]>`
      SELECT value FROM platform_settings WHERE key = 'edge'`;
    return { ...row!.value, rateLimitAverage: row!.value.rateLimitAverage ?? 1000, rateLimitBurst: row!.value.rateLimitBurst ?? 2000,
      acmeEmail: config.sharedIngressIp ? null : row!.value.acmeEmail, trustedIngressIp: config.ingressSourceIp };
  }

  function parseImportUri(uri: string, engine: string): { host: string; port: number; dbName: string; username: string; password: string; ssl: boolean } {
    const defaultPorts: Record<string, number> = { postgres: 5432, mysql: 3306, mariadb: 3306, redis: 6379 };
    if (engine === "redis") {
      const m = /^rediss?:\/\/(?:([^:@]*):)?([^@]*)@([^:/]+):?(\d+)?\/?(\d+)?$/i.exec(uri);
      if (!m) throw new ApiError(400, "invalid_connection_string", "Provide a Redis URI: redis://[:password]@host[:port][/db]");
      return { host: m[3]!, port: Number(m[4] ?? 6379), dbName: m[5] ?? "0", username: m[1] || "default", password: m[2] ?? "", ssl: uri.startsWith("rediss://") };
    }
    let url: URL;
    try { url = new URL(uri); } catch { throw new ApiError(400, "invalid_connection_string", "Provide a valid database connection URI."); }
    if (!url.hostname) throw new ApiError(400, "invalid_connection_string", "The connection string must include a hostname.");
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : (defaultPorts[engine] ?? 5432),
      dbName: url.pathname.replace(/^\//, "") || "app",
      username: decodeURIComponent(url.username || (engine === "postgres" ? "postgres" : "root")),
      password: decodeURIComponent(url.password || ""),
      ssl: url.searchParams.get("sslmode") !== "disable" && url.searchParams.get("ssl") !== "false",
    };
  }

  /** Queues an agent operation and signals the gateway. Never put secret values in params. */
  async function queueOp(nodeId: string, kind: string, params: Record<string, unknown>, userId: string | null, deadlineS = 120) {
    const id = newId();
    await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${id}, ${nodeId}, ${kind}, ${sql.json(params as never)}, ${userId}, now() + ${deadlineS + " seconds"}::interval)`;
    await bus().publish(nodeId, { type: "dispatch" });
    return id;
  }

  async function domainsFor(serviceId: string) {
    const rows = await sql<{ id: string; hostname: string; https: boolean; redirect_to: string | null; cloudflare_proxy_requested: boolean }[]>`
      SELECT id, hostname, https, redirect_to, cloudflare_proxy_requested FROM domains WHERE service_id = ${serviceId} ORDER BY created_at`;
    if (!rows.some((row) => row.cloudflare_proxy_requested)) return rows.map((row) => ({ id: row.id, hostname: row.hostname, https: row.https, redirectTo: row.redirect_to, cloudflareProxied: false, cloudflareSourceRanges: [] as string[] }));
    const [stored] = await sql<{ value: { ranges?: string[]; fetchedAt?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
    const ranges = stored?.value.ranges ?? [];
    const fresh = stored?.value.fetchedAt != null && stored.value.fetchedAt <= Date.now() && Date.now() - stored.value.fetchedAt < 24 * 60 * 60_000;
    return rows.map((row) => ({ id: row.id, hostname: row.hostname, https: row.https, redirectTo: row.redirect_to, cloudflareProxied: row.cloudflare_proxy_requested,
      cloudflareSourceRanges: row.cloudflare_proxy_requested && fresh ? ranges : [] }));
  }

  async function pushRoutes(s: SvcRow, userId: string) {
    if (!s.node_id || !s.current_revision_id) return null;
    const d = await domainsFor(s.id);
    return queueOp(s.node_id, "service.routes", {
      serviceId: s.id, healthPath: s.health_path, edge: await edgeSettings(),
      domains: d,
    }, userId, 60);
  }

  async function assertServiceNotRecovering(serviceId: string) {
    const [active] = await sql`SELECT 1 FROM service_failovers WHERE service_id = ${serviceId} AND status IN ('queued', 'deploying') LIMIT 1`;
    if (active) throw new ApiError(409, "service_failover_active", "A cold failover is in progress. Wait for it to finish before changing or operating this service.");
  }

  async function lockServiceVolume(tx: import("postgres").TransactionSql, serviceId: string, requireIdle: boolean) {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${serviceId}`}))`;
    const [service] = await tx<{ persistent_mount_path: string | null }[]>`SELECT persistent_mount_path FROM services WHERE id = ${serviceId} FOR UPDATE`;
    if (requireIdle && service?.persistent_mount_path) {
      const [busy] = await tx`SELECT 1 FROM service_volume_backups WHERE service_id = ${serviceId} AND status IN ('running','deleting')
        UNION ALL SELECT 1 FROM service_volume_restores WHERE target_service_id = ${serviceId} AND status = 'pending' LIMIT 1`;
      if (busy) throw new ApiError(409, "service_volume_busy", "A persistent-volume backup or recovery is in progress. Wait for it to finish before starting, restarting, or deploying the service.");
    }
  }

  async function createDeployment(serviceId: string, trigger: string, userId: string | null, opts: { fromRevisionId?: string; commitSha?: string; commitMessage?: string; commitAuthor?: string; scanOverride?: boolean } = {}) {
    await assertServiceNotRecovering(serviceId);
    const id = newId();
    let d: { number: number } | undefined;
    try {
      await sql.begin(async (tx) => {
        await lockServiceVolume(tx, serviceId, true);
        [d] = await tx<{ number: number }[]>`
          INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, commit_sha, commit_message, commit_author, requested_by, stage, scan_override)
          VALUES (${id}, ${serviceId}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${serviceId}), ${trigger},
                  ${opts.fromRevisionId ?? null}, ${opts.commitSha ?? null}, ${opts.commitMessage ?? null}, ${opts.commitAuthor ?? null}, ${userId}, 'Queued', ${opts.scanOverride === true})
          RETURNING number`;
        await tx`UPDATE deployments SET status = 'superseded', finished_at = now(), stage = 'Superseded by a newer deployment'
                  WHERE service_id = ${serviceId} AND status = 'queued' AND id <> ${id}`;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23514") throw new ApiError(409, "service_failover_active", "A cold failover started while this deployment was being queued.");
      throw error;
    }
    await app.deps.redis?.publish("arcten:deployments", id).catch(() => {});
    const [svcOrg] = await sql<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${serviceId}`;
    if (svcOrg) emitDeploymentUpdate(app.deps.eventBus, svcOrg.organization_id, id, { serviceId, number: d!.number, status: "queued" });
    return { id, number: d!.number };
  }

  app.get("/organizations/:orgId/services/:serviceId/failover", {
    schema: { tags: ["Services"], summary: "Get service failover policy, persistent recovery options, and recent attempts", params: SvcParams,
      response: { 200: z.object({ enabled: z.boolean(), delayMinutes: z.number(), eligible: z.boolean(), reasons: z.array(z.string()), volumeRecovery: z.object({ backupScheduleEnabled: z.boolean(), intervalHours: z.number().nullable(), latestBackupAt: z.string().nullable(), withinSchedule: z.boolean() }).nullable(), recoveryNodes: z.array(z.object({ id: Id, name: z.string(), roles: z.array(z.string()) })), attempts: z.array(z.object({ id: Id, sourceNode: z.string().nullable(), targetNode: z.string().nullable(), mode: z.enum(["stateless", "persistent_recovery"]), status: z.enum(["queued", "deploying", "succeeded", "failed", "needs_operator"]), stage: z.string(), error: z.string().nullable(), startedAt: z.string(), finishedAt: z.string().nullable() })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
    const [details] = await sql<{ failover_enabled: boolean; failover_delay_minutes: number; kind: string; internal_only: boolean; placement_node_id: string | null; persistent_mount_path: string | null; image_ref: string | null; node_fenced: boolean | null; attested_ingress_ip: string | null; domain_count: number; verified_domain_count: number; active_deployment: boolean }[]>`
      SELECT s.failover_enabled, s.failover_delay_minutes, s.kind, s.internal_only, s.placement_node_id, s.persistent_mount_path, r.image_ref, n.ingress_fenced AS node_fenced, host(n.ingress_fenced_source_ip) AS attested_ingress_ip,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id) AS domain_count,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id AND d.dns_status = 'verified') AS verified_domain_count,
        EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying')) AS active_deployment
      FROM services s LEFT JOIN service_revisions r ON r.id = s.current_revision_id LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ${s.id}`;
    const reasons: string[] = [];
    if (!config.sharedIngressIp || !config.ingressSourceIp) reasons.push("Configure the shared ingress public IP and source IP on the control plane.");
    if (!details || !["web_application", "static_site"].includes(details.kind)) reasons.push("Only web applications and static sites can fail over.");
    if (details?.persistent_mount_path) reasons.push("Persistent service data is not supported by automatic cold failover. Manual or scheduled off-node backups can be recovered to an empty volume on another node.");
    if (details?.internal_only || !details?.domain_count) reasons.push("Add at least one public domain to this service.");
    else if (details.verified_domain_count < details.domain_count) reasons.push("Point every domain at the shared ingress and verify its DNS.");
    else if (!(await domainsResolveToIngress(s.id))) reasons.push("Every domain must resolve only to the configured shared ingress IPv4 address.");
    if (!details?.node_fenced || details.attested_ingress_ip !== config.ingressSourceIp) reasons.push("Attest that the source node firewall allows web traffic only from the current shared ingress source IP.");
    if (!details?.image_ref?.includes("@sha256:")) reasons.push("Use an immutable image in a registry reachable from the recovery nodes.");
    if (details?.placement_node_id) reasons.push("Clear this service's node placement pin before enabling cross-node failover.");
    if (details?.active_deployment) reasons.push("Wait for the current deployment to finish.");
    const [volumeState] = details?.persistent_mount_path ? await sql<{
      schedule_enabled: boolean; interval_hours: number | null; latest_backup_at: Date | null; within_schedule: boolean;
    }[]>`
      SELECT coalesce(schedule.enabled, false) AS schedule_enabled, schedule.interval_hours, backup.finished_at AS latest_backup_at,
        coalesce(schedule.enabled AND backup.finished_at >= now() - make_interval(hours => schedule.interval_hours + CASE WHEN schedule.interval_hours = 24 THEN 6 ELSE 24 END), false) AS within_schedule
      FROM services service
      LEFT JOIN service_volume_backup_schedules schedule ON schedule.service_id = service.id
      LEFT JOIN LATERAL (
        SELECT finished_at FROM service_volume_backups
        WHERE service_id = service.id AND status = 'succeeded' AND storage_key IS NOT NULL AND sha256 IS NOT NULL
        ORDER BY finished_at DESC LIMIT 1
      ) backup ON true
      WHERE service.id = ${s.id}` : [];
    const requiresIngressFence = (details?.domain_count ?? 0) > 0;
    const recoveryRoles = details?.kind === "web_application" ? ["web", "general"] : ["general", "build", "web"];
    const recoveryNodes = details?.persistent_mount_path && (!requiresIngressFence || config.ingressSourceIp) ? await sql<{ id: string; name: string; roles: string[] }[]>`
      SELECT id, name, roles FROM nodes
      WHERE id <> ${s.node_id} AND removed_at IS NULL AND connection_state = 'connected' AND NOT maintenance AND NOT draining
        AND roles && ${recoveryRoles}::text[] AND coalesce((facts->>'persistentVolumeQuotaSupported')::boolean, false)
        AND (${!requiresIngressFence} OR (ingress_fenced AND ingress_fenced_source_ip = ${config.ingressSourceIp ?? null}::inet))
        AND (NOT EXISTS (SELECT 1 FROM port_allocations p WHERE p.owner_type = 'service' AND p.owner_id = ${s.id} AND p.node_id = ${s.node_id} AND p.exposure = 'private' AND NOT p.pending_delete) OR wireguard_address IS NOT NULL)
      ORDER BY name` : [];
    const attempts = await sql<{ id: string; source_node: string | null; target_node: string | null; mode: "stateless" | "persistent_recovery"; status: "queued" | "deploying" | "succeeded" | "failed" | "needs_operator"; stage: string; error: string | null; started_at: Date; finished_at: Date | null }[]>`
      SELECT f.id, sn.name AS source_node, tn.name AS target_node, f.mode, f.status, f.stage, f.error, f.started_at, f.finished_at
      FROM service_failovers f LEFT JOIN nodes sn ON sn.id = f.source_node_id LEFT JOIN nodes tn ON tn.id = f.target_node_id
      WHERE f.service_id = ${s.id} ORDER BY f.started_at DESC LIMIT 5`;
    return { enabled: details?.failover_enabled ?? false, delayMinutes: details?.failover_delay_minutes ?? 2, eligible: reasons.length === 0, reasons,
      volumeRecovery: volumeState ? { backupScheduleEnabled: volumeState.schedule_enabled, intervalHours: volumeState.interval_hours,
        latestBackupAt: iso(volumeState.latest_backup_at), withinSchedule: volumeState.within_schedule } : null,
      recoveryNodes,
      attempts: attempts.map((a) => ({ id: a.id, sourceNode: a.source_node, targetNode: a.target_node, mode: a.mode, status: a.status, stage: a.stage, error: a.error, startedAt: isoReq(a.started_at), finishedAt: iso(a.finished_at) })) };
  });

  app.put("/organizations/:orgId/services/:serviceId/failover", {
    schema: { tags: ["Services"], summary: "Configure cold failover for a stateless web service", params: SvcParams,
      body: z.object({ enabled: z.boolean(), delayMinutes: z.number().int().min(1).max(60) }), response: { 200: z.object({ enabled: z.boolean(), delayMinutes: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
    if (req.body.enabled) {
      if (!config.sharedIngressIp || !config.ingressSourceIp) throw new ApiError(409, "ingress_not_configured", "Configure both shared ingress IPs before enabling failover.");
      if (!["web_application", "static_site"].includes(s.kind)) throw new ApiError(409, "unsupported_service", "Only stateless web applications and static sites are eligible.");
      const [check] = await sql<{ fenced: boolean | null; ingress_source_ip: string | null; image_ref: string | null; domain_count: number; verified_domain_count: number; internal_only: boolean; placement_node_id: string | null; persistent_mount_path: string | null }[]>`
        SELECT n.ingress_fenced AS fenced, host(n.ingress_fenced_source_ip) AS ingress_source_ip, r.image_ref, s.internal_only, s.placement_node_id, s.persistent_mount_path, (SELECT count(*)::int FROM domains WHERE service_id = s.id) AS domain_count,
          (SELECT count(*)::int FROM domains WHERE service_id = s.id AND dns_status = 'verified') AS verified_domain_count
        FROM services s LEFT JOIN nodes n ON n.id = s.node_id LEFT JOIN service_revisions r ON r.id = s.current_revision_id WHERE s.id = ${s.id}`;
      if (!check?.fenced || check.ingress_source_ip !== config.ingressSourceIp || check.internal_only || check.placement_node_id || check.persistent_mount_path || !check.domain_count || check.verified_domain_count < check.domain_count || !check.image_ref?.includes("@sha256:") || !(await domainsResolveToIngress(s.id))) {
        throw new ApiError(409, "service_not_failover_ready", "Failover requires an unpinned service, a fenced source node, verified shared-ingress domains, a deployed revision, and an immutable image in a registry reachable from recovery nodes.");
      }
    }
    await sql`UPDATE services SET failover_enabled = ${req.body.enabled}, failover_delay_minutes = ${req.body.delayMinutes}, updated_at = now() WHERE id = ${s.id}`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.failover.policy.update", targetType: "service", targetId: s.id, outcome: "success", metadata: req.body });
    return req.body;
  });

  app.post("/organizations/:orgId/services/:serviceId/failover/retry", {
    schema: { tags: ["Services"], summary: "Retry a blocked cold failover after resolving its reported issue", params: SvcParams,
      response: { 202: z.object({ queued: z.boolean() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
    if (!s.node_id || !config.sharedIngressIp || !config.ingressSourceIp) throw new ApiError(409, "failover_not_ready", "The service or shared ingress is not ready for recovery.");
    const changed = await sql`UPDATE service_failovers SET status = 'failed', stage = 'Operator requested retry', error = NULL, retry_requested = true, finished_at = now()
      WHERE id = (SELECT id FROM service_failovers WHERE service_id = ${s.id} AND source_node_id = ${s.node_id} AND mode = 'stateless' AND status IN ('needs_operator', 'failed') AND NOT retry_requested ORDER BY started_at DESC LIMIT 1)
        AND status IN ('needs_operator', 'failed') AND NOT retry_requested RETURNING id`;
    if (!changed.length) throw new ApiError(409, "no_blocked_failover", "There isn't a blocked recovery attempt to retry. The worker will handle active recovery attempts automatically.");
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.failover.retry", targetType: "service", targetId: s.id, outcome: "success" });
    return reply.code(202).send({ queued: true });
  });

  app.post("/organizations/:orgId/services/:serviceId/failover/restore-from-backup", {
    schema: { tags: ["Services"], summary: "Recover a persistent service volume onto another node from an off-node backup", params: SvcParams,
      body: z.object({ backupId: Id, targetNodeId: Id, confirm: z.literal(true), sourceFenced: z.literal(true) }),
      response: { 202: z.object({ attemptId: Id, restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "service.deploy");
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.restore");
    if (!service.persistent_mount_path || service.persistent_data_limit_bytes == null || service.persistent_data_limit_inodes == null) {
      throw new ApiError(409, "service_has_no_data", "Configure persistent storage and byte and inode limits before recovering this service.");
    }
    if (!["web_application", "background_worker"].includes(service.kind)) throw new ApiError(409, "unsupported_service", "Persistent recovery is available for web applications and background workers.");
    if (!service.node_id || service.node_id === req.body.targetNodeId) throw new ApiError(409, "recovery_target_same_node", "Choose a connected recovery node different from the service's current node.");
    const requiresIngressFence = !!service.domains?.length;
    if (requiresIngressFence && (!config.ingressSourceIp || !config.sharedIngressIp)) throw new ApiError(409, "ingress_not_configured", "Configure and attest the shared ingress source IP before moving this public service to another node.");
    if (requiresIngressFence && !(await domainsResolveToIngress(service.id))) throw new ApiError(409, "domain_not_on_ingress", "Every public service domain must resolve only to the configured shared ingress before recovery.");
    const [revision] = service.current_revision_id ? await sql<{ image_ref: string }[]>`SELECT image_ref FROM service_revisions WHERE id = ${service.current_revision_id} AND service_id = ${service.id}` : [];
    if (!service.current_revision_id || !revision?.image_ref.includes("@sha256:")) throw new ApiError(409, "immutable_revision_required", "Deploy an immutable image revision before starting recovery.");
    const [sourceNode] = await sql<{ connection_state: string; ingress_fenced: boolean; ingress_source_ip: string | null }[]>`
      SELECT connection_state, ingress_fenced, host(ingress_fenced_source_ip) AS ingress_source_ip FROM nodes WHERE id = ${service.node_id}`;
    if (!sourceNode) throw notFound("Source node");
    if (sourceNode.connection_state === "connected" && (service.desired_state !== "stopped" || service.observed_state !== "stopped")) {
      throw new ApiError(409, "source_must_be_stopped", "Stop the source service and wait for the node to confirm it is stopped before recovering its data.");
    }
    if (sourceNode.connection_state !== "connected" && sourceNode.connection_state !== "disconnected") throw new ApiError(409, "source_state_unknown", "The source node must be connected and stopped, or disconnected and explicitly fenced, before recovery.");

    const [backup] = await sql<{ id: string; service_id: string; size_bytes: string | null; sha256: string | null; storage_key: string | null }[]>`
      SELECT id, service_id, size_bytes::text, sha256, storage_key FROM service_volume_backups
      WHERE id = ${req.body.backupId} AND service_id = ${service.id} AND status = 'succeeded'`;
    if (!backup?.sha256 || !backup.storage_key || !backup.size_bytes) throw notFound("Completed off-node service-volume backup");

    const nodes = (await sql`
      SELECT n.*,
        coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
        coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
        coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
        (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
      FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
    const ports = await sql<{ port: number; protocol: "tcp" | "udp" }[]>`SELECT port, protocol FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${service.id} AND node_id = ${service.node_id} AND NOT pending_delete`;
    const diskBytes = await sql<{ disk_bytes: string }[]>`SELECT disk_bytes::text FROM resource_reservations WHERE owner_type = 'service' AND owner_id = ${service.id} AND node_id = ${service.node_id}`;
    const recoveryRoles = service.kind === "web_application" ? ["web", "general"] : ["general", "build", "web"];
    const placement = place({ cpuMillis: service.cpu_millis, memoryBytes: Number(service.memory_bytes), diskBytes: Number(diskBytes[0]?.disk_bytes ?? service.persistent_data_limit_bytes), ports,
      preferredRoles: recoveryRoles as ("web" | "general" | "build")[], nodeIds: [req.body.targetNodeId], requiresPersistentVolumeQuota: true }, nodes);
    if (!placement.chosen) throw new ApiError(409, "recovery_node_unavailable", placement.summary);
    await ensurePersistentQuotaSupport(req.body.targetNodeId);

    const attemptId = newId();
    const restoreId = newId();
    const operationId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${service.id}`}))`;
      const [locked] = await tx<{ desired_state: string; observed_state: string; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null; node_id: string | null; current_revision_id: string | null; deleted_at: Date | null }[]>`
        SELECT desired_state, observed_state, persistent_mount_path, persistent_data_limit_bytes::text, persistent_data_limit_inodes, node_id, current_revision_id, deleted_at
        FROM services WHERE id = ${service.id} FOR UPDATE`;
      if (!locked || locked.deleted_at || locked.node_id !== service.node_id || locked.current_revision_id !== service.current_revision_id ||
          !locked.persistent_mount_path || locked.persistent_data_limit_bytes == null || locked.persistent_data_limit_inodes == null) {
        throw new ApiError(409, "service_changed", "The service configuration changed while recovery was being prepared.");
      }
      const [source] = await tx<{ connection_state: string }[]>`SELECT connection_state FROM nodes WHERE id = ${service.node_id} FOR UPDATE`;
      if (!source || source.connection_state !== sourceNode.connection_state || (source.connection_state === "connected" && (locked.desired_state !== "stopped" || locked.observed_state !== "stopped"))) {
        throw new ApiError(409, "source_state_changed", "The source must remain stopped, or remain disconnected, until recovery completes.");
      }
      const [target] = await tx<{ id: string; cpu_cores: string | null; memory_total: string | null; disk_total: string | null; disk_free: string | null;
        system_cpu: number; system_memory: string; cpu_overcommit: string; memory_overcommit: string; reserved_cpu: number; reserved_memory: string; reserved_disk: string }[]>`
        SELECT n.id, (n.facts->>'cpuCores')::text AS cpu_cores, (n.facts->>'memoryTotalBytes')::text AS memory_total,
          (n.facts->>'diskTotalBytes')::text AS disk_total,
          (SELECT disk_free_bytes::text FROM node_metrics m WHERE m.node_id = n.id AND m.sampled_at > now() - interval '2 minutes' ORDER BY m.sampled_at DESC LIMIT 1) AS disk_free,
          n.system_reserved_cpu_millis AS system_cpu, n.system_reserved_memory_bytes::text AS system_memory,
          n.cpu_overcommit_ratio::text AS cpu_overcommit, n.memory_overcommit_ratio::text AS memory_overcommit,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_memory,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0)::text AS reserved_disk
        FROM nodes n WHERE n.id = ${req.body.targetNodeId} AND n.connection_state = 'connected' AND n.removed_at IS NULL AND NOT n.maintenance AND NOT n.draining
          AND n.roles && ${recoveryRoles}::text[] AND coalesce((n.facts->>'persistentVolumeQuotaSupported')::boolean, false)
          AND (${!requiresIngressFence} OR (n.ingress_fenced AND n.ingress_fenced_source_ip = ${config.ingressSourceIp ?? null}::inet))
          AND (NOT EXISTS (SELECT 1 FROM port_allocations p WHERE p.owner_type = 'service' AND p.owner_id = ${service.id} AND p.node_id = ${service.node_id} AND p.exposure = 'private' AND NOT p.pending_delete) OR n.wireguard_address IS NOT NULL)
        FOR UPDATE OF n`;
      if (!target) throw new ApiError(409, "recovery_node_unavailable", "Keep the recovery node connected and available until recovery finishes.");
      const requiredCpu = service.cpu_millis;
      const requiredMemory = Number(service.memory_bytes);
      const requiredDisk = Number(diskBytes[0]?.disk_bytes ?? service.persistent_data_limit_bytes);
      const availableMemory = target.memory_total == null ? -1 : Math.floor((Number(target.memory_total) - Number(target.system_memory)) * Number(target.memory_overcommit)) - Number(target.reserved_memory);
      const availableDisk = target.disk_free == null ? -1 : Number(target.disk_free) - Number(target.reserved_disk) - diskSafetyReserveBytes(target.disk_total == null ? null : Number(target.disk_total));
      // CPU is a cap, not a reservation: only the node's physical core count limits it.
      const cpuTooHigh = target.cpu_cores == null || requiredCpu > Number(target.cpu_cores) * 1000;
      if (cpuTooHigh || availableMemory < requiredMemory || availableDisk < requiredDisk) {
        throw new ApiError(409, "recovery_capacity_changed", "The recovery node no longer has enough CPU cores, memory, or disk. Choose another node or free capacity.");
      }
      const [portConflict] = await tx`SELECT 1 FROM port_allocations target_port JOIN port_allocations source_port ON source_port.owner_type = 'service' AND source_port.owner_id = ${service.id} AND source_port.node_id = ${service.node_id} AND NOT source_port.pending_delete
        AND source_port.port = target_port.port AND source_port.protocol = target_port.protocol
        WHERE target_port.node_id = ${req.body.targetNodeId} AND NOT target_port.pending_delete LIMIT 1`;
      if (portConflict) throw new ApiError(409, "recovery_ports_unavailable", "One or more service ports were allocated on the recovery node while recovery was being prepared.");
      const [currentBackup] = await tx<{ size_bytes: string; sha256: string; storage_key: string }[]>`
        SELECT size_bytes::text, sha256, storage_key FROM service_volume_backups WHERE id = ${backup.id} AND service_id = ${service.id} AND status = 'succeeded' FOR UPDATE`;
      if (!currentBackup?.sha256 || !currentBackup.storage_key) throw new ApiError(409, "backup_changed", "The selected recovery point is no longer available.");
      const [active] = await tx`SELECT 1 FROM service_failovers WHERE service_id = ${service.id} AND status IN ('queued','deploying')
        UNION ALL SELECT 1 FROM service_volume_restores WHERE target_service_id = ${service.id} AND status = 'pending'
        UNION ALL SELECT 1 FROM deployments WHERE service_id = ${service.id} AND status IN ('queued','building','deploying') LIMIT 1`;
      if (active) throw new ApiError(409, "service_recovery_active", "Wait for the active deployment, restore, or recovery attempt to finish.");
      if (source.connection_state === "connected") {
        const [operation] = await tx`SELECT 1 FROM operations WHERE node_id = ${service.node_id} AND status IN ('queued','dispatched') AND params->>'serviceId' = ${service.id}::text LIMIT 1`;
        if (operation) throw new ApiError(409, "service_operation_active", "Wait for active service operations on the source node.");
      }
      await tx`INSERT INTO service_failovers (id, service_id, source_node_id, target_node_id, revision_id, status, stage, mode, backup_id)
        VALUES (${attemptId}, ${service.id}, ${service.node_id}, ${req.body.targetNodeId}, ${service.current_revision_id}, 'queued', 'Restoring persistent volume from recovery point', 'persistent_recovery', ${backup.id})`;
      await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
        VALUES (${newId()}, ${req.body.targetNodeId}, 'service_failover', ${attemptId}, ${service.cpu_millis}, ${service.memory_bytes}, ${Number(diskBytes[0]?.disk_bytes ?? service.persistent_data_limit_bytes)})`;
      for (const port of ports) {
        await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id, label, container_port, exposure)
          SELECT ${newId()}, ${req.body.targetNodeId}, port, protocol, 'service', ${service.id}, label, container_port, exposure
          FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${service.id} AND node_id = ${service.node_id} AND port = ${port.port} AND protocol = ${port.protocol} AND NOT pending_delete`;
      }
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at) VALUES (${operationId}, ${req.body.targetNodeId}, 'service.volume.restore',
        ${tx.json({ serviceId: service.id, backupId: backup.id, sha256: currentBackup.sha256, sizeBytes: Number(currentBackup.size_bytes),
          persistentDataLimitBytes: Number(locked.persistent_data_limit_bytes), persistentDataLimitInodes: locked.persistent_data_limit_inodes,
          $inject: { backupStorage: { serviceId: service.id, backupId: backup.id, action: "download", storageKey: currentBackup.storage_key } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_volume_restores (id, target_service_id, backup_id, operation_id) VALUES (${restoreId}, ${service.id}, ${backup.id}, ${operationId})`;
      await tx`UPDATE service_failovers SET restore_operation_id = ${operationId} WHERE id = ${attemptId}`;
    }).catch((error: unknown) => {
      const code = (error as { code?: string }).code;
      if (code === "23505") throw new ApiError(409, "recovery_allocation_conflict", "A target port or active recovery allocation changed while the recovery was being queued.");
      if (code === "23514") throw new ApiError(409, "service_recovery_active", "A deployment or service action started while recovery was being queued. Try again after it finishes.");
      throw error;
    });
    await bus().publish(req.body.targetNodeId, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.failover.restore-from-backup", targetType: "service", targetId: service.id, outcome: "success",
      metadata: { attemptId, restoreId, backupId: backup.id, targetNodeId: req.body.targetNodeId, sourceNodeState: sourceNode.connection_state, sourceFenced: req.body.sourceFenced } });
    return reply.code(202).send({ attemptId, restoreId });
  });

  // ── Listing ─────────────────────────────────────────────────────────────────

  app.get(
    "/organizations/:orgId/services",
    {
      schema: {
        tags: ["Services"], summary: "List services in an organisation",
        params: OrgParams,
        querystring: z.object({ projectId: Id.optional(), q: z.string().max(80).optional() }),
        response: { 200: z.object({ items: z.array(ServiceOut) }), 404: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subject = await orgSubject(sql, auth, req.params.orgId);
      const { projectId, q } = req.query;
      const rows = await selectServices(sql`s.organization_id = ${req.params.orgId}
        ${projectId ? sql`AND s.project_id = ${projectId}` : sql``}
        ${q ? sql`AND (s.name ILIKE ${"%" + q + "%"} OR s.slug ILIKE ${"%" + q + "%"})` : sql``}`);
      const visible: SvcRow[] = [];
      for (const row of rows) if (await serviceAccessAllowed(auth, req.params.orgId, row.id, "service.view", subject)) visible.push(row);
      return { items: visible.map(toService) };
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId",
    { schema: { tags: ["Services"], summary: "Get a service", params: SvcParams, response: { 200: ServiceOut, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const service = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, service.id, "service.view");
      return toService(service);
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/metrics",
    { schema: { tags: ["Services"], summary: "Read recent CPU, memory, health, and network samples for the active service revision", params: SvcParams,
      querystring: z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) }),
      response: { 200: z.object({ points: z.array(z.object({ at: z.string(), cpuPercent: z.number(), memoryUsedBytes: z.number(), healthCheckOk: z.boolean().nullable(), networkRxBytesPerSecond: z.number().nullable(), networkTxBytesPerSecond: z.number().nullable() })) }), 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const service = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, service.id, "service.metrics.view");
      const rows = await sql<{ sampled_at: Date; cpu_percent: number; memory_used_bytes: string; health_check_ok: boolean | null; network_rx_bytes_per_second: number | null; network_tx_bytes_per_second: number | null }[]>`
        SELECT m.sampled_at, m.cpu_percent, m.memory_used_bytes::text, m.health_check_ok, m.network_rx_bytes_per_second, m.network_tx_bytes_per_second
        FROM service_metrics m JOIN services s ON s.id = m.service_id JOIN service_revisions r ON r.id = s.current_revision_id
        WHERE m.service_id = ${service.id} AND m.revision = r.number AND m.sampled_at > now() - (${req.query.minutes} * interval '1 minute')
        ORDER BY m.sampled_at DESC LIMIT 2500`;
      return { points: rows.reverse().map((row) => ({ at: isoReq(row.sampled_at), cpuPercent: row.cpu_percent, memoryUsedBytes: Number(row.memory_used_bytes), healthCheckOk: row.health_check_ok, networkRxBytesPerSecond: row.network_rx_bytes_per_second, networkTxBytesPerSecond: row.network_tx_bytes_per_second })) };
    },
  );

  // ── Create ──────────────────────────────────────────────────────────────────

  app.post(
    "/organizations/:orgId/projects/:projectId/services",
    {
      schema: {
        tags: ["Services"],
        summary: "Create a web application, background worker or scheduled workload, place it on a node and start its first deployment",
        params: z.object({ orgId: Id, projectId: Id }),
        body: z.object({
          name: z.string().trim().min(2).max(60),
          slug: ServiceSlug.optional(),
          source: Source,
          kind: z.enum(["web_application", "background_worker", "scheduled_job"]).optional(),
          dockerfilePath: RelPath.default("Dockerfile"),
          buildContext: z.string().trim().max(200).default("."),
          builder: z.enum(["auto", "dockerfile", "node", "static", "python", "php", "go", "java", "ruby", "dotnet", "rust"]).default("auto"),
          buildCommand: z.string().trim().max(500).nullable().default(null),
          outputDir: z.string().trim().max(200).nullable().default(null),
          runtimeVersion: z.string().trim().regex(/^[\w.]{0,20}$/, "e.g. 22").nullable().default(null),
          port: z.number().int().min(1).max(65535).default(3000),
          portAuto: z.boolean().default(true),
          startCommand: z.string().trim().max(500).nullable().default(null),
          healthPath: z.string().regex(/^\/[^\s]{0,199}$/, "Start with /").default("/"),
          healthTimeoutSeconds: z.number().int().min(5).max(900).default(60),
          cpuMillis: z.number().int().min(50).max(64000).default(500),
          memoryBytes: z.number().int().min(32 * 1024 * 1024).default(512 * 1024 * 1024),
          diskBytes: z.number().int().min(256 * 1024 * 1024).max(2 * 1024 * 1024 * 1024 * 1024).default(2 * 1024 * 1024 * 1024),
          persistentMountPath: z.string().trim().max(240).nullable().optional(),
          persistentDataLimitBytes: z.number().int().min(67108864).max(1099511627776).nullable().optional(),
          persistentDataLimitInodes: z.number().int().min(1000).max(10000000).nullable().optional(),
          nodeId: Id.nullable().default(null),
          autoDeploy: z.boolean().default(true),
          domains: z.array(Hostname).max(10).default([]),
          // "tunnel": publish the domains through the configured Cloudflare Tunnel (route + proxied DNS) on create.
          domainExposure: z.enum(["direct", "tunnel"]).default("direct"),
          domainTunnelId: z.string().uuid().optional(),
          env: z.array(z.object({ key: EnvKey, value: z.string().max(32_768), isSecret: z.boolean().default(true), buildTime: z.boolean().default(false) })).max(200).default([]),
          deploy: z.boolean().default(true),
          database: z.object({
            engine: z.enum(["postgres", "mysql", "mariadb", "redis"]),
            version: z.string().trim().min(1).max(32).optional(),
            envKey: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/).default("DATABASE_URL"),
            importFrom: z.string().min(10).max(2048).optional().describe("External connection string to import data from after provisioning"),
          }).optional(),
        }),
        response: { 201: ServiceOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const b = req.body;
      const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
      if (!project) throw notFound("Project");
      await requireProjectAccess(auth, req.params.orgId, req.params.projectId, "service.settings.edit");
      const slug = b.slug ?? slugify(b.name).slice(0, 40).replace(/-$/, "");
      if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");
      for (const e of b.env) {
        if (RESERVED_ENV.has(e.key)) throw new ApiError(400, "reserved_env", `${e.key} is set by Arcten.`);
        if (e.isSecret && e.buildTime) throw new ApiError(400, "secret_build_arg", `${e.key}: build-time variables are visible in image history, so they can't be secrets.`);
      }
      if (b.source.type === "github") {
        const [inst] = await sql`SELECT 1 FROM github_installations i JOIN github_installation_orgs l ON l.installation_id = i.id AND l.organization_id = ${req.params.orgId}
                                 WHERE i.id = ${b.source.installationId} AND i.suspended_at IS NULL`;
        if (!inst) throw new ApiError(400, "github_not_connected", "That GitHub installation isn't connected to this organisation.");
      }
      if (b.source.type === "image" && b.builder !== "dockerfile") throw new ApiError(400, "image_builder_conflict", "Prebuilt images don't use a source builder. Select the Dockerfile option.");
      if (b.kind === "background_worker" && b.builder === "static") throw new ApiError(400, "worker_builder_conflict", "Background workers require a long-running application image; static-site builds are not supported.");
      if (b.kind === "scheduled_job" && b.builder === "static") throw new ApiError(400, "job_builder_conflict", "Scheduled jobs require a command-capable container image; static-site builds are not supported.");
      if (b.kind !== "web_application" && b.domains.length) throw new ApiError(400, "workload_domains_unsupported", "Only web applications can be assigned public domains.");
      const serviceKind = b.kind === "scheduled_job" ? "scheduled_job" : b.kind === "background_worker" ? "background_worker" : b.builder === "static" ? "static_site" : "web_application";
      validatePersistentMountPath(b.persistentMountPath);
      const persistentBytes = b.persistentMountPath ? b.persistentDataLimitBytes ?? 10 * 1024 * 1024 * 1024 : null;
      const persistentInodes = b.persistentMountPath ? b.persistentDataLimitInodes ?? 100_000 : null;
      if ((persistentBytes == null) !== (persistentInodes == null) || (!b.persistentMountPath && (b.persistentDataLimitBytes != null || b.persistentDataLimitInodes != null))) {
        throw new ApiError(400, "invalid_persistent_quota", "A persistent data path requires both byte and inode limits.");
      }
      if (b.persistentMountPath && !["web_application", "background_worker"].includes(serviceKind)) {
        throw new ApiError(409, "persistent_storage_unsupported", "Persistent service volumes are available for web applications and background workers, not static sites or scheduled workloads.");
      }

      // Placement: explicit node, or the scheduler picks (web role preferred).
      const nodes = (await sql`
        SELECT n.*, host(n.public_ip) AS public_ip,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
          (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
        FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
      const placement = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes + (persistentBytes ?? 0), ports: [], preferredRoles: serviceKind === "web_application" ? ["web", "general"] : ["general", "build", "web"], nodeIds: b.nodeId ? [b.nodeId] : undefined, requiresBuildx: b.source.type !== "image", ...(b.persistentMountPath ? { requiresPersistentVolumeQuota: true } : {}) }, nodes);
      if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });
      if (b.persistentMountPath) await ensurePersistentQuotaSupport(placement.chosen.nodeId);

      const id = newId();
      // Through a tunnel, Cloudflare is changed first; anything published is taken back out if creating fails.
      const viaTunnel = b.domainExposure === "tunnel" && b.domains.length > 0 && serviceKind !== "background_worker" && serviceKind !== "scheduled_job";
      const published: { hostname: string; zoneId: string; recordId: string; tunnelId: string }[] = [];
      if (viaTunnel) {
        try {
          for (const h of b.domains) published.push({ hostname: h, ...(await publishThroughTunnel(sql, mk, h, b.domainTunnelId)) });
        } catch (err) {
          for (const p of published) await unpublishFromTunnel(sql, mk, p.hostname, p.zoneId, p.recordId, p.tunnelId).catch(() => {});
          throw err;
        }
      }
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO services (id, project_id, organization_id, kind, name, slug, node_id, placement_node_id, source_type, repo_url, repo_full_name, image_ref,
                     github_installation_id, branch, dockerfile_path, build_context, builder, build_command, output_dir, runtime_version, auto_deploy, port, port_auto, start_command, cpu_millis, memory_bytes,
                     writable_layer_bytes, persistent_mount_path, persistent_data_limit_bytes, persistent_data_limit_inodes, health_path, health_timeout_s, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${serviceKind}, ${b.name}, ${slug}, ${placement.chosen!.nodeId}, ${b.nodeId},
                     ${b.source.type}, ${b.source.type === "git" ? b.source.repoUrl : b.source.type === "github" ? `https://github.com/${b.source.repoFullName}.git` : null},
                     ${b.source.type === "github" ? b.source.repoFullName : null}, ${b.source.type === "image" ? b.source.imageRef : null}, ${b.source.type === "github" ? b.source.installationId : null},
                     ${b.source.type === "image" ? null : b.source.branch}, ${b.dockerfilePath}, ${b.buildContext || "."}, ${b.builder}, ${b.buildCommand}, ${b.outputDir}, ${b.runtimeVersion}, ${b.autoDeploy}, ${b.port}, ${b.portAuto}, ${b.startCommand}, ${b.cpuMillis},
                     ${b.memoryBytes}, ${b.diskBytes}, ${b.persistentMountPath ?? null}, ${persistentBytes}, ${persistentInodes}, ${b.healthPath}, ${b.healthTimeoutSeconds}, ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${newId()}, ${placement.chosen!.nodeId}, 'service', ${id}, ${b.cpuMillis}, ${b.memoryBytes}, ${b.diskBytes + (persistentBytes ?? 0)})`;
          for (const e of b.env) {
            const sealed = sealValue(mk, e.value, `env:${id}:${e.key}`);
            await tx`INSERT INTO service_env_vars (service_id, key, value_cipher, key_version, is_secret, build_time, updated_by)
                     VALUES (${id}, ${e.key}, ${sealed.cipher}, ${sealed.version}, ${e.isSecret}, ${e.buildTime}, ${auth.userId})`;
          }
          for (const h of b.domains) {
            const t = published.find((p) => p.hostname === h);
            if (t) {
              await tx`INSERT INTO domains (id, service_id, hostname, https, exposure, tunnel_zone_id, tunnel_dns_record_id, tunnel_id, dns_status, dns_detail)
                       VALUES (${newId()}, ${id}, ${h}, false, 'tunnel', ${t.zoneId}, ${t.recordId}, ${t.tunnelId}, 'verified', 'Published through Cloudflare Tunnel.')`;
            } else {
              await tx`INSERT INTO domains (id, service_id, hostname) VALUES (${newId()}, ${id}, ${h})`;
            }
          }
        });
      } catch (err) {
        for (const p of published) await unpublishFromTunnel(sql, mk, p.hostname, p.zoneId, p.recordId, p.tunnelId).catch(() => {});
        const code = (err as { code?: string; constraint_name?: string }).code;
        if (code === "23505") {
          const c = (err as { constraint_name?: string }).constraint_name;
          throw new ApiError(409, c === "domains_hostname" ? "domain_taken" : "slug_taken", c === "domains_hostname" ? "One of those domains is already used by another service." : `A service called "${slug}" already exists in this project.`);
        }
        throw err;
      }
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "service.create", targetType: "service", targetId: id, outcome: "success",
        metadata: { name: b.name, kind: b.kind ?? (b.builder === "static" ? "static_site" : "web_application"), node: placement.chosen.nodeName, source: b.source.type, repo: b.source.type === "github" ? b.source.repoFullName : b.source.type === "git" ? b.source.repoUrl : b.source.imageRef, envKeys: b.env.map((e) => e.key) },
      });
      if (b.database) {
        const nodeId = placement.chosen!.nodeId;
        const dbId = newId();
        const dbEngines: Record<string, { repo: string; versions: string[]; port: number }> = {
          postgres: { repo: "postgres", versions: ["17", "16", "15"], port: 5432 },
          mysql: { repo: "mysql", versions: ["8.4", "8.0"], port: 3306 },
          mariadb: { repo: "mariadb", versions: ["11", "10.11"], port: 3306 },
          redis: { repo: "redis", versions: ["7", "7.2"], port: 6379 },
        };
        const dbInfo = dbEngines[b.database.engine]!;
        const dbVersion = b.database.version ?? dbInfo.versions[0]!;
        const dbImage = `${dbInfo.repo}:${dbVersion}`;
        const dbPassword = randomBytes(18).toString("base64url");
        const dbSuffix = dbId.replace(/-/g, "").slice(0, 8);
        const dbName = `app_${dbSuffix}`;
        const dbUsername = `app_${dbSuffix}`;
        const dbSealed = sealValue(mk, dbPassword, `db-password:${dbId}`);
        const dbSlug = slugify(`${b.name}-db`).slice(0, 40).replace(/-$/, "");

        const pools = await sql<{ id: string; node_id: string; version: string; image: string; port: number; cpu_millis: number; memory_bytes: string; admin_username: string; bind_ip: string | null }[]>`
          SELECT s.id, s.node_id, s.version, s.image, s.port, s.cpu_millis, s.memory_bytes, s.admin_username, host(s.bind_ip) AS bind_ip
          FROM database_servers s JOIN nodes n ON n.id = s.node_id
          WHERE s.engine = ${b.database.engine} AND s.mode = 'shared' AND s.replication_role = 'primary' AND s.deleted_at IS NULL AND s.version = ${dbVersion}
            AND n.removed_at IS NULL AND n.connection_state = 'connected'
            AND coalesce((n.facts->>'databaseVolumeQuotaSupported')::boolean, false)
            AND s.node_id = ${nodeId}
          ORDER BY s.created_at LIMIT 1`;

        if (pools.length) {
          const pool = pools[0]!;
          await sql.begin(async (tx) => {
            await tx`INSERT INTO managed_databases (id, organization_id, project_id, name, slug, engine, version, image, db_name, username, password_cipher, password_key_version, cpu_millis, memory_bytes, disk_bytes, node_id, server_id, desired_state, observed_state)
              VALUES (${dbId}, ${req.params.orgId}, ${req.params.projectId}, ${`${b.name} Database`}, ${dbSlug}, ${b.database!.engine}, ${dbVersion}, ${dbImage}, ${dbName}, ${dbUsername}, ${dbSealed.cipher}, ${dbSealed.version}, 500, ${512 * 1024 * 1024}, ${5 * 1024 * 1024 * 1024}, ${nodeId}, ${pool.id}, 'running', 'provisioning')`;
            await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes) VALUES (${newId()}, ${nodeId}, 'database', ${dbId}, 0, 0, ${5 * 1024 * 1024 * 1024})`;
            const opId = newId();
            await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
              VALUES (${opId}, ${nodeId}, 'db.shared.provision', ${tx.json({ serverId: pool.id, databaseId: dbId, engine: b.database!.engine, dbName, username: dbUsername, $inject: { dbSecret: { databaseId: dbId } } } as never)}, ${auth.userId}, now() + interval '900 seconds')`;
            await tx`INSERT INTO service_database_bindings (id, service_id, env_key, database_id, enabled, needs_redeploy, redeploy_failed, created_by) VALUES (${newId()}, ${id}, ${b.database!.envKey}, ${dbId}, true, true, false, ${auth.userId})`;

            if (b.database!.importFrom) {
              const parsed = parseImportUri(b.database!.importFrom, b.database!.engine);
              const importId = newId();
              const importOpId = newId();
              const importSealed = sealValue(mk, parsed.password, `db-import-source:${importId}`);
              await tx`INSERT INTO database_imports (id, database_id, operation_id, engine, source_host, source_password_cipher, source_password_key_version, requested_by, status)
                VALUES (${importId}, ${dbId}, ${importOpId}, ${b.database!.engine}, ${parsed.host}, ${importSealed.cipher}, ${importSealed.version}, ${auth.userId}, 'running')`;
              await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                VALUES (${importOpId}, ${nodeId}, 'db.import', ${tx.json({
                  databaseId: dbId,
                  serverId: pool.id,
                  engine: b.database!.engine,
                  targetDbName: dbName,
                  targetUsername: dbUsername,
                  sourceHost: parsed.host, sourcePort: parsed.port, sourceDbName: parsed.dbName, sourceUsername: parsed.username, sourceSsl: parsed.ssl,
                  $inject: { dbSecret: { databaseId: dbId }, dbImportSource: { importId } },
                } as never)}, ${auth.userId}, now() + interval '8 hours')`;
            }
          });
          await app.agent.bus.publish(nodeId, { type: "dispatch" });
        }
      }
      if (b.deploy) await createDeployment(id, "manual", auth.userId);
      return reply.code(201).send(toService(await load(req.params.orgId, id)));
    },
  );

  // ── Update / delete ─────────────────────────────────────────────────────────

  app.patch(
    "/organizations/:orgId/services/:serviceId",
    {
      schema: {
        tags: ["Services"], summary: "Update build and runtime settings. Runtime changes apply on the next deployment.",
        params: SvcParams,
        body: z.object({
          resourceVersion: z.number().int().positive(),
          projectId: Id.optional(),
          name: z.string().trim().min(2).max(60).optional(),
          branch: z.string().min(1).max(200).optional(),
          dockerfilePath: RelPath.optional(),
          buildContext: z.string().trim().max(200).optional(),
          autoDeploy: z.boolean().optional(),
          autoUpdateIntervalMinutes: z.number().int().min(5).max(10080).nullable().optional(),
          port: z.number().int().min(1).max(65535).optional(),
          portAuto: z.boolean().optional(),
          startCommand: z.string().trim().max(500).nullable().optional(),
          healthPath: z.string().regex(/^\/[^\s]{0,199}$/).optional(),
          healthTimeoutSeconds: z.number().int().min(5).max(900).optional(),
          deployStrategy: z.enum(["blue_green", "recreate"]).optional(),
          stabilisationSeconds: z.number().int().min(0).max(1800).optional(),
          imageScanPolicy: z.enum(["block", "warn"]).optional(),
          cpuMillis: z.number().int().min(50).max(64000).optional(),
          memoryBytes: z.number().int().min(32 * 1024 * 1024).optional(),
          diskBytes: z.number().int().min(256 * 1024 * 1024).max(2 * 1024 * 1024 * 1024 * 1024).optional(),
          persistentMountPath: z.string().trim().max(240).nullable().optional(),
          persistentDataLimitBytes: z.number().int().min(67108864).max(1099511627776).nullable().optional(),
          persistentDataLimitInodes: z.number().int().min(1000).max(10000000).nullable().optional(),
        }),
        response: { 200: ServiceOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
      await assertServiceNotRecovering(s.id);
      const b = req.body;
      if (b.projectId && b.projectId !== s.project_id) {
        const [targetProject] = await sql<{ id: string }[]>`SELECT id FROM projects WHERE id = ${b.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
        if (!targetProject) throw new ApiError(404, "not_found", "Target project not found.");
        await requireProjectAccess(auth, req.params.orgId, b.projectId, "service.settings.edit");
        const [clash] = await sql`SELECT 1 FROM services WHERE project_id = ${b.projectId} AND slug = ${s.slug} AND deleted_at IS NULL AND id <> ${s.id}`;
        if (clash) throw new ApiError(409, "slug_taken", "The target project already has a service with that slug.");
      }
      const persistentMountPath = b.persistentMountPath !== undefined ? b.persistentMountPath : s.persistent_mount_path;
      if (s.persistent_mount_path && !persistentMountPath) throw new ApiError(409, "persistent_data_attached", "A configured persistent volume cannot yet be detached through service settings. Off-node backups preserve recovery options but do not remove the source volume.");
      if (persistentMountPath && s.failover_enabled) throw new ApiError(409, "persistent_volume_failover_conflict", "Disable cold failover before adding persistent data; automatic failover does not yet restore service volumes.");
      validatePersistentMountPath(persistentMountPath);
      if (persistentMountPath && !["web_application", "background_worker"].includes(s.kind)) throw new ApiError(409, "persistent_storage_unsupported", "Persistent service volumes are available for web applications and background workers, not static sites or scheduled workloads.");
      const persistentBytes = persistentMountPath
        ? b.persistentDataLimitBytes ?? (s.persistent_data_limit_bytes == null ? 10 * 1024 * 1024 * 1024 : Number(s.persistent_data_limit_bytes))
        : null;
      const persistentInodes = persistentMountPath
        ? b.persistentDataLimitInodes ?? s.persistent_data_limit_inodes ?? 100_000
        : null;
      if ((persistentBytes == null) !== (persistentInodes == null) || (!persistentMountPath && (b.persistentDataLimitBytes != null || b.persistentDataLimitInodes != null))) {
        throw new ApiError(400, "invalid_persistent_quota", "A persistent data path requires both byte and inode limits.");
      }
      if (persistentBytes != null && s.persistent_data_limit_bytes != null && persistentBytes < Number(s.persistent_data_limit_bytes)) {
        throw new ApiError(409, "persistent_quota_shrink_unsupported", "Persistent data limits can only grow automatically; reducing them could interrupt customer writes.");
      }
      if (persistentInodes != null && s.persistent_data_limit_inodes != null && persistentInodes < s.persistent_data_limit_inodes) {
        throw new ApiError(409, "persistent_quota_shrink_unsupported", "Persistent data limits can only grow automatically; reducing them could interrupt customer writes.");
      }
      // Resource changes must still fit on the service's node.
      const writableLayerBytes = b.diskBytes ?? Number(s.writable_layer_bytes);
      const reservedDiskBytes = writableLayerBytes + (persistentBytes ?? 0);
      if ((b.cpuMillis ?? s.cpu_millis) !== s.cpu_millis || (b.memoryBytes ?? Number(s.memory_bytes)) !== Number(s.memory_bytes)
        || writableLayerBytes !== Number(s.writable_layer_bytes) || reservedDiskBytes !== Number(s.writable_layer_bytes) + Number(s.persistent_data_limit_bytes ?? 0)
        || persistentMountPath !== s.persistent_mount_path) {
        const [n] = await sql`
          SELECT n.*, host(n.public_ip) AS public_ip,
            coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_cpu,
            coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_mem,
            coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_disk, null AS ports
          FROM nodes n WHERE n.id = ${s.node_id}`;
        const r = place({ cpuMillis: b.cpuMillis ?? s.cpu_millis, memoryBytes: b.memoryBytes ?? Number(s.memory_bytes), diskBytes: reservedDiskBytes, ports: [], ...(persistentMountPath ? { requiresPersistentVolumeQuota: true } : {}) }, [toCapacity({ ...(n as Record<string, unknown>), connection_state: "connected", maintenance: false, draining: false } as never)]);
        if (!r.chosen) throw new ApiError(409, "no_capacity", `The node can't fit that: ${r.candidates[0]?.reasons.join("; ")}`);
        if (persistentMountPath) await ensurePersistentQuotaSupport(s.node_id!);
      }
      const upd = await sql`
        UPDATE services SET
          project_id = coalesce(${b.projectId ?? null}, project_id),
          name = coalesce(${b.name ?? null}, name), branch = coalesce(${b.branch ?? null}, branch),
          dockerfile_path = coalesce(${b.dockerfilePath ?? null}, dockerfile_path), build_context = coalesce(${b.buildContext ?? null}, build_context),
          auto_deploy = coalesce(${b.autoDeploy ?? null}, auto_deploy),
          auto_update_interval_minutes = ${b.autoUpdateIntervalMinutes !== undefined ? sql`${b.autoUpdateIntervalMinutes}` : sql`auto_update_interval_minutes`},
          auto_update_checked_at = ${b.autoUpdateIntervalMinutes !== undefined ? sql`NULL` : sql`auto_update_checked_at`}, port = coalesce(${b.port ?? null}, port), port_auto = coalesce(${b.portAuto ?? null}, port_auto),
          start_command = ${b.startCommand !== undefined ? sql`${b.startCommand}` : sql`start_command`},
          health_path = coalesce(${b.healthPath ?? null}, health_path), health_timeout_s = coalesce(${b.healthTimeoutSeconds ?? null}, health_timeout_s),
          deploy_strategy = coalesce(${b.deployStrategy ?? null}, deploy_strategy), stabilisation_s = coalesce(${b.stabilisationSeconds ?? null}, stabilisation_s),
          image_scan_policy = coalesce(${b.imageScanPolicy ?? null}, image_scan_policy),
          cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis), memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes),
          writable_layer_bytes = ${writableLayerBytes}, persistent_mount_path = ${persistentMountPath},
          persistent_data_limit_bytes = ${persistentBytes}, persistent_data_limit_inodes = ${persistentInodes},
          resource_version = resource_version + 1, updated_at = now()
        WHERE id = ${s.id} AND resource_version = ${b.resourceVersion} RETURNING id`;
      if (!upd.length) throw new ApiError(409, "conflict", "This service was changed by someone else. Reload and try again.");
      if (b.cpuMillis || b.memoryBytes || b.diskBytes || b.persistentMountPath !== undefined || b.persistentDataLimitBytes !== undefined || b.persistentDataLimitInodes !== undefined) {
        await sql`UPDATE resource_reservations SET cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis), memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes), disk_bytes = ${reservedDiskBytes}
                  WHERE owner_type = 'service' AND owner_id = ${s.id}`;
      }
      const { resourceVersion: _rv, ...changes } = b;
      await audit(sql, req, { organizationId: req.params.orgId, action: "service.update", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, ...changes } });
      return toService(await load(req.params.orgId, s.id));
    },
  );

  app.delete(
    "/organizations/:orgId/services/:serviceId",
    {
      schema: {
        tags: ["Services"], summary: "Delete a service: stops and removes its containers and routes, releases its capacity",
        params: SvcParams, body: z.object({ confirmSlug: z.string() }), querystring: z.object({ confirmed: z.enum(["true", "false"]).optional() }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.delete");
      await requireStepUp(sql, app.deps.redis, req);
      if (s.persistent_mount_path) throw new ApiError(409, "persistent_data_attached", "This service still has attached persistent data. Service deletion and explicit volume erasure are not yet supported, so no files were removed.");
      if (req.body.confirmSlug !== s.slug) throw new ApiError(400, "confirmation_mismatch", `Type "${s.slug}" to confirm.`);
      requireProductionConfirmation((s as { project_environment?: string }).project_environment, req.query.confirmed === "true", `Delete ${s.name}? It runs in a production environment and its containers and routes will be removed.`);
      // Take tunnel-published names out of Cloudflare before the domain rows go.
      for (const d of await sql<{ hostname: string; tunnel_zone_id: string | null; tunnel_dns_record_id: string | null; tunnel_id: string | null }[]>`
        SELECT hostname, tunnel_zone_id, tunnel_dns_record_id, tunnel_id FROM domains WHERE service_id = ${s.id} AND exposure = 'tunnel'`) {
        await unpublishFromTunnel(sql, mk, d.hostname, d.tunnel_zone_id, d.tunnel_dns_record_id, d.tunnel_id);
      }
      await sql.begin(async (tx) => {
        const [locked] = await tx`SELECT id FROM services WHERE id = ${s.id} AND deleted_at IS NULL FOR UPDATE`;
        if (!locked) throw notFound("Service");
        const [recovering] = await tx`SELECT 1 FROM service_failovers WHERE service_id = ${s.id} AND status IN ('queued', 'deploying') LIMIT 1`;
        if (recovering) throw new ApiError(409, "service_failover_active", "Wait for the cold failover to finish before deleting this service.");
        await tx`UPDATE deployments SET status = 'cancelled', finished_at = now(), stage = 'Service deleted' WHERE service_id = ${s.id} AND status IN ('queued','building','deploying')`;
        await tx`UPDATE service_schedules SET enabled = false, updated_at = now() WHERE service_id = ${s.id}`;
        await tx`DELETE FROM resource_reservations WHERE owner_type = 'service' AND owner_id = ${s.id}`;
        await tx`DELETE FROM domains WHERE service_id = ${s.id}`;
        await tx`DELETE FROM service_registry_credentials WHERE service_id = ${s.id}`;
        await tx`UPDATE port_allocations SET pending_delete = true WHERE owner_type = 'service' AND owner_id = ${s.id}`;
        if (!s.node_id) await tx`DELETE FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${s.id}`;
        await tx`UPDATE services SET deleted_at = now(), desired_state = 'stopped', slug = left(slug, 30) || '-del-' || substr(md5(random()::text), 1, 6) WHERE id = ${s.id}`;
      });
      if (s.node_id) await queueOp(s.node_id, "service.remove", { serviceId: s.id }, auth.userId, 300);
      await audit(sql, req, { organizationId: req.params.orgId, action: "service.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name } });
      return noContent(reply);
    },
  );

  const ServiceVolumeBackupOut = z.object({ id: Id, source: z.enum(["manual", "scheduled"]), status: z.enum(["running", "succeeded", "failed", "deleting", "deleted"]), sizeBytes: z.number().nullable(), sha256: z.string().nullable(), protectedAt: z.string().nullable(), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() });
  app.get("/organizations/:orgId/services/:serviceId/volume/backups", {
    schema: { tags: ["Services"], summary: "List off-node backups of persistent service data", params: SvcParams,
      response: { 200: z.object({ items: z.array(ServiceVolumeBackupOut), restores: z.array(z.object({ id: Id, targetServiceId: Id, targetServiceName: z.string(), status: z.enum(["pending", "succeeded", "failed"]), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() })), backupSchedule: z.object({ enabled: z.boolean(), intervalHours: z.number().int(), retentionCount: z.number().int(), nextRunAt: z.string().nullable(), lastError: z.string().nullable() }).nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.view");
    if (!service.persistent_mount_path) throw new ApiError(409, "service_has_no_data", "This service has no persistent data volume.");
    const rows = await sql<{ id: string; source: "manual" | "scheduled"; status: "running" | "succeeded" | "failed" | "deleting" | "deleted"; size_bytes: string | null; sha256: string | null; protected_at: Date | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT id, source, status, size_bytes, sha256, protected_at, error, created_at, finished_at FROM service_volume_backups
      WHERE service_id = ${service.id} ORDER BY created_at DESC LIMIT 100`;
    const [backupSchedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null; last_error: string | null }[]>`
      SELECT enabled, interval_hours, retention_count, next_run_at, last_error FROM service_volume_backup_schedules WHERE service_id = ${service.id}`;
    const restores = await sql<{ id: string; target_service_id: string; target_service_name: string; status: "pending" | "succeeded" | "failed"; error: string | null; created_at: Date; finished_at: Date | null }[]>`
      SELECT r.id, r.target_service_id, s.name AS target_service_name, r.status, r.error, r.created_at, r.finished_at
      FROM service_volume_restores r JOIN service_volume_backups b ON b.id = r.backup_id JOIN services s ON s.id = r.target_service_id
      WHERE b.service_id = ${service.id} ORDER BY r.created_at DESC LIMIT 20`;
    const visibleRestores = (await Promise.all(restores.map(async (row) => await serviceAccessAllowed(auth, req.params.orgId, row.target_service_id, "service.view") ? row : null)))
      .filter((row): row is (typeof restores)[number] => row !== null);
    return {
      items: rows.map((row) => ({ id: row.id, source: row.source, status: row.status, sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes), sha256: row.sha256, protectedAt: iso(row.protected_at), error: row.error, createdAt: isoReq(row.created_at), finishedAt: iso(row.finished_at) })),
      restores: visibleRestores.map((row) => ({ id: row.id, targetServiceId: row.target_service_id, targetServiceName: row.target_service_name, status: row.status, error: row.error, createdAt: isoReq(row.created_at), finishedAt: iso(row.finished_at) })),
      backupSchedule: backupSchedule ? { enabled: backupSchedule.enabled, intervalHours: backupSchedule.interval_hours, retentionCount: backupSchedule.retention_count, nextRunAt: iso(backupSchedule.next_run_at), lastError: backupSchedule.last_error } : null,
    };
  });

  app.put("/organizations/:orgId/services/:serviceId/volume/backup-schedule", {
    schema: { tags: ["Services"], summary: "Configure automatic off-node backups of persistent service data", params: SvcParams,
      body: z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int().min(1).max(100) }),
      response: { 200: z.object({ enabled: z.boolean(), intervalHours: z.number().int(), retentionCount: z.number().int(), nextRunAt: z.string().nullable(), lastError: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    const backupConfig = req.body.enabled ? await getBackupStorage(sql, mk) : null;
    if (req.body.enabled && !backupConfig) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const updated = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-volume-backups'))`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${service.id}`}))`;
      const [locked] = await tx<{ persistent_mount_path: string | null; kind: string; deleted_at: Date | null }[]>`
        SELECT persistent_mount_path, kind, deleted_at FROM services WHERE id = ${service.id} FOR UPDATE`;
      if (!locked || locked.deleted_at) throw notFound("Service");
      if (req.body.enabled && (!locked.persistent_mount_path || !["web_application", "background_worker"].includes(locked.kind))) {
        throw new ApiError(409, "service_has_no_volume", "Automatic volume backups require a web application or background worker with persistent data attached.");
      }
      const nextRunAt = req.body.enabled ? new Date(Date.now() + req.body.intervalHours * 60 * 60 * 1000) : null;
      const [row] = await tx<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null; last_error: string | null }[]>`
        INSERT INTO service_volume_backup_schedules (service_id, enabled, interval_hours, retention_count, storage_prefix, next_run_at, last_error, updated_by)
        VALUES (${service.id}, ${req.body.enabled}, ${req.body.intervalHours}, ${req.body.retentionCount}, ${backupConfig?.prefix ?? ""}, ${nextRunAt}, NULL, ${auth.userId})
        ON CONFLICT (service_id) DO UPDATE SET enabled = EXCLUDED.enabled, interval_hours = EXCLUDED.interval_hours,
          retention_count = EXCLUDED.retention_count, storage_prefix = CASE WHEN EXCLUDED.enabled THEN EXCLUDED.storage_prefix ELSE service_volume_backup_schedules.storage_prefix END,
          next_run_at = EXCLUDED.next_run_at, last_error = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING enabled, interval_hours, retention_count, next_run_at, last_error`;
      return row!;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.volume.backup_schedule.update", targetType: "service", targetId: service.id, outcome: "success", metadata: { enabled: updated.enabled, intervalHours: updated.interval_hours, retentionCount: updated.retention_count } });
    return { enabled: updated.enabled, intervalHours: updated.interval_hours, retentionCount: updated.retention_count, nextRunAt: iso(updated.next_run_at), lastError: updated.last_error };
  });

  app.post("/organizations/:orgId/services/:serviceId/volume/backups", {
    schema: { tags: ["Services"], summary: "Create a checksum-verified off-node backup of a stopped service volume", params: SvcParams,
      response: { 202: z.object({ backup: ServiceVolumeBackupOut }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    if (!service.persistent_mount_path) throw new ApiError(409, "service_has_no_data", "This service has no persistent data volume.");
    if (service.desired_state !== "stopped" || service.observed_state !== "stopped") throw new ApiError(409, "service_must_be_stopped", "Stop the service and wait for its node to report it stopped before backing up persistent data.");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The service node must be connected to back up its persistent data.");
    const backupConfig = await getBackupStorage(sql, mk);
    if (!backupConfig) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const backupId = newId();
    const operationId = newId();
    const storageKey = `${backupConfig.prefix ? `${backupConfig.prefix}/` : ""}service-volumes/${service.id}/${backupId}.tar.gz`;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${service.id}`}))`;
      const [locked] = await tx<{ desired_state: string; observed_state: string; persistent_mount_path: string | null }[]>`
        SELECT desired_state, observed_state, persistent_mount_path FROM services WHERE id = ${service.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!locked?.persistent_mount_path) throw new ApiError(409, "service_has_no_data", "This service no longer has a persistent volume.");
      if (locked.desired_state !== "stopped" || locked.observed_state !== "stopped") throw new ApiError(409, "service_must_be_stopped", "Stop the service before backing up persistent data.");
      const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${service.id} AND status IN ('queued','building','deploying') LIMIT 1`;
      const [busy] = await tx`SELECT 1 FROM service_volume_backups WHERE service_id = ${service.id} AND status IN ('running','deleting')
        UNION ALL SELECT 1 FROM service_volume_restores WHERE target_service_id = ${service.id} AND status = 'pending' LIMIT 1`;
      if (active || busy) throw new ApiError(409, "service_volume_busy", "Wait for deployments, backups, and restores to finish before creating a backup.");
      const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_volume_backups WHERE service_id = ${service.id} AND source = 'manual' AND status <> 'deleted'`;
      if ((count?.count ?? 0) >= 20) throw new ApiError(409, "service_volume_backup_limit", "Delete an older manual backup before creating another; up to 20 manual backup records are retained.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${service.node_id!}, 'service.volume.backup', ${tx.json({ serviceId: service.id, backupId,
          $inject: { backupStorage: { serviceId: service.id, backupId, action: "upload", storageKey } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_volume_backups (id, service_id, operation_id, status, storage_key, requested_by)
        VALUES (${backupId}, ${service.id}, ${operationId}, 'running', ${storageKey}, ${auth.userId})`;
    });
    await bus().publish(service.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.volume.backup", targetType: "service", targetId: service.id, outcome: "success", metadata: { backupId } });
    return reply.code(202).send({ backup: { id: backupId, source: "manual", status: "running", sizeBytes: null, sha256: null, protectedAt: null, error: null, createdAt: new Date().toISOString(), finishedAt: null } });
  });

  app.post("/organizations/:orgId/services/:serviceId/volume/restore", {
    schema: { tags: ["Services"], summary: "Recover off-node service data onto another node into a stopped service with an empty volume", params: SvcParams,
      body: z.object({ backupId: Id, confirm: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const target = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, target.id, "backups.restore");
    if (!target.persistent_mount_path || target.persistent_data_limit_bytes == null || target.persistent_data_limit_inodes == null) throw new ApiError(409, "target_has_no_data", "Configure a persistent volume on the target service before restoring data.");
    if (target.desired_state !== "stopped" || target.observed_state !== "stopped") throw new ApiError(409, "target_must_be_stopped", "Stop the target service before restoring persistent data.");
    if (!target.node_id || !target.node_connected) throw new ApiError(409, "target_node_offline", "The target service node must be connected.");
    const [source] = await sql<{ id: string; service_id: string; source_node_id: string | null; size_bytes: string | null; sha256: string | null; storage_key: string | null }[]>`
      SELECT b.id, b.service_id, s.node_id AS source_node_id, b.size_bytes::text, b.sha256, b.storage_key FROM service_volume_backups b JOIN services s ON s.id = b.service_id
      WHERE b.id = ${req.body.backupId} AND s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL AND b.status = 'succeeded'`;
    if (!source?.sha256 || !source.storage_key) throw notFound("Completed off-node service-volume backup");
    await requireServiceAccess(auth, req.params.orgId, source.service_id, "backups.restore");
    if (source.service_id === target.id) throw new ApiError(409, "recovery_target_same_service", "Restore into a separate stopped service so the source volume remains intact.");
    if (source.source_node_id === target.node_id) throw new ApiError(409, "recovery_target_same_node", "Choose a target service on a different node for cross-node recovery.");
    const restoreId = newId();
    const operationId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${target.id}`}))`;
      const [locked] = await tx<{ desired_state: string; observed_state: string; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null; node_id: string | null }[]>`
        SELECT desired_state, observed_state, persistent_mount_path, persistent_data_limit_bytes::text, persistent_data_limit_inodes, node_id FROM services WHERE id = ${target.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!locked?.persistent_mount_path || locked.persistent_data_limit_bytes == null || locked.persistent_data_limit_inodes == null) throw new ApiError(409, "target_has_no_data", "The target service no longer has a configured persistent volume.");
      if (locked.desired_state !== "stopped" || locked.observed_state !== "stopped" || locked.node_id !== target.node_id) throw new ApiError(409, "target_must_be_stopped", "Keep the target stopped on the same connected node for the restore.");
      const [busy] = await tx`SELECT 1 FROM service_volume_backups WHERE service_id = ${target.id} AND status IN ('running','deleting')
        UNION ALL SELECT 1 FROM service_volume_restores WHERE target_service_id = ${target.id} AND status = 'pending' LIMIT 1`;
      if (busy) throw new ApiError(409, "service_volume_busy", "Wait for the target's active backup or restore to finish.");
      const [liveBackup] = await tx<{ size_bytes: string; sha256: string; storage_key: string }[]>`SELECT size_bytes::text, sha256, storage_key FROM service_volume_backups WHERE id = ${source.id} AND status = 'succeeded' FOR UPDATE`;
      if (!liveBackup?.size_bytes || !liveBackup.sha256 || !liveBackup.storage_key) throw new ApiError(409, "backup_changed", "The source backup changed while restore was being prepared.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${target.node_id!}, 'service.volume.restore', ${tx.json({ serviceId: target.id, backupId: source.id, sha256: liveBackup.sha256, sizeBytes: Number(liveBackup.size_bytes),
          persistentDataLimitBytes: Number(locked.persistent_data_limit_bytes), persistentDataLimitInodes: locked.persistent_data_limit_inodes,
          $inject: { backupStorage: { serviceId: source.service_id, backupId: source.id, action: "download", storageKey: liveBackup.storage_key } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_volume_restores (id, target_service_id, backup_id, operation_id) VALUES (${restoreId}, ${target.id}, ${source.id}, ${operationId})`;
    });
    await bus().publish(target.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.volume.restore", targetType: "service", targetId: target.id, outcome: "success", metadata: { restoreId, sourceServiceId: source.service_id, backupId: source.id, targetNodeId: target.node_id } });
    return reply.code(202).send({ restoreId });
  });

  app.delete("/organizations/:orgId/services/:serviceId/volume/backups/:backupId", {
    schema: { tags: ["Services"], summary: "Delete an off-node persistent service-volume backup", params: SvcParams.extend({ backupId: Id }),
      response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The service node must be connected to delete its remote backup object.");
    const operationId = newId();
    const [backup] = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-volume-backups:${service.id}`}))`;
      const [row] = await tx<{ id: string; status: string; storage_key: string | null; protected_at: Date | null }[]>`SELECT id, status, storage_key, protected_at FROM service_volume_backups WHERE id = ${req.params.backupId} AND service_id = ${service.id} FOR UPDATE`;
      if (!row || row.status === "deleted") throw notFound("Backup");
      if (row.status !== "succeeded" || !row.storage_key) throw new ApiError(409, "backup_not_deletable", "Only completed backups with a known remote object can be deleted.");
      if (row.protected_at) throw new ApiError(409, "backup_protected", "Release this recovery point's retention protection before deleting it.");
      const [restore] = await tx`SELECT 1 FROM service_volume_restores WHERE backup_id = ${row.id} AND status = 'pending' LIMIT 1`;
      if (restore) throw new ApiError(409, "restore_in_progress", "This backup is currently being restored.");
      await tx`UPDATE service_volume_backups SET status = 'deleting', cleanup_operation_id = ${operationId} WHERE id = ${row.id}`;
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${service.node_id!}, 'service.volume.backup.delete', ${tx.json({ serviceId: service.id, backupId: row.id,
          $inject: { backupStorage: { serviceId: service.id, backupId: row.id, action: "delete", storageKey: row.storage_key } } } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      return [row];
    });
    await bus().publish(service.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.volume.backup.delete", targetType: "service", targetId: service.id, outcome: "success", metadata: { backupId: backup!.id } });
    return noContent(reply);
  });

  app.put("/organizations/:orgId/services/:serviceId/volume/backups/:backupId/protection", {
    schema: { tags: ["Services"], summary: "Protect or release a service-volume recovery point from automatic retention", params: SvcParams.extend({ backupId: Id }),
      body: z.object({ protected: z.boolean() }), response: { 200: z.object({ protectedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    const [backup] = await sql<{ id: string; status: string; protected_at: Date | null }[]>`
      UPDATE service_volume_backups SET protected_at = CASE WHEN ${req.body.protected} THEN now() ELSE NULL END,
        protected_by = ${req.body.protected ? auth.userId : null}
      WHERE id = ${req.params.backupId} AND service_id = ${service.id} AND status = 'succeeded'
      RETURNING id, status, protected_at`;
    if (!backup) {
      const [exists] = await sql`SELECT 1 FROM service_volume_backups WHERE id = ${req.params.backupId} AND service_id = ${service.id}`;
      if (!exists) throw notFound("Backup");
      throw new ApiError(409, "backup_not_ready", "Only a completed service-volume recovery point can be protected.");
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: req.body.protected ? "service.volume.backup.protect" : "service.volume.backup.release", targetType: "service", targetId: service.id, outcome: "success", metadata: { backupId: backup.id } });
    return { protectedAt: iso(backup.protected_at) };
  });

  // ── Deployments ─────────────────────────────────────────────────────────────

  type DepRow = {
    id: string; service_id: string; number: number; trigger: string; status: string; stage: string | null; commit_sha: string | null; commit_message: string | null;
    commit_author: string | null; revision_id: string | null; rev_number: number | null; rev_digest: string | null; from_number: number | null; error: string | null;
    previous_kept: boolean | null; requester: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
    build_operation_id: string | null; deploy_operation_id: string | null; scan_override: boolean;
  };
  const selectDeps = sql`
    SELECT d.*, r.number AS rev_number, r.image_digest AS rev_digest, f.number AS from_number, u.display_name AS requester
    FROM deployments d LEFT JOIN service_revisions r ON r.id = d.revision_id LEFT JOIN service_revisions f ON f.id = d.from_revision_id
    LEFT JOIN users u ON u.id = d.requested_by`;
  const toDep = (d: DepRow): z.infer<typeof DeploymentOut> => {
    const status = isDeploymentStatus(d.status) ? d.status : "queued" as DeploymentStatus;
    const currentStage = parseStage(d.stage);
    const view = pipelineView(status, currentStage);
    return {
      id: d.id, serviceId: d.service_id, number: d.number, trigger: d.trigger, status: d.status, stage: d.stage,
      commitSha: d.commit_sha, commitMessage: d.commit_message, commitAuthor: d.commit_author,
      revision: d.revision_id && d.rev_number != null ? { id: d.revision_id, number: d.rev_number, imageDigest: d.rev_digest! } : null,
      fromRevisionNumber: d.from_number, error: d.error, previousKept: d.previous_kept, requestedBy: d.requester,
      createdAt: isoReq(d.created_at), startedAt: iso(d.started_at), finishedAt: iso(d.finished_at),
      durationSeconds: d.started_at && d.finished_at ? Math.round((d.finished_at.getTime() - d.started_at.getTime()) / 1000) : null,
      scanOverride: d.scan_override,
      pipeline: view.steps,
    };
  };

  app.get(
    "/organizations/:orgId/services/:serviceId/deployments",
    {
      schema: {
        tags: ["Deployments"], summary: "Deployment history", params: SvcParams,
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }),
        response: { 200: z.object({ items: z.array(DeploymentOut) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const rows = await sql<DepRow[]>`${selectDeps} WHERE d.service_id = ${req.params.serviceId} ORDER BY d.number DESC LIMIT ${req.query.limit}`;
      return { items: rows.map(toDep) };
    },
  );

  // ── Transfer to another organisation ─────────────────────────────────────────
  app.post(
    "/organizations/:orgId/services/:serviceId/transfer",
    {
      schema: {
        tags: ["Services"],
        summary: "Move a service (with its deployments, revisions, domains, environment and data) to another organisation",
        params: SvcParams,
        body: z.object({ targetOrganizationId: Id, targetProjectId: Id.optional(), confirmed: z.boolean().optional() }),
        response: { 200: z.object({ organizationId: Id, projectId: Id, serviceId: Id, removedGrants: z.number(), revokedSftpCredentials: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      const target = req.body.targetOrganizationId;
      if (target === req.params.orgId) throw new ApiError(400, "same_organization", "The service is already in that organisation.");
      // Leaving one organisation and joining another: you must be able to delete it here and create it there.
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.delete");
      const [targetProject] = req.body.targetProjectId
        ? await sql<{ id: string; name: string; environment: string | null }[]>`SELECT id, name, environment FROM projects WHERE id = ${req.body.targetProjectId} AND organization_id = ${target} AND archived_at IS NULL`
        : await sql<{ id: string; name: string; environment: string | null }[]>`SELECT id, name, environment FROM projects WHERE organization_id = ${target} AND archived_at IS NULL ORDER BY is_default DESC, created_at LIMIT 1`;
      if (!targetProject) throw new ApiError(404, "not_found", req.body.targetProjectId ? "Project not found in the target organisation." : "The target organisation has no project to move the service into. Create one first.");
      await requireProjectAccess(auth, target, targetProject.id, "service.settings.edit");
      requireProductionConfirmation(targetProject.environment ?? undefined, req.body.confirmed, `Move ${s.name} into the production project ${targetProject.name}?`);

      const result = await sql.begin(async (tx) => {
        await tx`SELECT id FROM services WHERE id = ${s.id} FOR UPDATE`;
        const [active] = await tx`SELECT 1 FROM deployments WHERE service_id = ${s.id} AND status IN ('queued', 'building', 'deploying') LIMIT 1`;
        if (active) throw new ApiError(409, "deployment_active", "Wait for the running deployment to finish (or cancel it), then transfer.");
        // A database stays in its organisation: an app can't keep credentials to another organisation's database.
        const crossOrg = await tx<{ env_key: string; name: string }[]>`
          SELECT b.env_key, md.name FROM service_database_bindings b JOIN managed_databases md ON md.id = b.database_id
          WHERE b.service_id = ${s.id} AND b.enabled AND md.organization_id <> ${target}`;
        if (crossOrg.length) {
          throw new ApiError(409, "database_bindings", `Unbind ${crossOrg.map((b) => `${b.env_key} (${b.name})`).join(", ")} first: databases stay in their organisation.`);
        }
        const [clash] = await tx`SELECT 1 FROM services WHERE project_id = ${targetProject.id} AND slug = ${s.slug} AND deleted_at IS NULL AND id <> ${s.id}`;
        if (clash) throw new ApiError(409, "slug_taken", `${targetProject.name} already has a service called ${s.slug}. Rename one of them first.`);
        await tx`UPDATE services SET organization_id = ${target}, project_id = ${targetProject.id}, resource_version = resource_version + 1, updated_at = now() WHERE id = ${s.id}`;
        // Keep builds and push deploys working: the target organisation can use the same GitHub account.
        if (s.github_installation_id) await tx`INSERT INTO github_installation_orgs (installation_id, organization_id, linked_by) VALUES (${s.github_installation_id}, ${target}, ${auth.userId}) ON CONFLICT DO NOTHING`;
        // Access granted on this service belongs to people in the old organisation.
        const grants = await tx`DELETE FROM role_grants WHERE scope_type = 'service' AND scope_id = ${s.id} RETURNING id`;
        // SFTP logins were issued to members of the old organisation: revoke them.
        const sftp = await tx`UPDATE service_sftp_credentials SET revoked_at = now() WHERE service_id = ${s.id} AND revoked_at IS NULL RETURNING id`;
        await tx`UPDATE service_sftp_credentials SET organization_id = ${target} WHERE service_id = ${s.id}`;
        return { removedGrants: grants.length, revokedSftpCredentials: sftp.length };
      });
      const metadata = { name: s.name, fromOrganization: req.params.orgId, toOrganization: target, toProject: targetProject.id, ...result };
      await audit(sql, req, { organizationId: req.params.orgId, action: "service.transfer_out", targetType: "service", targetId: s.id, outcome: "success", metadata });
      await audit(sql, req, { organizationId: target, action: "service.transfer_in", targetType: "service", targetId: s.id, outcome: "success", metadata });
      return { organizationId: target, projectId: targetProject.id, serviceId: s.id, ...result };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/deployments",
    {
      schema: {
        tags: ["Deployments"],
        summary: "Deploy: build the latest commit of the branch, or re-run an existing revision (redeploy/rollback)",
        params: SvcParams,
        body: z.object({
          revisionId: Id.optional(), commitSha: z.string().regex(/^[0-9a-f]{40}$/).optional(), confirmed: z.boolean().optional(),
          // Deploy even if the image scan finds blocking issues (findings are still logged). This deployment only.
          scanOverride: z.boolean().optional(),
        }),
        response: { 202: DeploymentOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
      // Overriding the scan is a security decision, so it needs the same permission as changing the policy.
      if (req.body.scanOverride) await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
      let trigger = "manual";
      if (req.body.revisionId) {
        const [r] = await sql<{ id: string; ever_live: boolean }[]>`
          SELECT r.id, EXISTS (SELECT 1 FROM deployments d WHERE d.revision_id = r.id AND d.status = 'succeeded') AS ever_live
          FROM service_revisions r WHERE r.id = ${req.body.revisionId} AND r.service_id = ${s.id}`;
        if (!r) throw notFound("Revision");
        // A revision that has never gone live (e.g. built, then blocked by the scan) isn't a rollback: deploy it as-is.
        trigger = req.body.revisionId === s.current_revision_id ? "redeploy" : r.ever_live ? "rollback" : "manual";
      }
      requireProductionConfirmation((s as { project_environment?: string }).project_environment, req.body.confirmed, `${trigger === "manual" ? "Deploy" : trigger === "redeploy" ? "Redeploy" : "Roll back"} ${s.name} in production?`);
      const d = await createDeployment(s.id, trigger, auth.userId, { fromRevisionId: req.body.revisionId, commitSha: req.body.commitSha, scanOverride: req.body.scanOverride });
      await audit(sql, req, { organizationId: req.params.orgId, action: `deployment.${trigger}`, targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, deployment: d.number, ...(req.body.scanOverride ? { scanOverride: true } : {}) } });
      const [row] = await sql<DepRow[]>`${selectDeps} WHERE d.id = ${d.id}`;
      return reply.code(202).send(toDep(row!));
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/deployments/:deploymentId/cancel",
    {
      schema: {
        tags: ["Deployments"], summary: "Cancel a queued or building deployment (a deploy already switching traffic finishes safely)",
        params: SvcParams.extend({ deploymentId: Id }), response: { 202: DeploymentOut, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
      const r = await sql`UPDATE deployments SET cancel_requested = true,
                            status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
                            finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
                            stage = CASE WHEN status = 'queued' THEN 'Cancelled' ELSE 'Cancelling after the current step' END
                          WHERE id = ${req.params.deploymentId} AND service_id = ${req.params.serviceId} AND status IN ('queued', 'building') RETURNING id`;
      if (!r.length) throw new ApiError(409, "not_cancellable", "Only queued or building deployments can be cancelled.");
      await audit(sql, req, { organizationId: req.params.orgId, action: "deployment.cancel", targetType: "deployment", targetId: req.params.deploymentId, outcome: "success" });
      const [row] = await sql<DepRow[]>`${selectDeps} WHERE d.id = ${req.params.deploymentId}`;
      const dep = toDep(row!);
      emitDeploymentUpdate(app.deps.eventBus, req.params.orgId, req.params.deploymentId, { serviceId: req.params.serviceId, number: dep.number, status: dep.status });
      return reply.code(202).send(dep);
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/deployments/:deploymentId",
    {
      schema: {
        tags: ["Deployments"], summary: "Deployment with build and deploy logs (pass afterSeq to poll for new lines)",
        params: SvcParams.extend({ deploymentId: Id }),
        querystring: z.object({ afterBuild: z.coerce.number().int().min(0).default(0), afterDeploy: z.coerce.number().int().min(0).default(0) }),
        response: {
          200: z.object({
            deployment: DeploymentOut,
            logs: z.object({
              build: z.array(z.object({ seq: z.number(), at: z.string(), stream: z.string(), line: z.string() })),
              deploy: z.array(z.object({ seq: z.number(), at: z.string(), stream: z.string(), line: z.string() })),
            }),
          }),
          404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const [d] = await sql<DepRow[]>`${selectDeps} WHERE d.id = ${req.params.deploymentId} AND d.service_id = ${req.params.serviceId}`;
      if (!d) throw notFound("Deployment");
      const logs = async (opId: string | null, after: number) =>
        opId
          ? (await sql<{ seq: number; at: Date; stream: string; line: string }[]>`
              SELECT seq, at, stream, line FROM operation_logs WHERE operation_id = ${opId} AND seq > ${after} ORDER BY seq LIMIT 2000`).map((l) => ({ ...l, at: isoReq(l.at) }))
          : [];
      return { deployment: toDep(d), logs: { build: await logs(d.build_operation_id, req.query.afterBuild), deploy: await logs(d.deploy_operation_id, req.query.afterDeploy) } };
    },
  );

  app.get(
    "/organizations/:orgId/deployments",
    {
      schema: {
        tags: ["Deployments"], summary: "Recent deployments across all services",
        params: OrgParams, querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }),
        response: { 200: z.object({ items: z.array(DeploymentOut.extend({ serviceName: z.string(), serviceSlug: z.string(), projectName: z.string() })) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subject = await orgSubject(sql, auth, req.params.orgId);
      const rows = await sql<(DepRow & { service_name: string; service_slug: string; project_name: string })[]>`
        SELECT d.*, r.number AS rev_number, r.image_digest AS rev_digest, f.number AS from_number, u.display_name AS requester,
               s.name AS service_name, s.slug AS service_slug, p.name AS project_name
        FROM deployments d JOIN services s ON s.id = d.service_id JOIN projects p ON p.id = s.project_id
        LEFT JOIN service_revisions r ON r.id = d.revision_id LEFT JOIN service_revisions f ON f.id = d.from_revision_id
        LEFT JOIN users u ON u.id = d.requested_by
        WHERE s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL
        ORDER BY d.created_at DESC LIMIT ${req.query.limit}`;
      const visible = [];
      for (const row of rows) {
        if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes("service.view"))) {
          visible.push(row);
        } else if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId,
          orgId: req.params.orgId, target: { type: "service", id: row.service_id }, permission: "service.view" })) {
          visible.push(row);
        }
      }
      return { items: visible.map((r) => ({ ...toDep(r), serviceName: r.service_name, serviceSlug: r.service_slug, projectName: r.project_name })) };
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/revisions",
    { schema: { tags: ["Deployments"], summary: "Revisions available for rollback", params: SvcParams, response: { 200: z.object({ items: z.array(Revision) }) } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const rows = await sql<{ id: string; number: number; image_digest: string; commit_sha: string | null; commit_message: string | null; created_at: Date }[]>`
        SELECT id, number, image_digest, commit_sha, commit_message, created_at FROM service_revisions WHERE service_id = ${s.id} ORDER BY number DESC LIMIT 50`;
      return { items: rows.map((r) => ({ id: r.id, number: r.number, imageDigest: r.image_digest, commitSha: r.commit_sha, commitMessage: r.commit_message, createdAt: isoReq(r.created_at), current: r.id === s.current_revision_id })) };
    },
  );

  // ── Runtime actions and logs ────────────────────────────────────────────────

  app.post(
    "/organizations/:orgId/services/:serviceId/actions",
    {
      schema: {
        tags: ["Services"], summary: "Start, stop or restart the running revision",
        params: SvcParams, body: z.object({ action: z.enum(["start", "stop", "restart"]), confirmed: z.boolean().optional() }),
        response: { 202: z.object({ operationId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, `service.${req.body.action}`);
      await assertServiceNotRecovering(s.id);
      if (!s.node_id || !s.current_revision_id) throw new ApiError(409, "not_deployed", "Deploy this service before starting or stopping it.");
      const action = req.body.action;
      if (action === "stop") requireProductionConfirmation((s as { project_environment?: string }).project_environment, req.body.confirmed, `Stop ${s.name}? It runs in a production environment and will go offline.`);
      if (s.kind === "scheduled_job") {
        if (action === "restart") throw new ApiError(409, "scheduled_job_restart_unsupported", "Scheduled workloads have no persistent process to restart. Start or stop the schedule instead.");
        const operationId = newId();
        await sql.begin(async (tx) => {
          // Serialize start/stop with the scheduler's global due-job claim so
          // a stop cannot race with a new operation being queued.
          await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
          const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE service_id = ${s.id} AND status IN ('queued','running') LIMIT 1`;
          if (action === "stop") {
            const queued = await tx<{ id: string; operation_id: string }[]>`
              SELECT r.id, r.operation_id FROM service_schedule_runs r JOIN operations o ON o.id = r.operation_id
              WHERE r.service_id = ${s.id} AND r.status = 'queued' AND o.status = 'queued' FOR UPDATE OF r, o`;
            if (queued.length) {
              const runIds = queued.map((run) => run.id), opIds = queued.map((run) => run.operation_id);
              await tx`UPDATE operations SET status = 'cancelled', finished_at = now(), error = 'Scheduled workload was stopped before dispatch.'
                       WHERE id = ANY(${opIds}::uuid[]) AND status = 'queued'`;
              await tx`UPDATE service_schedule_runs SET status = 'failed', finished_at = now(), error = 'Scheduled workload was stopped before dispatch.'
                       WHERE id = ANY(${runIds}::uuid[]) AND status = 'queued'`;
              await tx`DELETE FROM resource_reservations WHERE owner_type = 'scheduled_job_run' AND owner_id = ANY(${runIds}::uuid[])`;
            }
          }
          await tx`UPDATE services SET desired_state = ${action === "stop" ? "stopped" : "running"},
                    observed_state = ${action === "start" ? "running" : active ? "running" : "stopped"}, observed_at = now(), updated_at = now()
                    WHERE id = ${s.id}`;
          // This is an immediate control-plane state change, recorded in the same
          // durable operation history as agent-backed lifecycle actions.
          await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, status, finished_at, deadline_at, result)
                    VALUES (${operationId}, ${s.node_id}, 'service.schedule-control', ${tx.json({ serviceId: s.id, action })}, ${auth.userId}, 'succeeded', now(), now(), ${tx.json({ desiredState: action === "stop" ? "stopped" : "running" })})`;
          await audit(tx, req, { organizationId: req.params.orgId, action: `service.${action}`, targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, scheduledWorkload: true } });
        });
        return reply.code(202).send({ operationId });
      }
      await sql.begin(async (tx) => {
        await lockServiceVolume(tx, s.id, action !== "stop");
        await tx`UPDATE services SET desired_state = ${action === "stop" ? "stopped" : "running"}, observed_state = ${action === "stop" ? "stopping" : "starting"},
                  updated_at = now() WHERE id = ${s.id}`;
      });
      const operationId = await queueOp(s.node_id, `service.${action}`, { serviceId: s.id }, auth.userId);
      emitServiceUpdate(app.deps.eventBus, req.params.orgId, s.id, { action, desiredState: action === "stop" ? "stopped" : "running" });
      await audit(sql, req, { organizationId: req.params.orgId, action: `service.${action}`, targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name } });
      return reply.code(202).send({ operationId });
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/logs",
    {
      schema: {
        tags: ["Services"], summary: "Recent runtime logs or scheduled job output",
        params: SvcParams,
        querystring: z.object({ tail: z.coerce.number().int().min(1).max(2000).default(200) }),
        response: {
          200: z.object({ container: z.string().nullable(), lines: z.array(z.object({ at: z.string(), stream: z.string(), text: z.string() })) }),
          404: ErrorBody, 409: ErrorBody, 504: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.logs.view");
      await assertServiceNotRecovering(s.id);
      if (s.kind === "scheduled_job") {
        const lines = await sql<{ at: Date; stream: string; text: string }[]>`
          SELECT l.at, l.stream, left(l.line, 1500) AS text
          FROM service_schedule_runs r JOIN operation_logs l ON l.operation_id = r.operation_id
          WHERE r.service_id = ${s.id} ORDER BY l.at DESC, l.seq DESC LIMIT ${req.query.tail}`;
        return { container: "Recent scheduled job runs", lines: lines.reverse().map((line) => ({ ...line, at: isoReq(line.at) })) };
      }
      if (!s.node_id) throw new ApiError(409, "not_deployed", "This service hasn't been deployed.");
      if (!s.node_connected) throw new ApiError(409, "node_offline", "The node is offline, so live logs aren't available right now.");
      const opId = await queueOp(s.node_id, "service.logs", { serviceId: s.id, tail: req.query.tail }, auth.userId, 30);
      for (let i = 0; i < 50; i++) {
        const [o] = await sql<{ status: string; result: { container: string | null; lines: { at: string; stream: string; text: string }[] } | null; error: string | null }[]>`
          SELECT status, result, error FROM operations WHERE id = ${opId}`;
        if (o?.status === "succeeded") return o.result ?? { container: null, lines: [] };
        if (o?.status === "failed") throw new ApiError(409, "logs_failed", o.error ?? "Couldn't read logs");
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new ApiError(504, "logs_timeout", "The node didn't return logs in time. Try again.");
    },
  );

  // ── Console (run one-off commands in the running container) ────────────────

  app.post(
    "/organizations/:orgId/services/:serviceId/exec",
    {
      schema: {
        tags: ["Services"], summary: "Run a shell command inside the service's running container (audited)", params: SvcParams,
        body: z.object({
          command: z.string().trim().min(1).max(4000).refine((c) => !c.includes("\0"), "Commands can't contain null bytes"),
          timeoutSeconds: z.number().int().min(5).max(3600).default(300),
        }),
        response: { 202: z.object({ operationId: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.console");
      await assertServiceNotRecovering(s.id);
      if (s.kind === "scheduled_job") throw new ApiError(409, "no_container", "Scheduled jobs don't keep a container running. Use a scheduled job's Run now instead.");
      if (!s.node_id || !s.current_revision_id) throw new ApiError(409, "not_deployed", "This service hasn't been deployed.");
      if (!s.node_connected) throw new ApiError(409, "node_offline", "The node is offline, so commands can't run right now.");
      const { command, timeoutSeconds } = req.body;
      const opId = await queueOp(s.node_id, "service.exec", { serviceId: s.id, command, timeoutSeconds }, auth.userId, timeoutSeconds + 60);
      await audit(sql, req, { organizationId: req.params.orgId, action: "service.console.command", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, command, operationId: opId } });
      return reply.code(202).send({ operationId: opId });
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/exec/:operationId",
    {
      schema: {
        tags: ["Services"], summary: "Output and status of a console command (pass after to poll for new lines)",
        params: SvcParams.extend({ operationId: Id }),
        querystring: z.object({ after: z.coerce.number().int().min(0).default(0) }),
        response: {
          200: z.object({
            status: z.enum(["queued", "running", "succeeded", "failed"]),
            exitCode: z.number().int().nullable(),
            error: z.string().nullable(),
            lines: z.array(z.object({ seq: z.number(), at: z.string(), stream: z.string(), line: z.string() })),
          }),
          403: ErrorBody, 404: ErrorBody,
        },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.console");
      const [o] = await sql<{ status: string; result: { exitCode?: number | null } | null; error: string | null }[]>`
        SELECT status, result, error FROM operations
        WHERE id = ${req.params.operationId} AND kind = 'service.exec' AND params->>'serviceId' = ${s.id}`;
      if (!o) throw notFound("Command");
      const lines = (await sql<{ seq: number; at: Date; stream: string; line: string }[]>`
        SELECT seq, at, stream, line FROM operation_logs WHERE operation_id = ${req.params.operationId} AND seq > ${req.query.after} ORDER BY seq LIMIT 2000`)
        .map((l) => ({ ...l, at: isoReq(l.at) }));
      const status: "queued" | "running" | "succeeded" | "failed" = o.status === "succeeded" ? "succeeded" : o.status === "queued" ? "queued" : o.status === "dispatched" ? "running" : "failed";
      const error = status !== "failed" ? null : o.error ?? (o.status === "timed_out" ? "The node didn't finish the command before its deadline." : o.status === "cancelled" ? "The command was cancelled." : "The command failed.");
      return { status, exitCode: typeof o.result?.exitCode === "number" ? o.result.exitCode : null, error, lines };
    },
  );

  // ── Environment ─────────────────────────────────────────────────────────────

  const RegistryHost = z.string().trim().toLowerCase().min(1).max(255)
    .regex(/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::[0-9]{1,5})?$/, "Enter a registry host, optionally with a port, without a scheme or path.")
    .refine((host) => {
      const port = Number(host.split(":").at(-1));
      return !host.includes(":") || (Number.isInteger(port) && port >= 1 && port <= 65535);
    }, "Registry port must be from 1 to 65535.");
  const RegistryOut = z.object({ configured: z.boolean(), host: z.string().nullable(), username: z.string().nullable() });

  app.get("/organizations/:orgId/services/:serviceId/registry-credentials", {
    schema: { tags: ["Services"], summary: "Read masked private-registry credential settings", params: SvcParams, response: { 200: RegistryOut, 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
    const [credential] = await sql<{ host: string; username: string }[]>`SELECT host, username FROM service_registry_credentials WHERE service_id = ${s.id}`;
    return { configured: !!credential, host: credential?.host ?? null, username: credential?.username ?? null };
  });

  app.put("/organizations/:orgId/services/:serviceId/registry-credentials", {
    schema: { tags: ["Services"], summary: "Set encrypted per-service registry credentials", params: SvcParams,
      body: z.object({ host: RegistryHost, username: z.string().trim().min(1).max(256), password: z.string().min(1).max(4096) }),
      response: { 200: RegistryOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.secrets.manage");
    await assertServiceNotRecovering(s.id);
    const sealed = sealValue(mk, req.body.password, `service-registry:${s.id}`);
    await sql`INSERT INTO service_registry_credentials (service_id, host, username, password_cipher, key_version, updated_by, updated_at)
      VALUES (${s.id}, ${req.body.host}, ${req.body.username}, ${sealed.cipher}, ${sealed.version}, ${auth.userId}, now())
      ON CONFLICT (service_id) DO UPDATE SET host = EXCLUDED.host, username = EXCLUDED.username,
        password_cipher = EXCLUDED.password_cipher, key_version = EXCLUDED.key_version, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.registry_credentials.update", targetType: "service", targetId: s.id, outcome: "success", metadata: { host: req.body.host, username: req.body.username } });
    return { configured: true, host: req.body.host, username: req.body.username };
  });

  app.delete("/organizations/:orgId/services/:serviceId/registry-credentials", {
    schema: { tags: ["Services"], summary: "Remove per-service registry credentials", params: SvcParams,
      response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.secrets.manage");
    await assertServiceNotRecovering(s.id);
    await sql`DELETE FROM service_registry_credentials WHERE service_id = ${s.id}`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.registry_credentials.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name } });
    return noContent(reply);
  });

  app.get(
    "/organizations/:orgId/services/:serviceId/env",
    { schema: { tags: ["Environment"], summary: "Environment variables. Secret values are never returned here.", params: SvcParams, response: { 200: z.object({ items: z.array(EnvVar) }) } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const rows = await sql<{ key: string; is_secret: boolean; build_time: boolean; value_cipher: Buffer; key_version: number; updated_at: Date; updater: string | null }[]>`
        SELECT e.*, u.display_name AS updater FROM service_env_vars e LEFT JOIN users u ON u.id = e.updated_by WHERE service_id = ${s.id} ORDER BY key`;
      return {
        items: rows.map((r) => ({
          key: r.key, isSecret: r.is_secret, buildTime: r.build_time,
          value: r.is_secret ? null : openValue(mk, r.value_cipher, r.key_version, `env:${s.id}:${r.key}`),
          updatedAt: isoReq(r.updated_at), updatedBy: r.updater,
        })),
      };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/env/:key/reveal",
    {
      schema: { tags: ["Environment"], summary: "Reveal one secret value (requires secret.reveal; audited)", params: SvcParams.extend({ key: EnvKey }), response: { 200: z.object({ value: z.string() }), 403: ErrorBody, 404: ErrorBody } },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      if (!await serviceAccessAllowed(auth, req.params.orgId, s.id, "secret.reveal")) {
        await audit(sql, req, { organizationId: req.params.orgId, action: "secret.reveal", targetType: "service", targetId: s.id, outcome: "denied", metadata: { variable: req.params.key } });
        throw forbidden("secret.reveal");
      }
      const [r] = await sql<{ value_cipher: Buffer; key_version: number }[]>`SELECT value_cipher, key_version FROM service_env_vars WHERE service_id = ${s.id} AND key = ${req.params.key}`;
      if (!r) throw notFound("Variable");
      await audit(sql, req, { organizationId: req.params.orgId, action: "secret.reveal", targetType: "service", targetId: s.id, outcome: "success", metadata: { variable: req.params.key } });
      return { value: openValue(mk, r.value_cipher, r.key_version, `env:${s.id}:${req.params.key}`) };
    },
  );

  app.put(
    "/organizations/:orgId/services/:serviceId/env",
    {
      schema: {
        tags: ["Environment"],
        summary: "Add, update or remove variables. Omit `value` to keep an existing secret. A running service is redeployed to apply changes (in production, only with `confirmed`).",
        params: SvcParams,
        body: z.object({
          set: z.array(z.object({ key: EnvKey, value: z.string().max(32_768).optional(), isSecret: z.boolean().default(true), buildTime: z.boolean().default(false) })).max(200).default([]),
          remove: z.array(EnvKey).max(200).default([]),
          redeploy: z.boolean().default(true),
          confirmed: z.boolean().optional(),
        }),
        // `redeploying`: the change will be applied by an automatic redeploy.
        response: { 200: z.object({ items: z.array(EnvVar), redeploying: z.boolean() }), 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.env.manage");
      await assertServiceNotRecovering(s.id);
      const { set, remove } = req.body;
      for (const e of set) {
        if (RESERVED_ENV.has(e.key)) throw new ApiError(400, "reserved_env", `${e.key} is set by Arcten.`);
        if (e.isSecret && e.buildTime) throw new ApiError(400, "secret_build_arg", `${e.key}: build-time variables are visible in image history, so they can't be secrets.`);
      }
      const production = (s as { project_environment?: string }).project_environment === "production";
      const mayRedeploy = req.body.redeploy && (!production || req.body.confirmed === true)
        && await serviceAccessAllowed(auth, req.params.orgId, s.id, "service.deploy");
      const redeploying = await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-database-bindings:${s.id}`}))`;
        const bindingConflicts = await tx<{ env_key: string }[]>`SELECT env_key FROM service_database_bindings
          WHERE service_id = ${s.id} AND (env_key = ANY(${set.map((item) => item.key)}::text[]) OR env_key || '_KEY_PREFIX' = ANY(${set.map((item) => item.key)}::text[]))`;
        if (bindingConflicts.length) throw new ApiError(409, "database_binding_env_conflict", `Environment key ${bindingConflicts[0]!.env_key} is managed by a database binding.`);
        const before = new Map((await tx<{ key: string; value_cipher: Buffer; key_version: number; is_secret: boolean; build_time: boolean }[]>`
          SELECT key, value_cipher, key_version, is_secret, build_time FROM service_env_vars WHERE service_id = ${s.id}`).map((r) => [r.key, r]));
        let changed = false; // something the running service would notice
        let rebuild = false; // ... that is baked into its image
        const note = (...buildTime: boolean[]) => { changed = true; rebuild ||= buildTime.includes(true); };
        for (const e of set) {
          const old = before.get(e.key);
          if (!old && e.value === undefined) throw new ApiError(400, "value_required", `${e.key} is new, so it needs a value.`);
          if (old && (e.value === undefined || openValue(mk, old.value_cipher, old.key_version, `env:${s.id}:${e.key}`) === e.value)) {
            // Same value. updated_at marks changes that need a deployment, so hiding or showing it doesn't count.
            const moved = old.build_time !== e.buildTime;
            if (moved) note(true);
            if (moved || old.is_secret !== e.isSecret) {
              await tx`UPDATE service_env_vars SET is_secret = ${e.isSecret}, build_time = ${e.buildTime}, updated_by = ${auth.userId},
                         updated_at = CASE WHEN ${moved} THEN now() ELSE updated_at END
                       WHERE service_id = ${s.id} AND key = ${e.key}`;
            }
            continue;
          }
          note(e.buildTime, !!old?.build_time);
          const sealed = sealValue(mk, e.value!, `env:${s.id}:${e.key}`);
          await tx`INSERT INTO service_env_vars (service_id, key, value_cipher, key_version, is_secret, build_time, updated_by)
                   VALUES (${s.id}, ${e.key}, ${sealed.cipher}, ${sealed.version}, ${e.isSecret}, ${e.buildTime}, ${auth.userId})
                   ON CONFLICT (service_id, key) DO UPDATE SET value_cipher = EXCLUDED.value_cipher, key_version = EXCLUDED.key_version,
                     is_secret = EXCLUDED.is_secret, build_time = EXCLUDED.build_time, updated_by = EXCLUDED.updated_by, updated_at = now()`;
        }
        for (const key of remove) {
          const old = before.get(key);
          if (old) note(old.build_time);
        }
        if (remove.length) await tx`DELETE FROM service_env_vars WHERE service_id = ${s.id} AND key = ANY(${remove})`;
        if (!changed) return false;
        const redeploy = mayRedeploy && !!s.current_revision_id;
        // The worker queues it. A rebuild that's already due isn't downgraded by a later runtime-only change.
        await tx`UPDATE services SET env_changed_at = now(), updated_at = now(),
            env_redeploy = CASE WHEN ${redeploy} THEN CASE WHEN ${rebuild} OR env_redeploy = 'build' THEN 'build' ELSE 'runtime' END ELSE env_redeploy END,
            env_redeploy_by = CASE WHEN ${redeploy} THEN ${auth.userId}::uuid ELSE env_redeploy_by END
          WHERE id = ${s.id}`;
        return redeploy;
      });
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "service.env.update", targetType: "service", targetId: s.id, outcome: "success",
        metadata: { name: s.name, set: set.map((e) => e.key), removed: remove, redeploying },
      });
      reply.code(200);
      const rows = await sql<{ key: string; is_secret: boolean; build_time: boolean; value_cipher: Buffer; key_version: number; updated_at: Date; updater: string | null }[]>`
        SELECT e.*, u.display_name AS updater FROM service_env_vars e LEFT JOIN users u ON u.id = e.updated_by WHERE service_id = ${s.id} ORDER BY key`;
      return {
        items: rows.map((r) => ({
          key: r.key, isSecret: r.is_secret, buildTime: r.build_time,
          value: r.is_secret ? null : openValue(mk, r.value_cipher, r.key_version, `env:${s.id}:${r.key}`),
          updatedAt: isoReq(r.updated_at), updatedBy: r.updater,
        })),
        redeploying,
      };
    },
  );

  const DatabaseBindingOut = z.object({
    id: Id, envKey: EnvKey, databaseId: Id.nullable(), databaseName: z.string().nullable(), engine: z.enum(["postgres", "mysql", "mariadb", "redis"]).nullable(),
    enabled: z.boolean(), needsRedeploy: z.boolean(), redeployFailed: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
  });
  app.get("/organizations/:orgId/services/:serviceId/database-bindings", {
    schema: { tags: ["Environment"], summary: "List dynamic managed database environment bindings", params: SvcParams,
      response: { 200: z.object({ items: z.array(DatabaseBindingOut) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
    const rows = await sql<{ id: string; env_key: string; database_id: string | null; database_name: string | null; engine: "postgres" | "mysql" | "mariadb" | "redis" | null; enabled: boolean; needs_redeploy: boolean; redeploy_failed: boolean; created_at: Date; updated_at: Date }[]>`
      SELECT b.id, b.env_key, b.database_id, d.name AS database_name, d.engine, b.enabled, b.needs_redeploy, b.redeploy_failed, b.created_at, b.updated_at
      FROM service_database_bindings b LEFT JOIN managed_databases d ON d.id = b.database_id WHERE b.service_id = ${s.id} ORDER BY b.env_key`;
    return { items: rows.map((row) => ({ id: row.id, envKey: row.env_key, databaseId: row.database_id, databaseName: row.database_name, engine: row.engine,
      enabled: row.enabled, needsRedeploy: row.needs_redeploy, redeployFailed: row.redeploy_failed, createdAt: isoReq(row.created_at), updatedAt: isoReq(row.updated_at) })) };
  });

  app.put("/organizations/:orgId/services/:serviceId/database-bindings/:envKey", {
    schema: { tags: ["Environment"], summary: "Bind a managed database endpoint to a runtime environment key", params: SvcParams.extend({ envKey: EnvKey }),
      body: z.object({ databaseId: Id }), response: { 200: DatabaseBindingOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.secrets.manage");
    if (!["web_application", "background_worker", "scheduled_job"].includes(s.kind)) throw new ApiError(409, "unsupported_database_binding", "Database bindings are available for web applications, background workers, and scheduled workloads.");
    if (RESERVED_ENV.has(req.params.envKey)) throw new ApiError(400, "reserved_env", `${req.params.envKey} is set by Arcten.`);
    await assertServiceNotRecovering(s.id);
    const [database] = await sql<{ id: string; project_id: string; name: string; engine: "postgres" | "mysql" | "mariadb" | "redis"; organization_id: string; bind_ip: string | null; observed_state: string }[]>`
      SELECT d.id, d.project_id, d.name, d.engine, d.organization_id, host(ds.bind_ip) AS bind_ip, d.observed_state
      FROM managed_databases d LEFT JOIN database_servers ds ON ds.id = d.server_id WHERE d.id = ${req.body.databaseId} AND d.deleted_at IS NULL`;
    if (!database || database.organization_id !== req.params.orgId) throw notFound("Database");
    if (database.observed_state !== "running") throw new ApiError(409, "database_not_running", "Start and verify the database before binding it to a service.");
    if (!isPrivateDatabaseAddress(database.bind_ip)) throw new ApiError(409, "database_endpoint_unverified", "This database has no verified private endpoint yet. Configure and verify its private bind address before binding it to a service.");
    await requireProjectAccess(auth, req.params.orgId, database.project_id, "service.secrets.manage");

    const prefixKey = `${req.params.envKey}_KEY_PREFIX`;
    const bindingId = newId();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-database-bindings:${s.id}`}))`;
      const [lockedDatabase] = await tx<{ pending_action: string | null }[]>`SELECT pending_action FROM managed_databases
        WHERE id = ${database.id} AND organization_id = ${req.params.orgId} AND deleted_at IS NULL FOR UPDATE`;
      if (!lockedDatabase) throw notFound("Database");
      if (lockedDatabase.pending_action === "delete") throw new ApiError(409, "database_deletion_pending", "This database is being deleted and cannot be bound to a service.");
      const envConflicts = await tx`SELECT key FROM service_env_vars WHERE service_id = ${s.id} AND key = ANY(${[req.params.envKey, prefixKey]}::text[])`;
      if (envConflicts.length) throw new ApiError(409, "database_binding_env_conflict", `Remove the existing environment key ${req.params.envKey} before creating this database binding.`);
      const other = await tx<{ env_key: string; enabled: boolean }[]>`SELECT env_key, enabled FROM service_database_bindings WHERE service_id = ${s.id} AND env_key <> ${req.params.envKey} FOR UPDATE`;
      if (other.some((item) => item.env_key === prefixKey || `${item.env_key}_KEY_PREFIX` === req.params.envKey || `${item.env_key}_KEY_PREFIX` === prefixKey)) {
        throw new ApiError(409, "database_binding_env_conflict", "This environment key conflicts with another database binding's generated Redis key-prefix variable.");
      }
      await tx`INSERT INTO service_database_bindings (id, service_id, env_key, database_id, enabled, needs_redeploy, redeploy_failed, created_by)
        VALUES (${bindingId}, ${s.id}, ${req.params.envKey}, ${database.id}, true, true, false, ${auth.userId})
        ON CONFLICT (service_id, env_key) DO UPDATE SET database_id = EXCLUDED.database_id, enabled = true, needs_redeploy = true, redeploy_failed = false, updated_at = now(), created_by = EXCLUDED.created_by`;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.database_binding.set", targetType: "service", targetId: s.id, outcome: "success", metadata: { envKey: req.params.envKey, databaseId: database.id } });
    const [row] = await sql`SELECT b.id, b.env_key, b.database_id, d.name AS database_name, d.engine, b.enabled, b.needs_redeploy, b.redeploy_failed, b.created_at, b.updated_at
      FROM service_database_bindings b LEFT JOIN managed_databases d ON d.id = b.database_id WHERE b.service_id = ${s.id} AND b.env_key = ${req.params.envKey}`;
    return { id: row!.id, envKey: row!.env_key, databaseId: row!.database_id, databaseName: row!.database_name, engine: row!.engine, enabled: row!.enabled,
      needsRedeploy: row!.needs_redeploy, redeployFailed: row!.redeploy_failed, createdAt: isoReq(row!.created_at), updatedAt: isoReq(row!.updated_at) };
  });

  app.delete("/organizations/:orgId/services/:serviceId/database-bindings/:envKey", {
    schema: { tags: ["Environment"], summary: "Disable a dynamic database binding and queue a redeploy", params: SvcParams.extend({ envKey: EnvKey }),
      response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.secrets.manage");
    await assertServiceNotRecovering(s.id);
    const rows = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-database-bindings:${s.id}`}))`;
      return tx`UPDATE service_database_bindings SET enabled = false, database_id = NULL, needs_redeploy = true, redeploy_failed = false, updated_at = now()
        WHERE service_id = ${s.id} AND env_key = ${req.params.envKey} AND enabled RETURNING id`;
    });
    if (!rows.length) throw notFound("Database binding");
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.database_binding.disable", targetType: "service", targetId: s.id, outcome: "success", metadata: { envKey: req.params.envKey } });
    return noContent(reply);
  });

  // ── Scheduled application commands ─────────────────────────────────────────

  const TimeZone = z.string().trim().min(1).max(100).refine(isValidTimeZone, "Choose a valid IANA time zone.");
  const ScheduleBackupScheduleOut = z.object({ enabled: z.boolean(), intervalHours: z.number().int(), retentionCount: z.number().int(), nextRunAt: z.string().nullable(), lastError: z.string().nullable() });
  const ScheduleOut = z.object({ id: Id, serviceId: Id, name: z.string(), cron: z.string(), timeZone: z.string(), command: z.string(), enabled: z.boolean(), timeoutSeconds: z.number(), maxConcurrentRuns: z.number().int(), activeRuns: z.number().int(), persistentMountPath: z.string().nullable(), persistentDataLimitBytes: z.number().nullable(), persistentDataLimitInodes: z.number().int().nullable(), persistentDataUsage: z.object({ initialized: z.boolean(), allocatedBytes: z.number().int().nonnegative(), inodeCount: z.number().int().nonnegative(), sampledAt: z.string() }).nullable().optional(), nextRunAt: z.string(), runRequestedAt: z.string().nullable(), createdAt: z.string(), backupSchedule: ScheduleBackupScheduleOut.nullable().optional() });
  const ScheduleBackupOut = z.object({ id: Id, status: z.enum(["running", "succeeded", "failed", "deleting", "deleted"]), sizeBytes: z.number().nullable(), sha256: z.string().nullable(), protectedAt: z.string().nullable(), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() });
  const ScheduleRestoreOut = z.object({ id: Id, backupId: Id, status: z.enum(["pending", "succeeded", "failed"]), error: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable() });
  app.get("/organizations/:orgId/service-volume-backups", {
    schema: { tags: ["Services"], summary: "List completed off-node persistent service-volume backups", params: OrgParams,
      response: { 200: z.object({ items: z.array(z.object({ backupId: Id, serviceId: Id, serviceName: z.string(), nodeId: Id.nullable(), nodeName: z.string().nullable(), source: z.enum(["manual", "scheduled"]), protectedAt: z.string().nullable(), sizeBytes: z.number().nullable(), createdAt: z.string() })) }), 403: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    const rows = await sql<{ backup_id: string; service_id: string; service_name: string; node_id: string | null; node_name: string | null; source: "manual" | "scheduled"; protected_at: Date | null; size_bytes: string | null; created_at: Date }[]>`
      SELECT b.id AS backup_id, s.id AS service_id, s.name AS service_name, s.node_id, n.name AS node_name, b.source, b.protected_at, b.size_bytes::text, b.created_at
      FROM service_volume_backups b JOIN services s ON s.id = b.service_id LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL AND b.status = 'succeeded' AND b.storage_key IS NOT NULL
      ORDER BY b.created_at DESC LIMIT 200`;
    const visible = (await Promise.all(rows.map(async (row) => await serviceAccessAllowed(auth, req.params.orgId, row.service_id, "service.view", subject) ? row : null)))
      .filter((row): row is (typeof rows)[number] => row !== null);
    return { items: visible.map((row) => ({ backupId: row.backup_id, serviceId: row.service_id, serviceName: row.service_name,
      nodeId: row.node_id, nodeName: row.node_name, source: row.source, protectedAt: iso(row.protected_at), sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes), createdAt: isoReq(row.created_at) })) };
  });
  app.get("/organizations/:orgId/scheduled-job-backups", {
    schema: { tags: ["Scheduled jobs"], summary: "List off-node backups for persistent scheduled-workload data", params: z.object({ orgId: Id }),
      response: { 200: z.object({ items: z.array(z.object({ backupId: Id, serviceId: Id, serviceName: z.string(), scheduleId: Id, scheduleName: z.string(), nodeId: Id.nullable(), nodeName: z.string().nullable(), sizeBytes: z.number().nullable(), protectedAt: z.string().nullable(), createdAt: z.string() })) }), 403: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    const rows = await sql<{ backup_id: string; service_id: string; service_name: string; schedule_id: string; schedule_name: string; node_id: string | null; node_name: string | null; size_bytes: string | null; protected_at: Date | null; created_at: Date }[]>`
      SELECT b.id AS backup_id, s.id AS service_id, s.name AS service_name, j.id AS schedule_id, j.name AS schedule_name,
        s.node_id, n.name AS node_name, b.size_bytes, b.protected_at, b.created_at
      FROM service_schedule_backups b JOIN service_schedules j ON j.id = b.schedule_id JOIN services s ON s.id = j.service_id
      LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL AND b.status = 'succeeded' AND b.storage_key IS NOT NULL
      ORDER BY b.created_at DESC LIMIT 200`;
    const visible = (await Promise.all(rows.map(async (row) => await serviceAccessAllowed(auth, req.params.orgId, row.service_id, "service.view", subject) ? row : null)))
      .filter((row): row is (typeof rows)[number] => row !== null);
    return { items: visible.map((row) => ({ backupId: row.backup_id, serviceId: row.service_id, serviceName: row.service_name, scheduleId: row.schedule_id, scheduleName: row.schedule_name,
      nodeId: row.node_id, nodeName: row.node_name, sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes), protectedAt: iso(row.protected_at), createdAt: isoReq(row.created_at) })) };
  });
  app.get("/organizations/:orgId/services/:serviceId/scheduled-jobs", {
    schema: { tags: ["Scheduled jobs"], summary: "List scheduled commands and recent execution history", params: SvcParams,
      response: { 200: z.object({ items: z.array(ScheduleOut.extend({
        runs: z.array(z.object({ id: Id, status: z.string(), startedAt: z.string(), finishedAt: z.string().nullable(), error: z.string().nullable(), operationId: Id,
          logs: z.array(z.object({ at: z.string(), stream: z.string(), line: z.string() })) })), backups: z.array(ScheduleBackupOut), restores: z.array(ScheduleRestoreOut),
      })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.logs.view");
    const schedules = await sql<{ id: string; service_id: string; name: string; cron: string; time_zone: string; command: string; enabled: boolean; timeout_seconds: number; max_concurrent_runs: number; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null; persistent_data_initialized: boolean; persistent_data_allocated_bytes: string | null; persistent_data_inode_count: string | null; persistent_data_sampled_at: Date | null; next_run_at: Date; run_requested_at: Date | null; created_at: Date }[]>`
      SELECT * FROM service_schedules WHERE service_id = ${s.id} ORDER BY created_at LIMIT 10`;
    const items = [];
    for (const j of schedules) {
      const runs = await sql<{ id: string; status: string; started_at: Date; finished_at: Date | null; error: string | null; operation_id: string }[]>`
        SELECT id, status, started_at, finished_at, error, operation_id FROM service_schedule_runs WHERE schedule_id = ${j.id} ORDER BY started_at DESC LIMIT 10`;
      const [active] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_runs WHERE schedule_id = ${j.id} AND status IN ('queued','running')`;
      const backups = await sql<{ id: string; status: "running" | "succeeded" | "failed" | "deleting" | "deleted"; size_bytes: string | null; sha256: string | null; protected_at: Date | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
        SELECT id, status, size_bytes, sha256, protected_at, error, created_at, finished_at FROM service_schedule_backups WHERE schedule_id = ${j.id} ORDER BY created_at DESC LIMIT 20`;
      const restores = await sql<{ id: string; backup_id: string; status: "pending" | "succeeded" | "failed"; error: string | null; created_at: Date; finished_at: Date | null }[]>`
        SELECT id, backup_id, status, error, created_at, finished_at FROM service_schedule_restores WHERE schedule_id = ${j.id} ORDER BY created_at DESC LIMIT 10`;
      const [backupSchedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null; last_error: string | null }[]>`
        SELECT enabled, interval_hours, retention_count, next_run_at, last_error FROM service_schedule_backup_schedules WHERE schedule_id = ${j.id}`;
      const runItems = [];
      for (const r of runs) {
        const lines = await sql<{ at: Date; stream: string; line: string }[]>`SELECT at, stream, left(line, 1500) AS line FROM operation_logs WHERE operation_id = ${r.operation_id} ORDER BY seq DESC LIMIT 50`;
        runItems.push({ id: r.id, status: r.status, startedAt: isoReq(r.started_at), finishedAt: iso(r.finished_at), error: r.error, operationId: r.operation_id,
          logs: lines.reverse().map((line) => ({ at: isoReq(line.at), stream: line.stream, line: line.line })) });
      }
      items.push({ id: j.id, serviceId: j.service_id, name: j.name, cron: j.cron, timeZone: j.time_zone, command: j.command, enabled: j.enabled,
        timeoutSeconds: j.timeout_seconds, maxConcurrentRuns: j.max_concurrent_runs, activeRuns: active?.count ?? 0, persistentMountPath: j.persistent_mount_path,
        persistentDataLimitBytes: j.persistent_data_limit_bytes == null ? null : Number(j.persistent_data_limit_bytes), persistentDataLimitInodes: j.persistent_data_limit_inodes,
        persistentDataUsage: j.persistent_data_sampled_at && j.persistent_data_allocated_bytes != null && j.persistent_data_inode_count != null
          ? { initialized: j.persistent_data_initialized, allocatedBytes: Number(j.persistent_data_allocated_bytes), inodeCount: Number(j.persistent_data_inode_count), sampledAt: isoReq(j.persistent_data_sampled_at) } : null,
        nextRunAt: isoReq(j.next_run_at), runRequestedAt: iso(j.run_requested_at), createdAt: isoReq(j.created_at),
        runs: runItems,
        restores: restores.map((r) => ({ id: r.id, backupId: r.backup_id, status: r.status, error: r.error, createdAt: isoReq(r.created_at), finishedAt: iso(r.finished_at) })),
        backupSchedule: backupSchedule ? { enabled: backupSchedule.enabled, intervalHours: backupSchedule.interval_hours, retentionCount: backupSchedule.retention_count, nextRunAt: iso(backupSchedule.next_run_at), lastError: backupSchedule.last_error } : null,
        backups: backups.map((b) => ({ id: b.id, status: b.status, sizeBytes: b.size_bytes == null ? null : Number(b.size_bytes), sha256: b.sha256, protectedAt: iso(b.protected_at), error: b.error, createdAt: isoReq(b.created_at), finishedAt: iso(b.finished_at) })) });
    }
    return { items };
  });

  app.get("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/data-usage", {
    schema: { tags: ["Scheduled jobs"], summary: "Sample persistent scheduled-workload storage usage", params: SvcParams.extend({ scheduleId: Id }),
      response: { 200: z.object({ initialized: z.boolean(), allocatedBytes: z.number().int().nonnegative(), inodeCount: z.number().int().nonnegative(), sampledAt: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody, 504: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "files.view");
    const [schedule] = await sql<{ id: string; persistent_mount_path: string | null }[]>`
      SELECT id, persistent_mount_path FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id}`;
    if (!schedule) throw notFound("Scheduled workload");
    if (!schedule.persistent_mount_path) throw new ApiError(409, "persistent_storage_required", "This scheduled workload has no persistent data directory.");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The workload node must be connected to sample its persistent data usage.");
    const [active] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_runs WHERE schedule_id = ${schedule.id} AND status IN ('queued','running')`;
    const [dataOperation] = await sql`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${schedule.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${schedule.id} AND status = 'pending' LIMIT 1`;
    if ((active?.count ?? 0) > 0 || dataOperation) throw new ApiError(409, "schedule_data_busy", "Wait until the scheduled run, backup, or restore finishes before sampling storage usage.");
    const operationId = await queueOp(service.node_id, "service.schedule.data-usage", { serviceId: service.id, scheduleId: schedule.id }, auth.userId, 30);
    for (let i = 0; i < 200; i++) {
      const [operation] = await sql<{ status: string; result: { initialized?: unknown; allocatedBytes?: unknown; inodeCount?: unknown; sampledAt?: unknown } | null; error: string | null }[]>`
        SELECT status, result, error FROM operations WHERE id = ${operationId}`;
      if (operation?.status === "succeeded") {
        const result = operation.result;
        if (!result || typeof result.initialized !== "boolean" || !Number.isSafeInteger(result.allocatedBytes) || !Number.isSafeInteger(result.inodeCount)
          || typeof result.sampledAt !== "string" || !Number.isFinite(Date.parse(result.sampledAt))) {
          throw new ApiError(502, "invalid_usage_report", "The node returned an invalid storage usage sample.");
        }
        const sample = result as { initialized: boolean; allocatedBytes: number; inodeCount: number; sampledAt: string };
        await sql`UPDATE service_schedules SET persistent_data_initialized = ${sample.initialized}, persistent_data_allocated_bytes = ${sample.allocatedBytes},
          persistent_data_inode_count = ${sample.inodeCount}, persistent_data_sampled_at = ${sample.sampledAt} WHERE id = ${schedule.id} AND service_id = ${service.id}`;
        return sample;
      }
      if (operation?.status === "failed" || operation?.status === "timed_out") throw new ApiError(409, "usage_sample_failed", operation.error ?? "The node couldn't sample persistent storage usage.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new ApiError(504, "usage_sample_timeout", "The node didn't return a storage usage sample in time. Check node connectivity and try again.");
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/run", {
    schema: { tags: ["Scheduled jobs"], summary: "Queue one immediate run of a scheduled command", params: SvcParams.extend({ scheduleId: Id }),
      response: { 202: z.object({ requestedAt: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "service.deploy");
    if (!["web_application", "static_site", "background_worker", "scheduled_job"].includes(service.kind)) {
      throw new ApiError(409, "unsupported_schedule_target", "Scheduled commands can only target deployable application workloads.");
    }
    if (!service.current_revision_id || !service.node_id) throw new ApiError(409, "service_not_deployed", "Deploy the service before running a scheduled command.");
    if (service.desired_state !== "running") throw new ApiError(409, "service_stopped", "Start the service before requesting a scheduled command run.");
    if (!service.node_connected) throw new ApiError(409, "node_offline", "The service node is offline. Try again when it reconnects.");

    const [requested] = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx<{ id: string; run_requested_at: Date | null; max_concurrent_runs: number }[]>`
        SELECT id, run_requested_at, max_concurrent_runs FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      const [dataOperation] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${schedule.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${schedule.id} AND status = 'pending' LIMIT 1`;
      if (dataOperation) throw new ApiError(409, "schedule_data_busy", "Wait for the scheduled data backup or restore to finish before running this command.");
      const [active] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_runs WHERE schedule_id = ${schedule.id} AND status IN ('queued','running')`;
      if ((active?.count ?? 0) >= schedule.max_concurrent_runs) throw new ApiError(409, "schedule_running", "This scheduled command is at its concurrent-run limit.");
      if (schedule.run_requested_at) throw new ApiError(409, "schedule_run_pending", "A manual run is already queued for this scheduled command.");
      return tx<{ requested_at: Date }[]>`UPDATE service_schedules SET run_requested_at = now(), updated_at = now()
        WHERE id = ${schedule.id} RETURNING run_requested_at AS requested_at`;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.run", targetType: "service", targetId: service.id, outcome: "success", metadata: { scheduleId: req.params.scheduleId } });
    return reply.code(202).send({ requestedAt: isoReq(requested!.requested_at) });
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/backups", {
    schema: { tags: ["Scheduled jobs"], summary: "Create an off-node backup of paused scheduled workload data", params: SvcParams.extend({ scheduleId: Id }),
      response: { 202: z.object({ backup: ScheduleBackupOut }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The scheduled workload node must be connected to back up its persistent data.");
    const backupConfig = await getBackupStorage(sql, mk);
    if (!backupConfig) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const backupId = newId();
    const operationId = newId();
    const storageKey = `${backupConfig.prefix ? `${backupConfig.prefix}/` : ""}scheduled-jobs/${service.id}/${req.params.scheduleId}/${backupId}.tar.gz`;
    const created = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx<{ id: string; enabled: boolean; persistent_mount_path: string | null; run_requested_at: Date | null }[]>`
        SELECT id, enabled, persistent_mount_path, run_requested_at FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      if (schedule.enabled) throw new ApiError(409, "schedule_must_be_paused", "Pause the schedule before creating a consistent data backup.");
      if (!schedule.persistent_mount_path) throw new ApiError(409, "schedule_has_no_data", "This schedule has no persistent data directory to back up.");
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${schedule.id} AND status IN ('queued','running') LIMIT 1`;
      const [busy] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${schedule.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${schedule.id} AND status = 'pending' LIMIT 1`;
      if (active || busy || schedule.run_requested_at) throw new ApiError(409, "schedule_data_busy", "Wait for any scheduled run, backup, or restore to finish first.");
      const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_backups WHERE schedule_id = ${schedule.id} AND status <> 'deleted'`;
      if ((count?.count ?? 0) >= 20) throw new ApiError(409, "schedule_backup_limit", "Delete older off-node backups before creating another; a schedule can retain up to 20 backup records.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${service.node_id!}, 'service.schedule.backup', ${tx.json({ serviceId: service.id, scheduleId: schedule.id, backupId,
          $inject: { backupStorage: { serviceId: service.id, scheduleId: schedule.id, backupId, action: "upload", storageKey } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_schedule_backups (id, schedule_id, operation_id, status, storage_key, requested_by)
        VALUES (${backupId}, ${schedule.id}, ${operationId}, 'running', ${storageKey}, ${auth.userId})`;
      return schedule;
    });
    await bus().publish(service.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.backup", targetType: "service", targetId: service.id, outcome: "success", metadata: { scheduleId: created.id, backupId } });
    return reply.code(202).send({ backup: { id: backupId, status: "running", sizeBytes: null, sha256: null, protectedAt: null, error: null, createdAt: new Date().toISOString(), finishedAt: null } });
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/backups/:backupId/restore", {
    schema: { tags: ["Scheduled jobs"], summary: "Restore a paused scheduled workload data directory from an off-node backup", params: SvcParams.extend({ scheduleId: Id, backupId: Id }),
      body: z.object({ confirm: z.literal(true) }), response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.restore");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The scheduled workload node must be connected to restore persistent data.");
    const restoreId = newId();
    const operationId = newId();
    const rows = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx<{ id: string; enabled: boolean; persistent_mount_path: string | null; run_requested_at: Date | null }[]>`
        SELECT id, enabled, persistent_mount_path, run_requested_at FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      if (schedule.enabled) throw new ApiError(409, "schedule_must_be_paused", "Keep the schedule paused until the restore succeeds and you have checked the data.");
      if (!schedule.persistent_mount_path) throw new ApiError(409, "schedule_has_no_data", "This schedule no longer has a persistent data path.");
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${schedule.id} AND status IN ('queued','running') LIMIT 1`;
      const [busy] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${schedule.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${schedule.id} AND status = 'pending' LIMIT 1`;
      if (active || busy || schedule.run_requested_at) throw new ApiError(409, "schedule_data_busy", "Wait for any scheduled run, backup, or restore to finish first.");
      const [backup] = await tx<{ id: string; sha256: string; storage_key: string }[]>`
        SELECT id, sha256, storage_key FROM service_schedule_backups WHERE id = ${req.params.backupId} AND schedule_id = ${schedule.id} AND status = 'succeeded' FOR UPDATE`;
      if (!backup?.sha256 || !backup.storage_key) throw notFound("Completed off-node backup");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${service.node_id!}, 'service.schedule.restore', ${tx.json({ serviceId: service.id, scheduleId: schedule.id, backupId: backup.id, restoreId, sha256: backup.sha256,
          $inject: { backupStorage: { serviceId: service.id, scheduleId: schedule.id, backupId: backup.id, action: "download", storageKey: backup.storage_key } } } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_schedule_restores (id, schedule_id, backup_id, operation_id) VALUES (${restoreId}, ${schedule.id}, ${backup.id}, ${operationId})`;
      return { scheduleId: schedule.id, backupId: backup.id };
    });
    await bus().publish(service.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.restore", targetType: "service", targetId: service.id, outcome: "success", metadata: { ...rows, restoreId, currentDataMayBeReplaced: true } });
    return reply.code(202).send({ restoreId });
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/restore-from-backup", {
    schema: { tags: ["Scheduled jobs"], summary: "Recover scheduled-workload persistent data from an off-node backup onto another node", params: SvcParams.extend({ scheduleId: Id }),
      body: z.object({ sourceBackupId: Id, confirm: z.literal(true), sourceQuiesced: z.literal(true) }),
      response: { 202: z.object({ restoreId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const targetService = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, targetService.id, "backups.restore");
    if (!targetService.node_id || !targetService.node_connected) throw new ApiError(409, "target_node_offline", "The recovery workload node must be connected.");
    const [source] = await sql<{
      id: string; schedule_id: string; service_id: string; backup_node_id: string; backup_node_connected: boolean | null; service_node_id: string | null; sha256: string | null; storage_key: string | null;
    }[]>`
      SELECT b.id, b.schedule_id, j.service_id, o.node_id AS backup_node_id, n.connection_state = 'connected' AS backup_node_connected,
             s.node_id AS service_node_id, b.sha256, b.storage_key
      FROM service_schedule_backups b JOIN service_schedules j ON j.id = b.schedule_id
      JOIN services s ON s.id = j.service_id JOIN operations o ON o.id = b.operation_id LEFT JOIN nodes n ON n.id = o.node_id
      WHERE b.id = ${req.body.sourceBackupId} AND s.organization_id = ${req.params.orgId}
        AND s.deleted_at IS NULL AND b.status = 'succeeded'`;
    if (!source?.sha256 || !source.storage_key) throw notFound("Completed off-node scheduled-workload backup");
    if (!source.service_node_id || source.service_node_id !== source.backup_node_id) throw new ApiError(409, "source_location_changed", "The source service has moved since this backup was created. Use a backup from its current node or perform recovery from the original source placement.");
    if (source.service_id === targetService.id) throw new ApiError(409, "recovery_target_same_service", "Choose a recovery service on a different node so the original data remains available for rollback.");
    await requireServiceAccess(auth, req.params.orgId, source.service_id, "backups.restore");
    if (source.backup_node_id === targetService.node_id) throw new ApiError(409, "recovery_target_same_node", "Choose a recovery service on a different node.");
    const restoreId = newId();
    const operationId = newId();
    let sourceNodeConnected = source.backup_node_connected;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const serviceIds = [...new Set([source.service_id, targetService.id])].sort();
      const serviceStates = await tx<{ id: string; node_id: string | null; node_connected: boolean | null }[]>`
        SELECT s.id, s.node_id, n.connection_state = 'connected' AS node_connected FROM services s
        LEFT JOIN nodes n ON n.id = s.node_id WHERE s.id = ANY(${serviceIds}::uuid[]) AND s.deleted_at IS NULL ORDER BY s.id FOR UPDATE OF s`;
      const sourceState = serviceStates.find((row) => row.id === source.service_id);
      const targetState = serviceStates.find((row) => row.id === targetService.id);
      if (!sourceState || !targetState) throw notFound("Source or recovery service");
      if (sourceState.node_id !== source.backup_node_id) throw new ApiError(409, "source_location_changed", "The source service moved while recovery was being prepared.");
      if (targetState.node_id !== targetService.node_id || !targetState.node_id || !targetState.node_connected) throw new ApiError(409, "target_node_offline", "The recovery service changed nodes or its node is offline.");
      if (source.backup_node_id === targetState.node_id) throw new ApiError(409, "recovery_target_same_node", "Choose a recovery service on a different node.");
      sourceNodeConnected = sourceState.node_connected;
      const scheduleIds = [...new Set([source.schedule_id, req.params.scheduleId])].sort();
      const locked = await tx<{ id: string; service_id: string; enabled: boolean; persistent_mount_path: string | null; run_requested_at: Date | null }[]>`
        SELECT id, service_id, enabled, persistent_mount_path, run_requested_at FROM service_schedules
        WHERE id = ANY(${scheduleIds}::uuid[]) ORDER BY id FOR UPDATE`;
      const sourceSchedule = locked.find((row) => row.id === source.schedule_id && row.service_id === source.service_id);
      const targetSchedule = locked.find((row) => row.id === req.params.scheduleId && row.service_id === targetService.id);
      if (!targetSchedule) throw notFound("Recovery scheduled job");
      if (!targetSchedule.persistent_mount_path) throw new ApiError(409, "target_has_no_data", "The recovery scheduled job needs a persistent data path.");
      if (targetSchedule.enabled) throw new ApiError(409, "target_must_be_paused", "Pause the recovery schedule before replacing its persistent data.");
      const [targetBusy] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${targetSchedule.id} AND status IN ('queued','running')
        UNION ALL SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${targetSchedule.id} AND status IN ('running','deleting')
        UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${targetSchedule.id} AND status = 'pending' LIMIT 1`;
      if (targetBusy || targetSchedule.run_requested_at) throw new ApiError(409, "target_data_busy", "Wait for the recovery schedule's active run, backup, or restore to finish.");
      if (!sourceSchedule) throw new ApiError(409, "source_schedule_missing", "The source scheduled job is no longer available.");
      if (sourceNodeConnected) {
        if (sourceSchedule.enabled || sourceSchedule.run_requested_at) throw new ApiError(409, "source_not_quiesced", "Pause the source schedule and clear any queued run before cross-node recovery.");
        const [sourceBusy] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${sourceSchedule.id} AND status IN ('queued','running') LIMIT 1`;
        if (sourceBusy) throw new ApiError(409, "source_not_quiesced", "Wait for the source scheduled job to become idle before cross-node recovery.");
      } else {
        const [sourceStillRunning] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${sourceSchedule.id} AND status = 'running' LIMIT 1`;
        if (sourceStillRunning) throw new ApiError(409, "source_run_unconfirmed", "Keep the source host fenced and wait for its in-flight run to time out or report completion before recovery.");
        const queued = await tx<{ id: string; operation_id: string }[]>`
          SELECT r.id, r.operation_id FROM service_schedule_runs r JOIN operations o ON o.id = r.operation_id
          WHERE r.schedule_id = ${sourceSchedule.id} AND r.status = 'queued' AND o.status = 'queued' FOR UPDATE OF r, o`;
        if (queued.length) {
          const runIds = queued.map((run) => run.id), operationIds = queued.map((run) => run.operation_id);
          await tx`UPDATE operations SET status = 'cancelled', finished_at = now(), error = 'Cancelled because this scheduled workload was externally fenced for cross-node recovery.'
            WHERE id = ANY(${operationIds}::uuid[]) AND status = 'queued'`;
          await tx`UPDATE service_schedule_runs SET status = 'failed', finished_at = now(), error = 'Cancelled because this scheduled workload was externally fenced for cross-node recovery.'
            WHERE id = ANY(${runIds}::uuid[]) AND status = 'queued'`;
          await tx`DELETE FROM resource_reservations WHERE owner_type = 'scheduled_job_run' AND owner_id = ANY(${runIds}::uuid[])`;
        }
        await tx`UPDATE service_schedules SET enabled = false, run_requested_at = NULL, updated_at = now() WHERE id = ${sourceSchedule.id}`;
      }
      const [liveBackup] = await tx<{ sha256: string | null; storage_key: string | null }[]>`
        SELECT sha256, storage_key FROM service_schedule_backups WHERE id = ${source.id} AND schedule_id = ${sourceSchedule.id} AND status = 'succeeded' FOR UPDATE`;
      if (!liveBackup?.sha256 || !liveBackup.storage_key) throw new ApiError(409, "backup_changed", "The source backup changed while recovery was being prepared.");
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${targetService.node_id!}, 'service.schedule.restore', ${tx.json({
          serviceId: targetService.id, scheduleId: targetSchedule.id, backupId: source.id, restoreId, sha256: liveBackup.sha256,
          $inject: { backupStorage: { serviceId: source.service_id, scheduleId: sourceSchedule.id, backupId: source.id, action: "download", storageKey: liveBackup.storage_key } },
        } as never)}, ${auth.userId}, now() + interval '4 hours')`;
      await tx`INSERT INTO service_schedule_restores (id, schedule_id, backup_id, operation_id)
        VALUES (${restoreId}, ${targetSchedule.id}, ${source.id}, ${operationId})`;
    });
    await bus().publish(targetService.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.backup.restore.cross_node", targetType: "service", targetId: targetService.id,
      outcome: "success", metadata: { sourceServiceId: source.service_id, sourceScheduleId: source.schedule_id, sourceBackupId: source.id, targetScheduleId: req.params.scheduleId,
        sourceNodeId: source.backup_node_id, targetNodeId: targetService.node_id, sourceNodeConnected, sourceQuiesced: req.body.sourceQuiesced, currentTargetDataMayBeReplaced: true } });
    return reply.code(202).send({ restoreId });
  });

  app.put("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/backups/:backupId/protection", {
    schema: { tags: ["Scheduled jobs"], summary: "Protect or release an off-node scheduled workload recovery point from automatic retention", params: SvcParams.extend({ scheduleId: Id, backupId: Id }),
      body: z.object({ protected: z.boolean() }), response: { 200: z.object({ protectedAt: z.string().nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx`SELECT id FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      const [backup] = await tx<{ status: string; storage_key: string | null }[]>`
        SELECT status, storage_key FROM service_schedule_backups WHERE id = ${req.params.backupId} AND schedule_id = ${schedule.id} FOR UPDATE`;
      if (!backup) throw notFound("Backup");
      if (backup.status !== "succeeded" || !backup.storage_key) throw new ApiError(409, "backup_not_protectable", "Only completed off-node backups can be protected.");
      const [updated] = await tx<{ protected_at: Date | null }[]>`
        UPDATE service_schedule_backups SET protected_at = CASE WHEN ${req.body.protected} THEN coalesce(protected_at, now()) ELSE NULL END,
          protected_by = CASE WHEN ${req.body.protected} THEN coalesce(protected_by, ${auth.userId}) ELSE NULL END
        WHERE id = ${req.params.backupId} RETURNING protected_at`;
      return updated!.protected_at;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: req.body.protected ? "service.schedule.backup.protect" : "service.schedule.backup.release", targetType: "service", targetId: service.id,
      outcome: "success", metadata: { scheduleId: req.params.scheduleId, backupId: req.params.backupId } });
    return { protectedAt: iso(result) };
  });

  app.delete("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/backups/:backupId", {
    schema: { tags: ["Scheduled jobs"], summary: "Delete an off-node scheduled workload backup", params: SvcParams.extend({ scheduleId: Id, backupId: Id }),
      response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    if (!service.node_id || !service.node_connected) throw new ApiError(409, "node_offline", "The workload node must be connected to delete its backup object.");
    const operationId = newId();
    const [backup] = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx`SELECT id FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${schedule.id} AND status IN ('queued','running') LIMIT 1`;
      if (active) throw new ApiError(409, "schedule_running", "Wait for the scheduled command to finish before deleting its backup.");
      const [b] = await tx<{ id: string; storage_key: string | null; status: string; protected_at: Date | null }[]>`
        SELECT b.id, b.storage_key, b.status, b.protected_at FROM service_schedule_backups b JOIN service_schedules j ON j.id = b.schedule_id
        WHERE b.id = ${req.params.backupId} AND b.schedule_id = ${req.params.scheduleId} AND j.service_id = ${service.id} FOR UPDATE OF b`;
      if (!b || b.status === "deleted") throw notFound("Backup");
      if (b.status === "running" || b.status === "deleting") throw new ApiError(409, "backup_in_progress", "Wait for this backup operation to finish.");
      if (b.protected_at) throw new ApiError(409, "backup_protected", "Release this recovery point before deleting it.");
      const [restore] = await tx`SELECT 1 FROM service_schedule_restores WHERE backup_id = ${b.id} AND status = 'pending' LIMIT 1`;
      if (restore) throw new ApiError(409, "restore_in_progress", "This backup is being restored.");
      if (!b.storage_key) throw new ApiError(409, "backup_object_unknown", "This backup has no recorded object key and cannot be safely deleted. Keep the record for operator review.");
      if (!service.node_id) throw new ApiError(409, "node_offline", "The workload has no connected node to handle backup deletion.");
      await tx`UPDATE service_schedule_backups SET status = 'deleting' WHERE id = ${b.id}`;
      await tx`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
        VALUES (${operationId}, ${service.node_id}, 'service.schedule.backup.delete', ${tx.json({ serviceId: service.id, scheduleId: req.params.scheduleId, backupId: b.id,
          ...(b.storage_key ? { $inject: { backupStorage: { serviceId: service.id, scheduleId: req.params.scheduleId, backupId: b.id, action: "delete", storageKey: b.storage_key } } } : {}) } as never)}, ${auth.userId}, now() + interval '1 hour')`;
      await tx`UPDATE service_schedule_backups SET cleanup_operation_id = ${operationId} WHERE id = ${b.id}`;
      return [b];
    });
    await bus().publish(service.node_id, { type: "dispatch" });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.backup.delete", targetType: "service", targetId: service.id, outcome: "success", metadata: { scheduleId: req.params.scheduleId, backupId: backup!.id } });
    return noContent(reply);
  });

  app.put("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId/backup-schedule", {
    schema: { tags: ["Scheduled jobs"], summary: "Configure automatic off-node backups for persistent scheduled-workload data", params: SvcParams.extend({ scheduleId: Id }),
      body: z.object({ enabled: z.boolean(), intervalHours: z.union([z.literal(24), z.literal(168)]), retentionCount: z.number().int().min(1).max(100) }),
      response: { 200: ScheduleBackupScheduleOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const service = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, service.id, "backups.manage");
    const backupConfig = req.body.enabled ? await getBackupStorage(sql, mk) : null;
    if (req.body.enabled && !backupConfig) throw new ApiError(409, "backup_storage_missing", "Configure off-node backup storage in Settings → Backup storage first.");
    const updated = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx<{ id: string; persistent_mount_path: string | null }[]>`
        SELECT id, persistent_mount_path FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${service.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      if (req.body.enabled && !schedule.persistent_mount_path) throw new ApiError(409, "schedule_has_no_data", "Add a persistent data path before enabling automatic backups.");
      const nextRunAt = req.body.enabled ? new Date(Date.now() + req.body.intervalHours * 60 * 60 * 1000) : null;
      const [row] = await tx<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null; last_error: string | null }[]>`
        INSERT INTO service_schedule_backup_schedules (schedule_id, enabled, interval_hours, retention_count, storage_prefix, next_run_at, last_error, updated_by)
        VALUES (${schedule.id}, ${req.body.enabled}, ${req.body.intervalHours}, ${req.body.retentionCount}, ${backupConfig?.prefix ?? ""}, ${nextRunAt}, NULL, ${auth.userId})
        ON CONFLICT (schedule_id) DO UPDATE SET enabled = EXCLUDED.enabled, interval_hours = EXCLUDED.interval_hours,
          retention_count = EXCLUDED.retention_count, storage_prefix = CASE WHEN EXCLUDED.enabled THEN EXCLUDED.storage_prefix ELSE service_schedule_backup_schedules.storage_prefix END,
          next_run_at = EXCLUDED.next_run_at, last_error = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING enabled, interval_hours, retention_count, next_run_at, last_error`;
      return row!;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.backup_schedule.update", targetType: "service", targetId: service.id, outcome: "success", metadata: { scheduleId: req.params.scheduleId, enabled: updated.enabled, intervalHours: updated.interval_hours, retentionCount: updated.retention_count } });
    return { enabled: updated.enabled, intervalHours: updated.interval_hours, retentionCount: updated.retention_count, nextRunAt: iso(updated.next_run_at), lastError: updated.last_error };
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs", {
    schema: { tags: ["Scheduled jobs"], summary: "Schedule a command against the service's current immutable image using a local time zone", params: SvcParams,
      body: z.object({ name: z.string().trim().min(2).max(80), cron: z.string().trim().min(9).max(100), timeZone: TimeZone.default("UTC"), command: z.string().trim().min(1).max(1000), timeoutSeconds: z.number().int().min(10).max(3600).default(600), maxConcurrentRuns: z.number().int().min(1).max(10).default(1), persistentMountPath: z.string().trim().max(240).nullable().optional(), persistentDataLimitBytes: z.number().int().min(67108864).max(1099511627776).nullable().optional(), persistentDataLimitInodes: z.number().int().min(1000).max(10000000).nullable().optional(), enabled: z.boolean().default(true) })
        .refine((body) => body.maxConcurrentRuns === 1 || !body.persistentMountPath, { path: ["maxConcurrentRuns"], message: "Persistent data schedules must use a concurrency limit of 1." }),
      response: { 201: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
    if (!["web_application", "static_site", "background_worker", "scheduled_job"].includes(s.kind)) throw new ApiError(409, "unsupported_schedule_target", "Scheduled commands can only target deployable application workloads.");
    if (!s.current_revision_id || !s.node_id) throw new ApiError(409, "service_not_deployed", "Deploy the service before adding scheduled commands.");
    validatePersistentMountPath(req.body.persistentMountPath);
    const dataLimitBytes = req.body.persistentDataLimitBytes !== undefined ? req.body.persistentDataLimitBytes : (req.body.persistentMountPath ? 10 * 1024 * 1024 * 1024 : null);
    const dataLimitInodes = req.body.persistentDataLimitInodes !== undefined ? req.body.persistentDataLimitInodes : (req.body.persistentMountPath ? 100_000 : null);
    if ((dataLimitBytes == null) !== (dataLimitInodes == null) || (dataLimitBytes != null && !req.body.persistentMountPath)) throw new ApiError(400, "invalid_persistent_quota", "Configure both byte and inode limits for a persistent data path.");
    if (dataLimitBytes != null) await ensurePersistentQuotaSupport(s.node_id);
    let nextRunAt: Date;
    try { nextRunAt = nextCronRun(req.body.cron, new Date(), req.body.timeZone); }
    catch (err) { throw new ApiError(400, "invalid_cron", (err as Error).message); }
    const id = newId();
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-schedules:${s.id}`}))`;
        const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedules WHERE service_id = ${s.id}`;
        if ((count?.count ?? 0) >= 10) throw new ApiError(409, "schedule_limit", "A service can have at most 10 scheduled commands.");
        await tx`INSERT INTO service_schedules (id, service_id, name, cron, time_zone, command, timeout_seconds, max_concurrent_runs, persistent_mount_path, persistent_data_limit_bytes, persistent_data_limit_inodes, enabled, next_run_at, created_by)
          VALUES (${id}, ${s.id}, ${req.body.name}, ${req.body.cron}, ${req.body.timeZone}, ${req.body.command}, ${req.body.timeoutSeconds}, ${req.body.maxConcurrentRuns}, ${req.body.persistentMountPath ?? null}, ${dataLimitBytes}, ${dataLimitInodes}, ${req.body.enabled}, ${nextRunAt}, ${auth.userId})`;
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ApiError(409, "schedule_name_taken", "A scheduled job with that name already exists for this service.");
      if ((err as { code?: string }).code === "23514") throw new ApiError(400, "schedule_concurrency_with_volume", "Persistent data schedules must use a concurrency limit of 1.");
      throw err;
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.create", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: req.body.name, cron: req.body.cron } });
    const [j] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${id}`;
    return reply.code(201).send({ id: j!.id, serviceId: j!.service_id, name: j!.name, cron: j!.cron, timeZone: j!.time_zone, command: j!.command, enabled: j!.enabled, timeoutSeconds: j!.timeout_seconds, maxConcurrentRuns: j!.max_concurrent_runs, activeRuns: 0, persistentMountPath: j!.persistent_mount_path, persistentDataLimitBytes: j!.persistent_data_limit_bytes == null ? null : Number(j!.persistent_data_limit_bytes), persistentDataLimitInodes: j!.persistent_data_limit_inodes, nextRunAt: isoReq(j!.next_run_at), runRequestedAt: iso(j!.run_requested_at), createdAt: isoReq(j!.created_at), backupSchedule: null });
  });

  app.patch("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId", {
    schema: { tags: ["Scheduled jobs"], summary: "Update a scheduled command", params: SvcParams.extend({ scheduleId: Id }),
      body: z.object({ name: z.string().trim().min(2).max(80).optional(), cron: z.string().trim().min(9).max(100).optional(), timeZone: TimeZone.optional(), command: z.string().trim().min(1).max(1000).optional(), timeoutSeconds: z.number().int().min(10).max(3600).optional(), maxConcurrentRuns: z.number().int().min(1).max(10).optional(), persistentMountPath: z.string().trim().max(240).nullable().optional(), persistentDataLimitBytes: z.number().int().min(67108864).max(1099511627776).nullable().optional(), persistentDataLimitInodes: z.number().int().min(1000).max(10000000).nullable().optional(), enabled: z.boolean().optional() }),
      response: { 200: ScheduleOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
    const [prior] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id}`;
    if (!prior) throw notFound("Scheduled job");
    const b = req.body;
    validatePersistentMountPath(b.persistentMountPath);
    const maxConcurrentRuns = b.maxConcurrentRuns ?? prior.max_concurrent_runs;
    const persistentMountPath = b.persistentMountPath !== undefined ? b.persistentMountPath : prior.persistent_mount_path;
    const dataLimitBytes = b.persistentDataLimitBytes !== undefined ? b.persistentDataLimitBytes : (prior.persistent_data_limit_bytes == null ? null : Number(prior.persistent_data_limit_bytes));
    const dataLimitInodes = b.persistentDataLimitInodes !== undefined ? b.persistentDataLimitInodes : prior.persistent_data_limit_inodes;
    if (maxConcurrentRuns > 1 && persistentMountPath) throw new ApiError(400, "schedule_concurrency_with_volume", "Persistent data schedules must use a concurrency limit of 1.");
    if ((dataLimitBytes == null) !== (dataLimitInodes == null) || (dataLimitBytes != null && !persistentMountPath)) throw new ApiError(400, "invalid_persistent_quota", "Configure both byte and inode limits for a persistent data path.");
    if (dataLimitBytes != null) {
      if (!s.node_id) throw new ApiError(409, "persistent_quota_node_unavailable", "This service has no assigned node for persistent quota enforcement.");
      await ensurePersistentQuotaSupport(s.node_id);
    }
    if (prior.persistent_mount_path && !persistentMountPath) {
      const [backups] = await sql`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${prior.id} AND status <> 'deleted' LIMIT 1`;
      if (backups) throw new ApiError(409, "schedule_backups_exist", "Delete this schedule's off-node backups before removing its persistent data path.");
    }
    let nextRunAt = prior.next_run_at;
    if (b.cron !== undefined || b.timeZone !== undefined || (b.enabled === true && !prior.enabled)) {
      try { nextRunAt = nextCronRun(b.cron ?? prior.cron, new Date(), b.timeZone ?? prior.time_zone); }
      catch (err) { throw new ApiError(400, "invalid_cron", (err as Error).message); }
    }
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
        const [locked] = await tx`SELECT id FROM service_schedules WHERE id = ${prior.id} FOR UPDATE`;
        if (!locked) throw notFound("Scheduled job");
        if (b.enabled === true) {
          const [busy] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${prior.id} AND status IN ('running','deleting') UNION ALL SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${prior.id} AND status = 'pending' LIMIT 1`;
          if (busy) throw new ApiError(409, "schedule_data_busy", "A backup or restore is in progress. Keep the schedule paused until it finishes.");
        }
        if (prior.persistent_mount_path && !persistentMountPath) {
          const [automatic] = await tx`SELECT 1 FROM service_schedule_backup_schedules WHERE schedule_id = ${prior.id} AND enabled`;
          if (automatic) throw new ApiError(409, "automatic_backups_enabled", "Disable automatic data backups before removing the persistent path.");
          const [backups] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${prior.id} AND status <> 'deleted' LIMIT 1`;
          if (backups) throw new ApiError(409, "schedule_backups_exist", "Delete this schedule's off-node backups before removing its persistent data path.");
        }
        await tx`UPDATE service_schedules SET name = coalesce(${b.name ?? null}, name), cron = coalesce(${b.cron ?? null}, cron), time_zone = coalesce(${b.timeZone ?? null}, time_zone), command = coalesce(${b.command ?? null}, command),
          timeout_seconds = coalesce(${b.timeoutSeconds ?? null}, timeout_seconds), max_concurrent_runs = ${maxConcurrentRuns}, persistent_mount_path = CASE WHEN ${b.persistentMountPath !== undefined} THEN ${b.persistentMountPath ?? null} ELSE persistent_mount_path END,
          persistent_data_limit_bytes = ${dataLimitBytes}, persistent_data_limit_inodes = ${dataLimitInodes},
          enabled = coalesce(${b.enabled ?? null}, enabled), next_run_at = ${nextRunAt}, updated_at = now()
          WHERE id = ${prior.id}`;
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ApiError(409, "schedule_name_taken", "A scheduled job with that name already exists for this service.");
      if ((err as { code?: string }).code === "23514") throw new ApiError(400, "schedule_concurrency_with_volume", "Persistent data schedules must use a concurrency limit of 1.");
      throw err;
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.update", targetType: "service", targetId: s.id, outcome: "success", metadata: { scheduleId: prior.id } });
    const [j] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${prior.id}`;
    const [active] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedule_runs WHERE schedule_id = ${j!.id} AND status IN ('queued','running')`;
    const [backupSchedule] = await sql<{ enabled: boolean; interval_hours: number; retention_count: number; next_run_at: Date | null; last_error: string | null }[]>`SELECT enabled, interval_hours, retention_count, next_run_at, last_error FROM service_schedule_backup_schedules WHERE schedule_id = ${j!.id}`;
    return { id: j!.id, serviceId: j!.service_id, name: j!.name, cron: j!.cron, timeZone: j!.time_zone, command: j!.command, enabled: j!.enabled, timeoutSeconds: j!.timeout_seconds, maxConcurrentRuns: j!.max_concurrent_runs, activeRuns: active?.count ?? 0, persistentMountPath: j!.persistent_mount_path, persistentDataLimitBytes: j!.persistent_data_limit_bytes == null ? null : Number(j!.persistent_data_limit_bytes), persistentDataLimitInodes: j!.persistent_data_limit_inodes, nextRunAt: isoReq(j!.next_run_at), runRequestedAt: iso(j!.run_requested_at), createdAt: isoReq(j!.created_at), backupSchedule: backupSchedule ? { enabled: backupSchedule.enabled, intervalHours: backupSchedule.interval_hours, retentionCount: backupSchedule.retention_count, nextRunAt: iso(backupSchedule.next_run_at), lastError: backupSchedule.last_error } : null };
  });

  app.delete("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId", {
    schema: { tags: ["Scheduled jobs"], summary: "Delete a scheduled command and its run history", params: SvcParams.extend({ scheduleId: Id }), response: { 204: z.null(), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.settings.edit");
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('arcten-scheduled-service-jobs'))`;
      const [schedule] = await tx`SELECT id FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${req.params.scheduleId} AND status IN ('queued','running')`;
      if (active) throw new ApiError(409, "schedule_running", "Wait for the active scheduled run to finish before deleting this schedule.");
      const [backups] = await tx`SELECT 1 FROM service_schedule_backups WHERE schedule_id = ${req.params.scheduleId} AND status <> 'deleted' LIMIT 1`;
      const [restores] = await tx`SELECT 1 FROM service_schedule_restores WHERE schedule_id = ${req.params.scheduleId} AND status = 'pending' LIMIT 1`;
      const [automatic] = await tx`SELECT 1 FROM service_schedule_backup_schedules WHERE schedule_id = ${req.params.scheduleId} AND enabled`;
      if (backups || restores) throw new ApiError(409, "schedule_backups_exist", "Delete off-node backups and finish pending restores before deleting this schedule.");
      if (automatic) throw new ApiError(409, "automatic_backups_enabled", "Disable automatic data backups before deleting this schedule.");
      await tx`DELETE FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id}`;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { scheduleId: req.params.scheduleId } });
    return noContent(reply);
  });

  // ── Domains ─────────────────────────────────────────────────────────────────

  type schedulesRow = { id: string; service_id: string; name: string; cron: string; time_zone: string; command: string; enabled: boolean; timeout_seconds: number; max_concurrent_runs: number; persistent_mount_path: string | null; persistent_data_limit_bytes: string | null; persistent_data_limit_inodes: number | null; next_run_at: Date; run_requested_at: Date | null; created_at: Date };
  type DomRow = { id: string; hostname: string; https: boolean; redirect_to: string | null; exposure: "direct" | "tunnel"; dns_status: "pending" | "verified" | "mismatch"; dns_detail: string | null; dns_checked_at: Date | null; created_at: Date; tunnel_id: string | null };
  const toDomain = (d: DomRow, ip: string | null): z.infer<typeof DomainOut> => ({
    id: d.id, hostname: d.hostname, https: d.https, redirectTo: d.redirect_to, exposure: d.exposure, dnsStatus: d.dns_status, dnsDetail: d.dns_detail,
    dnsCheckedAt: iso(d.dns_checked_at), expectedIp: ip, createdAt: isoReq(d.created_at), tunnelId: d.tunnel_id,
  });
  async function nodeIp(s: SvcRow) {
    if (config.sharedIngressIp) return config.sharedIngressIp;
    if (!s.node_id) return null;
    const [n] = await sql<{ ip: string | null }[]>`SELECT host(public_ip) AS ip FROM nodes WHERE id = ${s.node_id}`;
    return n?.ip ?? null;
  }

  async function domainsResolveToIngress(serviceId: string) {
    if (!config.sharedIngressIp) return false;
    const hosts = await sql<{ hostname: string }[]>`SELECT hostname FROM domains WHERE service_id = ${serviceId}`;
    if (!hosts.length) return false;
    for (const { hostname } of hosts) {
      const a = await dns.resolve4(hostname).catch(() => [] as string[]);
      const aaaa = await dns.resolve6(hostname).catch(() => [] as string[]);
      if (a.length !== 1 || a[0] !== config.sharedIngressIp || aaaa.length) return false;
    }
    return true;
  }

  app.get(
    "/organizations/:orgId/services/:serviceId/domains",
    { schema: { tags: ["Domains"], summary: "Domains routed to this service", params: SvcParams, response: { 200: z.object({ items: z.array(DomainOut) }) } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const ip = await nodeIp(s);
      const rows = await sql<DomRow[]>`SELECT * FROM domains WHERE service_id = ${s.id} ORDER BY created_at`;
      return { items: rows.map((d) => toDomain(d, ip)) };
    },
  );

  // Every hop a request takes to reach this service, with the addresses and ports Arcten uses, so a
  // broken route can be checked by hand: Cloudflare's tunnel rule → tunnel origin → node edge → container.
  const RoutingOut = z.object({
    node: z.object({ name: z.string().nullable(), publicIp: z.string().nullable(), connected: z.boolean() }),
    edge: z.object({ httpPort: z.number().nullable(), httpsPort: z.number().nullable() }),
    sharedIngress: z.object({ ip: z.string(), sourceIp: z.string().nullable() }).nullable(),
    live: z.object({ checked: z.boolean(), error: z.string().nullable(), container: z.string().nullable(), upstream: z.string().nullable(),
      routes: z.array(z.object({ hostname: z.string(), entryPoints: z.array(z.string()) })) }),
    tunnels: z.array(z.object({
      hostname: z.string(), tunnelName: z.string().nullable(), tunnelId: z.string().nullable(),
      /** Origin saved in Arcten for this tunnel (used for new routes). */
      origin: z.string().nullable(),
      /** What Cloudflare's tunnel configuration actually sends this hostname to, read live. */
      cloudflareService: z.string().nullable(), cloudflareHostHeader: z.string().nullable(), error: z.string().nullable(),
    })),
  });
  app.get(
    "/organizations/:orgId/services/:serviceId/routing",
    { schema: { tags: ["Domains"], summary: "The addresses and ports each hop uses to reach this service, for checking a route by hand", params: SvcParams, response: { 200: RoutingOut, 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
      const [n] = s.node_id ? await sql<{ ip: string | null }[]>`SELECT host(public_ip) AS ip FROM nodes WHERE id = ${s.node_id}` : [];
      const [edgeRow] = await sql<{ value: { httpPort?: number; httpsPort?: number } }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;

      const live: z.infer<typeof RoutingOut>["live"] = { checked: false, error: null, container: null, upstream: null, routes: [] };
      if (!s.node_id) live.error = "This service isn't placed on a node.";
      else if (!s.node_connected) live.error = "The node is offline, so the live route can't be read.";
      else {
        const opId = await queueOp(s.node_id, "service.route_info", { serviceId: s.id }, auth.userId, 20);
        live.error = "The node didn't answer in time.";
        for (let i = 0; i < 40; i++) {
          const [o] = await sql<{ status: string; result: { container: string | null; upstream: string | null; routes: { hostname: string; entryPoints: string[] }[] } | null; error: string | null }[]>`
            SELECT status, result, error FROM operations WHERE id = ${opId}`;
          if (o?.status === "succeeded") { Object.assign(live, { checked: true, error: null, container: o.result?.container ?? null, upstream: o.result?.upstream ?? null, routes: o.result?.routes ?? [] }); break; }
          if (o?.status === "failed") { live.error = /Unsupported operation/.test(o.error ?? "") ? "The node's agent is too old to report its routes. Update it." : o.error ?? "The node couldn't read its routes."; break; }
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      const rows = await sql<{ hostname: string; tunnel_id: string | null }[]>`SELECT hostname, tunnel_id FROM domains WHERE service_id = ${s.id} AND exposure = 'tunnel' ORDER BY created_at`;
      const cfg = rows.length ? await getCloudflareConfig(sql, mk).catch(() => null) : null;
      const cf = cfg ? new Cloudflare(cfg.apiToken) : null;
      const configs = new Map<string, Promise<{ ingress?: { hostname?: string; service: string; originRequest?: Record<string, unknown> }[] }>>();
      const tunnels = await Promise.all(rows.map(async (d) => {
        const t = await getTunnelSettings(sql, d.tunnel_id);
        const base = { hostname: d.hostname, tunnelName: t?.tunnelName ?? null, tunnelId: t?.tunnelId ?? d.tunnel_id, origin: t?.origin ?? null, cloudflareService: null, cloudflareHostHeader: null };
        if (!t) return { ...base, error: "This tunnel isn't set up in Arcten any more." };
        if (!cf) return { ...base, error: "Cloudflare isn't connected, so the live tunnel rule can't be read." };
        const key = `${t.accountId}/${t.tunnelId}`;
        if (!configs.has(key)) configs.set(key, cf.tunnelConfig(t.accountId, t.tunnelId));
        try {
          const rule = ((await configs.get(key)!).ingress ?? []).find((r) => r.hostname?.toLowerCase() === d.hostname);
          if (!rule) return { ...base, error: "Cloudflare's tunnel configuration has no rule for this hostname, so the catch-all answers (usually 404)." };
          const hh = rule.originRequest?.httpHostHeader;
          return { ...base, cloudflareService: rule.service, cloudflareHostHeader: typeof hh === "string" ? hh : null, error: null };
        } catch (e) {
          return { ...base, error: `Couldn't read the tunnel configuration from Cloudflare: ${(e as Error).message}` };
        }
      }));

      return {
        node: { name: s.node_name, publicIp: n?.ip ?? null, connected: !!s.node_connected },
        edge: { httpPort: edgeRow?.value.httpPort ?? null, httpsPort: edgeRow?.value.httpsPort ?? null },
        sharedIngress: config.sharedIngressIp ? { ip: config.sharedIngressIp, sourceIp: config.ingressSourceIp ?? null } : null,
        live, tunnels,
      };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/domains",
    {
      schema: {
        tags: ["Domains"], summary: "Add a domain. Routing updates immediately if the service is deployed.",
        params: SvcParams, body: z.object({ hostname: Hostname, https: z.boolean().default(true), redirectTo: Hostname.nullable().default(null), exposure: z.enum(["direct", "tunnel"]).default("direct"),
          tunnelId: z.string().uuid().optional() }),
        response: { 201: DomainOut, 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "domains.manage");
      if (s.kind === "background_worker") throw new ApiError(409, "worker_domains_unsupported", "Background workers cannot be assigned public domains.");
      await assertServiceNotRecovering(s.id);
      const id = newId();
      const tunnel = req.body.exposure === "tunnel";
      const [taken] = await sql`SELECT 1 FROM domains WHERE hostname = ${req.body.hostname}`;
      if (taken) throw new ApiError(409, "domain_taken", `${req.body.hostname} is already routed to a service.`);
      // Through a tunnel Cloudflare terminates HTTPS, so the ingress serves the name over plain HTTP.
      const published = tunnel ? await publishThroughTunnel(sql, mk, req.body.hostname, req.body.tunnelId) : null;
      try {
        await sql`INSERT INTO domains (id, service_id, hostname, https, redirect_to, exposure, tunnel_zone_id, tunnel_dns_record_id, tunnel_id, dns_status, dns_detail)
                  VALUES (${id}, ${s.id}, ${req.body.hostname}, ${tunnel ? false : req.body.https}, ${req.body.redirectTo}, ${req.body.exposure},
                          ${published?.zoneId ?? null}, ${published?.recordId ?? null}, ${published?.tunnelId ?? null}, ${tunnel ? "verified" : "pending"}, ${tunnel ? "Published through Cloudflare Tunnel." : null})`;
      } catch (err) {
        if (published) await unpublishFromTunnel(sql, mk, req.body.hostname, published.zoneId, published.recordId, published.tunnelId).catch(() => {});
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "domain_taken", `${req.body.hostname} is already routed to a service.`);
        throw err;
      }
      await pushRoutes(s, auth.userId);
      await audit(sql, req, { organizationId: req.params.orgId, action: "domain.add", targetType: "service", targetId: s.id, outcome: "success", metadata: { hostname: req.body.hostname, exposure: req.body.exposure } });
      const [d] = await sql<DomRow[]>`SELECT * FROM domains WHERE id = ${id}`;
      return reply.code(201).send(toDomain(d!, await nodeIp(s)));
    },
  );

  app.delete(
    "/organizations/:orgId/services/:serviceId/domains/:domainId",
    { schema: { tags: ["Domains"], summary: "Remove a domain", params: SvcParams.extend({ domainId: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "domains.manage");
      await assertServiceNotRecovering(s.id);
      const [existing] = await sql<{ hostname: string; exposure: string; tunnel_zone_id: string | null; tunnel_dns_record_id: string | null; tunnel_id: string | null }[]>`
        SELECT hostname, exposure, tunnel_zone_id, tunnel_dns_record_id, tunnel_id FROM domains WHERE id = ${req.params.domainId} AND service_id = ${s.id}`;
      if (!existing) throw notFound("Domain");
      if (existing.exposure === "tunnel") await unpublishFromTunnel(sql, mk, existing.hostname, existing.tunnel_zone_id, existing.tunnel_dns_record_id, existing.tunnel_id);
      const r = await sql`DELETE FROM domains WHERE id = ${req.params.domainId} AND service_id = ${s.id} RETURNING hostname`;
      if (!r.length) throw notFound("Domain");
      await pushRoutes(s, auth.userId);
      await audit(sql, req, { organizationId: req.params.orgId, action: "domain.remove", targetType: "service", targetId: s.id, outcome: "success", metadata: { hostname: r[0]!.hostname } });
      return noContent(reply);
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/domains/:domainId/repair-tunnel",
    {
      schema: {
        tags: ["Domains"], summary: "Re-add a missing Cloudflare Tunnel ingress rule for this domain",
        params: SvcParams.extend({ domainId: Id }),
        response: { 200: z.object({ repaired: z.boolean() }), 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "domains.manage");
      const [d] = await sql<{ hostname: string; exposure: string; tunnel_id: string | null }[]>`
        SELECT hostname, exposure, tunnel_id FROM domains WHERE id = ${req.params.domainId} AND service_id = ${s.id}`;
      if (!d) throw notFound("Domain");
      if (d.exposure !== "tunnel") throw new ApiError(409, "not_tunnel", "This domain isn't published through a tunnel.");
      const repaired = await repairTunnelRule(sql, mk, d.hostname, d.tunnel_id);
      if (repaired) {
        await audit(sql, req, { organizationId: req.params.orgId, action: "domain.repair_tunnel", targetType: "service", targetId: s.id, outcome: "success", metadata: { hostname: d.hostname } });
      }
      return { repaired };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/domains/:domainId/verify",
    { schema: { tags: ["Domains"], summary: "Check that the domain's DNS points at the service's node", params: SvcParams.extend({ domainId: Id }), response: { 200: DomainOut, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const s = await load(req.params.orgId, req.params.serviceId);
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
      const [d] = await sql<DomRow[]>`SELECT * FROM domains WHERE id = ${req.params.domainId} AND service_id = ${s.id}`;
      if (!d) throw notFound("Domain");
      const ip = await nodeIp(s);
      let status: DomRow["dns_status"] = "pending";
      let detail: string;
      try {
        const addrs = [...(await dns.resolve4(d.hostname).catch(() => [])), ...(await dns.resolve6(d.hostname).catch(() => []))];
        if (!addrs.length) detail = "No A/AAAA records found yet.";
        else if (!ip) detail = `Resolves to ${addrs.join(", ")}. Set the node's public IP to verify.`;
        else if (addrs.includes(ip)) { status = "verified"; detail = `Resolves to ${ip}.`; }
        else if (await allCloudflareAddresses(sql, addrs)) {
          // Proxied through Cloudflare: public DNS shows Cloudflare's edge, so check the record itself.
          const rec = await proxiedRecordTargets(sql, mk, d.hostname).catch(() => null);
          if (rec?.targets.includes(ip)) { status = "verified"; detail = `Proxied by Cloudflare; the record points at ${ip}.`; }
          else if (rec?.targets.length) { status = "mismatch"; detail = `Proxied by Cloudflare, but the record points at ${rec.targets.join(", ")}, expected ${ip}.`; }
          else detail = "Proxied by Cloudflare, so public DNS shows Cloudflare's addresses. Connect Cloudflare (Settings → Integrations) with access to this zone so Arcten can check where the record points.";
        }
        else { status = "mismatch"; detail = `Resolves to ${addrs.join(", ")}, expected ${ip}.`; }
      } catch (e) {
        detail = `DNS lookup failed: ${(e as Error).message}`;
      }
      await sql`UPDATE domains SET dns_status = ${status}, dns_detail = ${detail}, dns_checked_at = now() WHERE id = ${d.id}`;
      const [u] = await sql<DomRow[]>`SELECT * FROM domains WHERE id = ${d.id}`;
      return toDomain(u!, ip);
    },
  );

  // ── Edge settings (platform) ────────────────────────────────────────────────

  const Edge = z.object({ image: z.string().min(3).max(200), httpPort: z.number().int().min(1).max(65535), httpsPort: z.number().int().min(1).max(65535),
    acmeEmail: z.string().email().nullable(), acmeStaging: z.boolean(),
    rateLimitAverage: z.number().int().min(0).max(100_000), rateLimitBurst: z.number().int().min(1).max(100_000) });
  // The stored settings, as saved. (edgeSettings() is what nodes get: with shared ingress, node edges
  // don't issue certificates, so it drops the ACME email there. Returning that here made a saved
  // email look like it never saved.)
  const EdgeOut = Edge.extend({ sharedIngress: z.boolean() });
  async function storedEdge() {
    const [row] = await sql<{ value: z.infer<typeof Edge> }[]>`SELECT value FROM platform_settings WHERE key = 'edge'`;
    const v = row!.value;
    return { ...v, acmeEmail: v.acmeEmail ?? null, acmeStaging: !!v.acmeStaging, rateLimitAverage: v.rateLimitAverage ?? 1000, rateLimitBurst: v.rateLimitBurst ?? 2000, sharedIngress: !!config.sharedIngressIp };
  }
  app.get("/settings/edge", { schema: { tags: ["Settings"], summary: "Edge proxy settings", response: { 200: EdgeOut } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    return storedEdge();
  });
  app.put("/settings/edge", { schema: { tags: ["Settings"], summary: "Update edge proxy settings (applies on next deploy/route change per node)", body: Edge, response: { 200: EdgeOut } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    await sql`UPDATE platform_settings SET value = ${sql.json(req.body as never)}, updated_at = now() WHERE key = 'edge'`;
    await audit(sql, req, { action: "settings.edge.update", targetType: "platform", outcome: "success", metadata: req.body });
    return storedEdge();
  });

  // ── Additional service ports ────────────────────────────────────────────────

  const PortParams = SvcParams;
  const PortProtocol = z.enum(["tcp", "udp"]);
  const PortExposure = z.enum(["public", "private"]);
  const PortOut = z.object({ id: Id, label: z.string(), protocol: PortProtocol, hostPort: z.number(), containerPort: z.number(), exposure: PortExposure, pendingDelete: z.boolean() });
  const portRows = (serviceId: string, nodeId: string | null) => sql<{ id: string; label: string; protocol: "tcp" | "udp"; port: number; container_port: number; exposure: "public" | "private"; pending_delete: boolean }[]>`
    SELECT id, label, protocol, port, container_port, exposure, pending_delete
    FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${serviceId} AND node_id = ${nodeId} ORDER BY protocol, port`;
  const queuePortConfig = async (serviceId: string, userId: string, revisionId: string | null) => {
    if (!revisionId) return null; // First deploy will include the active allocations.
    try { return (await createDeployment(serviceId, "config", userId, { fromRevisionId: revisionId })).id; }
    catch (error) {
      if ((error as { code?: string }).code === "23505") throw new ApiError(409, "deployment_active", "Wait for the active deployment to finish before changing service ports.");
      throw error;
    }
  };

  app.get("/organizations/:orgId/services/:serviceId/ports", {
    schema: { tags: ["Ports"], summary: "List additional TCP/UDP service ports", params: PortParams,
      response: { 200: z.object({ ports: z.array(PortOut) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "service.view");
    return { ports: (await portRows(s.id, s.node_id)).map((p) => ({ id: p.id, label: p.label, protocol: p.protocol, hostPort: p.port, containerPort: p.container_port, exposure: p.exposure, pendingDelete: p.pending_delete })) };
  });

  app.post("/organizations/:orgId/services/:serviceId/ports", {
    schema: { tags: ["Ports"], summary: "Allocate an additional service port and queue a config deployment", params: PortParams,
      body: z.object({ protocol: PortProtocol, hostPort: z.number().int().min(1024).max(65535).optional(), containerPort: z.number().int().min(1).max(65535), exposure: PortExposure.default("private"), label: z.string().max(80).default("") }),
      response: { 201: z.object({ id: Id, hostPort: z.number(), deploymentId: Id.nullable() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "ports.allocate");
    if (s.current_revision_id) await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
    if (!s.node_id) throw new ApiError(409, "not_placed", "Deploy the service once so it is placed on a node before allocating ports.");
    if (s.kind === "scheduled_job") throw new ApiError(409, "scheduled_job_ports_unsupported", "Scheduled jobs are isolated, short-lived runs and cannot publish host ports.");
    const b = req.body;
    const id = newId();
    let hostPort = 0;
    const live = await livePortsInUse(sql, (n) => bus().publish(n, { type: "dispatch" }), s.node_id, auth.userId);
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM services WHERE id = ${s.id} FOR UPDATE`;
        const count = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM port_allocations WHERE owner_type = 'service' AND owner_id = ${s.id}`;
        if ((count[0]?.n ?? 0) >= 10) throw new ApiError(409, "port_quota", "A service may have at most 10 additional ports.");
        const used = new Set((await tx<{ port: number }[]>`SELECT port FROM port_allocations WHERE node_id = ${s.node_id} AND protocol = ${b.protocol}`).map((x) => x.port));
        hostPort = b.hostPort ?? 0;
        const conflict = hostPort ? portConflict(hostPort, b.protocol, used, live, "this node") : null;
        if (conflict) throw new ApiError(409, "port_in_use", conflict);
        if (!hostPort) hostPort = firstFreePort(30000, 40000, b.protocol, used, live) ?? 0;
        if (!hostPort) throw new ApiError(409, "no_port", "No free port in the automatic range on this node.");
        await tx`INSERT INTO port_allocations (id, node_id, port, protocol, owner_type, owner_id, label, container_port, exposure)
                 VALUES (${id}, ${s.node_id}, ${hostPort}, ${b.protocol}, 'service', ${s.id}, ${b.label}, ${b.containerPort}, ${b.exposure})`;
      });
      const deploymentId = await queuePortConfig(s.id, auth.userId, s.current_revision_id);
      await audit(sql, req, { organizationId: req.params.orgId, action: "port.allocate", targetType: "port_allocation", targetId: id, outcome: "success", metadata: { serviceId: s.id, protocol: b.protocol, hostPort, containerPort: b.containerPort, exposure: b.exposure } });
      return reply.code(201).send({ id, hostPort, deploymentId });
    } catch (error) {
      await sql`DELETE FROM port_allocations WHERE id = ${id}`.catch(() => {});
      if ((error as { code?: string }).code === "23505") throw new ApiError(409, "port_in_use", `${b.protocol.toUpperCase()} port ${hostPort} is already allocated on this node.`);
      throw error;
    }
  });

  app.delete("/organizations/:orgId/services/:serviceId/ports/:portId", {
    schema: { tags: ["Ports"], summary: "Release an additional service port after config deployment", params: PortParams.extend({ portId: Id }),
      response: { 200: z.object({ deploymentId: Id.nullable() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await load(req.params.orgId, req.params.serviceId);
    await requireServiceAccess(auth, req.params.orgId, s.id, "ports.allocate");
    if (s.current_revision_id) await requireServiceAccess(auth, req.params.orgId, s.id, "service.deploy");
    const [port] = await sql<{ id: string; port: number; protocol: "tcp" | "udp" }[]>`UPDATE port_allocations SET pending_delete = true
      WHERE id = ${req.params.portId} AND owner_type = 'service' AND owner_id = ${s.id} AND NOT pending_delete RETURNING id, port, protocol`;
    if (!port) throw notFound("Port allocation");
    try {
      if (!s.current_revision_id) await sql`DELETE FROM port_allocations WHERE id = ${port.id}`;
      const deploymentId = await queuePortConfig(s.id, auth.userId, s.current_revision_id);
      await audit(sql, req, { organizationId: req.params.orgId, action: "port.release", targetType: "port_allocation", targetId: port.id, outcome: "success", metadata: { serviceId: s.id, hostPort: port.port, protocol: port.protocol } });
      return { deploymentId };
    } catch (error) {
      await sql`UPDATE port_allocations SET pending_delete = false WHERE id = ${port.id}`;
      throw error;
    }
  });

  void config;
};
