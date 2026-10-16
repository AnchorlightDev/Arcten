/**
 * Cloudflare DNS integration (spec §18.2). Optional: configure an API token, then
 * point a service's domains (A) or a Minecraft server (A + SRV) at its node.
 *
 * Lodestar only ever upserts the exact record it manages (matched by name+type)
 * — it never deletes or touches unrelated records.
 */
import { ApiError } from "./http.js";
import { getSecret, putSecret, type MasterKey } from "./secrets.js";
import type { Sql } from "./db.js";

export interface CloudflareConfig {
  apiToken: string;
}

export async function getCloudflareConfig(sql: Sql, mk: MasterKey): Promise<CloudflareConfig | null> {
  const raw = await getSecret(sql, mk, "cloudflare.config");
  return raw ? (JSON.parse(raw.toString()) as CloudflareConfig) : null;
}
export async function saveCloudflareConfig(sql: Sql, mk: MasterKey, cfg: CloudflareConfig) {
  await putSecret(sql, mk, "cloudflare.config", Buffer.from(JSON.stringify(cfg)));
}

const BASE = () => (process.env.LODESTAR_CLOUDFLARE_API ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, "");

/** The zone that owns a hostname: the longest zone the hostname falls under. */
export function zoneForDomain(domain: string, zoneNames: string[]): string | null {
  const normalise = (name: string) => name.toLowerCase().replace(/\.$/, "");
  const d = normalise(domain);
  const matches = zoneNames.filter((z) => {
    const zone = normalise(z);
    return d === zone || d.endsWith("." + zone);
  });
  return matches.sort((a, b) => b.length - a.length)[0] ?? null;
}

export interface SrvSpec {
  type: "SRV";
  name: string;
  data: { service: string; proto: string; name: string; priority: number; weight: number; port: number; target: string };
}

/** A Minecraft SRV record so players can use the bare domain on a non-standard port. */
export function buildSrv(domain: string, target: string, port: number): SrvSpec {
  const d = domain.toLowerCase().replace(/\.$/, "");
  return { type: "SRV", name: `_minecraft._tcp.${d}`, data: { service: "_minecraft", proto: "_tcp", name: d, priority: 0, weight: 5, port, target: target.replace(/\.$/, "") } };
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content?: string;
  data?: Record<string, unknown>;
  ttl?: number;
  proxied?: boolean;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** Whether an existing record already matches every property Lodestar manages. */
export function recordMatches(
  existing: DnsRecord | undefined,
  desired: { content?: string; data?: unknown; ttl: number; proxied: boolean },
): boolean {
  if (!existing || existing.ttl !== desired.ttl || (existing.proxied ?? false) !== desired.proxied) return false;
  if (desired.content !== undefined && existing.content !== desired.content) return false;
  if (desired.data !== undefined && stableJson(existing.data) !== stableJson(desired.data)) return false;
  return true;
}

export class Cloudflare {
  constructor(private token: string) {}

  private async callEnvelope<T>(method: string, path: string, body?: unknown): Promise<{ result: T; totalPages?: number }> {
    let res: Response;
    try {
      res = await fetch(`${BASE()}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ApiError(502, "cloudflare_unreachable", `Couldn't reach Cloudflare (${(e as Error).message}).`);
    }
    const json = (await res.json().catch(() => null)) as { success?: boolean; result?: T; result_info?: { total_pages?: number }; errors?: { message?: string }[] } | null;
    if (!json) throw new ApiError(502, "cloudflare_error", `Cloudflare returned an unreadable response (HTTP ${res.status}).`);
    if (!res.ok || json.success === false) {
      throw new ApiError(502, "cloudflare_error", json.errors?.[0]?.message ?? `Cloudflare returned HTTP ${res.status}.`, { upstreamStatus: res.status });
    }
    return { result: json.result as T, totalPages: json.result_info?.total_pages };
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.callEnvelope<T>(method, path, body)).result;
  }

  async verify(): Promise<boolean> {
    try {
      const r = await this.call<{ status: string }>("GET", "/user/tokens/verify");
      return r?.status === "active";
    } catch (error) {
      if (error instanceof ApiError && error.code === "cloudflare_error") {
        const upstreamStatus = (error.details as { upstreamStatus?: number } | undefined)?.upstreamStatus;
        if (upstreamStatus === 401 || upstreamStatus === 403) return false;
      }
      throw error;
    }
  }

  async zones(): Promise<{ id: string; name: string }[]> {
    const all: { id: string; name: string }[] = [];
    for (let page = 1; ; page++) {
      const response = await this.callEnvelope<{ id: string; name: string }[]>("GET", `/zones?per_page=50&page=${page}&status=active`);
      all.push(...(response.result ?? []));
      // Cloudflare's list response includes result_info, but a missing value is
      // treated as a single page to remain compatible with API proxies.
      if (!response.totalPages || page >= response.totalPages) return all;
    }
  }

  async records(zoneId: string, type: string, name: string): Promise<DnsRecord[]> {
    return (await this.call<DnsRecord[]>("GET", `/zones/${zoneId}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}`)) ?? [];
  }

  /** Create or update a single record identified by name+type. Never touches others. */
  async upsert(zoneId: string, rec: { type: string; name: string; content?: string; data?: unknown; ttl?: number; proxied?: boolean }): Promise<"created" | "updated" | "unchanged"> {
    const existing = await this.records(zoneId, rec.type, rec.name);
    const body = { type: rec.type, name: rec.name, ...(rec.content !== undefined ? { content: rec.content } : {}), ...(rec.data ? { data: rec.data } : {}), ttl: rec.ttl ?? 1, proxied: rec.proxied ?? false };
    if (existing[0]) {
      if (recordMatches(existing[0], body)) return "unchanged";
      await this.call("PUT", `/zones/${zoneId}/dns_records/${existing[0].id}`, body);
      return "updated";
    }
    await this.call("POST", `/zones/${zoneId}/dns_records`, body);
    return "created";
  }
}
