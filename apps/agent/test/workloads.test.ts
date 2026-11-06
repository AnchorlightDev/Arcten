import { describe, expect, it } from "vitest";
import { parseImageUserIds } from "../src/workloads.js";

describe("parseImageUserIds", () => {
  it("treats an empty user (no USER in the image) as root", () => {
    expect(parseImageUserIds("")).toEqual([0, 0]);
    expect(parseImageUserIds("   ")).toEqual([0, 0]);
  });

  it("parses a numeric uid:gid (buildpack images)", () => {
    expect(parseImageUserIds("10001:10001")).toEqual([10001, 10001]);
    expect(parseImageUserIds("0:0")).toEqual([0, 0]);
    expect(parseImageUserIds(" 1000:2000 ")).toEqual([1000, 2000]);
  });

  it("follows the uid when no group is given", () => {
    expect(parseImageUserIds("10001")).toEqual([10001, 10001]);
  });

  it("returns null for a named user or group it can't resolve to an id", () => {
    expect(parseImageUserIds("app")).toBeNull();
    expect(parseImageUserIds("app:app")).toBeNull();
    expect(parseImageUserIds("10001:app")).toBeNull();
  });
});
