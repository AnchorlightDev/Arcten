import { createHash, createHmac } from "node:crypto";
import type { Sql } from "./db.js";
import { getSecret, putSecret, type MasterKey } from "./secrets.js";

const SECRET_KEY = "minecraft-backup-storage";
export interface BackupStorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export async function getBackupStorage(sql: Sql, mk: MasterKey): Promise<BackupStorageConfig | null> {
  const value = await getSecret(sql, mk, SECRET_KEY);
  if (!value) return null;
  return JSON.parse(value.toString("utf8")) as BackupStorageConfig;
}

export async function saveBackupStorage(sql: Sql, mk: MasterKey, cfg: BackupStorageConfig | null) {
  if (cfg) await putSecret(sql, mk, SECRET_KEY, Buffer.from(JSON.stringify(cfg)));
  else await sql`DELETE FROM platform_secrets WHERE key = ${SECRET_KEY}`;
}

const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const hmac = (key: Buffer | string, value: string) => createHmac("sha256", key).update(value).digest();
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Creates short-lived path-style S3 presigned URLs; credentials never reach an agent. */
export function backupObjectUrl(cfg: BackupStorageConfig, key: string, method: "PUT" | "GET" | "DELETE", now = new Date()) {
  const endpoint = new URL(cfg.endpoint);
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const objectPath = [cfg.bucket, ...key.split("/")].map(encode).join("/");
  const canonicalUri = `${endpoint.pathname.replace(/\/$/, "")}/${objectPath}`;
  const params: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${cfg.accessKeyId}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", "7200"],
    ["X-Amz-SignedHeaders", "host"],
  ];
  // SigV4 sorts the encoded query names bytewise (locale-aware ordering is not stable).
  const canonicalQuery = params.map(([k, v]) => [encode(k), encode(v)] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalHeaders = `host:${endpoint.host.toLowerCase()}\n`;
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(canonicalRequest)}`;
  const kDate = hmac(`AWS4${cfg.secretAccessKey}`, day);
  const kRegion = hmac(kDate, cfg.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return `${endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

