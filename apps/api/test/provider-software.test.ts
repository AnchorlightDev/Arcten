import { describe, expect, it } from "vitest";
import { compareVersions, parseJarNames, parseServerLog, parseVersionHistory, softwareProject, softwareUpdate } from "@arcten/core/provider-software";

describe("which software a server runs", () => {
  it("knows the projects it can check, by the provider's name for them", () => {
    expect(["Paper", "PaperMC", "paper 1.21", "Purpur", "Velocity", "Velocity Proxy"].map(softwareProject)).toEqual(["paper", "paper", "paper", "purpur", "velocity", "velocity"]);
    expect(["Forge", "Vanilla", "Fabric", "BungeeCord", "Spigot", "", null, undefined].map(softwareProject)).toEqual(Array(8).fill(null));
  });

  it("reads a build from version_history.json, in both forms servers write", () => {
    const file = (currentVersion: unknown) => JSON.stringify({ oldVersion: "1.21.4-100-aaaaaaa (MC: 1.21.4)", currentVersion });
    expect(parseVersionHistory(file("1.21.4-232-12d8fe0 (MC: 1.21.4)"))).toEqual({ version: "1.21.4", build: 232 });
    expect(parseVersionHistory(file("1.21-130-b1b5d4c (MC: 1.21)"))).toEqual({ version: "1.21", build: 130 });
    expect(parseVersionHistory(file("26.3-273-f9a9898 (MC: 26.3)"))).toEqual({ version: "26.3", build: 273 });
    expect(parseVersionHistory(file("git-Paper-196 (MC: 1.20.1)"))).toEqual({ version: "1.20.1", build: 196 });
    expect(parseVersionHistory(file("git-Purpur-2062 (MC: 1.20.1)"))).toEqual({ version: "1.20.1", build: 2062 });
    for (const odd of ["", "1.21.4", "unknown", 232, null, "git-Paper-abc (MC: 1.20.1)"]) expect(parseVersionHistory(file(odd)), String(odd)).toBeNull();
    for (const broken of ["", "not json", "[]", "null", "{}"]) expect(parseVersionHistory(broken), broken).toBeNull();
  });

  it("reads a build from the start of a log", () => {
    expect(parseServerLog("velocity", "[12:00:00 INFO]: Booting up Velocity 3.4.0-SNAPSHOT (git-9ee73b6e-b527)...\n")).toEqual({ version: "3.4.0-SNAPSHOT", build: 527 });
    expect(parseServerLog("velocity", "[12:00:00 INFO]: Booting up Velocity 3.3.0 (git-0a1b2c3d-b400)...")).toEqual({ version: "3.3.0", build: 400 });
    expect(parseServerLog("paper", "[00:00:01] [Server thread/INFO]: This server is running Paper version 1.21.4-232-ver/1.21.4@12d8fe0 (2026-12-01T00:00:00Z) (Implementing API version 1.21.4-R0.1-SNAPSHOT)"))
      .toEqual({ version: "1.21.4", build: 232 });
    expect(parseServerLog("paper", "[00:00:01 INFO]: This server is running Paper version git-Paper-196 (MC: 1.20.1) (Implementing API version 1.20.1-R0.1-SNAPSHOT)"))
      .toEqual({ version: "1.20.1", build: 196 });
    // A player can't fake a proxy's build by saying the words in chat on a game server, and the other way round.
    expect(parseServerLog("paper", "Booting up Velocity 3.4.0-SNAPSHOT (git-9ee73b6e-b527)...")).toBeNull();
    expect(parseServerLog("velocity", "This server is running Paper version 1.21.4-232-ver/1.21.4@12d8fe0")).toBeNull();
    expect(parseServerLog("velocity", "Booting up Velocity 3.4.0-SNAPSHOT (unknown)")).toBeNull();
  });

  it("reads a build from the jar's name, unless old jars make it a guess", () => {
    expect(parseJarNames("velocity", ["velocity.toml", "velocity-4.3.1-45.jar", "server-icon.png"])).toEqual({ version: "4.3.1", build: 45 });
    expect(parseJarNames("velocity", ["velocity-3.4.0-SNAPSHOT-527.jar"])).toEqual({ version: "3.4.0-SNAPSHOT", build: 527 });
    expect(parseJarNames("paper", ["paper-26.3-273.jar", "velocity-4.3.1-45.jar"])).toEqual({ version: "26.3", build: 273 });
    expect(parseJarNames("paper", ["paper-26.1.2-53.jar", "paper-26.3-273.jar"])).toBeNull();
    for (const odd of ["velocity.jar", "velocity-4.3.1.jar", "velocity-4.3.1-45.jar.old", "my-velocity-4.3.1-45.jar"]) expect(parseJarNames("velocity", [odd]), odd).toBeNull();
  });

  it("orders versions by their numbers", () => {
    expect(compareVersions("1.21.10", "1.21.9")).toBeGreaterThan(0);
    expect(compareVersions("1.21", "1.21.1")).toBeLessThan(0);
    expect(compareVersions("3.5.0-SNAPSHOT", "3.4.0-SNAPSHOT")).toBeGreaterThan(0);
    expect(compareVersions("26.1", "1.21.11")).toBeGreaterThan(0);
    expect(compareVersions("1.21.4", "1.21.4")).toBe(0);
    // The finished version comes after its own snapshots, and before the next one's.
    expect(compareVersions("3.4.0", "3.4.0-SNAPSHOT")).toBeGreaterThan(0);
    expect(compareVersions("3.4.0-SNAPSHOT", "3.4.0")).toBeLessThan(0);
    expect(compareVersions("3.4.0", "3.5.0-SNAPSHOT")).toBeLessThan(0);
  });

  it("says what is newer", () => {
    const running = { version: "1.21.4", build: 180 };
    expect(softwareUpdate(running, { latestBuild: 232, latestVersion: "1.21.8" })).toEqual({ updateAvailable: true, buildsBehind: 52, newerVersion: "1.21.8" });
    expect(softwareUpdate(running, { latestBuild: 180, latestVersion: "1.21.4" })).toEqual({ updateAvailable: false, buildsBehind: 0, newerVersion: null });
    // A server ahead of the newest stable build (it runs a beta build) is not "behind".
    expect(softwareUpdate(running, { latestBuild: 170, latestVersion: "1.20.6" })).toEqual({ updateAvailable: false, buildsBehind: 0, newerVersion: null });
    expect(softwareUpdate(running, { latestBuild: null, latestVersion: null })).toEqual({ updateAvailable: false, buildsBehind: 0, newerVersion: null });
    expect(softwareUpdate(null, { latestBuild: 232, latestVersion: "1.21.8" })).toEqual({ updateAvailable: false, buildsBehind: 0, newerVersion: null });
  });
});
