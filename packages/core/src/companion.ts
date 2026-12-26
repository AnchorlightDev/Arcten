/**
 * The Arcten plugin and spark on servers at a hosting provider.
 *
 * The Arcten plugin (deploy/minecraft-plugin) runs on Paper, Purpur and Velocity. It shows restart
 * countdowns to players and writes a small status file. It opens no port and calls nothing: Arcten talks
 * to it through the console and reads the file, both by way of the provider.
 *
 * spark is the profiler Arcten uses to look into lag. Paper and Purpur have it built in since Minecraft
 * 1.21. Everywhere else it is installed from the author's own download site.
 */
import { COMPANION_JAR_BASE64, COMPANION_VERSION } from "./companion-jar.js";
import { comparePluginVersions, downloadJar, pluginPlatform, PluginSiteError, readPluginJar, type PluginPlatform } from "./plugin-sites.js";

export { COMPANION_VERSION };
export const COMPANION_NAME = "Arcten";
export const COMPANION_FILE = `Arcten-${COMPANION_VERSION}.jar`;
export const COMPANION_STATUS_FILE = "/plugins/Arcten/status.json";
export const companionJar = () => Buffer.from(COMPANION_JAR_BASE64, "base64");
export const isCompanionJar = (fileName: string) => /^Arcten-\d[\w.\-]*\.jar$/i.test(fileName);
export const isSparkJar = (fileName: string) => /^spark([-_ ].*)?\.jar$/i.test(fileName);

const olderThan = (version: string | null | undefined, wanted: string) => (comparePluginVersions(version ?? null, wanted) ?? 0) < 0;

/** Why the Arcten plugin can't run on a server, or null when it can. */
export function companionUnsupported(software: string | null | undefined, version: string | null | undefined): string | null {
  const name = software ?? "";
  if (/velocity/i.test(name)) return null;
  if (!/paper|purpur/i.test(name)) return "The Arcten plugin runs on Paper, Purpur and Velocity.";
  return olderThan(version, "1.18") ? "The Arcten plugin needs Minecraft 1.18 or newer." : null;
}

/** Whether a server has spark built in. */
export const sparkIncluded = (software: string | null | undefined, version: string | null | undefined) =>
  /paper|purpur/i.test(software ?? "") && !olderThan(version, "1.21") && comparePluginVersions(version ?? null, "1.21") !== null;

/** The newest spark for a server, from the author's site, checked against the checksum given there. */
export async function fetchSpark(platform: PluginPlatform): Promise<{ fileName: string; version: string; jar: Buffer }> {
  const from = "spark.lucko.me";
  const list = process.env.ARCTEN_SPARK_API ?? "https://sparkapi.lucko.me";
  let offer: { fileName?: unknown; url?: unknown; sha1?: unknown } | undefined;
  try {
    const res = await fetch(`${list}/download`, { signal: AbortSignal.timeout(20_000), redirect: "error" });
    if (!res.ok) throw new PluginSiteError(`${from} returned HTTP ${res.status}.`);
    offer = ((await res.json()) as Record<string, typeof offer>)[platform === "velocity" ? "velocity" : "bukkit"];
  } catch (err) {
    throw err instanceof PluginSiteError ? err : new PluginSiteError(`${from} couldn't be reached.`);
  }
  const { fileName, url, sha1 } = offer ?? {};
  if (typeof fileName !== "string" || !/^spark-[\w.\-]{1,80}\.jar$/.test(fileName) || typeof url !== "string" || typeof sha1 !== "string" || !/^[0-9a-f]{40}$/i.test(sha1)
    || !(url.startsWith("https://ci.lucko.me/") || (process.env.ARCTEN_SPARK_API && url.startsWith(process.env.ARCTEN_SPARK_API)))) {
    throw new PluginSiteError(`${from} didn't say where to download spark.`);
  }
  const jar = await downloadJar(from, url, { algorithm: "sha1", value: sha1 });
  const info = readPluginJar(jar, platform);
  if (info?.name.toLowerCase() !== "spark") throw new PluginSiteError(`The file from ${from} isn't spark, so it wasn't installed.`);
  return { fileName, version: info.version ?? "?", jar };
}

/** What the plugin says about its server. */
export interface CompanionStatus {
  at: Date; plugin: string; players: number;
  /** "included": part of the server. "plugin": its own jar is loaded. */
  spark: "included" | "plugin" | "missing";
  /** Ticks per second over the last 1, 5 and 15 minutes. Null on a proxy. */
  tps: [number, number, number] | null;
  mspt: number | null;
}

/** Read status.json. It comes from the server, so nothing in it is taken on trust. Null when it isn't one. */
export function parseCompanionStatus(text: string): CompanionStatus | null {
  let j: Record<string, unknown>;
  try { j = JSON.parse(text) as typeof j; } catch { return null; }
  if (!j || typeof j !== "object") return null;
  const number = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : null);
  const at = number(j.at, 8e15), players = number(j.players, 1e6);
  if (j.v !== 1 || at === null || typeof j.plugin !== "string" || !/^[\w.\-]{1,40}$/.test(j.plugin)) return null;
  const tps = Array.isArray(j.tps) ? j.tps.slice(0, 3).map((v) => number(v, 1000)) : [];
  return {
    at: new Date(at), plugin: j.plugin, players: Math.round(players ?? 0),
    spark: j.spark === "included" || j.spark === "plugin" ? j.spark : "missing",
    tps: tps.length === 3 && tps.every((v) => v !== null) ? (tps as [number, number, number]) : null,
    mspt: number(j.mspt, 1e6),
  };
}

/** One jar to put on a server, in the shape of external_plugin_updates.items. */
export interface CompanionItem {
  file: string; name: string; from: string | null; to: string; versionId: string; site: "arcten" | "spark"; projectId: string;
  status: "waiting"; newFile: null; error: null;
}

/** What a server still needs, going by the plugins Arcten last saw on it. */
export function companionItems(server: { software: string | null; version: string | null }, plugins: readonly { file_name: string; plugin_name: string | null; version: string | null }[]): CompanionItem[] {
  const item = (site: CompanionItem["site"], name: string, file: string, from: string | null, to: string): CompanionItem =>
    ({ file, name, from, to, versionId: to, site, projectId: site, status: "waiting", newFile: null, error: null });
  const items: CompanionItem[] = [];
  if (!plugins.some((p) => p.file_name === COMPANION_FILE)) {
    const old = plugins.find((p) => isCompanionJar(p.file_name));
    items.push(item("arcten", COMPANION_NAME, old?.file_name ?? COMPANION_FILE, old?.version ?? null, COMPANION_VERSION));
  }
  if (pluginPlatform(server.software) && !sparkIncluded(server.software, server.version) && !plugins.some((p) => p.plugin_name?.toLowerCase() === "spark" || isSparkJar(p.file_name))) {
    items.push(item("spark", "spark", "spark.jar", null, "newest version"));
  }
  return items;
}
