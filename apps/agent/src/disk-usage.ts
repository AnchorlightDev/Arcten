/**
 * Which disk holds this node's workloads, and how much of it each workload has used.
 * The panel sets disk aside for every workload. It needs the used part to tell what is still
 * to be written from what is already missing from the free space.
 */
import { lstatSync, readdirSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import type { DockerDiskUsage, Runtime } from "./docker.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REPORT_EVERY_MS = 60_000;
/** Docker has to walk the files of every container and volume, so ask rarely. */
const DOCKER_EVERY_MS = 10 * 60_000;
const DOCKER_RETRY_MS = 60_000;
/** Free space growing by more than this means files were deleted since Docker last measured. */
const FREED_BYTES = 256 * 1024 * 1024;

export interface WorkloadDisk {
  ownerType: "service" | "minecraft_server" | "database" | "database_server";
  ownerId: string;
  usedBytes: number;
}

/** The file system calls used here, so tests can describe disks this machine doesn't have. */
export interface DiskFs {
  device(p: string): number | null;
  space(p: string): { total: number; free: number; used: number } | null;
  directories(p: string): string[];
}

export const realFs: DiskFs = {
  device(p) {
    try { return statSync(p).dev; } catch { return null; }
  },
  space(p) {
    try {
      const s = statfsSync(p);
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) * s.bsize };
    } catch { return null; }
  },
  directories(p) {
    try {
      return readdirSync(p).filter((name) => {
        try { return lstatSync(path.join(p, name)).isDirectory(); } catch { return false; }
      });
    } catch { return []; }
  },
};

/** Docker's data directory, or undefined when Docker won't say. */
export async function dockerRootDir(runtime: Pick<Runtime, "info">): Promise<string | undefined> {
  const root = await runtime.info().then((i) => i.DockerRootDir, () => undefined);
  return typeof root === "string" && root ? root : undefined;
}

/** The highest folder on the same disk, normally its mount point. */
function mountPoint(p: string, fs: DiskFs) {
  let at = path.resolve(p);
  for (;;) {
    const parent = path.dirname(at);
    if (parent === at || fs.device(parent) !== fs.device(at)) return at;
    at = parent;
  }
}

/**
 * The disk to report for the node. Workloads write to the agent's state directory and to Docker's
 * data directory. When those are on different disks, the one with less room is reported, because
 * the panel keeps one figure per node and must not promise space that isn't there.
 */
export function workloadDisk(chosen: string | undefined, stateDir: string, dockerRoot: string | undefined, fs: DiskFs = realFs): string {
  if (chosen) return chosen;
  const found = [stateDir, dockerRoot]
    .filter((p): p is string => !!p && fs.device(p) != null && fs.space(p) != null)
    .sort((a, b) => fs.space(a)!.free - fs.space(b)!.free);
  return found[0] ? mountPoint(found[0], fs) : "/";
}

/** The system disk, or zeros when it is the same disk as the workloads'. */
export function systemDisk(diskPath: string, fs: DiskFs = realFs): { total: number; free: number } {
  const root = fs.device("/");
  const space = root == null || root === fs.device(diskPath) ? null : fs.space("/");
  return { total: space?.total ?? 0, free: space?.free ?? 0 };
}

/**
 * Bytes used in a folder with a size limit. XFS answers for the limit, not for the whole disk,
 * when asked about such a folder. Null when the folder has no limit, as the answer would then be
 * for everything on the disk.
 */
function limitedFolderUsed(dir: string, parent: string, fs: DiskFs): number | null {
  const own = fs.space(dir);
  const disk = fs.space(parent);
  return own && disk && own.total < disk.total ? own.used : null;
}

