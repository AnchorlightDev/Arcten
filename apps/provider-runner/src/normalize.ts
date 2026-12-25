/**
 * Turns the CLI's server JSON into the few fields Arcten uses. Everything else, such as the names and
 * email addresses of people with access, is dropped here and never leaves the runner.
 */
import type { ExternalServerStatus } from "@arcten/core";
import type { RunnerServer } from "@arcten/core/provider-runner";

const JAVA = /paper|purpur|spigot|bukkit|vanilla|fabric|forge|quilt|folia|sponge|velocity|bungee|waterfall|java/i;
const BEDROCK = /bedrock|pocketmine|nukkit|geyser standalone/i;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
/** The provider's own words for each status. Anything new stays "unknown" rather than being guessed. */
const STATUS: Record<string, ExternalServerStatus> = {
  ONLINE: "online", OFFLINE: "offline", CRASHED: "crashed", INITIALIZING: "starting", STARTING: "starting", STOPPING: "stopping",
  RESTARTING: "restarting", RESTARTING_STOPPING: "restarting", RESTARTING_STARTING: "restarting",
};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Names come from the provider and its users, so control characters are removed. */
const text = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 120) || null : null;

export function normalizeServer(raw: unknown): RunnerServer {
  const s = obj(raw);
  const instance = obj(s.activeInstance);
  const software = text(instance.type);
  const game = text(s.game);
  const hint = `${software ?? ""} ${game ?? ""}`;
  // `port` is the game port. `dedicatedPort` is "none" on shared addresses.
  const port = [s.port, s.dedicatedPort].map(Number).find((p) => Number.isInteger(p) && p > 0 && p < 65536) ?? null;
  const status = s.suspended === true ? "maintenance" : s.isHibernating === true ? "offline" : STATUS[String(s.serverStatus).toUpperCase()] ?? "unknown";
  return {
    id: String(s.id ?? ""),
    name: text(s.name) ?? "Unnamed server",
    game,
    software,
    version: text(instance.version),
    edition: BEDROCK.test(hint) ? "bedrock" : JAVA.test(hint) ? "java" : "unknown",
    status,
    address: text(s.ip),
    port,
    region: text(obj(s.region).name),
    memoryMb: num(s.memory),
    cpuCores: num(s.cpu),
    playersOnline: status === "online" ? num(s.playerCount) : null,
    maxPlayers: num(s.maxSlots) ?? num(s.slots),
  };
}
