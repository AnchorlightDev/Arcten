/** Signing in to GitHub as Arcten's GitHub App: a signed token names the App, and GitHub swaps it for a short-lived one for a single installation. */
import { createDecipheriv, createSign } from "node:crypto";
import type postgres from "postgres";

export const githubApi = () => (process.env.ARCTEN_GITHUB_API ?? "https://api.github.com").replace(/\/$/, "");
export const GITHUB_HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Arcten" };

export interface GitHubAppKey { appId: string; privateKeyPem: string }

/** The App's id and key from the encrypted platform secrets, or null when none is set up. */
export async function readGitHubApp(sql: postgres.Sql, masterKey: Buffer | null): Promise<GitHubAppKey | null> {
  if (!masterKey) return null;
  const [row] = await sql<{ ciphertext: Buffer; key_version: number }[]>`SELECT ciphertext, key_version FROM platform_secrets WHERE key = 'github.app'`;
  if (!row) return null;
  if (row.key_version !== 1) throw new Error(`The GitHub App's secret uses unsupported master-key version ${row.key_version}.`);
  const d = createDecipheriv("aes-256-gcm", masterKey, row.ciphertext.subarray(0, 12));
  d.setAAD(Buffer.from("github.app"));
  d.setAuthTag(row.ciphertext.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(row.ciphertext.subarray(28)), d.final()]).toString("utf8")) as GitHubAppKey;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** App JWT (RS256), valid 9 minutes, backdated 60 s for clock skew. */
export function appJwt(cfg: GitHubAppKey, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(cfg.privateKeyPem))}`;
}

const tokens = new Map<string, { token: string; expires: number }>();

/** Short-lived, read-only token for an installation, limited to one repository when it is named. */
export async function installationToken(cfg: GitHubAppKey, installationId: number, repoFullName?: string): Promise<string> {
  const key = `${cfg.appId}:${installationId}:${repoFullName ?? "*"}`;
  const hit = tokens.get(key);
  if (hit && hit.expires > Date.now() + 5 * 60_000) return hit.token;
  const res = await fetch(`${githubApi()}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { ...GITHUB_HEADERS, authorization: `Bearer ${appJwt(cfg)}`, "content-type": "application/json" },
    body: JSON.stringify({ permissions: { contents: "read", metadata: "read" }, ...(repoFullName ? { repositories: [repoFullName.split("/")[1]] } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(`GitHub API ${res.status}: ${body.message ?? res.statusText}`);
  }
  const r = (await res.json()) as { token: string; expires_at: string };
  tokens.set(key, { token: r.token, expires: Date.parse(r.expires_at) });
  return r.token;
}
