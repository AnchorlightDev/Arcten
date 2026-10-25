/**
 * SpigotMC plugins through the Spiget API (https://spiget.org), which mirrors SpigotMC's resource
 * list. Only free resources with a hosted .jar can be installed: premium resources and ones that
 * link to an external site are listed with a link instead. Spiget publishes no checksums, so the
 * control plane downloads the jar once, checks it's a real jar and hashes it; the node then
 * downloads the same file and refuses it unless the SHA-512 matches.
 */
import { createHash } from "node:crypto";
import { ApiError } from "./http.js";

const base = () => (process.env.ARCTEN_SPIGET_API ?? "https://api.spiget.org").replace(/\/$/, "");
const UA = { "user-agent": "Arcten/0.1 (self-hosted control plane)" };
const MAX_JAR_BYTES = 64 * 1024 * 1024;
const FIELDS = "id,name,tag,downloads,icon,file,premium,external,version";

/** Server software that loads Bukkit/Spigot plugins. */
export function supportsSpigot(software: string): boolean {
  return software === "paper" || software === "purpur" || software === "custom";
}

async function get<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't reach SpigotMC (Spiget): ${(e as Error).message}.`);
  }
  if (res.status === 404) throw new ApiError(404, "not_found", "Not found on SpigotMC.");
  if (!res.ok) throw new ApiError(502, "upstream_error", `Spiget returned HTTP ${res.status}.`);
  return (await res.json()) as T;
}

interface RawResource {
  id: number; name: string; tag?: string; downloads?: number; premium?: boolean; external?: boolean;
  icon?: { url?: string }; file?: { type?: string; url?: string }; version?: { id: number };
}

export interface SpigotHit {
  resourceId: number;
  title: string;
  description: string;
  downloads: number;
  iconUrl: string | null;
  installable: boolean;
  /** Why it can't be installed from Arcten, when it can't. */
  reason: string | null;
  pageUrl: string;
}

function toHit(r: RawResource): SpigotHit {
  const reason = r.premium ? "Premium resource: buy and download it on SpigotMC, then upload the jar."
    : r.external || r.file?.type !== ".jar" ? "Hosted on another site: download it there, then upload the jar."
    : null;
  return {
    resourceId: r.id, title: r.name, description: r.tag ?? "", downloads: r.downloads ?? 0,
    iconUrl: r.icon?.url ? `https://www.spigotmc.org/${r.icon.url.replace(/^\//, "")}` : null,
    installable: !reason, reason, pageUrl: `https://www.spigotmc.org/resources/${r.id}/`,
  };
}

export async function searchSpigot(query: string): Promise<SpigotHit[]> {
  const q = query.trim();
  const path = q.length > 1
    ? `/v2/search/resources/${encodeURIComponent(q)}?field=name&size=20&sort=-downloads&fields=${FIELDS}`
    : `/v2/resources?size=20&sort=-downloads&fields=${FIELDS}`;
  const r = await get<RawResource[]>(path).catch((e: ApiError) => { if (e instanceof ApiError && e.status === 404) return [] as RawResource[]; throw e; });
  return r.map(toHit);
}

export async function spigotResource(id: number): Promise<SpigotHit & { name: string }> {
  const r = await get<RawResource>(`/v2/resources/${id}?fields=${FIELDS}`);
  return { ...toHit(r), name: r.name };
}

export async function spigotLatestVersion(id: number): Promise<{ id: string; name: string }> {
  const v = await get<{ id: number; name?: string }>(`/v2/resources/${id}/versions/latest`);
  return { id: String(v.id), name: v.name ?? String(v.id) };
}

/** A filename the agent accepts: "<name>-<version>.jar". */
export function spigotFilename(name: string, version: string, id: number): string {
  const clean = (s: string) => s.replace(/[^\w.\-+ ()]/g, "").replace(/\s+/g, " ").trim();
  const n = clean(name).slice(0, 60) || `spigot-${id}`;
  const v = clean(version).slice(0, 40);
  return `${n}${v ? `-${v}` : ""}.jar`;
}

/** Downloads the current jar once to check and hash it. Returns the final URL for the node to fetch. */
export async function resolveSpigotDownload(id: number): Promise<{ url: string; sha512: string; size: number }> {
  let res: Response;
  try {
    res = await fetch(`${base()}/v2/resources/${id}/download`, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(120_000) });
  } catch (e) {
    throw new ApiError(502, "upstream_unreachable", `Couldn't download from SpigotMC: ${(e as Error).message}.`);
  }
  if (!res.ok || !res.body) throw new ApiError(502, "spigot_download_failed", `SpigotMC didn't provide the file (HTTP ${res.status}). Some resources can only be downloaded on spigotmc.org; download it there and upload the jar.`);
  const final = new URL(res.url);
  if (final.protocol !== "https:") throw new ApiError(502, "spigot_download_failed", "SpigotMC redirected the download to a non-HTTPS address; refusing it.");
  const hash = createHash("sha512");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_JAR_BYTES) throw new ApiError(400, "spigot_too_large", "That download is larger than 64 MiB; upload it manually instead.");
    hash.update(chunk);
    if (chunks.length < 1) chunks.push(Buffer.from(chunk));
  }
  // Jars are zip files ("PK"). Anything else is usually an HTML challenge page from SpigotMC.
  if (!chunks[0] || chunks[0][0] !== 0x50 || chunks[0][1] !== 0x4b) {
    throw new ApiError(502, "spigot_not_a_jar", "SpigotMC returned a web page instead of the jar (the resource is probably protected). Download it on spigotmc.org and upload the jar.");
  }
  return { url: final.toString(), sha512: hash.digest("hex"), size };
}
