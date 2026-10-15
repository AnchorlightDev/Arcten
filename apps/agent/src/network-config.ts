/**
 * Config files for Velocity networks.
 *
 * Proxy:    velocity.toml is fully owned by Lodestar (regenerated on every apply/reload), plus forwarding.secret.
 * Backends: config/paper-global.yml is merged: only proxies.velocity.* is set; everything else is preserved.
 *           server.properties gets online-mode=false (Velocity authenticates players instead).
 */
import { parseDocument } from "yaml";

export const PROXY_PORT = 25565;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{0,120}:\d{2,5}$/;

export interface VelocityOptions {
  motd: string;
  maxPlayers: number;
  backends: { name: string; address: string }[];
  try: string[];
  forcedHosts?: Record<string, string[]>;
}

const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, " ")}"`;

export function velocityToml(o: VelocityOptions): string {
  for (const b of o.backends) {
    if (!NAME.test(b.name)) throw new Error(`Invalid backend name "${b.name}".`);
    if (!HOST.test(b.address)) throw new Error(`Invalid backend address for ${b.name}.`);
  }
  const names = new Set(o.backends.map((b) => b.name));
  const tryList = o.try.filter((t) => names.has(t));
  const lines = [
    "# Managed by Lodestar. Edits here are replaced the next time the network is applied or reloaded.",
    "# Change settings in the Lodestar panel (Minecraft Networks).",
    'config-version = "2.7"',
    `bind = "0.0.0.0:${PROXY_PORT}"`,
    `motd = ${q(o.motd)}`,
    `show-max-players = ${Math.max(1, Math.floor(o.maxPlayers))}`,
    "online-mode = true",
    "force-key-authentication = true",
    "prevent-client-proxy-connections = false",
    'player-info-forwarding-mode = "modern"',
    'forwarding-secret-file = "forwarding.secret"',
    "announce-forge = false",
    "kick-existing-players = false",
    'ping-passthrough = "DISABLED"',
    "enable-player-address-logging = true",
    "",
    "[servers]",
    ...o.backends.map((b) => `${b.name} = ${q(b.address)}`),
    `try = [${tryList.map(q).join(", ")}]`,
    "",
    "[forced-hosts]",
    ...Object.entries(o.forcedHosts ?? {}).filter(([h, s]) => /^[a-z0-9.-]+$/.test(h) && s.every((x) => names.has(x))).map(([h, s]) => `${q(h)} = [${s.map(q).join(", ")}]`),
    "",
    "[advanced]",
    "compression-threshold = 256",
    "compression-level = -1",
    "login-ratelimit = 3000",
    "connection-timeout = 5000",
    "read-timeout = 30000",
    "haproxy-protocol = false",
    "tcp-fast-open = false",
    "bungee-plugin-message-channel = true",
    "show-ping-requests = false",
    "failover-on-unexpected-server-disconnect = true",
    "announce-proxy-commands = true",
    "log-command-executions = false",
    "log-player-connections = true",
    "",
    "[query]",
    "enabled = false",
    "port = 25577",
    'map = "Velocity"',
    "show-plugins = false",
    "",
  ];
  return lines.join("\n");
}

/** Sets proxies.velocity.{enabled,online-mode,secret} and keeps every other setting and comment. */
export function mergePaperGlobal(existing: string | null, secret: string): string {
  const doc = parseDocument(existing && existing.trim() ? existing : "_version: 29\n");
  if (doc.errors.length) throw new Error(`config/paper-global.yml isn't valid YAML (${doc.errors[0]!.message.split("\n")[0]}). Fix or delete it, then apply again.`);
  doc.setIn(["proxies", "velocity", "enabled"], true);
  doc.setIn(["proxies", "velocity", "online-mode"], true);
  doc.setIn(["proxies", "velocity", "secret"], secret);
  // BungeeCord forwarding must be off when Velocity modern forwarding is on.
  if (doc.hasIn(["proxies", "bungee-cord", "online-mode"])) doc.setIn(["proxies", "bungee-cord", "online-mode"], false);
  return doc.toString();
}

/** For a server that left a network: turn Velocity forwarding off so players can join it directly again. */
export function disablePaperVelocity(existing: string): string | null {
  const doc = parseDocument(existing);
  if (doc.errors.length || doc.getIn(["proxies", "velocity", "enabled"]) !== true) return null;
  doc.setIn(["proxies", "velocity", "enabled"], false);
  return doc.toString();
}

/** Reads back what a backend's paper-global.yml says about Velocity (for diagnostics). */
export function readPaperVelocity(text: string | null): { enabled: boolean; secret: string | null } {
  if (!text) return { enabled: false, secret: null };
  try {
    const doc = parseDocument(text);
    return { enabled: doc.getIn(["proxies", "velocity", "enabled"]) === true, secret: (doc.getIn(["proxies", "velocity", "secret"]) as string | undefined) ?? null };
  } catch {
    return { enabled: false, secret: null };
  }
}

export function readVelocityServers(toml: string | null): { servers: Record<string, string>; mode: string | null } {
  const out: Record<string, string> = {};
  let section = "", mode: string | null = null;
  for (const raw of (toml ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) { section = sec[1]!; continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(line);
    if (!kv) continue;
    if (section === "" && kv[1] === "player-info-forwarding-mode") mode = kv[2]!;
    if (section === "servers" && kv[1] !== "try") out[kv[1]!] = kv[2]!;
  }
  return { servers: out, mode };
}
