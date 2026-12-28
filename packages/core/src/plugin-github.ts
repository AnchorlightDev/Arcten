/**
 * Plugins whose builds are files on GitHub releases.
 *
 * GitHub gives a SHA-256 for each release file, so a jar can be traced to the release it came from. Repositories
 * in a GitHub account the organisation connected to Arcten are searched for that, private ones included. In
 * those a jar is also matched by its name: only the organisation can publish there, which isn't true of GitHub
 * as a whole. A repository anywhere else has to be named by the jar itself, or linked by a person.
 */
import type postgres from "postgres";
import { githubApi, GITHUB_HEADERS, installationToken, readGitHubApp, type GitHubAppKey } from "./github-app.js";
import { pluginKey } from "./plugin-jars.js";
import { comparePluginVersions, PluginSiteError, unfinishedVersion, type NewestPlugin, type PluginPlatform, type PluginTarget } from "./plugin-sites.js";

export interface ReleaseJar { id: number; name: string; sha256: string | null }
export interface Release { tag: string; publishedAt: string; prerelease: boolean; jars: ReleaseJar[] }
/** A repository's releases, newest first. `repo` is its name today: one that was renamed or moved still answers to its old name. */
export interface RepoReleases { repo: string; releases: Release[]; headers: Record<string, string> }

/** Which of an organisation's own repositories a jar comes from. */
export interface OwnBuilds { byChecksum: Map<string, string>; byName: Map<string, Set<string>> }

export interface GitHubReader {
  /** Null when there is no such repository, or it is private and not connected. */
  releases(repo: string): Promise<RepoReleases | null>;
  /** The release jars in the accounts the organisation connected. `wanted` are the checksums looked for: a new one is a reason to look again sooner. */
  ownBuilds(wanted: readonly string[]): Promise<OwnBuilds>;
}

/** The letters and digits of a name, so "Consent-PvP" and "consentpvp" are the same. */
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const jarKey = (file: string) => plain(pluginKey(file) ?? "");

// --- Choosing a file ---

/** Jars for developers, which come beside the plugin itself. */
const NOT_A_PLUGIN = /^original-|[-_.](sources?|javadoc|api|dev|slim|tests?)\.jar$/i;
const ELSEWHERE: Record<PluginPlatform, RegExp> = {
  paper: /velocity|bungee(?!guard)|waterfall|sponge|fabric|forge|quilt/i,
  velocity: /bukkit|spigot|paper|folia|bungee(?!guard)|waterfall|sponge|fabric|forge|quilt/i,
};

/** The jar of a release that is this plugin for this kind of server, or null when that isn't clear. `keys` are names it may have, the surest first. */
export function pickReleaseJar(jars: readonly ReleaseJar[], keys: readonly string[], platform: PluginPlatform): ReleaseJar | null {
  const usable = jars.filter((j) => !NOT_A_PLUGIN.test(j.name));
  const only = (from: ReleaseJar[]) => {
    if (from.length < 2) return from[0] ?? null;
    const here = from.filter((j) => !ELSEWHERE[platform].test(j.name));
    return here.length === 1 ? here[0]! : null;
  };
  for (const key of keys) {
    const hit = key ? only(usable.filter((j) => jarKey(j.name) === key)) : null;
    if (hit) return hit;
  }
  return only(usable);
}

/** The version in a tag or file name: "v1.2.0", "MineMail-1.2.0" and "MineMail-1.2.0.jar" all give "1.2.0". Null when it has none, as for a commit. */
export function versionIn(name: string): string | null {
  const text = name.replace(/\.jar$/i, "").replace(/(^|[^a-z])mc[-_]?\d+(\.\d+)*/gi, "$1");
  return /^v?(\d{1,6})$/i.exec(text)?.[1] ?? /(?:^|[^a-z\d.])v?(\d+(?:\.\d+)+[\w.\-+]*)/i.exec(text)?.[1] ?? null;
}
const shortTag = (tag: string) => tag.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, "$1").slice(0, 60);

export interface NewestOnGitHub extends NewestPlugin {
  /** The release file the server's jar is, when that is known. */
  installedId: string | null;
  installedVersion: string | null;
  update: boolean;
}

