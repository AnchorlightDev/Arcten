import { createDecipheriv } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type postgres from "postgres";

type Sql = postgres.Sql;

const execFileAsync = promisify(execFile);
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const API_BASE = "https://panel.shockbyte.com/api/client";
const KC_TOKEN_URL = "https://auth.shockbyte.com/realms/shockbyte/protocol/openid-connect/token";
const KC_CLIENT_ID = "panel-spa-prod";

function openSecret(mk: Buffer, cipher: Buffer, version: number, aad: string) {
  if (version !== 1) throw new Error(`Provider uses unsupported master-key version ${version}.`);
  const d = createDecipheriv("aes-256-gcm", mk, cipher.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(cipher.subarray(12, 28));
  return Buffer.concat([d.update(cipher.subarray(28)), d.final()]).toString("utf8");
}

async function refreshToken(authData: Record<string, unknown>): Promise<string | null> {
  const refreshTok = authData.refreshToken as string | undefined;
  if (!refreshTok) return null;

  const tokenUrl = (authData.keycloakTokenUrl as string) || KC_TOKEN_URL;
  const clientId = (authData.keycloakClientId as string) || KC_CLIENT_ID;

  const body: Record<string, string> = {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshTok,
  };
  const clientSecret = process.env.ARCTEN_SHOCKBYTE_CLIENT_SECRET;
  if (clientSecret) body.client_secret = clientSecret;

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const tokens = await res.json() as { access_token: string; refresh_token?: string; expires_in?: number };
  authData.accessToken = tokens.access_token;
  if (tokens.refresh_token) authData.refreshToken = tokens.refresh_token;
  if (tokens.expires_in) authData.expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString();
  return tokens.access_token;
}

async function listServersApi(accessToken: string): Promise<Record<string, unknown>[]> {
  const res = await fetch(`${API_BASE}/`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`API error ${res.status}`);
  const data = await res.json() as { data?: { attributes?: Record<string, unknown> }[] };
  return (data.data ?? []).map((s) => s.attributes ?? s as unknown as Record<string, unknown>);
}

async function listServersCli(cliPath: string): Promise<Record<string, unknown>[]> {
  const { stdout } = await execFileAsync(cliPath, ["server", "list", "--json"], {
    timeout: 30_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  return JSON.parse(stdout) as Record<string, unknown>[];
}

export function providerSyncWorker(sql: Sql, masterKeyBase64: string | undefined) {
  const mk = masterKeyBase64 ? Buffer.from(masterKeyBase64, "base64") : null;

  return async function syncProviders(): Promise<Record<string, number>> {
    if (!mk) return { skipped: 1 };

    const connections = await sql<{
      id: string;
      organization_id: string;
      provider_type: string;
      encrypted_auth: Buffer;
      auth_key_version: number;
      status: string;
    }[]>`
      SELECT id, organization_id, provider_type, encrypted_auth, auth_key_version, status
      FROM hosting_provider_connections
      WHERE status = 'connected'
        AND (last_sync_at IS NULL OR last_sync_at < now() - interval '5 minutes')
      ORDER BY last_sync_at ASC NULLS FIRST
      LIMIT 5`;

    let synced = 0;
    let errors = 0;

    for (const conn of connections) {
      try {
        const authData = JSON.parse(openSecret(mk, conn.encrypted_auth, conn.auth_key_version, `provider:${conn.id}`));

        let servers: Record<string, unknown>[];
        if ((authData.authMethod === "oauth" || authData.authMethod === "api_key") && typeof authData.accessToken === "string") {
          try {
            servers = await listServersApi(authData.accessToken);
          } catch (apiErr) {
            const newToken = await refreshToken(authData);
            if (newToken) {
              servers = await listServersApi(newToken);
              const { createCipheriv, randomBytes } = await import("node:crypto");
              const iv = randomBytes(12);
              const payload = Buffer.from(JSON.stringify(authData), "utf8");
              const cipher = createCipheriv("aes-256-gcm", mk, iv);
              cipher.setAAD(Buffer.from(`provider:${conn.id}`));
              const enc = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
              await sql`UPDATE hosting_provider_connections SET encrypted_auth = ${enc}, updated_at = now() WHERE id = ${conn.id}`;
            } else {
              throw apiErr;
            }
          }
        } else {
          servers = await listServersCli(authData.cliPath ?? "panel");
        }

        for (const s of servers) {
          const externalId = String(s.identifier ?? s.id ?? s.serverId ?? s.server_id ?? "");
          if (!externalId || !SAFE_ID.test(externalId)) continue;

          const name = String(s.name ?? s.hostname ?? "");
          const status = mapStatus(s.status ?? s.state ?? s.current_state);
          const address = typeof s.address === "string" ? s.address : typeof s.ip === "string" ? s.ip : null;
          const port = typeof s.port === "number" ? s.port : typeof s.primaryPort === "number" ? s.primaryPort : null;

          const existing = await sql<{ id: string }[]>`
            SELECT id FROM external_server_bindings
            WHERE connection_id = ${conn.id} AND external_server_id = ${externalId}`;

          if (existing.length > 0) {
            await sql`
              UPDATE external_server_bindings
              SET external_name = ${name}, external_status = ${status},
                  external_address = ${address}, external_port = ${port},
                  last_seen_at = now(), updated_at = now()
              WHERE id = ${existing[0]!.id}`;
          }
        }

        await sql`
          UPDATE hosting_provider_connections
          SET last_sync_at = now(), last_sync_error = NULL, updated_at = now()
          WHERE id = ${conn.id}`;

        await sql`
          INSERT INTO provider_sync_history (id, connection_id, organization_id, sync_type, status, servers_found, started_at, completed_at)
          VALUES (gen_random_uuid(), ${conn.id}, ${conn.organization_id}, 'periodic', 'completed', ${servers.length}, now(), now())`;

        synced++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown sync error";
        const isAuthError = msg.includes("401") || msg.includes("403") || msg.includes("auth") || msg.includes("token");
        await sql`
          UPDATE hosting_provider_connections
          SET last_sync_error = ${msg.slice(0, 500)},
              status = CASE WHEN ${isAuthError} THEN 'authentication_required' ELSE status END,
              updated_at = now()
          WHERE id = ${conn.id}`;
        errors++;
      }
    }

    return { synced, errors };
  };
}

function mapStatus(raw: unknown): string {
  const s = String(raw ?? "unknown").toLowerCase();
  const map: Record<string, string> = {
    running: "online", online: "online",
    starting: "starting", stopping: "stopping",
    stopped: "offline", offline: "offline",
    crashed: "crashed", installing: "starting",
    suspended: "maintenance",
  };
  return map[s] ?? "unknown";
}
