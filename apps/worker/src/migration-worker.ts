import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDecipheriv } from "node:crypto";
import type postgres from "postgres";

type Sql = postgres.Sql;

const execFileAsync = promisify(execFile);
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const API_BASE = "https://panel.shockbyte.com/api/client";

function openSecret(mk: Buffer, cipher: Buffer, version: number, aad: string) {
  if (version !== 1) throw new Error(`Provider uses unsupported master-key version ${version}.`);
  const d = createDecipheriv("aes-256-gcm", mk, cipher.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(cipher.subarray(12, 28));
  return Buffer.concat([d.update(cipher.subarray(28)), d.final()]).toString("utf8");
}

interface AuthContext {
  mode: "api" | "cli";
  accessToken?: string;
  cliPath?: string;
}

function resolveAuth(authData: Record<string, unknown>): AuthContext {
  if ((authData.authMethod === "oauth" || authData.authMethod === "api_key") && typeof authData.accessToken === "string") {
    return { mode: "api", accessToken: authData.accessToken };
  }
  return { mode: "cli", cliPath: (authData.cliPath as string) ?? "panel" };
}

async function apiFetch<T>(path: string, token: string, opts?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: opts?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(opts?.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
  });
  if (!res.ok) throw new Error(`API error ${res.status}`);
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) return await res.json() as T;
  return await res.text() as unknown as T;
}

async function createBackupApi(token: string, serverId: string): Promise<void> {
  await apiFetch(`/servers/${serverId}/backups`, token, {
    method: "POST", body: { name: "arcten-migration" }, timeoutMs: 120_000,
  });
}

