/**
 * Dispatch-time secret injection.
 *
 * Operations are stored with placeholders (`$inject`), never with secret
 * values. The gateway expands them in memory immediately before sending the
 * operation to the agent over mutual TLS:
 *   - env:       the service's runtime environment (decrypted). For a deployment of an
 *                existing revision (rollback/redeploy) the revision's own snapshot is used.
 *   - buildArgs: the service's non-secret build-time variables
 *   - gitToken:  a short-lived GitHub installation token scoped to one repository
 */
import type { Sql } from "./db.js";
import { getAppConfig, installationToken } from "./github.js";
import { openValue, sealValue, type MasterKey } from "./secrets.js";
import { signedJarPath } from "./jars.js";
import { backupObjectUrl, getBackupStorage } from "./backup-storage.js";

export interface Inject {
  env?: { serviceId: string; revisionId: string };
  buildArgs?: { serviceId: string };
  gitToken?: { installationId: number; repoFullName: string };
  registry?: boolean | { host: string; serviceId?: string };
  /** Velocity modern-forwarding secret of a Minecraft network, placed at params.network.forwardingSecret or params.forwardingSecret. */
  forwardingSecret?: { networkId: string; at: "network" | "root" };
  /** Uploaded jar: a short-lived signed download link for this node (relative to its control plane URL). */
  jarDownload?: { jarId: string; nodeId: string };
  /** A managed database's password, decrypted into params.password. */
  dbSecret?: { databaseId: string };
  /** A shared database server's administrator password, injected only while provisioning its first instance. */
  dbServerSecret?: { serverId: string };
  /** A PostgreSQL physical replication password, decrypted only for replication operations. */
  dbReplicationSecret?: { replicationId: string };
  backupStorage?: { serverId?: string; databaseId?: string; backupId: string; action: "upload" | "download" | "delete"; storageKey?: string; optional?: boolean };
}

export async function networkSecret(sql: Sql, mk: MasterKey, networkId: string): Promise<string> {
  const [n] = await sql<{ secret_cipher: Buffer; secret_key_version: number }[]>`SELECT secret_cipher, secret_key_version FROM minecraft_networks WHERE id = ${networkId}`;
  if (!n) throw new Error("Network not found for secret injection");
  return openValue(mk, n.secret_cipher, n.secret_key_version, `mc-network-secret:${networkId}`);
}

export async function loadEnv(sql: Sql, mk: MasterKey, serviceId: string, buildTime: boolean): Promise<Record<string, string>> {
  const rows = await sql<{ key: string; value_cipher: Buffer; key_version: number }[]>`
    SELECT key, value_cipher, key_version FROM service_env_vars WHERE service_id = ${serviceId} AND build_time = ${buildTime}`;
  return Object.fromEntries(rows.map((r) => [r.key, openValue(mk, r.value_cipher, r.key_version, `env:${serviceId}:${r.key}`)]));
}