/** Only what counts towards a reservation: a service's newest container, and database volumes. */
export function dockerWorkloads(usage: DockerDiskUsage): WorkloadDisk[] {
  const newest = new Map<string, { revision: number; usedBytes: number }>();
  const out: WorkloadDisk[] = [];
  for (const c of usage.containers) {
    const service = c.labels["arcten.service"];
    const revision = Number(c.labels["arcten.revision"] ?? 0);
    if (service && c.labels["arcten.kind"] !== "scheduled_job" && revision >= (newest.get(service)?.revision ?? -1)) {
      newest.set(service, { revision, usedBytes: c.writtenBytes });
    }
    const server = c.labels["arcten.db.server"];
    const ownerId = server ?? c.labels["arcten.db"];
    const sizes = c.volumes.flatMap((name) => usage.volumeBytes.get(name) ?? []);
    if (ownerId && sizes.length) out.push({ ownerType: server ? "database_server" : "database", ownerId, usedBytes: sizes.reduce((a, b) => a + b, 0) });
  }
  for (const [ownerId, { usedBytes }] of newest) out.push({ ownerType: "service", ownerId, usedBytes });
  return out.filter((w) => UUID.test(w.ownerId) && w.usedBytes >= 0);
}

export class WorkloadDiskUsage {
  private reportedAt = -Infinity;
  private docker: { used: WorkloadDisk[]; freeBefore: number } | null = null;
  private dockerAskedAt = -Infinity;
  private asking: Promise<void> | null = null;

  constructor(private stateDir: string, private runtime: Pick<Runtime, "diskUsage">, private fs: DiskFs = realFs, private now: () => number = Date.now) {}

  /** What each workload has used on `diskPath`, at most once a minute. Null when it isn't time yet. */
  report(diskPath: string, dockerRoot: string | undefined): WorkloadDisk[] | null {
    if (this.now() - this.reportedAt < REPORT_EVERY_MS) return null;
    this.reportedAt = this.now();
    const used = new Map<string, WorkloadDisk>();
    const add = (w: WorkloadDisk) => {
      const key = `${w.ownerType}:${w.ownerId}`;
      used.set(key, { ...w, usedBytes: w.usedBytes + (used.get(key)?.usedBytes ?? 0) });
    };
    // Only what is on the reported disk: anything else isn't missing from its free space.
    const disk = this.fs.device(diskPath);
    if (disk != null && disk === this.fs.device(this.stateDir)) for (const w of this.folders()) add(w);
    if (disk != null && dockerRoot && disk === this.fs.device(dockerRoot)) for (const w of this.fromDocker(diskPath)) add(w);
    return [...used.values()];
  }

  private folders(): WorkloadDisk[] {
    const out: WorkloadDisk[] = [];
    const add = (ownerType: WorkloadDisk["ownerType"], ownerId: string, dir: string) => {
      const usedBytes = limitedFolderUsed(dir, this.stateDir, this.fs);
      if (usedBytes != null) out.push({ ownerType, ownerId, usedBytes });
    };
    // A service's own data is in a folder named after it. Its other folders belong to schedules, whose space isn't set aside.
    const volumes = path.join(this.stateDir, "volumes");
    for (const id of this.fs.directories(volumes)) if (UUID.test(id)) add("service", id, path.join(volumes, id, id));
    const minecraft = path.join(this.stateDir, "minecraft");
    for (const id of this.fs.directories(minecraft)) if (UUID.test(id)) add("minecraft_server", id, path.join(minecraft, id, "data"));
    return out;
  }

  /** Docker's figures from up to ten minutes ago, asking for new ones in the background. */
  private fromDocker(diskPath: string): WorkloadDisk[] {
    const free = this.fs.space(diskPath)?.free;
    if (free == null) return [];
    // Files deleted since then would be counted both as used and as free, so measure again first.
    if (this.docker && free > this.docker.freeBefore + FREED_BYTES) this.docker = null;
    const wait = this.docker ? DOCKER_EVERY_MS : DOCKER_RETRY_MS;
    if (!this.asking && this.runtime.diskUsage && this.now() - this.dockerAskedAt >= wait) {
      this.dockerAskedAt = this.now();
      this.asking = this.runtime.diskUsage()
        .then((used) => { this.docker = { used: dockerWorkloads(used), freeBefore: free }; })
        .catch(() => { this.docker = null; })
        .finally(() => { this.asking = null; });
    }
    return this.docker?.used ?? [];
  }

  /** Waits for a measurement that is under way. */
  async settled() { await this.asking; }
}
