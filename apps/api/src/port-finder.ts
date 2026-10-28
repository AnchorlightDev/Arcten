/**
 * Picking host ports for published workloads (Minecraft, Velocity, databases, extra service ports).
 *
 * A port is free only when Arcten hasn't allocated it on that node AND nothing on the node is
 * listening on it right now. The live half comes from the node's agent (`node.listening_ports`),
 * so programs Arcten doesn't manage (sshd, another panel, stray containers) are never handed out.
 * If the node can't answer quickly (offline, or an agent from before this check), allocation falls
 * back to Arcten's own records, as before.
 */
import { newId } from "./security.js";
import type { Sql } from "./db.js";

export type Protocol = "tcp" | "udp";
export interface PortsInUse { tcp: Set<number>; udp: Set<number> }

/** Asks the node which ports are in use. Returns null when it can't say within `timeoutMs`. */
export async function livePortsInUse(sql: Sql, publish: (nodeId: string) => Promise<unknown>, nodeId: string, userId: string | null, timeoutMs = 6_000): Promise<PortsInUse | null> {
  const [node] = await sql<{ connection_state: string | null }[]>`SELECT connection_state FROM nodes WHERE id = ${nodeId}`;
  if (node?.connection_state !== "connected") return null;
  const id = newId();
  await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
            VALUES (${id}, ${nodeId}, 'node.listening_ports', ${sql.json({})}, ${userId}, now() + interval '30 seconds')`;
  await publish(nodeId).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [o] = await sql<{ status: string; result: { tcp?: unknown; udp?: unknown } | null }[]>`SELECT status, result FROM operations WHERE id = ${id}`;
    if (o?.status === "succeeded" && o.result) {
      const set = (v: unknown) => new Set(Array.isArray(v) ? v.filter((p): p is number => Number.isInteger(p)) : []);
      return { tcp: set(o.result.tcp), udp: set(o.result.udp) };
    }
    if (o && o.status !== "queued" && o.status !== "dispatched" && o.status !== "running") return null;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

/** Why `port` can't be used, or null when it's free. */
export function portConflict(port: number, protocol: Protocol, allocated: Set<number>, live: PortsInUse | null, where = "the node"): string | null {
  if (allocated.has(port)) return `${protocol.toUpperCase()} port ${port} is already allocated on ${where}.`;
  if (live?.[protocol].has(port)) return `${protocol.toUpperCase()} port ${port} is already in use on ${where} by a program Arcten doesn't manage.`;
  return null;
}

/**
 * Up to `count` free ports spread evenly across [start, end], skipping `exclude`. Firewalls usually
 * open or block blocks of neighbouring ports, so sampling the whole range finds an open block
 * that testing the next few ports in a row would miss.
 */
export function spreadFreePorts(start: number, end: number, protocol: Protocol, allocated: Set<number>, live: PortsInUse | null, count: number, exclude: Set<number> = new Set()): number[] {
  const free: number[] = [];
  for (let p = start; p <= end; p++) if (!exclude.has(p) && !portConflict(p, protocol, allocated, live)) free.push(p);
  if (free.length <= count) return free;
  const picked = new Set<number>();
  for (let i = 0; i < count; i++) picked.add(free[Math.floor((i * (free.length - 1)) / Math.max(count - 1, 1))]!);
  return [...picked];
}

/** The first port in [start, end] that is neither allocated nor in use on the node. */
export function firstFreePort(start: number, end: number, protocol: Protocol, allocated: Set<number>, live: PortsInUse | null): number | null {
  for (let p = start; p <= end; p++) if (!portConflict(p, protocol, allocated, live)) return p;
  return null;
}

// ── Internet reachability ──────────────────────────────────────────────────────
// The node asks an outside port-check service to connect back (a check from the node or the
// control-plane host passes even when a cloud firewall or router blocks the port).
// ARCTEN_PORT_PROBE_URL overrides the service ("{port}" is replaced); "off" disables probing.

export interface ReachResult { port: number; reachable: boolean | null; ip: string | null; error: string | null }

export function probeUrl(): string | null {
  const v = process.env.ARCTEN_PORT_PROBE_URL?.trim();
  if (v === "off" || v === "false" || v === "0") return null;
  return v || "https://ifconfig.co/port/{port}";
}

/** Asks the node to test `ports` from the internet. Null when probing is off or the node can't answer. */
export async function probeReachable(sql: Sql, publish: (nodeId: string) => Promise<unknown>, nodeId: string, userId: string | null, ports: number[], o: { stopAtFirst?: boolean; stopAfter?: number } = {}): Promise<ReachResult[] | null> {
  const url = probeUrl();
  if (!url || !ports.length) return null;
  const [node] = await sql<{ connection_state: string | null }[]>`SELECT connection_state FROM nodes WHERE id = ${nodeId}`;
  if (node?.connection_state !== "connected") return null;
  const id = newId();
  const timeoutMs = 25_000 * Math.min(ports.length, 10);
  await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
            VALUES (${id}, ${nodeId}, 'node.port_reachable', ${sql.json({ ports, probeUrl: url, stopAtFirst: !!o.stopAtFirst, ...(o.stopAfter ? { stopAfter: o.stopAfter } : {}) })}, ${userId}, now() + ${`${Math.ceil(timeoutMs / 1000) + 10} seconds`}::interval)`;
  await publish(nodeId).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [op] = await sql<{ status: string; result: { results?: ReachResult[] } | null }[]>`SELECT status, result FROM operations WHERE id = ${id}`;
    if (op?.status === "succeeded") return op.result?.results ?? null;
    if (op && op.status !== "queued" && op.status !== "dispatched" && op.status !== "running") return null; // e.g. an agent without this check
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

/**
 * Picks a public TCP port the internet can actually reach: the first of up to `tries` free ports that
 * passes the probe (spread across the range, starting with the first free one). Falls back to the first free port when probing is off, unavailable, or nothing
 * passes (so allocation never fails just because the probe service is down). Call outside a
 * transaction, then re-check the port is still free inside it.
 */
export async function reachableFreePort(sql: Sql, publish: (nodeId: string) => Promise<unknown>, nodeId: string, userId: string | null,
  start: number, end: number, allocated: Set<number>, live: PortsInUse | null, tries = 5): Promise<{ port: number | null; checked: boolean; reachable: boolean | null }> {
  const candidates = spreadFreePorts(start, end, "tcp", allocated, live, tries);
  if (!candidates.length) return { port: null, checked: false, reachable: null };
  const results = await probeReachable(sql, publish, nodeId, userId, candidates, { stopAtFirst: true }).catch(() => null);
  const hit = results?.find((r) => r.reachable);
  if (hit) return { port: hit.port, checked: true, reachable: true };
  const checked = !!results?.some((r) => r.reachable === false);
  return { port: candidates[0]!, checked, reachable: checked ? false : null };
}
