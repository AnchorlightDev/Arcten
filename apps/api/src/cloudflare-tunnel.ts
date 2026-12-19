/**
 * Publish service domains through an existing, remotely managed Cloudflare Tunnel
 * (same model as ReliStack): Arcten adds one tunnel route per hostname pointing at the
 * shared ingress, plus a proxied CNAME to the tunnel, and removes exactly those again.
 *
 * Arcten never installs or reconfigures cloudflared, never touches routes or DNS records
 * it didn't create, and never changes account-wide Cloudflare settings.
 */
import type { Sql } from "./db.js";
import type { MasterKey } from "./secrets.js";
import { ApiError } from "./http.js";
import { addTunnelRule, Cloudflare, getCloudflareConfig, removeTunnelRule, tunnelRule, zoneForDomain } from "./cloudflare.js";

export interface TunnelSettings {
  accountId: string;
  tunnelId: string;
  tunnelName: string;
  /** Where cloudflared reaches Arcten's shared ingress, e.g. http://localhost:80 or http://192.168.30.21:80. */
  origin: string;
}

const RECORD_COMMENT = "Managed by Arcten (Cloudflare Tunnel)";

/**
 * Several tunnels can be configured (e.g. one per site or node); each domain records the tunnel it was
 * published through, and new domains use the default unless one is chosen. Stored under
 * 'cloudflare_tunnels'; the single 'cloudflare_tunnel' setting from before is read as a one-item list.
 */
export interface TunnelList { items: TunnelSettings[]; defaultId: string | null }

export async function getTunnels(sql: Sql): Promise<TunnelList> {
  const rows = await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM platform_settings WHERE key IN ('cloudflare_tunnels', 'cloudflare_tunnel')`;
  const list = rows.find((r) => r.key === "cloudflare_tunnels")?.value as TunnelList | undefined;
  if (list && Array.isArray(list.items)) return { items: list.items, defaultId: list.defaultId ?? list.items[0]?.tunnelId ?? null };
  const legacy = rows.find((r) => r.key === "cloudflare_tunnel")?.value as TunnelSettings | undefined;
  return legacy?.tunnelId ? { items: [legacy], defaultId: legacy.tunnelId } : { items: [], defaultId: null };
}

export async function saveTunnels(sql: Sql, list: TunnelList) {
  const value = { items: list.items, defaultId: list.items.some((t) => t.tunnelId === list.defaultId) ? list.defaultId : list.items[0]?.tunnelId ?? null };
  await sql.begin(async (tx) => {
    await tx`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_tunnels', ${tx.json(value as never)})
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await tx`DELETE FROM platform_settings WHERE key = 'cloudflare_tunnel'`;
  });
}

/** A specific tunnel, or the default one. */
export async function getTunnelSettings(sql: Sql, tunnelId?: string | null): Promise<TunnelSettings | null> {
  const { items, defaultId } = await getTunnels(sql);
  return items.find((t) => t.tunnelId === (tunnelId ?? defaultId)) ?? null;
}

async function client(sql: Sql, mk: MasterKey, tunnelId?: string | null) {
  const cfg = await getCloudflareConfig(sql, mk);
  if (!cfg) throw new ApiError(409, "cloudflare_off", "Connect Cloudflare first: Settings → Integrations → Cloudflare.");
  const tunnel = await getTunnelSettings(sql, tunnelId);
  if (!tunnel) throw new ApiError(409, "tunnel_off", tunnelId ? "That Cloudflare Tunnel isn't set up in Arcten any more. Choose another." : "Choose a Cloudflare Tunnel first: Settings → Integrations → Cloudflare Tunnel.");
  return { cf: new Cloudflare(cfg.apiToken), tunnel };
}

/** Add the tunnel route and a proxied CNAME for `hostname`. Returns the DNS record Arcten created. */
export async function publishThroughTunnel(sql: Sql, mk: MasterKey, hostname: string, tunnelId?: string | null): Promise<{ zoneId: string; recordId: string; tunnelId: string }> {
  const { cf, tunnel } = await client(sql, mk, tunnelId);
  const zones = await cf.zones();
  const zoneName = zoneForDomain(hostname, zones.map((z) => z.name));
  if (!zoneName) throw new ApiError(400, "no_zone", `No Cloudflare zone this token can see owns ${hostname}.`);
  const zoneId = zones.find((z) => z.name === zoneName)!.id;
  for (const type of ["A", "AAAA", "CNAME"]) {
    const existing = await cf.records(zoneId, type, hostname);
    if (existing.length) throw new ApiError(409, "dns_record_exists", `${hostname} already has a ${type} record in Cloudflare. Arcten won't replace records it didn't create: remove it or choose another name.`);
  }
  const rule = tunnelRule(hostname, tunnel.origin);
  const before = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId);
  const planned = addTunnelRule(before, rule);
  if (planned.changed) await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, planned.config);
  try {
    const recordId = await cf.createRecord(zoneId, { type: "CNAME", name: hostname, content: `${tunnel.tunnelId}.cfargotunnel.com`, proxied: true, comment: RECORD_COMMENT });
    return { zoneId, recordId, tunnelId: tunnel.tunnelId };
  } catch (err) {
    // Leave nothing half-published: take our route back out.
    const current = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId).catch(() => null);
    if (current) { const r = removeTunnelRule(current, rule); if (r.changed) await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, r.config).catch(() => {}); }
    throw err;
  }
}

/** Re-add the tunnel ingress rule for `hostname` if it is missing from Cloudflare's config. The CNAME stays; only the ingress rule is repaired. */
export async function repairTunnelRule(sql: Sql, mk: MasterKey, hostname: string, tunnelId?: string | null): Promise<boolean> {
  const { cf, tunnel } = await client(sql, mk, tunnelId);
  const rule = tunnelRule(hostname, tunnel.origin);
  const before = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId);
  const planned = addTunnelRule(before, rule);
  if (!planned.changed) return false;
  await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, planned.config);
  return true;
}

/** Remove exactly the route and record Arcten created for `hostname`. Changed records are left alone. */
export async function unpublishFromTunnel(sql: Sql, mk: MasterKey, hostname: string, zoneId: string | null, recordId: string | null, tunnelId?: string | null) {
  const { cf, tunnel } = await client(sql, mk, tunnelId);
  const config = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId);
  const removed = removeTunnelRule(config, tunnelRule(hostname, tunnel.origin));
  if (removed.changed) await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, removed.config);
  if (zoneId && recordId) {
    const rec = await cf.getRecord(zoneId, recordId);
    if (rec && rec.name === hostname && rec.type === "CNAME" && rec.content === `${tunnel.tunnelId}.cfargotunnel.com`) await cf.deleteRecord(zoneId, recordId);
  }
}
