/**
 * GitHub App integration. Arcten authenticates as a GitHub App (not personal
 * tokens): an RS256 JWT identifies the App, which exchanges it for short-lived,
 * repository-scoped installation tokens. Tokens are minted at the moment a
 * build is dispatched and never stored.
 */
import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import type { Sql } from "./db.js";
import { getSecret, putSecret, type MasterKey } from "./secrets.js";

export interface GitHubAppConfig {
  appId: string;
  slug: string;
  privateKeyPem: string;
  webhookSecret: string;
}

export const GITHUB_API = process.env.ARCTEN_GITHUB_API ?? "https://api.github.com";

export async function getAppConfig(sql: Sql, mk: MasterKey): Promise<GitHubAppConfig | null> {
  const raw = await getSecret(sql, mk, "github.app");
  return raw ? (JSON.parse(raw.toString()) as GitHubAppConfig) : null;
}

export async function saveAppConfig(sql: Sql, mk: MasterKey, cfg: GitHubAppConfig) {
  await putSecret(sql, mk, "github.app", Buffer.from(JSON.stringify(cfg)));
}

/**
 * The GitHub App manifest (https://docs.github.com/apps/creating-github-apps/registering-a-github-app-from-a-manifest).
 * The admin POSTs this to GitHub, clicks "Create", and GitHub redirects back with
 * a code Arcten exchanges for the app's id, slug, webhook secret and private key —
 * so nothing is pasted by hand.
 */
export function githubManifest(publicUrl: string, name = "Arcten") {
  const base = publicUrl.replace(/\/$/, "");
  const redirect = `${base}/settings/integrations/github/app-callback`;
  return {
    name,
    url: base,
    hook_attributes: { url: `${base}/api/v1/github/webhook`, active: true },
    redirect_url: redirect,
    callback_urls: [redirect],
    setup_url: `${base}/api/v1/github/callback`,
    setup_on_update: true,
    // Public = installable on any GitHub account or organisation (yours or a client's), not just the one
    // that owns the app. It grants nothing by itself: each account's owner has to install it, and Arcten
    // only links an installation that came back through a signed link started by an Arcten admin.
    public: true,
    default_permissions: { contents: "read", metadata: "read" },
    default_events: ["push"],
  };
}

/** Exchanges a one-time manifest code for the created app's credentials. */
export async function exchangeManifest(code: string): Promise<GitHubAppConfig> {
  const res = await fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "Arcten", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub couldn't finish creating the app (HTTP ${res.status}). The one-time code may have expired; try again.`);
  const d = (await res.json()) as { id: number; slug: string; pem: string; webhook_secret: string };
  if (!d.id || !d.slug || !d.pem || !d.webhook_secret) throw new Error("GitHub's response was missing the app credentials.");
  return { appId: String(d.id), slug: d.slug, privateKeyPem: d.pem, webhookSecret: d.webhook_secret };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** App JWT (RS256), valid 9 minutes, backdated 60 s for clock skew. */
export function appJwt(cfg: Pick<GitHubAppConfig, "appId" | "privateKeyPem">, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(cfg.privateKeyPem))}`;
}

/** Verifies X-Hub-Signature-256 over the raw request body, in constant time. */
export function verifyWebhookSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

async function gh<T>(path: string, init: RequestInit & { token: string }): Promise<T> {
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "arcten-by-anchorlight",
      authorization: `Bearer ${init.token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(`GitHub API ${res.status}: ${body.message ?? res.statusText}`);
  }
  return (await res.json()) as T;
}

const tokenCache = new Map<string, { token: string; expires: number }>();

/** Short-lived token restricted to one repository with read-only contents access. */
export async function installationToken(cfg: GitHubAppConfig, installationId: number, repoFullName?: string): Promise<string> {
  const key = `${installationId}:${repoFullName ?? "*"}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expires > Date.now() + 5 * 60_000) return hit.token;
  const body: Record<string, unknown> = { permissions: { contents: "read", metadata: "read" } };
  if (repoFullName) body.repositories = [repoFullName.split("/")[1]];
  const r = await gh<{ token: string; expires_at: string }>(`/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    token: appJwt(cfg),
    body: JSON.stringify(body),
  });
  tokenCache.set(key, { token: r.token, expires: Date.parse(r.expires_at) });
  return r.token;
}

export async function getInstallation(cfg: GitHubAppConfig, installationId: number) {
  return gh<{ id: number; account: { login: string; type: string }; repository_selection: string; suspended_at: string | null }>(
    `/app/installations/${installationId}`,
    { token: appJwt(cfg) },
  );
}

export async function listInstallationRepos(cfg: GitHubAppConfig, installationId: number) {
  const token = await installationToken(cfg, installationId);
  const out: { fullName: string; private: boolean; defaultBranch: string; cloneUrl: string; updatedAt: string }[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await gh<{ repositories: { full_name: string; private: boolean; default_branch: string; clone_url: string; updated_at: string }[]; total_count: number }>(
      `/installation/repositories?per_page=100&page=${page}`,
      { token },
    );
    out.push(...r.repositories.map((x) => ({ fullName: x.full_name, private: x.private, defaultBranch: x.default_branch, cloneUrl: x.clone_url, updatedAt: x.updated_at })));
    if (out.length >= r.total_count || r.repositories.length < 100) break;
  }
  return out;
}

/** Signed, expiring `state` for the install round-trip (binds it to org + user). */
export function signState(secret: Buffer, data: { orgId: string; userId: string }, ttlMs = 15 * 60_000): string {
  const payload = b64url(JSON.stringify({ ...data, exp: Date.now() + ttlMs }));
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function verifyState(secret: Buffer, state: string): { orgId: string; userId: string } | null {
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as { orgId: string; userId: string; exp: number };
  return data.exp > Date.now() ? { orgId: data.orgId, userId: data.userId } : null;
}

/** Latest commit on a branch, read with a repo-scoped installation token (used by scheduled auto-update). */
export async function branchHead(cfg: GitHubAppConfig, installationId: number, repoFullName: string, branch: string): Promise<{ sha: string; message: string; author: string | null }> {
  const token = await installationToken(cfg, installationId, repoFullName);
  const c = await gh<{ sha: string; commit: { message: string; author: { name?: string } | null } }>(
    `/repos/${repoFullName}/commits/${encodeURIComponent(branch)}`, { token },
  );
  return { sha: c.sha, message: c.commit.message, author: c.commit.author?.name ?? null };
}

/** All branches of a repository, default branch first. */
export async function listRepoBranches(cfg: GitHubAppConfig, installationId: number, repoFullName: string): Promise<{ name: string; isDefault: boolean }[]> {
  const token = await installationToken(cfg, installationId, repoFullName);
  const repo = await gh<{ default_branch: string }>(`/repos/${repoFullName}`, { token });
  const names: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await gh<{ name: string }[]>(`/repos/${repoFullName}/branches?per_page=100&page=${page}`, { token });
    names.push(...r.map((b) => b.name));
    if (r.length < 100) break;
  }
  return names
    .map((name) => ({ name, isDefault: name === repo.default_branch }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}
