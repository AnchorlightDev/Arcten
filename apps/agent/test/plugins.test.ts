import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Minecraft } from "../src/minecraft.js";

const SERVER = "11111111-2222-3333-4444-555555555555";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function makeMc() {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "arcten-mc-"));
  dirs.push(stateDir);
  const mc = new Minecraft({} as never, stateDir, {});
  const pluginsDir = path.join(stateDir, "minecraft", SERVER, "data", "plugins");
  mkdirSync(pluginsDir, { recursive: true });
  return { mc, pluginsDir };
}

describe("plugin file operations", () => {
  it("lists installed jars (sorted), ignoring non-jars", () => {
    const { mc, pluginsDir } = makeMc();
    writeFileSync(path.join(pluginsDir, "Zebra.jar"), "z");
    writeFileSync(path.join(pluginsDir, "Apple.jar"), "a");
    writeFileSync(path.join(pluginsDir, "readme.txt"), "x");
    const list = mc.listPlugins(SERVER, "plugins");
    expect(list.plugins.map((p) => p.name)).toEqual(["Apple.jar", "Zebra.jar"]);
  });

  it("returns empty for a directory that doesn't exist yet", () => {
    const { mc } = makeMc();
    expect(mc.listPlugins(SERVER, "mods").plugins).toEqual([]);
  });

  it("removes a jar", () => {
    const { mc, pluginsDir } = makeMc();
    writeFileSync(path.join(pluginsDir, "Essentials.jar"), "e");
    expect(mc.deletePlugin(SERVER, "plugins", "Essentials.jar")).toEqual({ deleted: true });
    expect(mc.listPlugins(SERVER, "plugins").plugins).toEqual([]);
  });

  it("refuses an invalid directory or filename", () => {
    const { mc } = makeMc();
    expect(() => mc.listPlugins(SERVER, "etc")).toThrow(/directory/i);
    expect(() => mc.deletePlugin(SERVER, "plugins", "../../escape.jar")).toThrow(/filename/i);
    expect(() => mc.deletePlugin(SERVER, "plugins", "notajar.txt")).toThrow(/filename/i);
  });
});

describe("reading a server's files", () => {
  it("sends only the start of a big file when asked, and refuses one over the caller's limit", () => {
    const { mc, pluginsDir } = makeMc();
    writeFileSync(path.join(pluginsDir, "big.log"), "0123456789".repeat(100));
    const read = (opts: { maxBytes?: number; head?: number }) => mc.readFile(SERVER, "plugins/big.log", true, opts) as { size: number; base64: string };
    expect(Buffer.from(read({ head: 12 }).base64, "base64").toString()).toBe("012345678901");
    expect(Buffer.from(read({ head: 5000 }).base64, "base64")).toHaveLength(1000);
    expect(read({ maxBytes: 1000 }).size).toBe(1000);
    expect(() => read({ maxBytes: 999, head: 12 })).toThrow(/larger than/);
  });
});
