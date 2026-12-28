import { describe, expect, it } from "vitest";
import { allocatable, place, type NodeCapacity } from "../src/scheduler.js";

const GiB = 1024 ** 3;
const node = (o: Partial<NodeCapacity> & { id: string }): NodeCapacity => ({
  name: o.id,
  labels: [],
  roles: [],
  connected: true,
  maintenance: false,
  draining: false,
  cpuCores: 4,
  memoryTotalBytes: 16 * GiB,
  diskFreeBytes: 200 * GiB,
  systemReservedCpuMillis: 500,
  systemReservedMemoryBytes: 1 * GiB,
  cpuOvercommit: 1,
  memoryOvercommit: 1,
  reservedCpuMillis: 0,
  reservedMemoryBytes: 0,
  unusedDiskReservationBytes: 0,
  usedPorts: [],
  ...o,
});
const req = { cpuMillis: 1000, memoryBytes: 4 * GiB, diskBytes: 10 * GiB, ports: [] as { port: number; protocol: "tcp" | "udp" }[] };

describe("allocatable capacity", () => {
  it("subtracts the system reserve, existing reservations and the disk safety reserve", () => {
    // No reported disk total, so the minimum 512 MiB safety reserve applies.
    expect(allocatable(node({ id: "a", reservedCpuMillis: 1000, reservedMemoryBytes: 5 * GiB }))).toEqual({
      cpuMillis: 2500, memoryBytes: 10 * GiB, diskBytes: 200 * GiB - 512 * 1024 ** 2,
    });
  });
  it("only grows with an explicit overcommit ratio", () => {
    expect(allocatable(node({ id: "a", cpuOvercommit: 2 }))!.cpuMillis).toBe(7000);
  });
  it("is unknown until the agent reports facts", () => {
    expect(allocatable(node({ id: "a", cpuCores: null }))).toBeNull();
  });
});

describe("placement", () => {
  it("refuses nodes without enough memory and explains why", () => {
    const r = place({ ...req, memoryBytes: 20 * GiB }, [node({ id: "small" })]);
    expect(r.chosen).toBeNull();
    expect(r.candidates[0]!.reasons[0]).toMatch(/Insufficient memory: needs 20 GiB, 15 GiB allocatable/);
    expect(r.summary).toMatch(/No node can host this workload/);
  });

  it("never overcommits: an exact fit passes, one byte more fails", () => {
    const n = node({ id: "a", reservedMemoryBytes: 11 * GiB }); // 4 GiB left
    expect(place(req, [n]).chosen?.nodeId).toBe("a");
    expect(place({ ...req, memoryBytes: 4 * GiB + 1 }, [n]).chosen).toBeNull();
  });

  it("does not admission-control CPU: a fully reserved node still accepts CPU-heavy workloads", () => {
    const n = node({ id: "a", reservedCpuMillis: 3500 }); // 0 CPU "allocatable"
    const r = place({ ...req, cpuMillis: 4000 }, [n]);
    expect(r.chosen?.nodeId).toBe("a");
    expect(r.chosen!.freeAfter!.cpuMillis).toBe(0);
  });

  it("rejects a CPU limit above the node's physical cores", () => {
    const r = place({ ...req, cpuMillis: 4001 }, [node({ id: "a" })]);
    expect(r.chosen).toBeNull();
    expect(r.candidates[0]!.reasons[0]).toMatch(/CPU limit too high/);
  });

  it("skips disconnected, maintenance and draining nodes", () => {
    const r = place(req, [
      node({ id: "off", connected: false }),
      node({ id: "maint", maintenance: true }),
      node({ id: "drain", draining: true }),
    ]);
    expect(r.chosen).toBeNull();
    expect(r.candidates.map((c) => c.reasons[0])).toEqual(
      expect.arrayContaining(["Agent is not connected", "Node is in maintenance mode", "Node is draining"]),
    );
  });

  it("detects port collisions per protocol", () => {
    const n = node({ id: "a", usedPorts: [{ port: 25565, protocol: "tcp" }] });
    expect(place({ ...req, ports: [{ port: 25565, protocol: "tcp" }] }, [n]).chosen).toBeNull();
    expect(place({ ...req, ports: [{ port: 25565, protocol: "udp" }] }, [n]).chosen?.nodeId).toBe("a");
  });

  it("prefers role matches over raw headroom", () => {
    const r = place({ ...req, preferredRoles: ["minecraft"] }, [
      node({ id: "big-web", roles: ["web"], memoryTotalBytes: 64 * GiB }),
      node({ id: "mc", roles: ["minecraft"] }),
    ]);
    expect(r.chosen?.nodeId).toBe("mc");
  });

  it("spreads load to the node with the most headroom when roles tie", () => {
    const r = place(req, [node({ id: "busy", reservedMemoryBytes: 8 * GiB }), node({ id: "idle" })]);
    expect(r.chosen?.nodeId).toBe("idle");
  });

  it("honours required labels and explicit node lists", () => {
    const nodes = [node({ id: "a", labels: ["ssd"] }), node({ id: "b" })];
    expect(place({ ...req, requiredLabels: ["ssd"] }, nodes).chosen?.nodeId).toBe("a");
    expect(place({ ...req, nodeIds: ["b"] }, nodes).chosen?.nodeId).toBe("b");
  });

  it("is deterministic", () => {
    const nodes = [node({ id: "x" }), node({ id: "y" })];
    expect(place(req, nodes).chosen?.nodeId).toBe(place(req, [...nodes].reverse()).chosen?.nodeId);
  });

  it("explains an empty cluster", () => {
    expect(place(req, []).summary).toBe("No nodes are registered. Add a node first.");
  });
});