export async function expand(sql: Sql, mk: MasterKey, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const inj = params.$inject as Inject | undefined;
  if (!inj) return params;
  const { $inject: _, ...out } = params;

  if (inj.buildArgs) {
    out.buildArgs = { ...(await loadEnv(sql, mk, inj.buildArgs.serviceId, true)), ...((out.buildArgs as object) ?? {}) };
  }

  if (inj.env) {
    const { serviceId, revisionId } = inj.env;
    const [rev] = await sql<{ env_cipher: Buffer | null; env_key_version: number | null }[]>`
      SELECT env_cipher, env_key_version FROM service_revisions WHERE id = ${revisionId} AND service_id = ${serviceId}`;
    if (!rev) throw new Error("Revision not found for env injection");
    if (rev.env_cipher && rev.env_key_version) {
      out.env = JSON.parse(openValue(mk, rev.env_cipher, rev.env_key_version, `revision-env:${revisionId}`));
    } else {
      // First run of this revision: freeze the current env into it for exact rollbacks later.
      const env = await loadEnv(sql, mk, serviceId, false);
      const sealed = sealValue(mk, JSON.stringify(env), `revision-env:${revisionId}`);
      await sql`UPDATE service_revisions SET env_cipher = ${sealed.cipher}, env_key_version = ${sealed.version}
                WHERE id = ${revisionId} AND env_cipher IS NULL`;
      out.env = env;
    }
  }

  if (inj.forwardingSecret) {
    const secret = await networkSecret(sql, mk, inj.forwardingSecret.networkId);
    if (inj.forwardingSecret.at === "network") out.network = { ...((out.network as object) ?? {}), forwardingSecret: secret };
    else out.forwardingSecret = secret;
  }

  if (inj.jarDownload) out.jarUrl = `cp:${signedJarPath(mk, inj.jarDownload.jarId, inj.jarDownload.nodeId)}`;

  if (inj.dbSecret) {
    const [d] = await sql<{ password_cipher: Buffer; password_key_version: number }[]>`
      SELECT password_cipher, password_key_version FROM managed_databases WHERE id = ${inj.dbSecret.databaseId}`;
    if (!d) throw new Error("Database not found for password injection");
    out.password = openValue(mk, d.password_cipher, d.password_key_version, `db-password:${inj.dbSecret.databaseId}`);
  }

  if (inj.dbServerSecret) {
    const [s] = await sql<{ admin_password_cipher: Buffer; admin_key_version: number }[]>`
      SELECT admin_password_cipher, admin_key_version FROM database_servers WHERE id = ${inj.dbServerSecret.serverId}`;
    if (!s?.admin_password_cipher || !s.admin_key_version) throw new Error("Shared database administrator credential was not found.");
    out.adminPassword = openValue(mk, s.admin_password_cipher, s.admin_key_version, `db-server-password:${inj.dbServerSecret.serverId}`);
  }

  if (inj.dbReplicationSecret) {
    const [replication] = await sql<{ replication_password_cipher: Buffer; replication_key_version: number }[]>`
      SELECT replication_password_cipher, replication_key_version FROM database_server_replications WHERE id = ${inj.dbReplicationSecret.replicationId}`;
    if (!replication) throw new Error("Database replication credential was not found.");
    out.replicationPassword = openValue(mk, replication.replication_password_cipher, replication.replication_key_version, `db-replication-password:${inj.dbReplicationSecret.replicationId}`);
  }

  if (inj.backupStorage) {
    const { serverId, databaseId, backupId, action, storageKey } = inj.backupStorage;
    const cfg = await getBackupStorage(sql, mk);
    if (!cfg) {
      if (!inj.backupStorage.optional) throw new Error("Off-node backup storage is not configured.");
    } else {
      const resourceKey = serverId ? `minecraft/${serverId}` : databaseId ? `databases/${databaseId}` : null;
      if (!storageKey && !resourceKey) throw new Error("Backup storage resource ID is missing.");
      const key = storageKey ?? `${cfg.prefix ? `${cfg.prefix}/` : ""}${resourceKey}/${backupId}.${databaseId ? "dump.gz" : "tar.gz"}`;
      out.backupStorage = {
        key,
        ...(action === "upload" ? { uploadUrl: backupObjectUrl(cfg, key, "PUT") } : {}),
        ...(action === "download" ? { downloadUrl: backupObjectUrl(cfg, key, "GET") } : {}),
        ...(action === "delete" ? { deleteUrl: backupObjectUrl(cfg, key, "DELETE") } : {}),
      };
    }
  }

  if (inj.gitToken) {
    const cfg = await getAppConfig(sql, mk);
    if (!cfg) throw new Error("The GitHub App isn't configured. Add it in Settings → Integrations.");
    out.gitToken = await installationToken(cfg, inj.gitToken.installationId, inj.gitToken.repoFullName);
  }
  if (inj.registry) {
    const configuredHost = process.env.ARCTEN_IMAGE_REGISTRY?.trim().toLowerCase();
    const host = typeof inj.registry === "object" ? inj.registry.host.trim().toLowerCase() : configuredHost;
    const namespace = (process.env.ARCTEN_IMAGE_REGISTRY_NAMESPACE ?? "arcten").trim().replace(/^\/+|\/+$/g, "");
    let username = process.env.ARCTEN_IMAGE_REGISTRY_USERNAME;
    let password = process.env.ARCTEN_IMAGE_REGISTRY_PASSWORD;
    let serviceCredentialMatched = false;
    if (host) {
      if (!/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::[0-9]{1,5})?$/.test(host)) throw new Error("The image registry must be a host, without a URL scheme or path.");
      const matchingConfiguredRegistry = configuredHost === host;
      const resolvedNamespace = typeof inj.registry === "object" && !matchingConfiguredRegistry ? "" : namespace;
      if (typeof inj.registry === "object" && inj.registry.serviceId) {
        const [credential] = await sql<{ host: string; username: string; password_cipher: Buffer; key_version: number }[]>`
          SELECT host, username, password_cipher, key_version FROM service_registry_credentials WHERE service_id = ${inj.registry.serviceId}`;
        if (credential?.host === host) {
          username = credential.username;
          password = openValue(mk, credential.password_cipher, credential.key_version, `service-registry:${inj.registry.serviceId}`);
          serviceCredentialMatched = true;
        }
      }
      if (resolvedNamespace && !/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(resolvedNamespace)) throw new Error("ARCTEN_IMAGE_REGISTRY_NAMESPACE must contain lowercase OCI path components.");
      if (matchingConfiguredRegistry && !serviceCredentialMatched && !!process.env.ARCTEN_IMAGE_REGISTRY_USERNAME !== !!process.env.ARCTEN_IMAGE_REGISTRY_PASSWORD) throw new Error("Both ARCTEN_IMAGE_REGISTRY_USERNAME and ARCTEN_IMAGE_REGISTRY_PASSWORD must be configured together.");
      const canUsePlatformCredentials = matchingConfiguredRegistry && !!username && !!password;
      out.registry = { host, namespace: resolvedNamespace, ...((serviceCredentialMatched || canUsePlatformCredentials) && username && password ? { username, password } : {}) };
    } else if (username || password) {
      throw new Error("Set ARCTEN_IMAGE_REGISTRY when configuring registry credentials.");
    }
  }
  return out;
}
