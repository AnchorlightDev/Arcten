/** Which disk a node reports, and what its workloads have used of it. Disks are described, not real. */
import { describe, expect, it } from "vitest";
import type { DockerDiskUsage } from "../src/docker.js";
import { type DiskFs, dockerRootDir, dockerWorkloads, systemDisk, WorkloadDiskUsage, workloadDisk } from "../src/disk-usage.js";

const GiB = 1024 ** 3;
const SERVICE = "11111111-1111-4111-8111-111111111111";
const SCHEDULE = "22222222-2222-4222-8222-222222222222";
const MINECRAFT = "33333333-3333-4333-8333-333333333333";
const DATABASE = "44444444-4444-4444-8444-444444444444";

type Disk = { total: number; used: number };
/** Disks by mount point, and folders with a size limit. The longest match wins, as with real mounts. */
function fakeFs(disks: Record<string, Disk>, limited: Record<string, Disk> = {}): DiskFs {
  const clean = (p: string) => p.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/");
  const under = (p: string, root: string) => p === root || p.startsWith(root === "/" ? "/" : `${root}/`);
  const mount = (p: string) => Object.keys(disks).filter((m) => under(clean(p), m)).sort((a, b) => b.length - a.length)[0]!;
  return {
    device: (p) => Object.keys(disks).indexOf(mount(p)),
    space: (p) => { const d = limited[clean(p)] ?? disks[mount(p)]!; return { total: d.total, used: d.used, free: d.total - d.used }; },
    directories: (p) => [...new Set(Object.keys(limited).filter((l) => l !== clean(p) && under(l, clean(p))).map((l) => l.slice(clean(p).length + 1).split("/")[0]!))],
  };
}
const slashes = (p: string) => p.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/");

describe("the disk a node reports", () => {
  const separate = fakeFs({ "/": { total: 98 * GiB, used: 27 * GiB }, "/srv/arcten": { total: 150 * GiB, used: 10 * GiB } });

  it("is the one holding workloads, not the system disk", () => {
    expect(slashes(workloadDisk(undefined, "/srv/arcten/agent", "/srv/arcten/docker", separate))).toBe("/srv/arcten");
    expect(systemDisk("/srv/arcten", separate)).toEqual({ total: 98 * GiB, free: 71 * GiB });
  });

  it("is the system disk when everything is on it, which isn't then reported twice", () => {
    const one = fakeFs({ "/": { total: 98 * GiB, used: 27 * GiB } });
    expect(slashes(workloadDisk(undefined, "/var/lib/arcten-agent", "/var/lib/docker", one))).toBe("/");
    expect(systemDisk("/", one)).toEqual({ total: 0, free: 0 });
  });

  it("is the one with less room when Docker and the agent use different disks", () => {
    const two = fakeFs({ "/": { total: 98 * GiB, used: 0 }, "/state": { total: 50 * GiB, used: 45 * GiB }, "/docker": { total: 40 * GiB, used: 0 } });
    expect(slashes(workloadDisk(undefined, "/state", "/docker", two))).toBe("/state");
  });

  it("is the one the operator chose", () => {
    expect(workloadDisk("/", "/srv/arcten/agent", "/srv/arcten/docker", separate)).toBe("/");
  });

  it("doesn't need Docker to answer", async () => {
    expect(await dockerRootDir({ info: () => Promise.reject(new Error("down")) })).toBeUndefined();
    expect(slashes(workloadDisk(undefined, "/srv/arcten/agent", undefined, separate))).toBe("/srv/arcten");
  });
});

describe("what Docker says workloads have used", () => {
  const service = (revision: number, writtenBytes: number, kind = "web_application") =>
    ({ labels: { "arcten.service": SERVICE, "arcten.revision": String(revision), "arcten.kind": kind }, writtenBytes, volumes: [] });

  it("counts only a service's newest container, and leaves out scheduled runs", () => {
    const usage = { containers: [service(9, 100), service(10, 30), service(11, 5000, "scheduled_job")], volumeBytes: new Map() };
    expect(dockerWorkloads(usage)).toEqual([{ ownerType: "service", ownerId: SERVICE, usedBytes: 30 }]);
  });

  it("counts a database's volume, not what its container wrote elsewhere", () => {
    const usage = {
      containers: [{ labels: { "arcten.db.server": DATABASE }, writtenBytes: 999, volumes: ["data"] }, { labels: { "arcten.db": SERVICE }, writtenBytes: 1, volumes: ["unmeasured"] }, { labels: {}, writtenBytes: 7, volumes: ["data"] }],
      volumeBytes: new Map([["data", 400]]),
    };
    expect(dockerWorkloads(usage)).toEqual([{ ownerType: "database_server", ownerId: DATABASE, usedBytes: 400 }]);
  });
});

