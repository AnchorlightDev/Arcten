import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { comparePluginVersions, isPluginUpdate, newJarName, pluginPlatform, pluginRefFromUrl, readPluginJar } from "@arcten/core/plugin-sites";
import { makeJar } from "./jar.js";

describe("plugin jars", () => {
  it("reads what a jar says it is", () => {
    const yaml = `# a comment\nname: 'Vault'\r\nversion: "1.7.3-b131" # build\r\nwebsite: https://dev.bukkit.org/projects/vault\r\ncommands:\n  name: nope\n`;
    expect(readPluginJar(makeJar({ "plugin.yml": yaml }), "paper")).toEqual({ name: "Vault", version: "1.7.3-b131", website: "https://dev.bukkit.org/projects/vault" });
    expect(readPluginJar(makeJar({ "x.class": "x", "plugin.yml": yaml }, deflateRawSync), "paper")?.name).toBe("Vault");
    // A Paper plugin's own file is the one Paper uses.
    expect(readPluginJar(makeJar({ "plugin.yml": "name: Old\nversion: 1", "paper-plugin.yml": "name: New\nversion: 2" }), "paper")).toMatchObject({ name: "New", version: "2" });
    const velocity = makeJar({ "velocity-plugin.json": JSON.stringify({ id: "signedvelocity", name: "SignedVelocity", version: "1.5.0", url: "https://modrinth.com/plugin/signedvelocity" }) });
    expect(readPluginJar(velocity, "velocity")).toMatchObject({ name: "SignedVelocity", version: "1.5.0" });
    expect(readPluginJar(velocity, "paper")).toBeNull();
  });

  it("gives up quietly on files that aren't plugins", () => {
    const good = makeJar({ "plugin.yml": "name: A\nversion: 1" });
    for (const bad of [Buffer.alloc(0), Buffer.from("<html>PK"), good.subarray(0, good.length - 10), makeJar({ "plugin.yml": "version: 1" }), makeJar({ "velocity-plugin.json": "{" })]) {
      expect(readPluginJar(bad, "paper")).toBeNull();
    }
    // A small file that unpacks to something huge is refused rather than unpacked.
    expect(readPluginJar(makeJar({ "plugin.yml": `name: A\n${"#".repeat(5_000_000)}` }, deflateRawSync), "paper")).toBeNull();
    expect(readPluginJar(makeJar({ "velocity-plugin.json": "{" }), "velocity")).toBeNull();
  });
});

describe("plugin versions and pages", () => {
  it("knows which version is newer, and when it can't tell", () => {
    for (const [from, to] of [["2.22.0", "2.22.1"], ["5.5.91", "v5.5.95-bukkit"], ["1.9", "1.10"], ["2.0-SNAPSHOT", "2.0"], ["5.12.3", "5.13"]] as const) {
      expect(isPluginUpdate(from, to), `${from} to ${to}`).toBe(true);
      expect(isPluginUpdate(to, from), `${to} to ${from}`).toBe(false);
    }
    expect(comparePluginVersions("1.7.3-b131", "1.7.3")).toBe(0);
    expect(comparePluginVersions("2.16.2+eef5a6f", "2.16.2")).toBe(0);
    expect(isPluginUpdate("1.0", "LATEST")).toBe(false);
    expect(isPluginUpdate(null, "1.0")).toBe(false);
  });

  it("takes only pages on the sites it knows", () => {
    for (const path of ["download/pgm", "projects/pgm/artifacts", "artifacts/pgm/pgm-e7f1de6-1798164967.jar"]) expect(pluginRefFromUrl(`https://dl.pgm.fyi/${path}`)).toEqual({ site: "pgm", projectId: "pgm" });
    expect(pluginRefFromUrl("https://modrinth.com/plugin/luckperms/versions")).toEqual({ site: "modrinth", projectId: "luckperms" });
    expect(pluginRefFromUrl("https://hangar.papermc.io/ViaVersion/ViaVersion")).toEqual({ site: "hangar", projectId: "ViaVersion" });
    expect(pluginRefFromUrl("https://www.spigotmc.org/resources/premiumvanish-stay-hidden.14404/")).toEqual({ site: "spigot", projectId: "14404" });
    expect(pluginRefFromUrl("https://www.spigotmc.org/resources/14404")).toEqual({ site: "spigot", projectId: "14404" });
    for (const url of [null, "", "luckperms", "https://luckperms.net", "https://modrinth.com.evil.test/plugin/x", "https://modrinth.com/user/x", "https://modrinth.com/plugin/..%2f", "javascript:alert(1)", "https://hangar.papermc.io/x", "https://dl.pgm.fyi/", "https://dl.pgm.fyi/download", "https://dl.pgm.fyi/download/..%2fx", "https://pgm.fyi/download/pgm"]) {
      expect(pluginRefFromUrl(url), String(url)).toBeNull();
    }
  });

  it("never reuses the old jar's name, and keeps names safe", () => {
    expect(newJarName("LuckPerms-5.5.95.jar", "LuckPerms-5.5.91.jar", "5.5.95")).toBe("LuckPerms-5.5.95.jar");
    expect(newJarName("Vault.jar", "Vault.jar", "1.7.4")).toBe("Vault-1.7.4.jar");
    expect(newJarName("../../x/evil.jar", "A.jar", "1")).toBe("_.._x_evil.jar");
    expect(newJarName("Vault-1.7.4.jar", "vault-1.7.4.jar", "1.7.4")).toBe("vault-1.7.4-new.jar");
    for (const odd of ["-rf.jar", ".hidden.jar", "x.exe", "a b?.jar"]) expect(newJarName(odd, "Old-1.jar", "2")).toMatch(/^[\w][\w.\-+()[\] ]*\.jar$/);
  });

  it("knows which software loads which plugins", () => {
    expect(["Paper", "Purpur", "Velocity", "Forge", null].map(pluginPlatform)).toEqual(["paper", "paper", "velocity", null, null]);
  });
});
