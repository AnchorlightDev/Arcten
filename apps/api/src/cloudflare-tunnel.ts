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

export async function getTunnelSettings(sql: Sql): Promise<TunnelSettings | null> {
  const [row] = await sql<{ value: TunnelSettings }[]>`SELECT value FROM platform_settings WHERE key = 'cloudflare_tunnel'`;
  return row?.value?.tunnelId ? row.value : null;
}

export async function saveTunnelSettings(sql: Sql, s: TunnelSettings | null) {
  if (!s) { await sql`DELETE FROM platform_settings WHERE key = 'cloudflare_tunnel'`; return; }
  await sql`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_tunnel', ${sql.json(s as never)})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

async function client(sql: Sql, mk: MasterKey) {
  const cfg = await getCloudflareConfig(sql, mk);
  if (!cfg) throw new ApiError(409, "cloudflare_off", "Connect Cloudflare first: Settings → Integrations → Cloudflare.");
  const tunnel = await getTunnelSettings(sql);
  if (!tunnel) throw new ApiError(409, "tunnel_off", "Choose a Cloudflare Tunnel first: Settings → Integrations → Cloudflare Tunnel.");
  return { cf: new Cloudflare(cfg.apiToken), tunnel };
}

/** Add the tunnel route and a proxied CNAME for `hostname`. Returns the DNS record Arcten created. */
export async function publishThroughTunnel(sql: Sql, mk: MasterKey, hostname: string): Promise<{ zoneId: string; recordId: string }> {
  const { cf, tunnel } = await client(sql, mk);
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
    return { zoneId, recordId };
  } catch (err) {
    // Leave nothing half-published: take our route back out.
    const current = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId).catch(() => null);
    if (current) { const r = removeTunnelRule(current, rule); if (r.changed) await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, r.config).catch(() => {}); }
    throw err;
  }
}

/** Remove exactly the route and record Arcten created for `hostname`. Changed records are left alone. */
export async function unpublishFromTunnel(sql: Sql, mk: MasterKey, hostname: string, zoneId: string | null, recordId: string | null) {
  const { cf, tunnel } = await client(sql, mk);
  const config = await cf.tunnelConfig(tunnel.accountId, tunnel.tunnelId);
  const removed = removeTunnelRule(config, tunnelRule(hostname, tunnel.origin));
  if (removed.changed) await cf.putTunnelConfig(tunnel.accountId, tunnel.tunnelId, removed.config);
  if (zoneId && recordId) {
    const rec = await cf.getRecord(zoneId, recordId);
    if (rec && rec.name === hostname && rec.type === "CNAME" && rec.content === `${tunnel.tunnelId}.cfargotunnel.com`) await cf.deleteRecord(zoneId, recordId);
  }
}
