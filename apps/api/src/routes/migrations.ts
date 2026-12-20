import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  MIGRATION_STATUSES,
  MIGRATION_TYPES,
} from "@arcten/core";
import { audit } from "../audit.js";
import { ApiError, demand, ErrorBody, noContent, notFound, orgSubject, requireAuth } from "../http.js";
import { Id, Timestamp } from "../schemas.js";
import { newId } from "../security.js";
import { decrypt } from "../secrets.js";
import { ShockbyteAdapter } from "../providers/shockbyte.js";
import type { ProviderType } from "@arcten/core";

const OrgParams = z.object({ orgId: Id });
const MigParams = z.object({ orgId: Id, migrationId: Id });

const MigrationOut = z.object({
  id: Id,
  projectId: Id,
  sourceBindingId: z.string().nullable(),
  sourceServerId: z.string().nullable(),
  destinationNodeId: z.string().nullable(),
  destinationServerId: z.string().nullable(),
  migrationType: z.enum(MIGRATION_TYPES),
  migrationStrategy: z.string().nullable(),
  status: z.enum(MIGRATION_STATUSES),
  progress: z.number(),
  currentStage: z.string().nullable(),
  requestedBy: z.string().nullable(),
  approvedBy: z.string().nullable(),
  scheduledAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  rollbackAvailableUntil: z.string().nullable(),
  validationResults: z.record(z.string(), z.unknown()).nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const TransferOut = z.object({
  id: Id,
  sourcePath: z.string(),
  destinationPath: z.string(),
  fileSize: z.number().nullable(),
  transferredBytes: z.number(),
  sourceChecksum: z.string().nullable(),
  destinationChecksum: z.string().nullable(),
  status: z.enum(["pending", "transferring", "completed", "failed", "skipped"]),
  retryCount: z.number(),
  completedAt: z.string().nullable(),
});

const EventOut = z.object({
  id: Id,
  stage: z.string(),
  severity: z.enum(["info", "warning", "error", "critical"]),
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
});

function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export const migrationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk, eventBus } = app.deps;

  // --- List migrations ---

  app.get("/organizations/:orgId/migrations", {
    schema: {
      tags: ["Migrations"],
      summary: "List server migrations for an organization",
      params: OrgParams,
      querystring: z.object({ status: z.enum(MIGRATION_STATUSES).optional() }),
      response: { 200: z.array(MigrationOut), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.view");

    const statusFilter = req.query.status;
    const rows = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE organization_id = ${req.params.orgId}
        ${statusFilter ? sql`AND status = ${statusFilter}` : sql``}
      ORDER BY created_at DESC`;
    return rows.map(toMigrationOut);
  });

  // --- Get migration ---

  app.get("/organizations/:orgId/migrations/:migrationId", {
    schema: {
      tags: ["Migrations"],
      summary: "Get a migration",
      params: MigParams,
      response: { 200: MigrationOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.view");

    const [r] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!r) throw notFound("Migration");
    return toMigrationOut(r);
  });

  // --- Create migration plan ---

  app.post("/organizations/:orgId/migrations", {
    schema: {
      tags: ["Migrations"],
      summary: "Create a new migration plan",
      params: OrgParams,
      body: z.object({
        projectId: Id,
        sourceBindingId: Id,
        migrationType: z.enum(MIGRATION_TYPES),
        migrationStrategy: z.string().max(200).optional(),
        destinationNodeId: Id.optional(),
        scheduledAt: z.string().datetime().optional(),
      }),
      response: { 201: MigrationOut, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [binding] = await sql<{ id: string; external_server_id: string; connection_id: string }[]>`
      SELECT id, external_server_id, connection_id FROM external_server_bindings
      WHERE id = ${req.body.sourceBindingId} AND organization_id = ${req.params.orgId}`;
    if (!binding) throw notFound("Source server binding");

    const [project] = await sql<{ id: string }[]>`
      SELECT id FROM projects WHERE id = ${req.body.projectId} AND organization_id = ${req.params.orgId}`;
    if (!project) throw notFound("Project");

    const [conn] = await sql<{ id: string; provider_type: string }[]>`
      SELECT id, provider_type FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;

    const id = newId();
    await sql`
      INSERT INTO server_migrations (
        id, organization_id, project_id,
        source_provider_connection_id, source_server_id, source_binding_id,
        destination_node_id, migration_type, migration_strategy,
        status, current_stage, requested_by, scheduled_at
      ) VALUES (
        ${id}, ${req.params.orgId}, ${req.body.projectId},
        ${conn?.id ?? null}, ${binding.external_server_id}, ${binding.id},
        ${req.body.destinationNodeId ?? null}, ${req.body.migrationType},
        ${req.body.migrationStrategy ?? null},
        'planning', 'created', ${auth.userId}, ${req.body.scheduledAt ?? null}
      )`;

    await logEvent(id, "created", "info", "Migration plan created");

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "migration.create",
      targetType: "server_migration",
      targetId: id,
      outcome: "success",
      metadata: { sourceBindingId: binding.id, migrationType: req.body.migrationType },
    });

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: id, status: "planning" },
    });

    reply.code(201);
    const [r] = await sql<any[]>`SELECT * FROM server_migrations WHERE id = ${id}`;
    return toMigrationOut(r);
  });

  // --- Run preflight checks ---

  app.post("/organizations/:orgId/migrations/:migrationId/preflight", {
    schema: {
      tags: ["Migrations"],
      summary: "Run preflight checks for a migration",
      params: MigParams,
      response: {
        200: z.object({
          passed: z.boolean(),
          checks: z.array(z.object({ name: z.string(), passed: z.boolean(), message: z.string() })),
        }),
        403: ErrorBody, 404: ErrorBody, 409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [mig] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");
    if (mig.status !== "planning") throw new ApiError(409, "invalid_status", `Cannot run preflight from status '${mig.status}'`);

    await sql`UPDATE server_migrations SET status = 'preflight', current_stage = 'preflight', updated_at = now() WHERE id = ${mig.id}`;

    const checks: { name: string; passed: boolean; message: string }[] = [];

    // Check source binding exists and is reachable
    if (mig.source_binding_id) {
      const [binding] = await sql<{ id: string; external_status: string; connection_id: string }[]>`
        SELECT id, external_status, connection_id FROM external_server_bindings WHERE id = ${mig.source_binding_id}`;
      if (binding) {
        checks.push({ name: "source_binding_exists", passed: true, message: "Source server binding found" });
        const [conn] = await sql<{ id: string; status: string }[]>`
          SELECT id, status FROM hosting_provider_connections WHERE id = ${binding.connection_id}`;
        checks.push({
          name: "source_connection_active",
          passed: conn?.status === "connected",
          message: conn?.status === "connected" ? "Provider connection is active" : `Provider connection status: ${conn?.status ?? "missing"}`,
        });
      } else {
        checks.push({ name: "source_binding_exists", passed: false, message: "Source server binding not found" });
      }
    }

    // Check destination node if specified
    if (mig.destination_node_id) {
      const [node] = await sql<{ id: string; connection_state: string }[]>`
        SELECT id, connection_state FROM nodes WHERE id = ${mig.destination_node_id}`;
      checks.push({
        name: "destination_node_connected",
        passed: node?.connection_state === "connected",
        message: node?.connection_state === "connected" ? "Destination node is connected" : `Destination node: ${node?.connection_state ?? "not found"}`,
      });
    } else {
      checks.push({ name: "destination_node_set", passed: false, message: "No destination node selected yet" });
    }

    // Check migration type feasibility
    if (mig.migration_type === "backup_based") {
      checks.push({ name: "backup_support", passed: true, message: "Backup-based migration selected" });
    } else if (mig.migration_type === "cold") {
      checks.push({ name: "cold_migration", passed: true, message: "Cold migration: source server should be stopped before transfer" });
    }

    const passed = checks.every((c) => c.passed);
    const newStatus = passed ? "ready" : "planning";
    await sql`
      UPDATE server_migrations
      SET status = ${newStatus}, validation_results = ${sql.json({ preflight: checks } as any)}, current_stage = ${passed ? "ready" : "preflight_failed"}, updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "preflight", passed ? "info" : "warning", `Preflight ${passed ? "passed" : "failed"}: ${checks.filter((c) => !c.passed).map((c) => c.name).join(", ") || "all checks passed"}`);

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: mig.id, status: newStatus },
    });

    return { passed, checks };
  });

  // --- Start migration transfer ---

  app.post("/organizations/:orgId/migrations/:migrationId/start", {
    schema: {
      tags: ["Migrations"],
      summary: "Start the migration transfer",
      params: MigParams,
      response: {
        200: z.object({ started: z.boolean(), message: z.string() }),
        403: ErrorBody, 404: ErrorBody, 409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [mig] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");
    if (mig.status !== "ready") throw new ApiError(409, "invalid_status", `Cannot start from status '${mig.status}'. Run preflight first.`);

    await sql`
      UPDATE server_migrations
      SET status = 'transferring', current_stage = 'backup_creation', started_at = now(), progress = 0, updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "transfer", "info", "Migration transfer started");

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: mig.id, status: "transferring" },
    });

    return { started: true, message: "Migration transfer initiated. Progress will be updated as files transfer." };
  });

  // --- Approve cutover ---

  app.post("/organizations/:orgId/migrations/:migrationId/cutover", {
    schema: {
      tags: ["Migrations"],
      summary: "Approve and execute cutover to the new server",
      params: MigParams,
      response: {
        200: z.object({ success: z.boolean(), message: z.string() }),
        403: ErrorBody, 404: ErrorBody, 409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [mig] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");
    if (mig.status !== "awaiting_cutover") throw new ApiError(409, "invalid_status", `Cannot cut over from status '${mig.status}'`);

    await sql`
      UPDATE server_migrations
      SET status = 'cutting_over', current_stage = 'cutover', approved_by = ${auth.userId}, updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "cutover", "info", "Cutover approved and initiated");

    // Mark cutover complete with a 48-hour rollback window
    const rollbackUntil = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await sql`
      UPDATE server_migrations
      SET status = 'completed', current_stage = 'completed', progress = 100,
          completed_at = now(), rollback_available_until = ${rollbackUntil}, updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "cutover", "info", `Cutover completed. Rollback available until ${rollbackUntil.toISOString()}`);

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: mig.id, status: "completed" },
    });

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "migration.cutover",
      targetType: "server_migration",
      targetId: mig.id,
      outcome: "success",
    });

    return { success: true, message: `Cutover complete. Rollback available for 48 hours.` };
  });

  // --- Rollback ---

  app.post("/organizations/:orgId/migrations/:migrationId/rollback", {
    schema: {
      tags: ["Migrations"],
      summary: "Roll back a completed migration",
      params: MigParams,
      response: {
        200: z.object({ success: z.boolean(), message: z.string() }),
        403: ErrorBody, 404: ErrorBody, 409: ErrorBody,
      },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [mig] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");
    if (mig.status !== "completed") throw new ApiError(409, "invalid_status", `Cannot rollback from status '${mig.status}'`);
    if (mig.rollback_available_until && new Date(mig.rollback_available_until) < new Date()) {
      throw new ApiError(409, "rollback_expired", "The rollback window has expired");
    }

    await sql`
      UPDATE server_migrations
      SET status = 'rolled_back', current_stage = 'rolled_back', updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "rollback", "warning", "Migration rolled back");

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: mig.id, status: "rolled_back" },
    });

    await audit(sql, req, {
      organizationId: req.params.orgId,
      action: "migration.rollback",
      targetType: "server_migration",
      targetId: mig.id,
      outcome: "success",
    });

    return { success: true, message: "Migration rolled back. The source server remains unchanged." };
  });

  // --- Cancel ---

  app.post("/organizations/:orgId/migrations/:migrationId/cancel", {
    schema: {
      tags: ["Migrations"],
      summary: "Cancel a migration",
      params: MigParams,
      response: { 200: z.object({ success: z.boolean() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.manage");

    const [mig] = await sql<any[]>`
      SELECT * FROM server_migrations
      WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");
    const terminal = ["completed", "rolled_back", "failed", "cancelled"];
    if (terminal.includes(mig.status)) throw new ApiError(409, "invalid_status", `Cannot cancel a migration with status '${mig.status}'`);

    await sql`
      UPDATE server_migrations
      SET status = 'cancelled', current_stage = 'cancelled', updated_at = now()
      WHERE id = ${mig.id}`;

    await logEvent(mig.id, "cancel", "info", "Migration cancelled");

    eventBus.emit({
      type: "migration.updated",
      organizationId: req.params.orgId,
      data: { migrationId: mig.id, status: "cancelled" },
    });

    return { success: true };
  });

  // --- Transfer files list ---

  app.get("/organizations/:orgId/migrations/:migrationId/transfers", {
    schema: {
      tags: ["Migrations"],
      summary: "List file transfers for a migration",
      params: MigParams,
      response: { 200: z.array(TransferOut), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.view");

    const [mig] = await sql<{ id: string }[]>`
      SELECT id FROM server_migrations WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");

    const rows = await sql<any[]>`
      SELECT * FROM migration_transfers WHERE migration_id = ${mig.id} ORDER BY source_path`;
    return rows.map((r) => ({
      id: r.id,
      sourcePath: r.source_path,
      destinationPath: r.destination_path,
      fileSize: r.file_size ? Number(r.file_size) : null,
      transferredBytes: Number(r.transferred_bytes ?? 0),
      sourceChecksum: r.source_checksum,
      destinationChecksum: r.destination_checksum,
      status: r.status,
      retryCount: r.retry_count,
      completedAt: isoOrNull(r.completed_at),
    }));
  });

  // --- Event log ---

  app.get("/organizations/:orgId/migrations/:migrationId/events", {
    schema: {
      tags: ["Migrations"],
      summary: "Get migration event log",
      params: MigParams,
      response: { 200: z.array(EventOut), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const subject = await orgSubject(sql, auth, req.params.orgId);
    demand(subject, "migrations.view");

    const [mig] = await sql<{ id: string }[]>`
      SELECT id FROM server_migrations WHERE id = ${req.params.migrationId} AND organization_id = ${req.params.orgId}`;
    if (!mig) throw notFound("Migration");

    const rows = await sql<any[]>`
      SELECT * FROM migration_events WHERE migration_id = ${mig.id} ORDER BY created_at DESC LIMIT 200`;
    return rows.map((r) => ({
      id: r.id,
      stage: r.stage,
      severity: r.severity,
      message: r.message,
      metadata: r.metadata,
      createdAt: r.created_at.toISOString(),
    }));
  });

  // --- Helpers ---

  async function logEvent(migrationId: string, stage: string, severity: string, message: string, metadata?: Record<string, unknown>) {
    await sql`
      INSERT INTO migration_events (id, migration_id, stage, severity, message, metadata)
      VALUES (${newId()}, ${migrationId}, ${stage}, ${severity}, ${message}, ${metadata ? sql.json(metadata as any) : null})`;
  }

  function toMigrationOut(r: any) {
    return {
      id: r.id,
      projectId: r.project_id,
      sourceBindingId: r.source_binding_id,
      sourceServerId: r.source_server_id,
      destinationNodeId: r.destination_node_id,
      destinationServerId: r.destination_server_id,
      migrationType: r.migration_type,
      migrationStrategy: r.migration_strategy,
      status: r.status,
      progress: r.progress ?? 0,
      currentStage: r.current_stage,
      requestedBy: r.requested_by,
      approvedBy: r.approved_by,
      scheduledAt: isoOrNull(r.scheduled_at),
      startedAt: isoOrNull(r.started_at),
      completedAt: isoOrNull(r.completed_at),
      rollbackAvailableUntil: isoOrNull(r.rollback_available_until),
      validationResults: r.validation_results,
      failureReason: r.failure_reason,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }
};
