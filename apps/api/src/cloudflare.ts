/**
 * Cloudflare DNS integration (spec §18.2). Optional: configure an API token, then
 * point a service's domains (A) or a Minecraft server (A + SRV) at its node.
 *
 * Arcten only ever upserts the exact record it manages (matched by name+type)
 * — it never deletes or touches unrelated records.
 */
import { ApiError } from "./http.js";
import { getSecret, putSecret, type MasterKey } from "./secrets.js";
import type { Sql } from "./db.js";
import { BlockList, isIP } from "node:net";
import { createHash } from "node:crypto";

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

const BASE = () => (process.env.ARCTEN_CLOUDFLARE_API ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, "");

function validCidr(value: unknown, family: 4 | 6): value is string {
  if (typeof value !== "string") return false;
  const [address, rawPrefix, ...rest] = value.split("/");
  if (!address || rest.length || isIP(address) !== family || !/^\d{1,3}$/.test(rawPrefix ?? "")) return false;
  const prefix = Number(rawPrefix);
  return family === 4 ? prefix >= 8 && prefix <= 32 : prefix >= 16 && prefix <= 128;
}

/** Return a validated Cloudflare edge range snapshot, refreshing on a six-hour cadence. */
export async function cloudflareSourceRanges(sql: Sql): Promise<{ ipv4: string[]; fetchedAt: number; hash: string }> {
  const [stored] = await sql<{ value: { ranges?: unknown; fetchedAt?: unknown; hash?: unknown } }[]>`
    SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
  const cached = stored?.value;
  const cachedRanges = Array.isArray(cached?.ranges) ? cached!.ranges.filter((range): range is string => typeof range === "string") : [];
  const cachedAt = typeof cached?.fetchedAt === "number" ? cached.fetchedAt : 0;
  const now = Date.now();
  const cachedFresh = cachedAt > 0 && cachedAt <= now && now - cachedAt < 6 * 60 * 60_000
    && cachedRanges.some((range) => validCidr(range, 4));
  if (cachedFresh) return { ipv4: cachedRanges.filter((range) => validCidr(range, 4)), fetchedAt: cachedAt, hash: String(cached?.hash ?? "") };

  try {
    const response = await fetch(`${BASE()}/ips`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    const body = await response.json() as { success?: boolean; result?: { ipv4_cidrs?: unknown; ipv6_cidrs?: unknown } };
    const ipv4 = body.result?.ipv4_cidrs;
    const ipv6 = body.result?.ipv6_cidrs;
    if (!response.ok || body.success !== true || !Array.isArray(ipv4) || !Array.isArray(ipv6)
      || ipv4.length < 1 || ipv4.length > 64 || ipv6.length < 1 || ipv6.length > 64
      || !ipv4.every((range) => validCidr(range, 4)) || !ipv6.every((range) => validCidr(range, 6))) {
      throw new Error("Cloudflare returned an invalid source-range list.");
    }
    const ranges = [...ipv4, ...ipv6].sort() as string[];
    const fetchedAt = Date.now();
    const hash = createHash("sha256").update(ranges.join("\n")).digest("hex");
    await sql`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_source_ranges', ${sql.json({ ranges, fetchedAt, hash } as never)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return { ipv4: ipv4 as string[], fetchedAt, hash };
  } catch (error) {
    const cachedUsable = cachedAt > 0 && cachedAt <= now && now - cachedAt < 24 * 60 * 60_000
      && cachedRanges.some((range) => validCidr(range, 4));
    if (cachedUsable) return { ipv4: cachedRanges.filter((range) => validCidr(range, 4)), fetchedAt: cachedAt, hash: String(cached?.hash ?? "") };
    throw new ApiError(503, "cloudflare_ranges_unavailable", `Cloudflare source ranges couldn't be refreshed and no snapshot less than 24 hours old is available (${(error as Error).message}).`);
  }
}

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

