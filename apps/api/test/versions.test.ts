import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPANION_VERSION } from "@arcten/core/companion";
import { VERSION } from "../src/app.js";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("release version", () => {
  const release = (JSON.parse(read("package.json")) as { version: string }).version;

  it("is the same in the API and the panel footer", () => {
    expect(VERSION).toBe(release);
    expect(/^const ARCTEN_VERSION = "([^"]+)";/m.exec(read("apps/web/src/components/shell.tsx"))?.[1]).toBe(release);
  });
  it("is the same in the Arcten plugin and the jar built from it", () => {
    expect(/^  <version>(.+)<\/version>/m.exec(read("deploy/minecraft-plugin/pom.xml"))?.[1]).toBe(release);
    expect(COMPANION_VERSION, "Run deploy/minecraft-plugin/build.sh").toBe(release);
  });
});
