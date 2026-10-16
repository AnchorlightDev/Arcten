import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { promises as dns } from "node:dns";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasAccess } from "../access.js";
import { ApiError, demand, ErrorBody, forbidden, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { can } from "../rbac.js";
import { isValidTimeZone, nextCronRun } from "../cron.js";
import { place } from "../scheduler.js";
import { Id, iso, isoReq } from "../schemas.js";
import { newId, slugify } from "../security.js";
import { openValue, sealValue } from "../secrets.js";
import { toCapacity } from "./nodes.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const ServiceSlug = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/, "Lowercase letters, numbers and hyphens (max 40).");
const Hostname = z.string().trim().toLowerCase().regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter a full hostname such as app.example.com");
const RelPath = z.string().trim().min(1).max(200).refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "Relative path inside the repository");
const EnvKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Letters, digits and underscores; can't start with a digit");
const RESERVED_ENV = new Set(["PORT", "HOSTNAME", "PATH", "HOME"]);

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

const ServiceStatus = z.enum(["deploying", "running", "stopped", "failed", "unknown", "never_deployed", "node_offline"]);

const ServiceOut = z.object({
  id: Id, projectId: Id, projectName: z.string(), organizationId: Id, kind: z.string(), name: z.string(), slug: z.string(),
  status: ServiceStatus, desiredState: z.enum(["running", "stopped"]), observedState: z.string(),
  node: z.object({ id: Id, name: z.string(), connected: z.boolean() }).nullable(),
  source: z.object({ type: z.enum(["github", "git", "image"]), repoUrl: z.string().nullable(), repoFullName: z.string().nullable(), imageRef: z.string().nullable(), branch: z.string().nullable(), dockerfilePath: z.string(), buildContext: z.string(), autoDeploy: z.boolean(), builder: z.enum(["auto", "dockerfile", "node", "static", "python", "php", "go", "java"]), buildCommand: z.string().nullable(), outputDir: z.string().nullable(), runtimeVersion: z.string().nullable() }),
  port: z.number().nullable(), startCommand: z.string().nullable(), cpuMillis: z.number(), memoryBytes: z.number(), diskBytes: z.number(),
  healthPath: z.string(), healthTimeoutSeconds: z.number(),
  currentRevision: z.object({ id: Id, number: z.number(), imageDigest: z.string(), commitSha: z.string().nullable(), commitMessage: z.string().nullable(), createdAt: z.string() }).nullable(),
  lastDeployment: z.object({ id: Id, number: z.number(), status: z.string(), trigger: z.string(), createdAt: z.string(), finishedAt: z.string().nullable() }).nullable(),
  domains: z.array(z.string()),
  envPendingRedeploy: z.boolean(),
  resourceVersion: z.number(), createdAt: z.string(), updatedAt: z.string(),
});

const DeploymentOut = z.object({
  id: Id, serviceId: Id, number: z.number(), trigger: z.string(), status: z.string(), stage: z.string().nullable(),
  commitSha: z.string().nullable(), commitMessage: z.string().nullable(), commitAuthor: z.string().nullable(),
  revision: z.object({ id: Id, number: z.number(), imageDigest: z.string() }).nullable(),
  fromRevisionNumber: z.number().nullable(),
  error: z.string().nullable(), previousKept: z.boolean().nullable(), requestedBy: z.string().nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), finishedAt: z.string().nullable(), durationSeconds: z.number().nullable(),
});

const Revision = z.object({ id: Id, number: z.number(), imageDigest: z.string(), commitSha: z.string().nullable(), commitMessage: z.string().nullable(), createdAt: z.string(), current: z.boolean() });

const EnvVar = z.object({ key: z.string(), isSecret: z.boolean(), buildTime: z.boolean(), value: z.string().nullable(), updatedAt: z.string(), updatedBy: z.string().nullable() });

const DomainOut = z.object({
  id: Id, hostname: z.string(), https: z.boolean(), redirectTo: z.string().nullable(),
  dnsStatus: z.enum(["pending", "verified", "mismatch"]), dnsDetail: z.string().nullable(), dnsCheckedAt: z.string().nullable(),
  expectedIp: z.string().nullable(), createdAt: z.string(),
});

const OrgParams = z.object({ orgId: Id });
const SvcParams = z.object({ orgId: Id, serviceId: Id });

type SvcRow = {
  id: string; project_id: string; project_name: string; organization_id: string; kind: string; name: string; slug: string;
  desired_state: "running" | "stopped"; observed_state: string; node_id: string | null; node_name: string | null; node_connected: boolean | null;
  source_type: "github" | "git" | "image"; repo_url: string | null; repo_full_name: string | null; github_installation_id: string | null;
  branch: string | null; dockerfile_path: string; build_context: string; auto_deploy: boolean; port: number | null; start_command: string | null;
  image_ref: string | null; builder: "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java"; build_command: string | null; output_dir: string | null; runtime_version: string | null;
  cpu_millis: number; memory_bytes: string; disk_bytes: string; health_path: string; health_timeout_s: number; resource_version: string;
  created_at: Date; updated_at: Date; current_revision_id: string | null;
  rev_number: number | null; rev_digest: string | null; rev_commit: string | null; rev_message: string | null; rev_created: Date | null;
  dep_id: string | null; dep_number: number | null; dep_status: string | null; dep_trigger: string | null; dep_created: Date | null; dep_finished: Date | null;
  domains: string[] | null; env_changed: Date | null;
};

function status(r: SvcRow): z.infer<typeof ServiceStatus> {
  if (r.dep_status && ["queued", "building", "deploying"].includes(r.dep_status)) return "deploying";
  if (!r.current_revision_id) return r.dep_status === "failed" ? "failed" : "never_deployed";
  if (r.node_connected === false) return "node_offline";
  if (r.observed_state === "running") return "running";
  if (r.observed_state === "stopped") return "stopped";
  if (r.observed_state === "failed" || r.observed_state === "unhealthy") return "failed";
  return "unknown";
}

function toService(r: SvcRow): z.infer<typeof ServiceOut> {
  return {
    id: r.id, projectId: r.project_id, projectName: r.project_name, organizationId: r.organization_id, kind: r.kind, name: r.name, slug: r.slug,
    status: status(r), desiredState: r.desired_state, observedState: r.observed_state,
    node: r.node_id ? { id: r.node_id, name: r.node_name ?? "", connected: !!r.node_connected } : null,
    source: { type: r.source_type, repoUrl: r.repo_url, repoFullName: r.repo_full_name, imageRef: r.image_ref, branch: r.branch, dockerfilePath: r.dockerfile_path, buildContext: r.build_context, autoDeploy: r.auto_deploy, builder: r.builder, buildCommand: r.build_command, outputDir: r.output_dir, runtimeVersion: r.runtime_version },
    port: r.port, startCommand: r.start_command, cpuMillis: r.cpu_millis, memoryBytes: Number(r.memory_bytes), diskBytes: Number(r.disk_bytes), healthPath: r.health_path, healthTimeoutSeconds: r.health_timeout_s,
    currentRevision: r.current_revision_id && r.rev_number != null
      ? { id: r.current_revision_id, number: r.rev_number, imageDigest: r.rev_digest!, commitSha: r.rev_commit, commitMessage: r.rev_message, createdAt: isoReq(r.rev_created!) }
      : null,
    lastDeployment: r.dep_id ? { id: r.dep_id, number: r.dep_number!, status: r.dep_status!, trigger: r.dep_trigger!, createdAt: isoReq(r.dep_created!), finishedAt: iso(r.dep_finished) } : null,
    domains: r.domains ?? [],
    envPendingRedeploy: !!(r.env_changed && r.rev_created && r.env_changed > r.rev_created),
    resourceVersion: Number(r.resource_version), createdAt: isoReq(r.created_at), updatedAt: isoReq(r.updated_at),
  };
}

