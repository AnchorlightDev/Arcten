import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type postgres from "postgres";

type Sql = postgres.Sql;
type Snapshot = { ipv4: string[]; ranges: string[]; fetchedAt: number; hash: string };

function validCidr(value: unknown, family: 4 | 6): value is string {
  if (typeof value !== "string") return false;
  const [address, rawPrefix, ...extra] = value.split("/");
  if (!address || extra.length || isIP(address) !== family || !/^\d{1,3}$/.test(rawPrefix ?? "")) return false;
  const prefix = Number(rawPrefix);
  return family === 4 ? prefix >= 8 && prefix <= 32 : prefix >= 16 && prefix <= 128;
}

/** Refreshes persisted Spectrum policies on connected nodes before their range snapshot expires. */
export function spectrumFirewallReconciler(
  sql: Sql,
  publish: (nodeId: string) => Promise<void>,
  log: (message: string, extra?: Record<string, unknown>) => void,
) {
  return async function tick(): Promise<Record<string, number>> {
    const [enabled] = await sql`SELECT 1 FROM minecraft_spectrum_firewalls WHERE enabled LIMIT 1`;
    if (!enabled) return { active: 0, queued: 0, offline: 0 };

    const [stored] = await sql<{ value: { ranges?: unknown; fetchedAt?: unknown; hash?: unknown } }[]>`
      SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
    let snapshot: Snapshot | null = null;
    const cached = stored?.value;
    if (Array.isArray(cached?.ranges) && typeof cached?.fetchedAt === "number" && typeof cached.hash === "string") {
      const ranges = cached.ranges;
      const v4 = ranges.filter((range): range is string => validCidr(range, 4));
      const v6 = ranges.filter((range): range is string => validCidr(range, 6));
      if (ranges.length === v4.length + v6.length && v4.length > 0 && v4.length <= 64 && v6.length > 0 && v6.length <= 64
        && cached.fetchedAt > 0 && cached.fetchedAt <= Date.now() && Date.now() - cached.fetchedAt < 6 * 60 * 60_000) {
        snapshot = { ipv4: v4, ranges: [...v4, ...v6], fetchedAt: cached.fetchedAt, hash: cached.hash };
      }
    }

    if (!snapshot) {
      try {
        const response = await fetch("https://api.cloudflare.com/client/v4/ips", { redirect: "error", signal: AbortSignal.timeout(10_000) });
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
        const value = { ranges, fetchedAt, hash };
        await sql`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_source_ranges', ${sql.json(value as never)})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
        snapshot = { ipv4: ipv4 as string[], ranges, fetchedAt, hash };
      } catch (error) {
        const [fallback] = await sql<{ value: { ranges?: unknown; fetchedAt?: unknown; hash?: unknown } }[]>`
          SELECT value FROM platform_settings WHERE key = 'cloudflare_source_ranges'`;
        const value = fallback?.value;
        if (Array.isArray(value?.ranges) && typeof value.fetchedAt === "number" && typeof value.hash === "string"
          && value.fetchedAt > 0 && value.fetchedAt <= Date.now() && Date.now() - value.fetchedAt < 24 * 60 * 60_000) {
          const ranges = value.ranges;
          const ipv4 = ranges.filter((range): range is string => validCidr(range, 4));
          const ipv6 = ranges.filter((range): range is string => validCidr(range, 6));
          if (ranges.length === ipv4.length + ipv6.length && ipv4.length > 0 && ipv4.length <= 64 && ipv6.length > 0 && ipv6.length <= 64) {
            snapshot = { ipv4, ranges, fetchedAt: value.fetchedAt, hash: value.hash };
          }
        }
        if (!snapshot) {
          log("Cloudflare Spectrum policies could not refresh; node policies will fail closed when their snapshots expire", { error: (error as Error).message });
          return { active: 0, queued: 0, offline: 0 };
        }
      }
    }

    // Replaying an old snapshot cannot extend the agent's fail-closed window.
    // Leave the last installed list alone and retry the upstream refresh later.
    if (Date.now() - snapshot.fetchedAt >= 6 * 60 * 60_000) {
      log("Cloudflare Spectrum refresh deferred because only an older cached range snapshot is available");
      return { active: 0, queued: 0, offline: 0, deferred: 1 };
    }

    const policies = await sql<{ server_id: string; node_id: string; port: number; protocol: "tcp" | "udp"; connection_state: string }[]>`
      SELECT p.server_id, p.node_id, p.port, p.protocol, n.connection_state
      FROM minecraft_spectrum_firewalls p JOIN nodes n ON n.id = p.node_id
      WHERE p.enabled AND (p.range_hash <> ${snapshot.hash} OR p.ranges_fetched_at < to_timestamp(${snapshot.fetchedAt} / 1000.0))
      ORDER BY p.updated_at LIMIT 500`;
    const queuedNodes = new Set<string>();
    let queued = 0;
    let offline = 0;
    for (const policy of policies) {
      if (policy.connection_state !== "connected") { offline++; continue; }
      const operationKind = policy.protocol === "udp" ? "network.spectrum.firewall.udp" : "network.spectrum.firewall";
      const [pending] = await sql`SELECT 1 FROM operations WHERE node_id = ${policy.node_id}
        AND kind = ${operationKind} AND params->>'serverId' = ${policy.server_id}
        AND status IN ('queued','dispatched') LIMIT 1`;
      const [recentFailure] = await sql`SELECT 1 FROM operations WHERE node_id = ${policy.node_id}
        AND kind = ${operationKind} AND params->>'serverId' = ${policy.server_id}
        AND status IN ('failed','timed_out') AND created_at > now() - interval '5 minutes' LIMIT 1`;
      if (pending || recentFailure) continue;
      const operationId = randomUUID();
      await sql`INSERT INTO operations (id, node_id, kind, params, deadline_at)
        VALUES (${operationId}, ${policy.node_id}, ${operationKind}, ${sql.json({
          serverId: policy.server_id, port: policy.port, protocol: policy.protocol, enabled: true, ranges: snapshot.ipv4,
          fetchedAtUnixMs: snapshot.fetchedAt, rangeHash: snapshot.hash,
        } as never)}, now() + interval '90 seconds')`;
      queuedNodes.add(policy.node_id);
      queued++;
    }
    await Promise.all([...queuedNodes].map(publish));
    return { active: policies.length, queued, offline };
  };
}