/** The newest finished release with a jar for this plugin, and whether it is newer than the jar the server has. Null when the repository is gone. */
export async function newestOnGitHub(reader: GitHubReader, repo: string, target: PluginTarget): Promise<NewestOnGitHub | null> {
  const found = await reader.releases(repo);
  if (!found) return null;
  const { releases } = found;
  const have = target.installed;
  const all = releases.flatMap((r) => r.jars.map((jar) => ({ jar, release: r })));
  const current = (have?.sha256 && all.find((x) => x.jar.sha256 === have.sha256)) || (have?.versionId && all.find((x) => String(x.jar.id) === have.versionId)) || null;
  const installedId = current ? String(current.jar.id) : have?.versionId ?? null;
  const installedVersion = current ? versionIn(current.release.tag) ?? versionIn(current.jar.name) : null;
  const about = { title: found.repo.split("/")[1]!, url: `https://github.com/${found.repo}`, icon: null, installedId, installedVersion };

  const keys = [current ? jarKey(current.jar.name) : "", jarKey(target.currentFile), plain(target.pluginName ?? "")];
  const released = releases.filter((r) => !r.prerelease);
  const finished = released.filter((r) => !unfinishedVersion(r.tag));
  let newest: { jar: ReleaseJar; release: Release } | null = null;
  for (const release of finished.length ? finished : released) {
    const jar = pickReleaseJar(release.jars, keys, target.platform);
    if (jar) { newest = { jar, release }; break; }
  }
  if (!newest) return { ...about, version: null, versionId: null, download: null, update: false, note: "Its GitHub releases have no jar Arcten can use for this server." };

  const { jar, release } = newest;
  const tagged = versionIn(release.tag), version = tagged ?? versionIn(jar.name);
  const order = comparePluginVersions(version, have?.version ?? installedVersion);
  // Builds named after a commit, or put up again under one tag, have no version to compare. Files get higher numbers as they are added.
  const laterBuild = installedId !== null && jar.id > Number(installedId);
  return {
    ...about, version: tagged ?? (version ? `${version} (${shortTag(release.tag)})` : shortTag(release.tag)), versionId: String(jar.id), note: null,
    update: String(jar.id) !== installedId && ((order ?? 0) > 0 || (laterBuild && (order === null || (order === 0 && !tagged)))),
    download: {
      url: `${githubApi()}/repos/${found.repo}/releases/assets/${jar.id}`, fileName: jar.name, headers: { ...found.headers, accept: "application/octet-stream" },
      checksum: jar.sha256 ? { algorithm: "sha256", value: jar.sha256 } : null,
    },
  };
}

// --- Reading GitHub ---

const KEEP_RELEASES_MS = 2 * 60_000, KEEP_INDEX_MS = 6 * 3_600_000, REINDEX_AFTER_MS = 10 * 60_000;
const MAX_REPOS = 500;

type ApiRelease = { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean; published_at?: string | null; assets?: { id?: number; name?: string; state?: string; digest?: string | null }[] };

/** One answer from GitHub, or null for a 404. Throws PluginSiteError. */
async function ask<T>(path: string, headers: Record<string, string>): Promise<T | null> {
  let res: Response;
  try {
    // A repository that was renamed or moved is a redirect. The token only goes along to the same address.
    res = await fetch(githubApi() + path, { headers: { ...GITHUB_HEADERS, ...headers }, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new PluginSiteError("Arcten couldn't reach GitHub.");
  }
  if (res.status === 404 || res.status === 451) return null;
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    throw new PluginSiteError(`GitHub's hourly limit was reached, so plugins from GitHub are checked again later.${headers.authorization ? "" : " Connecting GitHub under Settings, Integrations raises it."}`);
  }
  if (!res.ok) throw new PluginSiteError(`GitHub returned HTTP ${res.status}.`);
  return (await res.json().catch(() => { throw new PluginSiteError("GitHub gave an answer Arcten couldn't read."); })) as T;
}

async function readReleases(repo: string, headers: Record<string, string>): Promise<RepoReleases | null> {
  const list = await ask<ApiRelease[]>(`/repos/${repo}/releases?per_page=100`, headers);
  if (!list) return null;
  if (!Array.isArray(list)) throw new PluginSiteError("GitHub gave an answer Arcten couldn't read.");
  const now = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\//.exec(list[0]?.html_url ?? "")?.[1];
  return {
    repo: now ?? repo, headers,
    releases: list.filter((r) => !r.draft && r.tag_name && r.published_at).map((r) => ({
      tag: r.tag_name!, publishedAt: r.published_at!, prerelease: !!r.prerelease,
      jars: (r.assets ?? []).filter((a) => Number.isSafeInteger(a.id) && /\.jar$/i.test(a.name ?? "") && (a.state ?? "uploaded") === "uploaded")
        .map((a) => ({ id: a.id!, name: a.name!, sha256: /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? "")?.[1]?.toLowerCase() ?? null })),
    })).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)),
  };
}

/**
 * Whether commit `to` of a public repository has everything commit `from` has. False when `from` is on another
 * branch or in a fork, and null when GitHub doesn't know one of them. Throws PluginSiteError.
 */
export async function commitIncludes(repo: string, from: string, to: string): Promise<boolean | null> {
  const status = (await ask<{ status?: string }>(`/repos/${repo}/compare/${from}...${to}?per_page=1`, {}))?.status;
  return status ? status === "ahead" || status === "identical" : null;
}

/** GitHub without signing in: public repositories only. */
export const publicGitHub: GitHubReader = {
  releases: (repo) => readReleases(repo, {}),
  ownBuilds: async () => ({ byChecksum: new Map(), byName: new Map() }),
};

/**
 * GitHub as each organisation may see it: public repositories, and those in the accounts it connected through
 * Arcten's GitHub App. One organisation never reads through another's account. Keep one of these for as long as
 * the program runs, as it remembers answers for a while. With `remember` off every question is asked afresh.
 */
