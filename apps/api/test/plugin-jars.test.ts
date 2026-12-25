import { describe, expect, it } from "vitest";
import { jarNameProblem, jarsToReplace, pluginFolder, pluginKey } from "@arcten/core/plugin-jars";

describe("matching a new plugin jar to the one it replaces", () => {
  it("cuts the version off a jar's name", () => {
    const keys: [string, string | null][] = [
      ["LuckPerms-Bukkit-5.4.102.jar", "luckperms-bukkit"], ["luckperms-bukkit-5.4.120.JAR", "luckperms-bukkit"], ["LuckPerms-Velocity-5.4.102.jar", "luckperms-velocity"],
      ["ViaVersion-5.0.3.jar", "viaversion"], ["ViaBackwards-5.0.3.jar", "viabackwards"], ["EssentialsX-2.20.1.jar", "essentialsx"], ["EssentialsXChat-2.20.1.jar", "essentialsxchat"],
      ["spark-1.10.119-bukkit.jar", "spark"], ["worldedit-bukkit-7.3.6.jar", "worldedit-bukkit"], ["Geyser-Spigot.jar", "geyser-spigot"], ["Vault.jar", "vault"], ["Vault (1).jar", "vault"],
      ["squaremap-paper-mc1.21.4-1.3.4.jar", "squaremap-paper"], ["dynmap-3.7-beta-6-spigot.jar", "dynmap"], ["Citizens_v2.0.37.jar", "citizens"], ["My Plugin 1.0.jar", "my plugin"],
      ["CoreProtect+22.4.jar", "coreprotect"], ["LWC2.jar", "lwc2"],
      // Not jars, or nothing but a version.
      ["config.yml", null], ["LuckPerms-5.4.jar.disabled", null], ["-1.0.jar", null], [".jar", null],
    ];
    for (const [name, key] of keys) expect(pluginKey(name), name).toBe(key);
  });

  it("finds the other versions of a plugin in a folder", () => {
    const folder = ["LuckPerms-Bukkit-5.4.102.jar", "ViaVersion-5.0.3.jar", "ViaBackwards-5.0.3.jar", "Vault.jar", "bStats", "EssentialsX-2.20.1.jar", "EssentialsX-2.19.0.jar"];
    expect(jarsToReplace("LuckPerms-Bukkit-5.4.120.jar", folder)).toEqual(["LuckPerms-Bukkit-5.4.102.jar"]);
    expect(jarsToReplace("ViaVersion-5.1.0.jar", folder)).toEqual(["ViaVersion-5.0.3.jar"]);
    expect(jarsToReplace("Vault.jar", folder)).toEqual(["Vault.jar"]);
    expect(jarsToReplace("Chunky-Bukkit-1.4.28.jar", folder)).toEqual([]);
    // Two old versions: the same name comes first, and someone has to choose.
    expect(jarsToReplace("EssentialsX-2.20.1.jar", folder)).toEqual(["EssentialsX-2.20.1.jar", "EssentialsX-2.19.0.jar"]);
    expect(jarsToReplace("notes.txt", folder)).toEqual([]);
  });

  it("knows where a server loads add-ons from, and which names can't be uploaded", () => {
    expect(["Paper", "Purpur", "Velocity", "Spigot", null, undefined].map(pluginFolder)).toEqual(Array(6).fill("/plugins"));
    expect(["Forge", "NeoForge", "Fabric", "Quilt"].map(pluginFolder)).toEqual(Array(4).fill("/mods"));
    expect(jarNameProblem("LuckPerms-Bukkit-5.4.120.jar")).toBeNull();
    for (const bad of ["plugin.zip", "-rf.jar", ".jar", "a/b.jar", "a\\b.jar", "tab\there.jar", `${"x".repeat(200)}.jar`]) expect(jarNameProblem(bad), bad).not.toBeNull();
  });
});
