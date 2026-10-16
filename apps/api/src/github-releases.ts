import { verifyPackage, type ReleasePackage } from "./release-format.js";

const API = "https://api.github.com";
const MAX_PACKAGE_BYTES = 40 * 1024 * 1024;
const REDIRECT_HOSTS = new Set([
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export class ReleaseImportError extends Error {
  constructor(readonly status: 400 | 404 | 502, message: string) {
    super(message);
  }
}

export function parsePublicReleaseUrl(input: string): { owner: string; repo: string; tag: string } {
  let url: URL;
  try { url = new URL(input); } catch { throw new ReleaseImportError(400, "Enter a valid GitHub Release URL."); }
  if (!input.startsWith("https://github.com/") || url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || input.includes("?") || input.includes("#")) {
    throw new ReleaseImportError(400, "Use a canonical HTTPS github.com release URL without credentials, query strings, or fragments.");
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 6 || parts[0] !== "" || parts[3] !== "releases" || parts[4] !== "tag" || !parts[1] || !parts[2] || !parts[5]) {
    throw new ReleaseImportError(400, "URL must be https://github.com/<owner>/<repo>/releases/tag/<tag>.");
  }
  let tag: string;
  try { tag = decodeURIComponent(parts[5]!); } catch { throw new ReleaseImportError(400, "The release tag in that URL is invalid."); }
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[1]!) || !/^[A-Za-z0-9_.-]+$/.test(parts[2]!) || !tag || /[\u0000-\u0020]/.test(tag)) {
    throw new ReleaseImportError(400, "The owner, repository, or release tag is invalid.");
  }
  return { owner: parts[1]!, repo: parts[2]!, tag };
}

async function apiJson(url: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Lodestar" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
  } catch {
    throw new ReleaseImportError(502, "GitHub could not be reached. Try again later.");
  }
  if (res.status === 404) throw new ReleaseImportError(404, "That public GitHub Release was not found.");
  if (!res.ok) throw new ReleaseImportError(502, `GitHub returned HTTP ${res.status} while looking up the release.`);
  try { return await res.json(); } catch { throw new ReleaseImportError(502, "GitHub returned an unreadable release response."); }
}

async function downloadAsset(url: string): Promise<Buffer> {
  let current = new URL(url);
  if (current.protocol !== "https:" || current.hostname !== "api.github.com") throw new ReleaseImportError(502, "GitHub returned an invalid release asset URL.");
  const signal = AbortSignal.timeout(15_000);
  for (let redirects = 0; redirects <= 5; redirects++) {
    let res: Response;
    try {
      res = await fetch(current, {
        headers: { accept: "application/octet-stream", "x-github-api-version": "2022-11-28", "user-agent": "Lodestar" },
        signal, redirect: "manual",
      });
    } catch {
      throw new ReleaseImportError(502, "GitHub could not download the release asset. Try again later.");
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (redirects === 5) throw new ReleaseImportError(502, "GitHub redirected the release asset too many times.");
      const location = res.headers.get("location");
      if (!location) throw new ReleaseImportError(502, "GitHub returned an invalid asset redirect.");
      let next: URL;
      try { next = new URL(location, current); } catch { throw new ReleaseImportError(502, "GitHub returned an invalid asset redirect."); }
      if (next.protocol !== "https:" || next.port || next.username || next.password || !REDIRECT_HOSTS.has(next.hostname)) {
        throw new ReleaseImportError(502, "GitHub redirected the asset to an untrusted host.");
      }
      current = next;
      continue;
    }
    if (res.status === 404) throw new ReleaseImportError(404, "The release package asset was not found.");
    if (!res.ok || !res.body) throw new ReleaseImportError(502, `GitHub returned HTTP ${res.status} while downloading the release asset.`);
    const length = Number(res.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_PACKAGE_BYTES) {
      await res.body.cancel();
      throw new ReleaseImportError(400, "The release package is larger than the 40 MiB limit.");
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_PACKAGE_BYTES) {
          await reader.cancel();
          throw new ReleaseImportError(400, "The release package is larger than the 40 MiB limit.");
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof ReleaseImportError) throw error;
      throw new ReleaseImportError(502, "The release package download was interrupted.");
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  }
  throw new ReleaseImportError(502, "GitHub redirected the release asset too many times.");
}

export async function fetchPublicRelease(input: string, trustedKeys: string[]) {
  const { owner, repo, tag } = parsePublicReleaseUrl(input);
  const apiRelease = await apiJson(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`) as {
    html_url?: unknown;
    assets?: { id?: unknown; name?: unknown; size?: unknown }[];
  };
  if (typeof apiRelease.html_url !== "string" || !Array.isArray(apiRelease.assets)) {
    throw new ReleaseImportError(502, "GitHub returned an unreadable release response.");
  }
  const assets = apiRelease.assets.filter((asset) => typeof asset.name === "string" && asset.name.endsWith(".lodestar-release.json"));
  if (assets.length !== 1) throw new ReleaseImportError(assets.length ? 400 : 404, assets.length ? "The release must contain exactly one .lodestar-release.json package." : "The release has no .lodestar-release.json package asset.");
  const asset = assets[0]!;
  if (!Number.isSafeInteger(asset.id) || typeof asset.name !== "string") throw new ReleaseImportError(502, "GitHub returned invalid release asset metadata.");
  if (typeof asset.size === "number" && asset.size > MAX_PACKAGE_BYTES) throw new ReleaseImportError(400, "The release package is larger than the 40 MiB limit.");
  const bytes = await downloadAsset(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${asset.id}`);
  let pkg: ReleasePackage;
  try { pkg = JSON.parse(bytes.toString("utf8")) as ReleasePackage; } catch { throw new ReleaseImportError(400, "The release package asset is not valid JSON."); }
  let verified;
  try { verified = verifyPackage(pkg, trustedKeys); } catch (error) {
    throw new ReleaseImportError(400, `Release package rejected: ${(error as Error).message}`);
  }
  const embedded = /AGENT_VERSION\s*=\s*["']([^"']+)["']/.exec(verified.files["lodestar-agent.mjs"]!.toString())?.[1];
  if (!embedded || embedded !== verified.manifest.version) throw new ReleaseImportError(400, "The signed release version does not match the agent bundle version.");
  return {
    package: pkg,
    assetName: asset.name,
    htmlUrl: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    version: verified.manifest.version,
    channel: verified.manifest.channel,
    notes: verified.manifest.notes ?? null,
    keyId: verified.keyId,
  };
}