describe("a usage report", () => {
  const answer = (written: number): DockerDiskUsage =>
    ({ containers: [{ labels: { "arcten.service": SERVICE, "arcten.revision": "1" }, writtenBytes: written, volumes: [] }], volumeBytes: new Map() });
  function setup(limited: Record<string, Disk>, disks: Record<string, Disk> = { "/": { total: 100 * GiB, used: 20 * GiB } }) {
    const clock = { now: 1_000_000 };
    let written = 2 * GiB, asked = 0;
    const usage = new WorkloadDiskUsage("/state", { diskUsage: async () => { asked++; return answer(written); } }, fakeFs(disks, limited), () => clock.now);
    return { clock, disks, usage, asked: () => asked, write: (n: number) => { written = n; } };
  }

  it("adds a service's folder to its container, and ignores schedules and folders without a limit", async () => {
    const t = setup({
      [`/state/volumes/${SERVICE}/${SERVICE}`]: { total: 10 * GiB, used: 3 * GiB },
      [`/state/volumes/${SERVICE}/${SCHEDULE}`]: { total: 10 * GiB, used: 9 * GiB },
      [`/state/minecraft/${MINECRAFT}/data`]: { total: 5 * GiB, used: 1 * GiB },
      [`/state/minecraft/${DATABASE}/data`]: { total: 100 * GiB, used: 20 * GiB }, // answers for the whole disk
      "/state/minecraft/not-a-server/data": { total: 5 * GiB, used: 1 * GiB },
    });
    const folders = [{ ownerType: "service", ownerId: SERVICE, usedBytes: 3 * GiB }, { ownerType: "minecraft_server", ownerId: MINECRAFT, usedBytes: GiB }];
    expect(t.usage.report("/", "/docker")).toEqual(folders); // Docker is still measuring
    await t.usage.settled();
    expect(t.usage.report("/", "/docker")).toBeNull(); // not a minute yet
    t.clock.now += 60_000;
    expect(t.usage.report("/", "/docker")).toEqual([{ ...folders[0], usedBytes: 5 * GiB }, folders[1]]);
    expect(t.asked()).toBe(1); // Docker is asked every ten minutes
  });

  it("leaves out what is on another disk", async () => {
    const t = setup({ [`/state/volumes/${SERVICE}/${SERVICE}`]: { total: 10 * GiB, used: 3 * GiB } },
      { "/": { total: 100 * GiB, used: 0 }, "/state": { total: 50 * GiB, used: 40 * GiB }, "/docker": { total: 500 * GiB, used: 0 } });
    expect(t.usage.report("/state", "/docker")).toEqual([{ ownerType: "service", ownerId: SERVICE, usedBytes: 3 * GiB }]);
    expect(t.asked()).toBe(0);
  });

  it("drops Docker's figures once files were deleted, until it has measured again", async () => {
    const t = setup({});
    t.usage.report("/", "/docker");
    await t.usage.settled();
    t.disks["/"]!.used -= 2 * GiB; // the service deleted its files
    t.write(0);
    t.clock.now += 60_000;
    expect(t.usage.report("/", "/docker")).toEqual([]);
    await t.usage.settled();
    t.clock.now += 60_000;
    expect(t.usage.report("/", "/docker")).toEqual([{ ownerType: "service", ownerId: SERVICE, usedBytes: 0 }]);
  });

  it("goes on without Docker's figures when it can't measure", async () => {
    const usage = new WorkloadDiskUsage("/state", { diskUsage: () => Promise.reject(new Error("busy")) }, fakeFs({ "/": { total: GiB, used: 0 } }), () => 0);
    expect(usage.report("/", "/docker")).toEqual([]);
    await usage.settled();
  });
});
