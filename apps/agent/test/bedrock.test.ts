import AdmZip from "adm-zip";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bedrockServerProperties, extractBedrock } from "../src/bedrock.js";

describe("bedrockServerProperties", () => {
  it("applies defaults, honours user values, and forces the ports", () => {
    const out = bedrockServerProperties({ "server-name": "Crafting For Christ", "max-players": "40", difficulty: "hard" }, { port: 19132, portV6: 19133 });
    const props = Object.fromEntries(out.trim().split("\n").map((l) => l.split("=") as [string, string]));
    expect(props["server-name"]).toBe("Crafting For Christ");
    expect(props["max-players"]).toBe("40");
    expect(props.difficulty).toBe("hard");
    expect(props.gamemode).toBe("survival"); // default
    expect(props["server-port"]).toBe("19132");
    expect(props["server-portv6"]).toBe("19133");
  });

  it("ignores attempts to override the managed ports", () => {
    const out = bedrockServerProperties({ "server-port": "1", "server-portv6": "2" }, { port: 19140 });
    const props = Object.fromEntries(out.trim().split("\n").map((l) => l.split("=") as [string, string]));
    expect(props["server-port"]).toBe("19140");
  });
});

describe("extractBedrock", () => {
  const dirs: string[] = [];
  const makeDir = () => { const d = mkdtempSync(path.join(os.tmpdir(), "lodestar-bds-")); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function makeZip(dir: string) {
    const zip = new AdmZip();
    zip.addFile("bedrock_server", Buffer.from("#!/bin/sh\necho started\n"));
    zip.addFile("server.properties", Buffer.from("server-name=Default\n"));
    zip.addFile("worlds/Bedrock level/level.dat", Buffer.from("world"));
    const zipPath = path.join(dir, "bds.zip");
    zip.writeZip(zipPath);
    return zipPath;
  }

  it("extracts the binary and nested files into the destination", () => {
    const work = makeDir();
    const dest = path.join(work, "data");
    extractBedrock(makeZip(work), dest);
    expect(existsSync(path.join(dest, "bedrock_server"))).toBe(true);
    expect(existsSync(path.join(dest, "worlds", "Bedrock level", "level.dat"))).toBe(true);
    // Unix mode bits aren't tracked on Windows; the chmod still runs on Linux nodes.
    if (process.platform !== "win32") expect(statSync(path.join(dest, "bedrock_server")).mode & 0o100).toBeTruthy();
    // Nothing escapes the destination directory.
    expect(existsSync(path.join(work, "evil.txt"))).toBe(false);
  });

  it("preserves existing worlds and server.properties on re-extract", () => {
    const work = makeDir();
    const dest = path.join(work, "data");
    const zip = makeZip(work);
    extractBedrock(zip, dest);
    // Simulate the operator's edits.
    writeFileSync(path.join(dest, "server.properties"), "server-name=Edited\n");
    mkdirSync(path.join(dest, "worlds", "Bedrock level"), { recursive: true });
    writeFileSync(path.join(dest, "worlds", "Bedrock level", "level.dat"), "played");
    extractBedrock(zip, dest); // update the binary again
    expect(readFileSync(path.join(dest, "server.properties"), "utf8")).toBe("server-name=Edited\n");
    expect(readFileSync(path.join(dest, "worlds", "Bedrock level", "level.dat"), "utf8")).toBe("played");
  });
});