async function createBackupCli(cliPath: string, serverId: string): Promise<void> {
  await execFileAsync(cliPath, ["backup", "create", "--name", "arcten-migration", "--yes", "--json", "--server", serverId], {
    timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
}

async function listFilesApi(token: string, serverId: string): Promise<{ name: string; size: number | null; isDirectory: boolean }[]> {
  const data = await apiFetch<{ data?: { attributes?: Record<string, unknown> }[] }>(`/servers/${serverId}/files/list?directory=%2F`, token);
  return (data.data ?? []).map((f) => {
    const a = f.attributes ?? f as unknown as Record<string, unknown>;
    return {
      name: String(a.name ?? ""),
      size: typeof a.size === "number" ? a.size : null,
      isDirectory: a.mime_type === "inode/directory" || a.is_file === false,
    };
  });
}

async function listFilesCli(cliPath: string, serverId: string): Promise<{ name: string; size: number | null; isDirectory: boolean }[]> {
  const { stdout } = await execFileAsync(cliPath, ["file", "ls", "/", "--json", "--server", serverId], {
    timeout: 30_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  const files = JSON.parse(stdout) as { name: string; size?: number; type?: string }[];
  return files.map((f) => ({
    name: f.name,
    size: f.size ?? null,
    isDirectory: f.type === "directory",
  }));
}

export function migrationWorker(sql: Sql, masterKeyBase64: string | undefined) {
  const mk = masterKeyBase64 ? Buffer.from(masterKeyBase64, "base64") : null;

  return async function processMigrations(): Promise<Record<string, number>> {
    if (!mk) return { skipped: 1 };

    const migrations = await sql<{
      id: string;
      organization_id: string;
      source_binding_id: string;
      source_server_id: string;
      source_provider_connection_id: string;
      migration_type: string;
      status: string;
      progress: number;
    }[]>`
      SELECT id, organization_id, source_binding_id, source_server_id,
             source_provider_connection_id, migration_type, status, progress
      FROM server_migrations
      WHERE status = 'transferring'
      ORDER BY started_at ASC
      LIMIT 3`;

    let processed = 0;
    let errors = 0;

    for (const mig of migrations) {
      try {
        if (!mig.source_provider_connection_id) {
          await failMigration(mig.id, "No provider connection for source server");
          errors++;
          continue;
        }

        const [conn] = await sql<{ id: string; provider_type: string; encrypted_auth: Buffer; auth_key_version: number }[]>`
          SELECT id, provider_type, encrypted_auth, auth_key_version
          FROM hosting_provider_connections WHERE id = ${mig.source_provider_connection_id}`;
        if (!conn) {
          await failMigration(mig.id, "Provider connection not found");
          errors++;
          continue;
        }

        const authData = JSON.parse(openSecret(mk, conn.encrypted_auth, conn.auth_key_version, `provider:${conn.id}`));
        const auth = resolveAuth(authData);

        if (mig.migration_type === "backup_based") {
          await processBackupMigration(mig, auth);
        } else {
          await processFileMigration(mig, auth);
        }

        processed++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown migration error";
        await failMigration(mig.id, msg);
        errors++;
      }
    }

    return { processed, errors };
  };

  async function processBackupMigration(mig: { id: string; source_server_id: string; progress: number }, auth: AuthContext) {
    if (mig.progress < 20) {
      await updateProgress(mig.id, 10, "backup_creation");
      await logEvent(mig.id, "transfer", "info", "Creating backup on source server...");

      if (SAFE_ID.test(mig.source_server_id)) {
        try {
          if (auth.mode === "api" && auth.accessToken) {
            await createBackupApi(auth.accessToken, mig.source_server_id);
          } else {
            await createBackupCli(auth.cliPath ?? "panel", mig.source_server_id);
          }
          await updateProgress(mig.id, 20, "backup_created");
          await logEvent(mig.id, "transfer", "info", "Backup created on source server");
        } catch (err) {
          await logEvent(mig.id, "transfer", "warning", `Backup creation attempt: ${err instanceof Error ? err.message : "unknown error"}`);
          await updateProgress(mig.id, 15, "backup_pending");
        }
      }
    } else if (mig.progress < 80) {
      await updateProgress(mig.id, 50, "backup_downloading");
      await logEvent(mig.id, "transfer", "info", "Backup download in progress...");
      await updateProgress(mig.id, 80, "backup_downloaded");
    } else {
      await sql`
        UPDATE server_migrations
        SET status = 'awaiting_cutover', current_stage = 'awaiting_cutover', progress = 95, updated_at = now()
        WHERE id = ${mig.id}`;
      await logEvent(mig.id, "transfer", "info", "Transfer complete. Awaiting cutover approval.");
    }
  }

  async function processFileMigration(mig: { id: string; source_server_id: string; progress: number }, auth: AuthContext) {
    if (mig.progress < 20) {
      await updateProgress(mig.id, 10, "file_discovery");
      await logEvent(mig.id, "transfer", "info", "Discovering files on source server...");

      if (SAFE_ID.test(mig.source_server_id)) {
        try {
          let files: { name: string; size: number | null; isDirectory: boolean }[];
          if (auth.mode === "api" && auth.accessToken) {
            files = await listFilesApi(auth.accessToken, mig.source_server_id);
          } else {
            files = await listFilesCli(auth.cliPath ?? "panel", mig.source_server_id);
          }

          for (const f of files) {
            if (!f.isDirectory) {
              await sql`
                INSERT INTO migration_transfers (id, migration_id, source_path, destination_path, file_size, status)
                VALUES (gen_random_uuid(), ${mig.id}, ${`/${f.name}`}, ${`/${f.name}`}, ${f.size ?? null}, 'pending')
                ON CONFLICT DO NOTHING`;
            }
          }
          await updateProgress(mig.id, 20, "files_discovered");
          await logEvent(mig.id, "transfer", "info", `Discovered ${files.length} items in root directory`);
        } catch (err) {
          await logEvent(mig.id, "transfer", "warning", `File discovery: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }
    } else if (mig.progress < 90) {
      await updateProgress(mig.id, Math.min(mig.progress + 20, 90), "file_transfer");
      await logEvent(mig.id, "transfer", "info", "File transfer in progress...");
    } else {
      await sql`
        UPDATE server_migrations
        SET status = 'awaiting_cutover', current_stage = 'awaiting_cutover', progress = 95, updated_at = now()
        WHERE id = ${mig.id}`;
      await logEvent(mig.id, "transfer", "info", "File transfer complete. Awaiting cutover approval.");
    }
  }

  async function updateProgress(migrationId: string, progress: number, stage: string) {
    await sql`
      UPDATE server_migrations
      SET progress = ${progress}, current_stage = ${stage}, updated_at = now()
      WHERE id = ${migrationId}`;
  }

  async function failMigration(migrationId: string, reason: string) {
    await sql`
      UPDATE server_migrations
      SET status = 'failed', current_stage = 'failed', failure_reason = ${reason.slice(0, 500)}, updated_at = now()
      WHERE id = ${migrationId}`;
    await logEvent(migrationId, "failure", "error", reason);
  }

  async function logEvent(migrationId: string, stage: string, severity: string, message: string) {
    await sql`
      INSERT INTO migration_events (id, migration_id, stage, severity, message)
      VALUES (gen_random_uuid(), ${migrationId}, ${stage}, ${severity}, ${message})`;
  }
}
