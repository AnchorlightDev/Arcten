/**
 * Resource-aware placement. Pure and deterministic so it can be unit tested
 * and asked to explain itself. Memory and disk are admission-controlled: a
 * workload is never placed without enough *allocatable* capacity (capacity −
 * system reserve − existing reservations, × an explicit overcommit ratio that
 * defaults to 1.0). CPU is compressible, so it is NOT admission-controlled:
 * a workload's CPU value is only a per-container cap, limited to the node's
 * physical cores (Docker rejects --cpus above that). CPU headroom still
 * influences scoring so load spreads across nodes.
 */

export const NODE_ROLES = ["general", "web", "minecraft", "proxy", "database", "build"] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

export interface PlacementRequest {
  cpuMillis: number;
  memoryBytes: number;
  diskBytes: number;
  ports: { port: number; protocol: "tcp" | "udp" }[];
  /** Hard constraint: node must carry every label. */
  requiredLabels?: string[];
  /** Soft preference: nodes with one of these roles score higher. */
  preferredRoles?: NodeRole[];
  /** Hard constraint: only these nodes (explicit placement). */
  nodeIds?: string[];
  /** Require an XFS project quota for persistent workload data. */
  requiresPersistentVolumeQuota?: boolean;
  /** Require an XFS project quota on Docker's named-volume data filesystem. */
  requiresDatabaseVolumeQuota?: boolean;
  /** Require Docker Buildx for isolated Git builds. */
  requiresBuildx?: boolean;
}

export interface NodeCapacity {
  id: string;
  name: string;
  labels: string[];
  roles: NodeRole[];
  connected: boolean;
  maintenance: boolean;
  draining: boolean;
  cpuCores: number | null;          // from agent facts; null = never reported
  memoryTotalBytes: number | null;
  diskFreeBytes: number | null;     // live, from the last heartbeat
  diskTotalBytes?: number | null;   // from agent facts; optional for older capacity snapshots
  storageQuotaSupported?: boolean;  // required for new container placement when explicitly reported false
  persistentVolumeQuotaSupported?: boolean;
  databaseVolumeQuotaSupported?: boolean;
  buildxAvailable?: boolean;
  systemReservedCpuMillis: number;
  systemReservedMemoryBytes: number;
  cpuOvercommit: number;
  memoryOvercommit: number;
  reservedCpuMillis: number;        // sum of workload reservations
  reservedMemoryBytes: number;
  unusedDiskReservationBytes: number; // reserved but not written yet; what is written is already missing from diskFreeBytes
  usedPorts: { port: number; protocol: "tcp" | "udp" }[];
}

export interface Allocatable {
  cpuMillis: number;
  memoryBytes: number;
  diskBytes: number;
}

export interface Candidate {
  nodeId: string;
  nodeName: string;
  eligible: boolean;
  reasons: string[];          // why it was rejected (empty if eligible)
  score: number;
  freeAfter?: Allocatable;
}

