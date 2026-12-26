/**
 * Working out which jar on a server a new plugin jar replaces.
 *
 * Plugin jars carry their version in the file name ("LuckPerms-Bukkit-5.4.102.jar"), so a new version
 * usually has a different name from the one it replaces. If both stay in the folder the server loads
 * the plugin twice, or loads the old one. These helpers compare names with the version cut off.
 *
 * Plain string work with no Node APIs, so the panel uses it in the browser too.
 */

/** Where a server loads add-ons from: "/mods" for mod loaders, "/plugins" for everything else. */
export function pluginFolder(software: string | null | undefined): "/plugins" | "/mods" {
  return /forge|fabric|quilt/i.test(software ?? "") ? "/mods" : "/plugins";
}

/**
 * A plugin's name without its version, in lower case: "LuckPerms-Bukkit-5.4.102.jar" and
 * "luckperms-bukkit-5.4.120.jar" both give "luckperms-bukkit". Null for a name that isn't a jar, or
 * that has nothing before its version.
 */
export function pluginKey(fileName: string): string | null {
  if (!/\.jar$/i.test(fileName)) return null;
  const name = fileName.slice(0, -4).toLowerCase()
    // "Vault (1).jar": the browser's mark for a second download of the same file.
    .replace(/\s*\(\d+\)$/, "");
  // The version starts at the first number that follows a separator: "-5.4", "_v2", " 1.0", "-mc1.21".
  const version = name.search(/[-_ +](?:v|mc)?\d/);
  const key = (version === -1 ? name : name.slice(0, version)).trim();
  return key || null;
}

/**
 * The jars in a folder that look like other versions of `newName`, the same name first.
 * One answer is the jar to replace. Several means someone has to choose.
 */
export function jarsToReplace(newName: string, existing: readonly string[]): string[] {
  const key = pluginKey(newName);
  if (!key) return [];
  return existing
    .filter((name) => pluginKey(name) === key)
    .sort((a, b) => Number(b === newName) - Number(a === newName) || a.localeCompare(b, "en"));
}

/** Why a file can't be uploaded as a plugin, or null when it can. */
export function jarNameProblem(fileName: string): string | null {
  if (!/\.jar$/i.test(fileName)) return "Choose a .jar file.";
  if (fileName.length > 200) return "That file's name is too long.";
  // The same names the file routes refuse, said before anything is uploaded.
  if (/[\\/\u0000-\u001f\u007f]/.test(fileName) || fileName.startsWith("-") || fileName.startsWith(".")) return "That file's name has characters a server's files can't have. Rename it first.";
  return null;
}
