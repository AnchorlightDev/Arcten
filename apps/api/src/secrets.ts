/**
 * Encryption at rest for platform secrets: AES-256-GCM under a master key that
 * lives outside the database (LODESTAR_MASTER_KEY, or a key file in dev).
 * Ciphertext layout: [12-byte IV][16-byte tag][ciphertext].
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Sql } from "./db.js";

export interface MasterKey {
  version: number;
  key: Buffer;
}

export function loadMasterKey(opts: { env: "development" | "production"; value?: string; devKeyFile: string }): MasterKey {
  if (opts.value) {
    const key = Buffer.from(opts.value, "base64");
    if (key.length !== 32) throw new Error("LODESTAR_MASTER_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32).");
    return { version: 1, key };
  }
  if (opts.env === "production") {
    throw new Error("LODESTAR_MASTER_KEY is required in production. Generate one with: openssl rand -base64 32");
  }
  // Development only: persist a generated key next to the repo so restarts can decrypt.
  if (!existsSync(opts.devKeyFile)) {
    mkdirSync(path.dirname(opts.devKeyFile), { recursive: true });
    writeFileSync(opts.devKeyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
  }
  return { version: 1, key: Buffer.from(readFileSync(opts.devKeyFile, "utf8").trim(), "base64") };
}

export function encrypt(mk: MasterKey, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", mk.key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decrypt(mk: MasterKey, blob: Buffer, aad: string): Buffer {
  const d = createDecipheriv("aes-256-gcm", mk.key, blob.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

export async function getSecret(sql: Sql, mk: MasterKey, key: string): Promise<Buffer | null> {
  const [row] = await sql<{ ciphertext: Buffer; key_version: number }[]>`
    SELECT ciphertext, key_version FROM platform_secrets WHERE key = ${key}`;
  if (!row) return null;
  if (row.key_version !== mk.version) throw new Error(`Secret ${key} uses master key v${row.key_version}; loaded key is v${mk.version}.`);
  try {
    return decrypt(mk, row.ciphertext, key);
  } catch {
    throw new Error(`Cannot decrypt platform secret "${key}". Is LODESTAR_MASTER_KEY the key this install was created with?`);
  }
}

/** Inserts only if absent; returns whichever value won (safe under concurrent start-up). */
export async function putSecretIfAbsent(sql: Sql, mk: MasterKey, key: string, value: Buffer): Promise<Buffer> {
  await sql`INSERT INTO platform_secrets (key, ciphertext, key_version)
            VALUES (${key}, ${encrypt(mk, value, key)}, ${mk.version}) ON CONFLICT (key) DO NOTHING`;
  return (await getSecret(sql, mk, key))!;
}

/** Encrypts a single value bound to its purpose (AAD), e.g. "env:<serviceId>:<KEY>". */
export function sealValue(mk: MasterKey, value: string, aad: string): { cipher: Buffer; version: number } {
  return { cipher: encrypt(mk, Buffer.from(value, "utf8"), aad), version: mk.version };
}

export function openValue(mk: MasterKey, cipher: Buffer, version: number, aad: string): string {
  if (version !== mk.version) throw new Error(`Value encrypted with master key v${version}; loaded key is v${mk.version}`);
  return decrypt(mk, cipher, aad).toString("utf8");
}

/** Insert or replace a secret. */
export async function putSecret(sql: Sql, mk: MasterKey, key: string, value: Buffer): Promise<void> {
  await sql`INSERT INTO platform_secrets (key, ciphertext, key_version) VALUES (${key}, ${encrypt(mk, value, key)}, ${mk.version})
            ON CONFLICT (key) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, key_version = EXCLUDED.key_version, rotated_at = now()`;
}
