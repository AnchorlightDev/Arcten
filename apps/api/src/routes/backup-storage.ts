import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { audit } from "../audit.js";
import { getBackupStorage, saveBackupStorage, type BackupStorageConfig } from "../backup-storage.js";
import { ApiError, ErrorBody, requireAuth } from "../http.js";

function requirePlatform(req: Parameters<typeof requireAuth>[0]) {
  const auth = requireAuth(req);
  if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
  return auth;
}

const Public = z.object({ configured: z.boolean(), endpoint: z.string().nullable(), bucket: z.string().nullable(), region: z.string().nullable(), prefix: z.string().nullable() });
const Body = z.object({
  endpoint: z.string().url().max(500), bucket: z.string().min(3).max(63).regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/),
  region: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/), prefix: z.string().max(200).default("minecraft-backups"),
  accessKeyId: z.string().min(1).max(256).optional(), secretAccessKey: z.string().min(1).max(512).optional(),
});

export const backupStorageRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  app.get("/settings/backup-storage", { schema: { tags: ["Backups"], summary: "S3-compatible off-node backup target status", response: { 200: Public } } }, async (req) => {
    requirePlatform(req);
    const c = await getBackupStorage(sql, mk);
    return { configured: !!c, endpoint: c?.endpoint ?? null, bucket: c?.bucket ?? null, region: c?.region ?? null, prefix: c?.prefix ?? null };
  });

  app.put("/settings/backup-storage", {
    schema: { tags: ["Backups"], summary: "Configure an encrypted S3-compatible backup target", body: Body, response: { 200: Public, 400: ErrorBody, 403: ErrorBody, 409: ErrorBody } },
  }, async (req) => {
    const auth = requirePlatform(req);
    const endpoint = new URL(req.body.endpoint);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new ApiError(400, "invalid_backup_endpoint", "Use an HTTPS S3 endpoint without embedded credentials, query parameters, or fragments.");
    const prefix = req.body.prefix.replace(/^\/+|\/+$/g, "");
    if (prefix && !/^[A-Za-z0-9._/-]+$/.test(prefix)) throw new ApiError(400, "invalid_backup_prefix", "Backup prefix may contain letters, numbers, dots, dashes, underscores, and slashes.");
    const current = await getBackupStorage(sql, mk);
    if (!!req.body.accessKeyId !== !!req.body.secretAccessKey) throw new ApiError(400, "incomplete_backup_credentials", "Provide both access key and secret key to rotate credentials.");
    if (!current && (!req.body.accessKeyId || !req.body.secretAccessKey)) throw new ApiError(400, "missing_backup_credentials", "Access key and secret key are required for the first configuration.");
    const next: BackupStorageConfig = {
      ...req.body, endpoint: endpoint.toString().replace(/\/$/, ""), prefix,
      accessKeyId: req.body.accessKeyId ?? current!.accessKeyId,
      secretAccessKey: req.body.secretAccessKey ?? current!.secretAccessKey,
    };
    const [used] = await sql<{ count: number }[]>`SELECT
      (SELECT count(*) FROM minecraft_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('pending', 'running', 'deleting')) +
      (SELECT count(*) FROM database_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_schedule_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_volume_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_schedule_backup_schedules WHERE enabled) +
      (SELECT count(*) FROM service_volume_backup_schedules WHERE enabled) AS count`;
    if ((used?.count ?? 0) > 0 && current && (current.endpoint !== next.endpoint || current.bucket !== next.bucket || current.region !== next.region || current.prefix !== next.prefix)) {
      throw new ApiError(409, "backup_target_in_use", "The target location cannot change while off-node backups reference it. Rotate credentials or delete those backups first.");
    }
    await saveBackupStorage(sql, mk, next);
    await audit(sql, req, { action: "backup.storage.configure", targetType: "platform", outcome: "success", metadata: { endpoint: endpoint.origin, bucket: next.bucket, region: next.region, prefix } });
    return { configured: true, endpoint: next.endpoint, bucket: next.bucket, region: next.region, prefix };
  });

  app.delete("/settings/backup-storage", { schema: { tags: ["Backups"], summary: "Remove the S3-compatible backup target", response: { 204: z.null(), 403: ErrorBody, 409: ErrorBody } } }, async (req, reply) => {
    requirePlatform(req);
    const [used] = await sql<{ count: number }[]>`SELECT
      (SELECT count(*) FROM minecraft_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('pending', 'running', 'deleting')) +
      (SELECT count(*) FROM database_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_schedule_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_volume_backups WHERE (storage_key IS NOT NULL AND status <> 'deleted') OR status IN ('running', 'deleting')) +
      (SELECT count(*) FROM service_schedule_backup_schedules WHERE enabled) +
      (SELECT count(*) FROM service_volume_backup_schedules WHERE enabled) AS count`;
    if ((used?.count ?? 0) > 0) throw new ApiError(409, "backup_target_in_use", "Disable automatic backup schedules and delete off-node backups before removing their storage credentials.");
    await saveBackupStorage(sql, mk, null);
    await audit(sql, req, { action: "backup.storage.remove", targetType: "platform", outcome: "success" });
    return reply.code(204).send(null);
  });
};
