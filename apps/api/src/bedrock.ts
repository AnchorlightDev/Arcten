/**
 * Native Bedrock Dedicated Server resolution (spec §12).
 *
 * Mojang publishes the Bedrock server as a versioned .zip behind a dynamic link
 * with no stable JSON API (and the binary isn't freely redistributable), so
 * Lodestar resolves a download two ways:
 *
 *   • operator-supplied URL + SHA-256 (always available, like a custom jar), or
 *   • a curated catalogue of {version → url, sha256} an administrator fills in
 *     under platform settings.
 *
 * The node downloads the zip itself and refuses it unless the checksum matches.
 * Bedrock has no Java runtime; it runs in a small Linux image.
 */
import { ApiError } from "./http.js";

export const BEDROCK_VERSION = /^[0-9][0-9A-Za-z.\-_]{0,30}$/;

export interface BedrockSettings {
  /** Linux image that can run the Bedrock binary (it needs a recent glibc). */
  image: string;
  /** Catalogue of known downloads, keyed by version. */
  versions: Record<string, { url: string; sha256: string }>;
  portRangeStart: number;
  portRangeEnd: number;
}

export const DEFAULT_BEDROCK: BedrockSettings = {
  image: "ubuntu:24.04",
  versions: {},
  portRangeStart: 19132,
  portRangeEnd: 19232,
};

export interface ResolvedBedrock {
  version: string;
  url: string;
  checksum: string; // "sha256:<hex>"
}

/** Resolves a Bedrock download from an operator URL or the catalogue. */
export function resolveBedrock(
  opts: { version?: string; custom?: { url: string; sha256: string } },
  settings: BedrockSettings,
): ResolvedBedrock {
  if (opts.custom) {
    const version = opts.version && BEDROCK_VERSION.test(opts.version) ? opts.version : "custom";
    return { version, url: opts.custom.url, checksum: `sha256:${opts.custom.sha256.toLowerCase()}` };
  }
  if (!opts.version || !BEDROCK_VERSION.test(opts.version)) {
    throw new ApiError(400, "validation_failed", "Choose a Bedrock version, or provide a download URL and its SHA-256.");
  }
  const entry = settings.versions[opts.version];
  if (!entry) {
    throw new ApiError(
      400,
      "no_bedrock_download",
      `Bedrock ${opts.version} isn't in the catalogue. Add it under Settings → Integrations, or provide a download URL and SHA-256. Bedrock downloads aren't fetched automatically because Mojang publishes no stable API.`,
    );
  }
  return { version: opts.version, url: entry.url, checksum: `sha256:${entry.sha256.toLowerCase()}` };
}