export const serviceRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, config, mk } = app.deps;
  const bus = () => app.agent.bus;

  const selectServices = (where: ReturnType<typeof sql>) => sql<SvcRow[]>`
    SELECT s.*, p.name AS project_name, n.name AS node_name, (n.connection_state = 'connected') AS node_connected,
      r.number AS rev_number, r.image_digest AS rev_digest, r.commit_sha AS rev_commit, r.commit_message AS rev_message, r.created_at AS rev_created,
      d.id AS dep_id, d.number AS dep_number, d.status AS dep_status, d.trigger AS dep_trigger, d.created_at AS dep_created, d.finished_at AS dep_finished,
      (SELECT array_agg(hostname ORDER BY created_at) FROM domains WHERE service_id = s.id) AS domains,
      coalesce((SELECT disk_bytes FROM resource_reservations WHERE owner_type = 'service' AND owner_id = s.id), 0) AS disk_bytes,
      (SELECT max(updated_at) FROM service_env_vars WHERE service_id = s.id) AS env_changed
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
    const [row] = await sql<{ value: { image: string; httpPort: number; httpsPort: number; acmeEmail: string | null; acmeStaging: boolean } }[]>`
      SELECT value FROM platform_settings WHERE key = 'edge'`;
    return { ...row!.value, acmeEmail: config.sharedIngressIp ? null : row!.value.acmeEmail, trustedIngressIp: config.ingressSourceIp };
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
    return sql<{ hostname: string; https: boolean; redirect_to: string | null }[]>`
      SELECT hostname, https, redirect_to FROM domains WHERE service_id = ${serviceId} ORDER BY created_at`;
  }

  async function pushRoutes(s: SvcRow, userId: string) {
    if (!s.node_id || !s.current_revision_id) return null;
    const d = await domainsFor(s.id);
    return queueOp(s.node_id, "service.routes", {
      serviceId: s.id, healthPath: s.health_path, edge: await edgeSettings(),
      domains: d.map((x) => ({ hostname: x.hostname, https: x.https, redirectTo: x.redirect_to })),
    }, userId, 60);
  }

  async function assertServiceNotRecovering(serviceId: string) {
    const [active] = await sql`SELECT 1 FROM service_failovers WHERE service_id = ${serviceId} AND status IN ('queued', 'deploying') LIMIT 1`;
    if (active) throw new ApiError(409, "service_failover_active", "A cold failover is in progress. Wait for it to finish before changing or operating this service.");
  }

  async function createDeployment(serviceId: string, trigger: string, userId: string | null, opts: { fromRevisionId?: string; commitSha?: string; commitMessage?: string; commitAuthor?: string } = {}) {
    await assertServiceNotRecovering(serviceId);
    const id = newId();
    let d: { number: number } | undefined;
    try {
      [d] = await sql<{ number: number }[]>`
        INSERT INTO deployments (id, service_id, number, trigger, from_revision_id, commit_sha, commit_message, commit_author, requested_by, stage)
        VALUES (${id}, ${serviceId}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${serviceId}), ${trigger},
                ${opts.fromRevisionId ?? null}, ${opts.commitSha ?? null}, ${opts.commitMessage ?? null}, ${opts.commitAuthor ?? null}, ${userId}, 'Queued')
        RETURNING number`;
    } catch (error) {
      if ((error as { code?: string }).code === "23514") throw new ApiError(409, "service_failover_active", "A cold failover started while this deployment was being queued.");
      throw error;
    }
    // Newer queued deployments supersede older queued ones (only the latest intent runs).
    await sql`UPDATE deployments SET status = 'superseded', finished_at = now(), stage = 'Superseded by a newer deployment'
              WHERE service_id = ${serviceId} AND status = 'queued' AND id <> ${id}`;
    await app.deps.redis?.publish("arcten:deployments", id).catch(() => {});
    return { id, number: d!.number };
  }

  app.get("/organizations/:orgId/services/:serviceId/failover", {
    schema: { tags: ["Services"], summary: "Get stateless service failover policy and recent recovery attempts", params: SvcParams,
      response: { 200: z.object({ enabled: z.boolean(), delayMinutes: z.number(), eligible: z.boolean(), reasons: z.array(z.string()), attempts: z.array(z.object({ id: Id, sourceNode: z.string().nullable(), targetNode: z.string().nullable(), status: z.enum(["queued", "deploying", "succeeded", "failed", "needs_operator"]), stage: z.string(), error: z.string().nullable(), startedAt: z.string(), finishedAt: z.string().nullable() })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    demand(await orgSubject(sql, requireAuth(req), req.params.orgId), "project.read");
    const s = await load(req.params.orgId, req.params.serviceId);
    const [details] = await sql<{ failover_enabled: boolean; failover_delay_minutes: number; kind: string; internal_only: boolean; placement_node_id: string | null; image_ref: string | null; node_fenced: boolean | null; attested_ingress_ip: string | null; domain_count: number; verified_domain_count: number; active_deployment: boolean }[]>`
      SELECT s.failover_enabled, s.failover_delay_minutes, s.kind, s.internal_only, s.placement_node_id, r.image_ref, n.ingress_fenced AS node_fenced, host(n.ingress_fenced_source_ip) AS attested_ingress_ip,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id) AS domain_count,
        (SELECT count(*)::int FROM domains d WHERE d.service_id = s.id AND d.dns_status = 'verified') AS verified_domain_count,
        EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s.id AND d.status IN ('queued', 'building', 'deploying')) AS active_deployment
      FROM services s LEFT JOIN service_revisions r ON r.id = s.current_revision_id LEFT JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ${s.id}`;
    const reasons: string[] = [];
    if (!config.sharedIngressIp || !config.ingressSourceIp) reasons.push("Configure the shared ingress public IP and source IP on the control plane.");
    if (!details || !["web_application", "static_site"].includes(details.kind)) reasons.push("Only web applications and static sites can fail over.");
    if (details?.internal_only || !details?.domain_count) reasons.push("Add at least one public domain to this service.");
    else if (details.verified_domain_count < details.domain_count) reasons.push("Point every domain at the shared ingress and verify its DNS.");
    else if (!(await domainsResolveToIngress(s.id))) reasons.push("Every domain must resolve only to the configured shared ingress IPv4 address.");
    if (!details?.node_fenced || details.attested_ingress_ip !== config.ingressSourceIp) reasons.push("Attest that the source node firewall allows web traffic only from the current shared ingress source IP.");
    if (!details?.image_ref?.includes("@sha256:")) reasons.push("Use an immutable image in a registry reachable from the recovery nodes.");
    if (details?.placement_node_id) reasons.push("Clear this service's node placement pin before enabling cross-node failover.");
    if (details?.active_deployment) reasons.push("Wait for the current deployment to finish.");
    const attempts = await sql<{ id: string; source_node: string | null; target_node: string | null; status: "queued" | "deploying" | "succeeded" | "failed" | "needs_operator"; stage: string; error: string | null; started_at: Date; finished_at: Date | null }[]>`
      SELECT f.id, sn.name AS source_node, tn.name AS target_node, f.status, f.stage, f.error, f.started_at, f.finished_at
      FROM service_failovers f LEFT JOIN nodes sn ON sn.id = f.source_node_id LEFT JOIN nodes tn ON tn.id = f.target_node_id
      WHERE f.service_id = ${s.id} ORDER BY f.started_at DESC LIMIT 5`;
    return { enabled: details?.failover_enabled ?? false, delayMinutes: details?.failover_delay_minutes ?? 2, eligible: reasons.length === 0, reasons,
      attempts: attempts.map((a) => ({ id: a.id, sourceNode: a.source_node, targetNode: a.target_node, status: a.status, stage: a.stage, error: a.error, startedAt: isoReq(a.started_at), finishedAt: iso(a.finished_at) })) };
  });

  app.put("/organizations/:orgId/services/:serviceId/failover", {
    schema: { tags: ["Services"], summary: "Configure cold failover for a stateless web service", params: SvcParams,
      body: z.object({ enabled: z.boolean(), delayMinutes: z.number().int().min(1).max(60) }), response: { 200: z.object({ enabled: z.boolean(), delayMinutes: z.number() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    demand(await orgSubject(sql, auth, req.params.orgId), "project.update");
    const s = await load(req.params.orgId, req.params.serviceId);
    if (req.body.enabled) {
      if (!config.sharedIngressIp || !config.ingressSourceIp) throw new ApiError(409, "ingress_not_configured", "Configure both shared ingress IPs before enabling failover.");
      if (!["web_application", "static_site"].includes(s.kind)) throw new ApiError(409, "unsupported_service", "Only stateless web applications and static sites are eligible.");
      const [check] = await sql<{ fenced: boolean | null; ingress_source_ip: string | null; image_ref: string | null; domain_count: number; verified_domain_count: number; internal_only: boolean; placement_node_id: string | null }[]>`
        SELECT n.ingress_fenced AS fenced, host(n.ingress_fenced_source_ip) AS ingress_source_ip, r.image_ref, s.internal_only, s.placement_node_id, (SELECT count(*)::int FROM domains WHERE service_id = s.id) AS domain_count,
          (SELECT count(*)::int FROM domains WHERE service_id = s.id AND dns_status = 'verified') AS verified_domain_count
        FROM services s LEFT JOIN nodes n ON n.id = s.node_id LEFT JOIN service_revisions r ON r.id = s.current_revision_id WHERE s.id = ${s.id}`;
      if (!check?.fenced || check.ingress_source_ip !== config.ingressSourceIp || check.internal_only || check.placement_node_id || !check.domain_count || check.verified_domain_count < check.domain_count || !check.image_ref?.includes("@sha256:") || !(await domainsResolveToIngress(s.id))) {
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
    demand(await orgSubject(sql, auth, req.params.orgId), "project.update");
    const s = await load(req.params.orgId, req.params.serviceId);
    if (!s.node_id || !config.sharedIngressIp || !config.ingressSourceIp) throw new ApiError(409, "failover_not_ready", "The service or shared ingress is not ready for recovery.");
    const changed = await sql`UPDATE service_failovers SET status = 'failed', stage = 'Operator requested retry', error = NULL, retry_requested = true, finished_at = now()
      WHERE id = (SELECT id FROM service_failovers WHERE service_id = ${s.id} AND source_node_id = ${s.node_id} AND status IN ('needs_operator', 'failed') AND NOT retry_requested ORDER BY started_at DESC LIMIT 1)
        AND status IN ('needs_operator', 'failed') AND NOT retry_requested RETURNING id`;
    if (!changed.length) throw new ApiError(409, "no_blocked_failover", "There isn't a blocked recovery attempt to retry. The worker will handle active recovery attempts automatically.");
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.failover.retry", targetType: "service", targetId: s.id, outcome: "success" });
    return reply.code(202).send({ queued: true });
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
      const s = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(s, "project.read");
      const { projectId, q } = req.query;
      const rows = await selectServices(sql`s.organization_id = ${req.params.orgId}
        ${projectId ? sql`AND s.project_id = ${projectId}` : sql``}
        ${q ? sql`AND (s.name ILIKE ${"%" + q + "%"} OR s.slug ILIKE ${"%" + q + "%"})` : sql``}`);
      return { items: rows.map(toService) };
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId",
    { schema: { tags: ["Services"], summary: "Get a service", params: SvcParams, response: { 200: ServiceOut, 404: ErrorBody } } },
    async (req) => {
      const s = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(s, "project.read");
      return toService(await load(req.params.orgId, req.params.serviceId));
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/metrics",
    { schema: { tags: ["Services"], summary: "Read recent CPU and memory samples for the active service revision", params: SvcParams,
      querystring: z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) }),
      response: { 200: z.object({ points: z.array(z.object({ at: z.string(), cpuPercent: z.number(), memoryUsedBytes: z.number() })) }), 403: ErrorBody, 404: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      const service = await load(req.params.orgId, req.params.serviceId);
      if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId: req.params.orgId,
        target: { type: "service", id: service.id }, permission: "service.view" })) throw forbidden("service.view");
      const rows = await sql<{ sampled_at: Date; cpu_percent: number; memory_used_bytes: string }[]>`
        SELECT m.sampled_at, m.cpu_percent, m.memory_used_bytes::text
        FROM service_metrics m JOIN services s ON s.id = m.service_id JOIN service_revisions r ON r.id = s.current_revision_id
        WHERE m.service_id = ${service.id} AND m.revision = r.number AND m.sampled_at > now() - (${req.query.minutes} * interval '1 minute')
        ORDER BY m.sampled_at DESC LIMIT 2500`;
      return { points: rows.reverse().map((row) => ({ at: isoReq(row.sampled_at), cpuPercent: row.cpu_percent, memoryUsedBytes: Number(row.memory_used_bytes) })) };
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
          builder: z.enum(["auto", "dockerfile", "node", "static", "python", "php", "go", "java"]).default("auto"),
          buildCommand: z.string().trim().max(500).nullable().default(null),
          outputDir: z.string().trim().max(200).nullable().default(null),
          runtimeVersion: z.string().trim().regex(/^[\w.]{0,20}$/, "e.g. 22").nullable().default(null),
          port: z.number().int().min(1).max(65535).default(3000),
          startCommand: z.string().trim().max(500).nullable().default(null),
          healthPath: z.string().regex(/^\/[^\s]{0,199}$/, "Start with /").default("/"),
          healthTimeoutSeconds: z.number().int().min(5).max(900).default(60),
          cpuMillis: z.number().int().min(50).max(64000).default(500),
          memoryBytes: z.number().int().min(32 * 1024 * 1024).default(512 * 1024 * 1024),
          diskBytes: z.number().int().min(256 * 1024 * 1024).max(2 * 1024 * 1024 * 1024 * 1024).default(2 * 1024 * 1024 * 1024),
          nodeId: Id.nullable().default(null),
          autoDeploy: z.boolean().default(true),
          domains: z.array(Hostname).max(10).default([]),
          env: z.array(z.object({ key: EnvKey, value: z.string().max(32_768), isSecret: z.boolean().default(true), buildTime: z.boolean().default(false) })).max(200).default([]),
          deploy: z.boolean().default(true),
        }),
        response: { 201: ServiceOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const b = req.body;
      const [project] = await sql`SELECT id FROM projects WHERE id = ${req.params.projectId} AND organization_id = ${req.params.orgId} AND archived_at IS NULL`;
      if (!project) throw notFound("Project");
      const slug = b.slug ?? slugify(b.name).slice(0, 40).replace(/-$/, "");
      if (!slug) throw new ApiError(400, "validation_failed", "Choose a name with letters or numbers.");
      for (const e of b.env) {
        if (RESERVED_ENV.has(e.key)) throw new ApiError(400, "reserved_env", `${e.key} is set by Arcten.`);
        if (e.isSecret && e.buildTime) throw new ApiError(400, "secret_build_arg", `${e.key}: build-time variables are visible in image history, so they can't be secrets.`);
      }
      if (b.source.type === "github") {
        const [inst] = await sql`SELECT 1 FROM github_installations WHERE id = ${b.source.installationId} AND organization_id = ${req.params.orgId} AND suspended_at IS NULL`;
        if (!inst) throw new ApiError(400, "github_not_connected", "That GitHub installation isn't connected to this organisation.");
      }
      if (b.source.type === "image" && b.builder !== "dockerfile") throw new ApiError(400, "image_builder_conflict", "Prebuilt images don't use a source builder. Select the Dockerfile option.");
      if (b.kind === "background_worker" && b.builder === "static") throw new ApiError(400, "worker_builder_conflict", "Background workers require a long-running application image; static-site builds are not supported.");
      if (b.kind === "scheduled_job" && b.builder === "static") throw new ApiError(400, "job_builder_conflict", "Scheduled jobs require a command-capable container image; static-site builds are not supported.");
      if (b.kind !== "web_application" && b.domains.length) throw new ApiError(400, "workload_domains_unsupported", "Only web applications can be assigned public domains.");

      // Placement: explicit node, or the scheduler picks (web role preferred).
      const nodes = (await sql`
        SELECT n.*, host(n.public_ip) AS public_ip,
          coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_cpu,
          coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_mem,
          coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id), 0) AS reserved_disk,
          (SELECT json_agg(json_build_object('port', port, 'protocol', protocol)) FROM port_allocations p WHERE p.node_id = n.id) AS ports
        FROM nodes n WHERE n.removed_at IS NULL`).map((r) => toCapacity(r as never));
      const placement = place({ cpuMillis: b.cpuMillis, memoryBytes: b.memoryBytes, diskBytes: b.diskBytes, ports: [], preferredRoles: b.kind === "web_application" ? ["web", "general"] : ["general", "build", "web"], nodeIds: b.nodeId ? [b.nodeId] : undefined }, nodes);
      if (!placement.chosen) throw new ApiError(409, "no_capacity", placement.summary, { candidates: placement.candidates.map((c) => ({ node: c.nodeName, reasons: c.reasons })) });

      const id = newId();
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO services (id, project_id, organization_id, kind, name, slug, node_id, placement_node_id, source_type, repo_url, repo_full_name, image_ref,
                     github_installation_id, branch, dockerfile_path, build_context, builder, build_command, output_dir, runtime_version, auto_deploy, port, start_command, cpu_millis, memory_bytes,
                     health_path, health_timeout_s, created_by)
                   VALUES (${id}, ${req.params.projectId}, ${req.params.orgId}, ${b.kind === "scheduled_job" ? "scheduled_job" : b.kind === "background_worker" ? "background_worker" : b.builder === "static" ? "static_site" : "web_application"}, ${b.name}, ${slug}, ${placement.chosen!.nodeId}, ${b.nodeId},
                     ${b.source.type}, ${b.source.type === "git" ? b.source.repoUrl : b.source.type === "github" ? `https://github.com/${b.source.repoFullName}.git` : null},
                     ${b.source.type === "github" ? b.source.repoFullName : null}, ${b.source.type === "image" ? b.source.imageRef : null}, ${b.source.type === "github" ? b.source.installationId : null},
                     ${b.source.type === "image" ? null : b.source.branch}, ${b.dockerfilePath}, ${b.buildContext || "."}, ${b.builder}, ${b.buildCommand}, ${b.outputDir}, ${b.runtimeVersion}, ${b.autoDeploy}, ${b.port}, ${b.startCommand}, ${b.cpuMillis},
                     ${b.memoryBytes}, ${b.healthPath}, ${b.healthTimeoutSeconds}, ${auth.userId})`;
          await tx`INSERT INTO resource_reservations (id, node_id, owner_type, owner_id, cpu_millis, memory_bytes, disk_bytes)
                   VALUES (${newId()}, ${placement.chosen!.nodeId}, 'service', ${id}, ${b.cpuMillis}, ${b.memoryBytes}, ${b.diskBytes})`;
          for (const e of b.env) {
            const sealed = sealValue(mk, e.value, `env:${id}:${e.key}`);
            await tx`INSERT INTO service_env_vars (service_id, key, value_cipher, key_version, is_secret, build_time, updated_by)
                     VALUES (${id}, ${e.key}, ${sealed.cipher}, ${sealed.version}, ${e.isSecret}, ${e.buildTime}, ${auth.userId})`;
          }
          for (const h of b.domains) {
            await tx`INSERT INTO domains (id, service_id, hostname) VALUES (${newId()}, ${id}, ${h})`;
          }
        });
      } catch (err) {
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
          name: z.string().trim().min(2).max(60).optional(),
          branch: z.string().min(1).max(200).optional(),
          dockerfilePath: RelPath.optional(),
          buildContext: z.string().trim().max(200).optional(),
          autoDeploy: z.boolean().optional(),
          port: z.number().int().min(1).max(65535).optional(),
          startCommand: z.string().trim().max(500).nullable().optional(),
          healthPath: z.string().regex(/^\/[^\s]{0,199}$/).optional(),
          healthTimeoutSeconds: z.number().int().min(5).max(900).optional(),
          cpuMillis: z.number().int().min(50).max(64000).optional(),
          memoryBytes: z.number().int().min(32 * 1024 * 1024).optional(),
          diskBytes: z.number().int().min(256 * 1024 * 1024).max(2 * 1024 * 1024 * 1024 * 1024).optional(),
        }),
        response: { 200: ServiceOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const s = await load(req.params.orgId, req.params.serviceId);
      await assertServiceNotRecovering(s.id);
      const b = req.body;
      // Resource changes must still fit on the service's node.
      if ((b.cpuMillis ?? s.cpu_millis) !== s.cpu_millis || (b.memoryBytes ?? Number(s.memory_bytes)) !== Number(s.memory_bytes) || (b.diskBytes ?? Number(s.disk_bytes)) !== Number(s.disk_bytes)) {
        const [n] = await sql`
          SELECT n.*, host(n.public_ip) AS public_ip,
            coalesce((SELECT sum(cpu_millis) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_cpu,
            coalesce((SELECT sum(memory_bytes) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_mem,
            coalesce((SELECT sum(disk_bytes) FROM resource_reservations r WHERE r.node_id = n.id AND r.owner_id <> ${s.id}), 0) AS reserved_disk, null AS ports
          FROM nodes n WHERE n.id = ${s.node_id}`;
        const r = place({ cpuMillis: b.cpuMillis ?? s.cpu_millis, memoryBytes: b.memoryBytes ?? Number(s.memory_bytes), diskBytes: b.diskBytes ?? Number(s.disk_bytes), ports: [] }, [toCapacity({ ...(n as Record<string, unknown>), connection_state: "connected", maintenance: false, draining: false } as never)]);
        if (!r.chosen) throw new ApiError(409, "no_capacity", `The node can't fit that: ${r.candidates[0]?.reasons.join("; ")}`);
      }
      const upd = await sql`
        UPDATE services SET
          name = coalesce(${b.name ?? null}, name), branch = coalesce(${b.branch ?? null}, branch),
          dockerfile_path = coalesce(${b.dockerfilePath ?? null}, dockerfile_path), build_context = coalesce(${b.buildContext ?? null}, build_context),
          auto_deploy = coalesce(${b.autoDeploy ?? null}, auto_deploy), port = coalesce(${b.port ?? null}, port),
          start_command = ${b.startCommand !== undefined ? sql`${b.startCommand}` : sql`start_command`},
          health_path = coalesce(${b.healthPath ?? null}, health_path), health_timeout_s = coalesce(${b.healthTimeoutSeconds ?? null}, health_timeout_s),
          cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis), memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes),
          resource_version = resource_version + 1, updated_at = now()
        WHERE id = ${s.id} AND resource_version = ${b.resourceVersion} RETURNING id`;
      if (!upd.length) throw new ApiError(409, "conflict", "This service was changed by someone else. Reload and try again.");
      if (b.cpuMillis || b.memoryBytes || b.diskBytes) {
        await sql`UPDATE resource_reservations SET cpu_millis = coalesce(${b.cpuMillis ?? null}, cpu_millis), memory_bytes = coalesce(${b.memoryBytes ?? null}, memory_bytes), disk_bytes = coalesce(${b.diskBytes ?? null}, disk_bytes)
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
        params: SvcParams, body: z.object({ confirmSlug: z.string() }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const s = await load(req.params.orgId, req.params.serviceId);
      if (req.body.confirmSlug !== s.slug) throw new ApiError(400, "confirmation_mismatch", `Type "${s.slug}" to confirm.`);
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
        await tx`UPDATE services SET deleted_at = now(), desired_state = 'stopped', slug = left(slug, 30) || '-del-' || substr(md5(random()::text), 1, 6) WHERE id = ${s.id}`;
      });
      if (s.node_id) await queueOp(s.node_id, "service.remove", { serviceId: s.id }, auth.userId, 300);
      await audit(sql, req, { organizationId: req.params.orgId, action: "service.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name } });
      return noContent(reply);
    },
  );

  // ── Deployments ─────────────────────────────────────────────────────────────

  type DepRow = {
    id: string; service_id: string; number: number; trigger: string; status: string; stage: string | null; commit_sha: string | null; commit_message: string | null;
    commit_author: string | null; revision_id: string | null; rev_number: number | null; rev_digest: string | null; from_number: number | null; error: string | null;
    previous_kept: boolean | null; requester: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
    build_operation_id: string | null; deploy_operation_id: string | null;
  };
  const selectDeps = sql`
    SELECT d.*, r.number AS rev_number, r.image_digest AS rev_digest, f.number AS from_number, u.display_name AS requester
    FROM deployments d LEFT JOIN service_revisions r ON r.id = d.revision_id LEFT JOIN service_revisions f ON f.id = d.from_revision_id
    LEFT JOIN users u ON u.id = d.requested_by`;
  const toDep = (d: DepRow): z.infer<typeof DeploymentOut> => ({
    id: d.id, serviceId: d.service_id, number: d.number, trigger: d.trigger, status: d.status, stage: d.stage,
    commitSha: d.commit_sha, commitMessage: d.commit_message, commitAuthor: d.commit_author,
    revision: d.revision_id && d.rev_number != null ? { id: d.revision_id, number: d.rev_number, imageDigest: d.rev_digest! } : null,
    fromRevisionNumber: d.from_number, error: d.error, previousKept: d.previous_kept, requestedBy: d.requester,
    createdAt: isoReq(d.created_at), startedAt: iso(d.started_at), finishedAt: iso(d.finished_at),
    durationSeconds: d.started_at && d.finished_at ? Math.round((d.finished_at.getTime() - d.started_at.getTime()) / 1000) : null,
  });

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
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      await load(req.params.orgId, req.params.serviceId);
      const rows = await sql<DepRow[]>`${selectDeps} WHERE d.service_id = ${req.params.serviceId} ORDER BY d.number DESC LIMIT ${req.query.limit}`;
      return { items: rows.map(toDep) };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/deployments",
    {
      schema: {
        tags: ["Deployments"],
        summary: "Deploy: build the latest commit of the branch, or re-run an existing revision (redeploy/rollback)",
        params: SvcParams,
        body: z.object({ revisionId: Id.optional(), commitSha: z.string().regex(/^[0-9a-f]{40}$/).optional() }),
        response: { 202: DeploymentOut, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "service.deploy");
      const s = await load(req.params.orgId, req.params.serviceId);
      let trigger = "manual";
      if (req.body.revisionId) {
        const [r] = await sql`SELECT id FROM service_revisions WHERE id = ${req.body.revisionId} AND service_id = ${s.id}`;
        if (!r) throw notFound("Revision");
        trigger = req.body.revisionId === s.current_revision_id ? "redeploy" : "rollback";
      }
      const d = await createDeployment(s.id, trigger, auth.userId, { fromRevisionId: req.body.revisionId, commitSha: req.body.commitSha });
      await audit(sql, req, { organizationId: req.params.orgId, action: `deployment.${trigger}`, targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name, deployment: d.number } });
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
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "service.deploy");
      await load(req.params.orgId, req.params.serviceId);
      const r = await sql`UPDATE deployments SET cancel_requested = true,
                            status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
                            finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
                            stage = CASE WHEN status = 'queued' THEN 'Cancelled' ELSE 'Cancelling after the current step' END
                          WHERE id = ${req.params.deploymentId} AND service_id = ${req.params.serviceId} AND status IN ('queued', 'building') RETURNING id`;
      if (!r.length) throw new ApiError(409, "not_cancellable", "Only queued or building deployments can be cancelled.");
      await audit(sql, req, { organizationId: req.params.orgId, action: "deployment.cancel", targetType: "deployment", targetId: req.params.deploymentId, outcome: "success" });
      const [row] = await sql<DepRow[]>`${selectDeps} WHERE d.id = ${req.params.deploymentId}`;
      return reply.code(202).send(toDep(row!));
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
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      await load(req.params.orgId, req.params.serviceId);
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
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const rows = await sql<(DepRow & { service_name: string; service_slug: string; project_name: string })[]>`
        SELECT d.*, r.number AS rev_number, r.image_digest AS rev_digest, f.number AS from_number, u.display_name AS requester,
               s.name AS service_name, s.slug AS service_slug, p.name AS project_name
        FROM deployments d JOIN services s ON s.id = d.service_id JOIN projects p ON p.id = s.project_id
        LEFT JOIN service_revisions r ON r.id = d.revision_id LEFT JOIN service_revisions f ON f.id = d.from_revision_id
        LEFT JOIN users u ON u.id = d.requested_by
        WHERE s.organization_id = ${req.params.orgId} AND s.deleted_at IS NULL
        ORDER BY d.created_at DESC LIMIT ${req.query.limit}`;
      return { items: rows.map((r) => ({ ...toDep(r), serviceName: r.service_name, serviceSlug: r.service_slug, projectName: r.project_name })) };
    },
  );

  app.get(
    "/organizations/:orgId/services/:serviceId/revisions",
    { schema: { tags: ["Deployments"], summary: "Revisions available for rollback", params: SvcParams, response: { 200: z.object({ items: z.array(Revision) }) } } },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const s = await load(req.params.orgId, req.params.serviceId);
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
        params: SvcParams, body: z.object({ action: z.enum(["start", "stop", "restart"]) }),
        response: { 202: z.object({ operationId: Id }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "service.operate");
      const s = await load(req.params.orgId, req.params.serviceId);
      await assertServiceNotRecovering(s.id);
      if (!s.node_id || !s.current_revision_id) throw new ApiError(409, "not_deployed", "Deploy this service before starting or stopping it.");
      const action = req.body.action;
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
      await sql`UPDATE services SET desired_state = ${action === "stop" ? "stopped" : "running"}, observed_state = ${action === "stop" ? "stopping" : "starting"},
                updated_at = now() WHERE id = ${s.id}`;
      const operationId = await queueOp(s.node_id, `service.${action}`, { serviceId: s.id }, auth.userId);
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
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "service.operate");
      const s = await load(req.params.orgId, req.params.serviceId);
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
    await orgSubject(sql, auth, req.params.orgId);
    const s = await load(req.params.orgId, req.params.serviceId);
    if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId: req.params.orgId, target: { type: "service", id: s.id }, permission: "service.view" })) throw forbidden("service.view");
    const [credential] = await sql<{ host: string; username: string }[]>`SELECT host, username FROM service_registry_credentials WHERE service_id = ${s.id}`;
    return { configured: !!credential, host: credential?.host ?? null, username: credential?.username ?? null };
  });

  app.put("/organizations/:orgId/services/:serviceId/registry-credentials", {
    schema: { tags: ["Services"], summary: "Set encrypted per-service registry credentials", params: SvcParams,
      body: z.object({ host: RegistryHost, username: z.string().trim().min(1).max(256), password: z.string().min(1).max(4096) }),
      response: { 200: RegistryOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    await orgSubject(sql, auth, req.params.orgId);
    const s = await load(req.params.orgId, req.params.serviceId);
    if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId: req.params.orgId, target: { type: "service", id: s.id }, permission: "service.secrets.manage" })) throw forbidden("service.secrets.manage");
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
    await orgSubject(sql, auth, req.params.orgId);
    const s = await load(req.params.orgId, req.params.serviceId);
    if (!await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, orgId: req.params.orgId, target: { type: "service", id: s.id }, permission: "service.secrets.manage" })) throw forbidden("service.secrets.manage");
    await assertServiceNotRecovering(s.id);
    await sql`DELETE FROM service_registry_credentials WHERE service_id = ${s.id}`;
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.registry_credentials.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: s.name } });
    return noContent(reply);
  });

  app.get(
    "/organizations/:orgId/services/:serviceId/env",
    { schema: { tags: ["Environment"], summary: "Environment variables. Secret values are never returned here.", params: SvcParams, response: { 200: z.object({ items: z.array(EnvVar) }) } } },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const s = await load(req.params.orgId, req.params.serviceId);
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
      const subj = await orgSubject(sql, auth, req.params.orgId);
      const s = await load(req.params.orgId, req.params.serviceId);
      if (!can(subj, "secret.reveal")) {
        await audit(sql, req, { organizationId: req.params.orgId, action: "secret.reveal", targetType: "service", targetId: s.id, outcome: "denied", metadata: { variable: req.params.key } });
        demand(subj, "secret.reveal");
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
        summary: "Add, update or remove variables. Omit `value` to keep an existing secret. Changes apply on the next deployment.",
        params: SvcParams,
        body: z.object({
          set: z.array(z.object({ key: EnvKey, value: z.string().max(32_768).optional(), isSecret: z.boolean().default(true), buildTime: z.boolean().default(false) })).max(200).default([]),
          remove: z.array(EnvKey).max(200).default([]),
        }),
        response: { 200: z.object({ items: z.array(EnvVar) }), 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const s = await load(req.params.orgId, req.params.serviceId);
      await assertServiceNotRecovering(s.id);
      const { set, remove } = req.body;
      for (const e of set) {
        if (RESERVED_ENV.has(e.key)) throw new ApiError(400, "reserved_env", `${e.key} is set by Arcten.`);
        if (e.isSecret && e.buildTime) throw new ApiError(400, "secret_build_arg", `${e.key}: build-time variables are visible in image history, so they can't be secrets.`);
      }
      await sql.begin(async (tx) => {
        for (const e of set) {
          if (e.value === undefined) {
            const r = await tx`UPDATE service_env_vars SET is_secret = ${e.isSecret}, build_time = ${e.buildTime}, updated_by = ${auth.userId}, updated_at = now()
                               WHERE service_id = ${s.id} AND key = ${e.key} RETURNING key`;
            if (!r.length) throw new ApiError(400, "value_required", `${e.key} is new, so it needs a value.`);
            continue;
          }
          const sealed = sealValue(mk, e.value, `env:${s.id}:${e.key}`);
          await tx`INSERT INTO service_env_vars (service_id, key, value_cipher, key_version, is_secret, build_time, updated_by)
                   VALUES (${s.id}, ${e.key}, ${sealed.cipher}, ${sealed.version}, ${e.isSecret}, ${e.buildTime}, ${auth.userId})
                   ON CONFLICT (service_id, key) DO UPDATE SET value_cipher = EXCLUDED.value_cipher, key_version = EXCLUDED.key_version,
                     is_secret = EXCLUDED.is_secret, build_time = EXCLUDED.build_time, updated_by = EXCLUDED.updated_by, updated_at = now()`;
        }
        if (remove.length) await tx`DELETE FROM service_env_vars WHERE service_id = ${s.id} AND key = ANY(${remove})`;
        // Touch something so "pending redeploy" shows even when only removing.
        if (remove.length && !set.length) await tx`UPDATE services SET updated_at = now() WHERE id = ${s.id}`;
      });
      await audit(sql, req, {
        organizationId: req.params.orgId, action: "service.env.update", targetType: "service", targetId: s.id, outcome: "success",
        metadata: { name: s.name, set: set.map((e) => e.key), removed: remove },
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
      };
    },
  );

  // ── Scheduled application commands ─────────────────────────────────────────

  const TimeZone = z.string().trim().min(1).max(100).refine(isValidTimeZone, "Choose a valid IANA time zone.");
  const ScheduleOut = z.object({ id: Id, serviceId: Id, name: z.string(), cron: z.string(), timeZone: z.string(), command: z.string(), enabled: z.boolean(), timeoutSeconds: z.number(), persistentMountPath: z.string().nullable(), nextRunAt: z.string(), createdAt: z.string() });
  app.get("/organizations/:orgId/services/:serviceId/scheduled-jobs", {
    schema: { tags: ["Scheduled jobs"], summary: "List scheduled commands and recent execution history", params: SvcParams,
      response: { 200: z.object({ items: z.array(ScheduleOut.extend({
        runs: z.array(z.object({ id: Id, status: z.string(), startedAt: z.string(), finishedAt: z.string().nullable(), error: z.string().nullable(), operationId: Id,
          logs: z.array(z.object({ at: z.string(), stream: z.string(), line: z.string() })) })),
      })) }), 403: ErrorBody, 404: ErrorBody } },
  }, async (req) => {
    const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
    demand(subj, "project.read");
    const s = await load(req.params.orgId, req.params.serviceId);
    const schedules = await sql<{ id: string; service_id: string; name: string; cron: string; time_zone: string; command: string; enabled: boolean; timeout_seconds: number; persistent_mount_path: string | null; next_run_at: Date; created_at: Date }[]>`
      SELECT * FROM service_schedules WHERE service_id = ${s.id} ORDER BY created_at LIMIT 10`;
    const items = [];
    for (const j of schedules) {
      const runs = await sql<{ id: string; status: string; started_at: Date; finished_at: Date | null; error: string | null; operation_id: string }[]>`
        SELECT id, status, started_at, finished_at, error, operation_id FROM service_schedule_runs WHERE schedule_id = ${j.id} ORDER BY started_at DESC LIMIT 10`;
      const runItems = [];
      for (const r of runs) {
        const lines = await sql<{ at: Date; stream: string; line: string }[]>`SELECT at, stream, left(line, 1500) AS line FROM operation_logs WHERE operation_id = ${r.operation_id} ORDER BY seq DESC LIMIT 50`;
        runItems.push({ id: r.id, status: r.status, startedAt: isoReq(r.started_at), finishedAt: iso(r.finished_at), error: r.error, operationId: r.operation_id,
          logs: lines.reverse().map((line) => ({ at: isoReq(line.at), stream: line.stream, line: line.line })) });
      }
      items.push({ id: j.id, serviceId: j.service_id, name: j.name, cron: j.cron, timeZone: j.time_zone, command: j.command, enabled: j.enabled,
        timeoutSeconds: j.timeout_seconds, persistentMountPath: j.persistent_mount_path, nextRunAt: isoReq(j.next_run_at), createdAt: isoReq(j.created_at),
        runs: runItems });
    }
    return { items };
  });

  app.post("/organizations/:orgId/services/:serviceId/scheduled-jobs", {
    schema: { tags: ["Scheduled jobs"], summary: "Schedule a command against the service's current immutable image using a local time zone", params: SvcParams,
      body: z.object({ name: z.string().trim().min(2).max(80), cron: z.string().trim().min(9).max(100), timeZone: TimeZone.default("UTC"), command: z.string().trim().min(1).max(1000), timeoutSeconds: z.number().int().min(10).max(3600).default(600), persistentMountPath: z.string().trim().max(240).nullable().optional(), enabled: z.boolean().default(true) }),
      response: { 201: ScheduleOut, 400: ErrorBody, 403: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subj = await orgSubject(sql, auth, req.params.orgId);
    demand(subj, "project.update");
    const s = await load(req.params.orgId, req.params.serviceId);
    if (!["web_application", "static_site", "background_worker", "scheduled_job"].includes(s.kind)) throw new ApiError(409, "unsupported_schedule_target", "Scheduled commands can only target deployable application workloads.");
    if (!s.current_revision_id || !s.node_id) throw new ApiError(409, "service_not_deployed", "Deploy the service before adding scheduled commands.");
    validatePersistentMountPath(req.body.persistentMountPath);
    let nextRunAt: Date;
    try { nextRunAt = nextCronRun(req.body.cron, new Date(), req.body.timeZone); }
    catch (err) { throw new ApiError(400, "invalid_cron", (err as Error).message); }
    const id = newId();
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`arcten-service-schedules:${s.id}`}))`;
        const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM service_schedules WHERE service_id = ${s.id}`;
        if ((count?.count ?? 0) >= 10) throw new ApiError(409, "schedule_limit", "A service can have at most 10 scheduled commands.");
        await tx`INSERT INTO service_schedules (id, service_id, name, cron, time_zone, command, timeout_seconds, persistent_mount_path, enabled, next_run_at, created_by)
          VALUES (${id}, ${s.id}, ${req.body.name}, ${req.body.cron}, ${req.body.timeZone}, ${req.body.command}, ${req.body.timeoutSeconds}, ${req.body.persistentMountPath ?? null}, ${req.body.enabled}, ${nextRunAt}, ${auth.userId})`;
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ApiError(409, "schedule_name_taken", "A scheduled job with that name already exists for this service.");
      throw err;
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.create", targetType: "service", targetId: s.id, outcome: "success", metadata: { name: req.body.name, cron: req.body.cron } });
    const [j] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${id}`;
    return reply.code(201).send({ id: j!.id, serviceId: j!.service_id, name: j!.name, cron: j!.cron, timeZone: j!.time_zone, command: j!.command, enabled: j!.enabled, timeoutSeconds: j!.timeout_seconds, persistentMountPath: j!.persistent_mount_path, nextRunAt: isoReq(j!.next_run_at), createdAt: isoReq(j!.created_at) });
  });

  app.patch("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId", {
    schema: { tags: ["Scheduled jobs"], summary: "Update a scheduled command", params: SvcParams.extend({ scheduleId: Id }),
      body: z.object({ name: z.string().trim().min(2).max(80).optional(), cron: z.string().trim().min(9).max(100).optional(), timeZone: TimeZone.optional(), command: z.string().trim().min(1).max(1000).optional(), timeoutSeconds: z.number().int().min(10).max(3600).optional(), persistentMountPath: z.string().trim().max(240).nullable().optional(), enabled: z.boolean().optional() }),
      response: { 200: ScheduleOut, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    const subj = await orgSubject(sql, auth, req.params.orgId);
    demand(subj, "project.update");
    const s = await load(req.params.orgId, req.params.serviceId);
    const [prior] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id}`;
    if (!prior) throw notFound("Scheduled job");
    const b = req.body;
    validatePersistentMountPath(b.persistentMountPath);
    let nextRunAt = prior.next_run_at;
    if (b.cron !== undefined || b.timeZone !== undefined || (b.enabled === true && !prior.enabled)) {
      try { nextRunAt = nextCronRun(b.cron ?? prior.cron, new Date(), b.timeZone ?? prior.time_zone); }
      catch (err) { throw new ApiError(400, "invalid_cron", (err as Error).message); }
    }
    try {
      await sql`UPDATE service_schedules SET name = coalesce(${b.name ?? null}, name), cron = coalesce(${b.cron ?? null}, cron), time_zone = coalesce(${b.timeZone ?? null}, time_zone), command = coalesce(${b.command ?? null}, command),
        timeout_seconds = coalesce(${b.timeoutSeconds ?? null}, timeout_seconds), persistent_mount_path = CASE WHEN ${b.persistentMountPath !== undefined} THEN ${b.persistentMountPath ?? null} ELSE persistent_mount_path END,
        enabled = coalesce(${b.enabled ?? null}, enabled), next_run_at = ${nextRunAt}, updated_at = now()
        WHERE id = ${prior.id}`;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ApiError(409, "schedule_name_taken", "A scheduled job with that name already exists for this service.");
      throw err;
    }
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.update", targetType: "service", targetId: s.id, outcome: "success", metadata: { scheduleId: prior.id } });
    const [j] = await sql<schedulesRow[]>`SELECT * FROM service_schedules WHERE id = ${prior.id}`;
    return { id: j!.id, serviceId: j!.service_id, name: j!.name, cron: j!.cron, timeZone: j!.time_zone, command: j!.command, enabled: j!.enabled, timeoutSeconds: j!.timeout_seconds, persistentMountPath: j!.persistent_mount_path, nextRunAt: isoReq(j!.next_run_at), createdAt: isoReq(j!.created_at) };
  });

  app.delete("/organizations/:orgId/services/:serviceId/scheduled-jobs/:scheduleId", {
    schema: { tags: ["Scheduled jobs"], summary: "Delete a scheduled command and its run history", params: SvcParams.extend({ scheduleId: Id }), response: { 204: z.null(), 404: ErrorBody, 409: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subj = await orgSubject(sql, auth, req.params.orgId);
    demand(subj, "project.update");
    const s = await load(req.params.orgId, req.params.serviceId);
    await sql.begin(async (tx) => {
      const [schedule] = await tx`SELECT id FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id} FOR UPDATE`;
      if (!schedule) throw notFound("Scheduled job");
      const [active] = await tx`SELECT 1 FROM service_schedule_runs WHERE schedule_id = ${req.params.scheduleId} AND status IN ('queued','running')`;
      if (active) throw new ApiError(409, "schedule_running", "Wait for the active scheduled run to finish before deleting this schedule.");
      await tx`DELETE FROM service_schedules WHERE id = ${req.params.scheduleId} AND service_id = ${s.id}`;
    });
    await audit(sql, req, { organizationId: req.params.orgId, action: "service.schedule.delete", targetType: "service", targetId: s.id, outcome: "success", metadata: { scheduleId: req.params.scheduleId } });
    return noContent(reply);
  });

  // ── Domains ─────────────────────────────────────────────────────────────────

  type schedulesRow = { id: string; service_id: string; name: string; cron: string; time_zone: string; command: string; enabled: boolean; timeout_seconds: number; persistent_mount_path: string | null; next_run_at: Date; created_at: Date };
  type DomRow = { id: string; hostname: string; https: boolean; redirect_to: string | null; dns_status: "pending" | "verified" | "mismatch"; dns_detail: string | null; dns_checked_at: Date | null; created_at: Date };
  const toDomain = (d: DomRow, ip: string | null): z.infer<typeof DomainOut> => ({
    id: d.id, hostname: d.hostname, https: d.https, redirectTo: d.redirect_to, dnsStatus: d.dns_status, dnsDetail: d.dns_detail,
    dnsCheckedAt: iso(d.dns_checked_at), expectedIp: ip, createdAt: isoReq(d.created_at),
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
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const s = await load(req.params.orgId, req.params.serviceId);
      const ip = await nodeIp(s);
      const rows = await sql<DomRow[]>`SELECT * FROM domains WHERE service_id = ${s.id} ORDER BY created_at`;
      return { items: rows.map((d) => toDomain(d, ip)) };
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/domains",
    {
      schema: {
        tags: ["Domains"], summary: "Add a domain. Routing updates immediately if the service is deployed.",
        params: SvcParams, body: z.object({ hostname: Hostname, https: z.boolean().default(true), redirectTo: Hostname.nullable().default(null) }),
        response: { 201: DomainOut, 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const s = await load(req.params.orgId, req.params.serviceId);
      if (s.kind === "background_worker") throw new ApiError(409, "worker_domains_unsupported", "Background workers cannot be assigned public domains.");
      await assertServiceNotRecovering(s.id);
      const id = newId();
      try {
        await sql`INSERT INTO domains (id, service_id, hostname, https, redirect_to) VALUES (${id}, ${s.id}, ${req.body.hostname}, ${req.body.https}, ${req.body.redirectTo})`;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ApiError(409, "domain_taken", `${req.body.hostname} is already routed to a service.`);
        throw err;
      }
      await pushRoutes(s, auth.userId);
      await audit(sql, req, { organizationId: req.params.orgId, action: "domain.add", targetType: "service", targetId: s.id, outcome: "success", metadata: { hostname: req.body.hostname } });
      const [d] = await sql<DomRow[]>`SELECT * FROM domains WHERE id = ${id}`;
      return reply.code(201).send(toDomain(d!, await nodeIp(s)));
    },
  );

  app.delete(
    "/organizations/:orgId/services/:serviceId/domains/:domainId",
    { schema: { tags: ["Domains"], summary: "Remove a domain", params: SvcParams.extend({ domainId: Id }), response: { 204: z.null(), 404: ErrorBody } } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "project.update");
      const s = await load(req.params.orgId, req.params.serviceId);
      await assertServiceNotRecovering(s.id);
      const r = await sql`DELETE FROM domains WHERE id = ${req.params.domainId} AND service_id = ${s.id} RETURNING hostname`;
      if (!r.length) throw notFound("Domain");
      await pushRoutes(s, auth.userId);
      await audit(sql, req, { organizationId: req.params.orgId, action: "domain.remove", targetType: "service", targetId: s.id, outcome: "success", metadata: { hostname: r[0]!.hostname } });
      return noContent(reply);
    },
  );

  app.post(
    "/organizations/:orgId/services/:serviceId/domains/:domainId/verify",
    { schema: { tags: ["Domains"], summary: "Check that the domain's DNS points at the service's node", params: SvcParams.extend({ domainId: Id }), response: { 200: DomainOut, 404: ErrorBody } } },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const s = await load(req.params.orgId, req.params.serviceId);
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

  const Edge = z.object({ image: z.string().min(3).max(200), httpPort: z.number().int().min(1).max(65535), httpsPort: z.number().int().min(1).max(65535), acmeEmail: z.string().email().nullable(), acmeStaging: z.boolean() });
  app.get("/settings/edge", { schema: { tags: ["Settings"], summary: "Edge proxy settings", response: { 200: Edge } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    return edgeSettings();
  });
  app.put("/settings/edge", { schema: { tags: ["Settings"], summary: "Update edge proxy settings (applies on next deploy/route change per node)", body: Edge, response: { 200: Edge } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    await sql`UPDATE platform_settings SET value = ${sql.json(req.body as never)}, updated_at = now() WHERE key = 'edge'`;
    await audit(sql, req, { action: "settings.edge.update", targetType: "platform", outcome: "success", metadata: req.body });
    return edgeSettings();
  });

  void config;
};