export function pluginGitHub(sql: postgres.Sql, masterKey: Buffer | null, { remember = true } = {}): (organizationId: string) => GitHubReader {
  const recent = new Map<string, { at: number; found: RepoReleases | null }>();
  const indexes = new Map<string, { at: number; looked: Set<string>; accounts: string; own: OwnBuilds }>();

  async function accounts(organizationId: string): Promise<{ app: GitHubAppKey; list: { id: number; login: string }[] } | null> {
    const list = await sql<{ id: string; account_login: string }[]>`
      SELECT i.id, i.account_login FROM github_installations i JOIN github_installation_orgs o ON o.installation_id = i.id
      WHERE o.organization_id = ${organizationId} AND i.suspended_at IS NULL ORDER BY i.id`;
    const app = list.length ? await readGitHubApp(sql, masterKey) : null;
    return app && { app, list: list.map((i) => ({ id: Number(i.id), login: i.account_login.toLowerCase() })) };
  }
  const signIn = async (app: GitHubAppKey, id: number) => ({ authorization: `Bearer ${await installationToken(app, id)}` });

  return (organizationId) => ({
    async releases(repo) {
      const key = `${organizationId} ${repo.toLowerCase()}`, hit = recent.get(key);
      if (remember && hit && Date.now() - hit.at < KEEP_RELEASES_MS) return hit.found;
      const mine = await accounts(organizationId), owner = repo.split("/")[0]!.toLowerCase();
      // The owner's own account first. The others can still see a public repository, or one that has moved to them.
      const order = [...(mine?.list ?? [])].sort((a, b) => Number(b.login === owner) - Number(a.login === owner)).slice(0, 5);
      let found: RepoReleases | null = null, problem: unknown = null;
      for (const account of [...order, null]) {
        try {
          found = await readReleases(repo, account ? await signIn(mine!.app, account.id) : {});
        } catch (err) {
          problem ??= err instanceof PluginSiteError ? err : new PluginSiteError("GitHub didn't accept Arcten's GitHub App. Check it under Settings, Integrations.");
        }
        if (found) break;
      }
      // Not "gone" when one of the accounts that might see it couldn't be asked.
      if (!found && problem) throw problem;
      if (recent.size > 2_000) recent.clear();
      if (remember) recent.set(key, { at: Date.now(), found });
      return found;
    },

    async ownBuilds(wanted) {
      const mine = await accounts(organizationId);
      if (!mine) return { byChecksum: new Map(), byName: new Map() };
      const connected = mine.list.map((a) => a.id).join(), old = indexes.get(organizationId);
      const age = old && old.accounts === connected ? Date.now() - old.at : Infinity;
      if (remember && old && age < KEEP_INDEX_MS && (age < REINDEX_AFTER_MS || wanted.every((w) => old.looked.has(w)))) return old.own;
      const own: OwnBuilds = { byChecksum: new Map(), byName: new Map() };
      const repos: { name: string; fork: boolean; headers: Record<string, string> }[] = [];
      for (const account of mine.list) {
        let headers: Record<string, string>;
        try { headers = await signIn(mine.app, account.id); } catch { throw new PluginSiteError("GitHub didn't accept Arcten's GitHub App. Check it under Settings, Integrations."); }
        for (let page = 1; repos.length < MAX_REPOS; page++) {
          const r = await ask<{ repositories?: { full_name: string; fork?: boolean }[] }>(`/installation/repositories?per_page=100&page=${page}`, headers);
          repos.push(...(r?.repositories ?? []).map((x) => ({ name: x.full_name, fork: !!x.fork, headers })));
          if ((r?.repositories?.length ?? 0) < 100) break;
        }
      }
      const queue = repos.slice(0, MAX_REPOS);
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          for (const jar of (await readReleases(r.name, r.headers))?.releases.flatMap((x) => x.jars) ?? []) {
            if (jar.sha256 && (!r.fork || !own.byChecksum.has(jar.sha256))) own.byChecksum.set(jar.sha256, r.name);
            // A fork's releases can be somebody else's plugin, so there only the very same file counts.
            const name = r.fork || NOT_A_PLUGIN.test(jar.name) ? "" : jarKey(jar.name);
            if (name) own.byName.set(name, (own.byName.get(name) ?? new Set()).add(r.name));
          }
        }
      }));
      if (remember) indexes.set(organizationId, { at: Date.now(), looked: new Set([...(old?.looked ?? []), ...wanted].slice(-5_000)), accounts: connected, own });
      return own;
    },
  });
}

/** The one repository of the organisation's own that publishes this plugin, by its file's name or the plugin's. Null when none does, or several. */
export function ownBuildByName(own: OwnBuilds, file: string, pluginName: string): string | null {
  for (const key of [jarKey(file), plain(pluginName)]) {
    const repos = key ? own.byName.get(key) : undefined;
    if (repos) return repos.size === 1 ? [...repos][0]! : null;
  }
  return null;
}
