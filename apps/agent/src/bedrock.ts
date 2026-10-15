/**
 * Bedrock Dedicated Server helpers (spec §12): the server.properties serialiser
 * and the zip extractor. Kept separate from the Java path and free of Docker so
 * the config generation can be unit-tested.
 */
import AdmZip from "adm-zip";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const BEDROCK_PORT = 19132;
export const BEDROCK_PORTV6 = 19133;

// Lodestar-managed keys (the listener is fixed inside the container; host
// mapping is done by Docker). Everything else comes from the user.
const DEFAULTS: Record<string, string> = {
  "server-name": "Lodestar Bedrock Server",
  gamemode: "survival",
  difficulty: "easy",
  "allow-cheats": "false",
  "max-players": "10",
  "online-mode": "true",
  "allow-list": "false",
  "view-distance": "32",
  "tick-distance": "4",
  "player-idle-timeout": "30",
  "level-name": "Bedrock level",
  "default-player-permission-level": "member",
  "texturepack-required": "false",
};

/** Builds a Bedrock server.properties, user values over defaults, with the ports forced. */
export function bedrockServerProperties(userProps: Record<string, string>, opts: { port?: number; portV6?: number } = {}): string {
  const merged: Record<string, string> = { ...DEFAULTS };
  for (const [k, v] of Object.entries(userProps)) {
    if (k === "server-port" || k === "server-portv6") continue; // Lodestar-owned
    merged[k] = v;
  }
  merged["server-port"] = String(opts.port ?? BEDROCK_PORT);
  merged["server-portv6"] = String(opts.portV6 ?? BEDROCK_PORTV6);
  return (
    Object.entries(merged)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n"
  );
}

/**
 * Extracts a Bedrock server zip into `dest`, preserving the user's worlds and
 * configs on re-provision (only the binary and library files are overwritten).
 * Marks the server binary executable.
 */
export function extractBedrock(zipPath: string, dest: string): void {
  const root = path.resolve(dest);
  mkdirSync(root, { recursive: true });
  const zip = new AdmZip(zipPath);
  for (const entry of zip.getEntries()) {
    const name = entry.entryName.replace(/\\/g, "/");
    const out = path.resolve(root, name);
    // Zip-slip: anything that resolves outside the destination is refused.
    if (out !== root && !out.startsWith(root + path.sep)) continue;
    // Never clobber the player's worlds or edited configs on an update.
    const preserve = /^(worlds\/|server\.properties$|allowlist\.json$|permissions\.json$)/.test(name);
    if (preserve && existsSync(out)) continue;
    if (entry.isDirectory) {
      mkdirSync(out, { recursive: true });
    } else {
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, entry.getData());
    }
  }
  const bin = path.join(root, "bedrock_server");
  if (existsSync(bin)) chmodSync(bin, 0o750);
}
