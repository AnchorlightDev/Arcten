import { hash, verify, Algorithm } from "@node-rs/argon2";
import { createHash, randomBytes, randomUUID } from "node:crypto";

/** Argon2id, OWASP baseline (m=64 MiB, t=3, p=2). */
const ARGON = { algorithm: Algorithm.Argon2id, memoryCost: 65536, timeCost: 3, parallelism: 2 } as const;

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;

export function hashPassword(pw: string): Promise<string> {
  return hash(pw, ARGON);
}

export async function verifyPassword(encoded: string, pw: string): Promise<boolean> {
  try {
    return await verify(encoded, pw);
  } catch {
    return false;
  }
}

// Verified against when the user doesn't exist so timing doesn't leak account existence.
let dummy: Promise<string> | undefined;
export async function burnVerify(pw: string): Promise<void> {
  dummy ??= hashPassword("lodestar-timing-equaliser");
  await verifyPassword(await dummy, pw);
}

/** 256-bit URL-safe opaque token. Only its SHA-256 is ever stored. */
export function newToken(prefix: string): { raw: string; hash: Buffer } {
  const raw = prefix + randomBytes(32).toString("base64url");
  return { raw, hash: hashToken(raw) };
}

export function hashToken(raw: string): Buffer {
  return createHash("sha256").update(raw).digest();
}

export function newId(): string {
  return randomUUID();
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
    .replace(/-$/, "");
}

export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/;
