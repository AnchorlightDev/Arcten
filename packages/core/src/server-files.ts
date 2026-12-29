/**
 * Malware checks for everything on a Minecraft server that can be run, not only its plugins: mods, plugins in
 * subfolders or turned off, libraries, the server's own jar, zips, scripts and programs.
 *
 * It uses the rules for plugins (see plugin-malware.ts) and adds some for scripts and programs. A script or program is
 * only ever "suspicious", unless it is a file known to be malware: scripts that remove malware name it too.
 */
import { SCAN_VERSION, scanPlugin, scanText, type ScanResult } from "./plugin-malware.js";

/** Raise the first number when the rules in this file change. Every file is then read again at its next check. */
export const FILE_SCAN_VERSION = 1 * 1000 + SCAN_VERSION;

const OFF = "(\\.(disabled|off|old|bak))?";
const ARCHIVE = new RegExp(`\\.(jar|zip|mcpack|mcaddon|mrpack)${OFF}$`, "i");
const SCRIPT = new RegExp(`\\.(sh|bash|bat|cmd|ps1|vbs|py|pl)${OFF}$`, "i");
const PROGRAM = new RegExp(`\\.(exe|dll|so(\\.\\d+)*|dylib|bin|elf|run|appimage)${OFF}$`, "i");
/** Programs on Linux often have no extension. */
const NO_EXTENSION = /^\.?[^.]+$/;

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether a file is one that could run something, going by its name. The rest, such as settings and pictures, isn't looked at. */
export const isCheckedFile = (path: string) => [ARCHIVE, SCRIPT, PROGRAM, NO_EXTENSION].some((r) => r.test(nameOf(path)));

/** Parts of a world that only hold what players built and did. */
const WORLD_DATA = /^(region|entities|poi|playerdata|players|stats|advancements|db)$/i;
/** Logs, version control, and the pictures of web maps, of which there can be a million. */
const NEVER = /^\/(logs|crash-reports)$|\/\.git$|\/(bluemap\/web\/maps|(dynmap|squaremap|pl3xmap)\/web\/tiles)$/i;

/** Whether to look inside a folder. `inWorld`: the folder it is in holds a world, so it has a level.dat, or is one of its dimensions. */
export const isCheckedFolder = (path: string, inWorld: boolean) => !NEVER.test(path) && !(inWorld && WORLD_DATA.test(nameOf(path)));

/** Where known malware puts itself. */
const PLACES: [RegExp, string][] = [
  [/\/plugins\/PluginMetrics\/bungee\.jar$/i, "Body"],
  [/\/\.config\/\.data\/lib\.jar$|\/libWebGL64\.jar$/i, "fractureiser"],
];

/** Look through one file. Never throws. */
export async function scanFile(path: string, file: Buffer): Promise<ScanResult> {
  const place = PLACES.find(([where]) => where.test(path));
  const scan = ARCHIVE.test(nameOf(path)) || (file.length >= 4 && file.readUInt32BE(0) === 0x504b0304)
    ? await scanPlugin(file, { inside: (name) => (SCRIPT.test(name) ? "script" : PROGRAM.test(name) ? "program" : null) })
    : scanText(file, SCRIPT.test(nameOf(path)) || file.subarray(0, 2).toString("latin1") === "#!" ? "script" : "program");
  return place ? { result: "malware", signs: [`Known malware "${place[1]}": it is where that puts its files.`, ...scan.signs] } : scan;
}