/** Whether an existing record already matches every property Arcten manages. */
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
      if (r?.status === "active") return true;
    } catch { /* fall through: account-owned tokens verify per account */ }
    try {
      // Account API tokens (created under Manage Account → API Tokens) don't verify at /user/tokens/verify.
      const accounts = await this.call<{ id: string }[]>("GET", "/accounts?per_page=50");
      for (const a of accounts ?? []) {
        const r = await this.call<{ status: string }>("GET", `/accounts/${encodeURIComponent(a.id)}/tokens/verify`).catch(() => null);
        if (r?.status === "active") return true;
      }
      return false;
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

  // ── Cloudflare Tunnel (remotely managed tunnels only) ──────────────────────
  async accounts(): Promise<{ id: string; name: string }[]> {
    return (await this.call<{ id: string; name: string }[]>("GET", "/accounts?per_page=50")) ?? [];
  }
  async tunnels(accountId: string): Promise<{ id: string; name: string; status: string; remote_config: boolean }[]> {
    return (await this.call<{ id: string; name: string; status: string; remote_config: boolean }[]>("GET", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&per_page=100`)) ?? [];
  }
  /** Create a remotely managed tunnel (routes are configured from Cloudflare, not a local config.yml). */
  async createTunnel(accountId: string, name: string): Promise<{ id: string; name: string }> {
    return this.call<{ id: string; name: string }>("POST", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, { name, config_src: "cloudflare" });
  }
  /** The connector token used by `cloudflared service install <token>`. */
  async tunnelToken(accountId: string, tunnelId: string): Promise<string> {
    return this.call<string>("GET", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`);
  }
  async tunnelConfig(accountId: string, tunnelId: string): Promise<TunnelConfig> {
    const r = await this.call<{ config?: TunnelConfig | null }>("GET", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`);
    return r?.config ?? {};
  }
  async putTunnelConfig(accountId: string, tunnelId: string, config: TunnelConfig): Promise<void> {
    await this.call("PUT", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`, { config });
  }
  async createRecord(zoneId: string, rec: { type: string; name: string; content: string; proxied: boolean; comment?: string }): Promise<string> {
    const r = await this.call<{ id: string }>("POST", `/zones/${zoneId}/dns_records`, { ...rec, ttl: 1 });
    return r.id;
  }
  async getRecord(zoneId: string, id: string): Promise<DnsRecord | null> {
    try { return await this.call<DnsRecord>("GET", `/zones/${zoneId}/dns_records/${encodeURIComponent(id)}`); }
    catch { return null; }
  }
  async deleteRecord(zoneId: string, id: string): Promise<void> {
    await this.call("DELETE", `/zones/${zoneId}/dns_records/${encodeURIComponent(id)}`);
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

// ── Tunnel ingress planning (pure; ported from ReliStack) ──────────────────────
// Rules Arcten did not write are never changed, removed or reordered; the catch-all
// stays last; a hostname already routed by someone else is a conflict, never taken over.

export interface IngressRule { hostname?: string; path?: string; service: string; originRequest?: Record<string, unknown>; [key: string]: unknown }
export interface TunnelConfig { ingress?: IngressRule[]; [key: string]: unknown }

const NEW_CATCH_ALL: IngressRule = { service: "http_status:404" };
const isCatchAll = (r: IngressRule) => !r.hostname && !r.path;
function hostMatches(pattern: string | undefined, hostname: string): boolean {
  if (!pattern) return true;
  const p = pattern.toLowerCase(), h = hostname.toLowerCase();
  return p === h || (p.startsWith("*.") && h.endsWith(p.slice(1)));
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sameRule = (a: IngressRule, b: IngressRule) => canonical(a) === canonical(b);

/** The tunnel rule for one published hostname: plain HTTP to the shared ingress, which routes by Host. */
export function tunnelRule(hostname: string, origin: string): IngressRule {
  return { hostname: hostname.toLowerCase(), service: origin.replace(/\/+$/, ""), originRequest: { httpHostHeader: hostname.toLowerCase() } };
}

export function addTunnelRule(config: TunnelConfig, ours: IngressRule): { config: TunnelConfig; changed: boolean } {
  const ingress = [...(config.ingress ?? [])];
  const hostname = ours.hostname!;
  if (!ingress.length) return { config: { ...config, ingress: [ours, NEW_CATCH_ALL] }, changed: true };
  if (!isCatchAll(ingress.at(-1)!)) throw new ApiError(409, "tunnel_no_catch_all", "The tunnel's public hostnames don't end with a catch-all rule, which Cloudflare requires. Fix the tunnel in Cloudflare first.");
  const foreign = ingress.find((x) => x.hostname?.toLowerCase() === hostname && !sameRule(x, ours));
  if (foreign) throw new ApiError(409, "tunnel_conflict", `The tunnel already routes ${hostname} to ${foreign.service}. Remove that public hostname in Cloudflare, or choose another name.`);
  const rest = ingress.filter((x) => !sameRule(x, ours));
  const at = rest.findIndex((x) => hostMatches(x.hostname, hostname));
  if (ingress.length === rest.length + 1 && ingress.findIndex((x) => sameRule(x, ours)) === at) return { config, changed: false };
  rest.splice(at, 0, ours);
  return { config: { ...config, ingress: rest }, changed: true };
}

export function removeTunnelRule(config: TunnelConfig, ours: IngressRule): { config: TunnelConfig; changed: boolean } {
  const ingress = config.ingress ?? [];
  const kept = ingress.filter((x) => !sameRule(x, ours));
  return { config: { ...config, ingress: kept }, changed: kept.length !== ingress.length };
}

/** True when every address is one of Cloudflare's own (i.e. the hostname is proxied through Cloudflare). */
export async function allCloudflareAddresses(sql: Sql, addrs: string[]): Promise<boolean> {
  if (!addrs.length) return false;
  await cloudflareSourceRanges(sql).catch(() => null); // refreshes the stored list when stale
  const [stored] = await sql<{ value: { ranges?: unknown } }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
  const ranges = Array.isArray(stored?.value.ranges) ? stored!.value.ranges.filter((r): r is string => typeof r === "string") : [];
  if (!ranges.length) return false;
  const list = new BlockList();
  for (const r of ranges) {
    const [address, prefix] = r.split("/");
    const v = isIP(address ?? "");
    if (v && prefix) list.addSubnet(address!, Number(prefix), v === 4 ? "ipv4" : "ipv6");
  }
  return addrs.every((a) => { const v = isIP(a); return v !== 0 && list.check(a, v === 4 ? "ipv4" : "ipv6"); });
}

/**
 * For a Cloudflare-proxied hostname, public DNS shows Cloudflare's addresses, so read the record's
 * real target from the Cloudflare API instead. Null when Cloudflare isn't connected or the zone
 * isn't in this account.
 */
export async function proxiedRecordTargets(sql: Sql, mk: MasterKey, hostname: string): Promise<{ targets: string[]; proxied: boolean } | null> {
  const cfg = await getCloudflareConfig(sql, mk);
  if (!cfg) return null;
  const cf = new Cloudflare(cfg.apiToken);
  const zones = await cf.zones();
  const zoneName = zoneForDomain(hostname, zones.map((z) => z.name));
  const zone = zones.find((z) => z.name === zoneName);
  if (!zone) return null;
  const records = [...await cf.records(zone.id, "A", hostname), ...await cf.records(zone.id, "AAAA", hostname)];
  return { targets: records.map((r) => r.content ?? "").filter(Boolean), proxied: records.some((r) => (r as { proxied?: boolean }).proxied === true) };
}