export interface PlacementResult {
  chosen: Candidate | null;
  candidates: Candidate[];    // every node, ranked eligible-first
  summary: string;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
/** Keep 5% of node storage (bounded to 512 MiB–4 GiB) free for OS, logs and recovery work. */
export function diskSafetyReserveBytes(totalBytes?: number | null) {
  if (totalBytes == null || !Number.isFinite(totalBytes) || totalBytes <= 0) return 512 * MiB;
  return Math.min(4 * GiB, Math.max(512 * MiB, Math.ceil(totalBytes * 0.05)));
}
const fmtGiB = (b: number) => `${(b / GiB).toFixed(b < 10 * GiB ? 1 : 0)} GiB`;
const fmtCpu = (m: number) => `${(m / 1000).toFixed(m % 1000 === 0 ? 0 : 2)} CPU`;

export function allocatable(n: NodeCapacity): Allocatable | null {
  if (n.cpuCores == null || n.memoryTotalBytes == null || n.diskFreeBytes == null) return null;
  const cpu = Math.floor((n.cpuCores * 1000 - n.systemReservedCpuMillis) * n.cpuOvercommit) - n.reservedCpuMillis;
  const mem = Math.floor((n.memoryTotalBytes - n.systemReservedMemoryBytes) * n.memoryOvercommit) - n.reservedMemoryBytes;
  // Disk is never overcommitted; the unused part of reservations is subtracted from live free space.
  const disk = n.diskFreeBytes - n.unusedDiskReservationBytes - diskSafetyReserveBytes(n.diskTotalBytes);
  return { cpuMillis: Math.max(0, cpu), memoryBytes: Math.max(0, mem), diskBytes: Math.max(0, disk) };
}

export function place(req: PlacementRequest, nodes: NodeCapacity[]): PlacementResult {
  if (req.cpuMillis < 0 || req.memoryBytes < 0 || req.diskBytes < 0) throw new Error("Resource requests cannot be negative");

  const candidates: Candidate[] = nodes.map((n) => {
    const reasons: string[] = [];
    if (req.nodeIds?.length && !req.nodeIds.includes(n.id)) reasons.push("Not in the requested node list");
    if (!n.connected) reasons.push("Agent is not connected");
    if (n.maintenance) reasons.push("Node is in maintenance mode");
    if (n.draining) reasons.push("Node is draining");
    if (n.storageQuotaSupported === false) reasons.push("Docker cannot enforce container writable-layer disk limits on this node");
    if (req.requiresPersistentVolumeQuota && n.persistentVolumeQuotaSupported !== true) reasons.push("Node cannot enforce persistent data byte and inode quotas; configure XFS project quotas and update the node agent");
    if (req.requiresDatabaseVolumeQuota && n.databaseVolumeQuotaSupported !== true) reasons.push("Node cannot enforce database volume byte and inode quotas; configure Docker data storage on XFS with project quotas and update the node installer");
    if (req.requiresBuildx && n.buildxAvailable !== true) reasons.push("Docker Buildx is unavailable; install or update the Docker Buildx plugin and reconnect the node agent");
    const missing = (req.requiredLabels ?? []).filter((l) => !n.labels.includes(l));
    if (missing.length) reasons.push(`Missing required label${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);

    const free = allocatable(n);
    if (!free) {
      reasons.push("Node has not reported its capacity yet");
    } else {
      // CPU is a cap, not a reservation: only reject a limit the node physically cannot run.
      if (n.cpuCores != null && req.cpuMillis > n.cpuCores * 1000) reasons.push(`CPU limit too high: ${fmtCpu(req.cpuMillis)} requested, node has ${fmtCpu(n.cpuCores * 1000)}`);
      if (req.memoryBytes > free.memoryBytes) reasons.push(`Insufficient memory: needs ${fmtGiB(req.memoryBytes)}, ${fmtGiB(free.memoryBytes)} allocatable`);
      if (req.diskBytes > free.diskBytes) reasons.push(`Insufficient disk: needs ${fmtGiB(req.diskBytes)}, ${fmtGiB(free.diskBytes)} free`);
    }
    for (const p of req.ports) {
      if (n.usedPorts.some((u) => u.port === p.port && u.protocol === p.protocol)) reasons.push(`Port ${p.port}/${p.protocol} is already allocated`);
    }

    let score = 0;
    let freeAfter: Allocatable | undefined;
    if (free && reasons.length === 0) {
      freeAfter = { cpuMillis: Math.max(0, free.cpuMillis - req.cpuMillis), memoryBytes: free.memoryBytes - req.memoryBytes, diskBytes: free.diskBytes - req.diskBytes };
      // Prefer matching roles strongly, then spread load: most memory and CPU headroom left (ratio of allocatable).
      if (req.preferredRoles?.some((r) => n.roles.includes(r))) score += 100;
      else if (n.roles.length === 0 || n.roles.includes("general")) score += 10;
      score += 40 * (freeAfter.memoryBytes / Math.max(1, free.memoryBytes));
      score += 20 * (freeAfter.cpuMillis / Math.max(1, free.cpuMillis));
    }
    return { nodeId: n.id, nodeName: n.name, eligible: reasons.length === 0, reasons, score: Math.round(score * 100) / 100, freeAfter };
  });

  candidates.sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score || a.nodeName.localeCompare(b.nodeName));
  const chosen = candidates.find((c) => c.eligible) ?? null;
  const summary = chosen
    ? `Placed on ${chosen.nodeName}.`
    : nodes.length === 0
      ? "No nodes are registered. Add a node first."
      : `No node can host this workload. ${candidates.map((c) => `${c.nodeName}: ${c.reasons.join("; ")}`).join(" · ")}`;
  return { chosen, candidates, summary };
}
