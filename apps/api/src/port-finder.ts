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

/** The first port in [start, end] that is neither allocated nor in use on the node. */
export function firstFreePort(start: number, end: number, protocol: Protocol, allocated: Set<number>, live: PortsInUse | null): number | null {
  for (let p = start; p <= end; p++) if (!portConflict(p, protocol, allocated, live)) return p;
  return null;
}
