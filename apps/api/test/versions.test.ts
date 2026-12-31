import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPANION_VERSION, companionJar } from "@arcten/core/companion";
import { VERSION } from "../src/app.js";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("release version", () => {
  const release = (JSON.parse(read("package.json")) as { version: string }).version;

  it("is the same in the API and the panel footer", () => {
    expect(VERSION).toBe(release);
    expect(/^const ARCTEN_VERSION = "([^"]+)";/m.exec(read("apps/web/src/components/shell.tsx"))?.[1]).toBe(release);
  });
});

describe("the Arcten plugin's version", () => {
  /** The jar that went out as this version. Servers only get a new jar when its version is new, so a changed jar needs both lines changed. */
  const RELEASED = { version: "1.5.0", sha256: "b7e790138d210debcaad9d83842f84beff69c2a1cabaed7e67ae54e32e985c79" };

  it("is the same in its source and the jar built from it", () => {
    expect(COMPANION_VERSION, "Run deploy/minecraft-plugin/build.sh").toBe(/^  <version>(.+)<\/version>/m.exec(read("deploy/minecraft-plugin/pom.xml"))?.[1]);
  });
  it("goes up whenever the jar changes", () => {
    expect({ version: COMPANION_VERSION, sha256: createHash("sha256").update(companionJar()).digest("hex") }, "The jar changed. Raise the version in deploy/minecraft-plugin/pom.xml, build it, and put both here.").toEqual(RELEASED);
  });
});
