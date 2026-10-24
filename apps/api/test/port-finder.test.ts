import { describe, expect, it } from "vitest";
import { firstFreePort, portConflict } from "../src/port-finder.js";

const live = { tcp: new Set([25565, 25566]), udp: new Set([19132]) };

describe("port finder", () => {
  it("skips ports Arcten allocated and ports in use on the node", () => {
    expect(firstFreePort(25565, 25570, "tcp", new Set([25567]), live)).toBe(25568);
    expect(firstFreePort(19132, 19133, "udp", new Set(), live)).toBe(19133);
    expect(firstFreePort(25565, 25566, "tcp", new Set(), live)).toBeNull();
  });
  it("falls back to Arcten's records when the node can't answer", () => {
    expect(firstFreePort(25565, 25570, "tcp", new Set([25565]), null)).toBe(25566);
  });
  it("explains a conflict for a chosen port", () => {
    expect(portConflict(25567, "tcp", new Set([25567]), live, "beeker")).toMatch(/already allocated on beeker/);
    expect(portConflict(25565, "tcp", new Set(), live, "beeker")).toMatch(/in use on beeker by a program Arcten doesn't manage/);
    expect(portConflict(25565, "udp", new Set(), live)).toBeNull();
  });
});
