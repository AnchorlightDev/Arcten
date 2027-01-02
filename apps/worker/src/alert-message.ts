/**
 * Puts an alert into words for people: a Discord embed or a plain email. Signed webhooks get the data itself.
 * Everything here comes from alert_deliveries.payload, made in notifications.ts.
 */
type Data = Record<string, unknown>;
interface Lag {
  kind?: string; worstMs?: number; online?: number; headline?: string; detail?: string;
  causes?: { name: string; share: number; method: string | null; waiting: string | null }[];
}
interface Found { file: string; result: string; signs: string[] }
interface Fact { name: string; value: string; short: boolean; code?: boolean }
export interface AlertMessage { title: string; body: string; facts: Fact[]; url: string | null; color: number; at: Date }

const COLORS = { resolved: 0x2ecc71, critical: 0xe74c3c, warning: 0xf39c12, info: 0x3498db };
/** Kinds whose name in the database doesn't read well by itself. */
const TITLES: Record<string, string> = {
  node_cpu_high: "High CPU use on a node", node_memory_high: "High memory use on a node", node_disk_low: "Low disk space on a node",
  node_tcp_syn_received_high: "Many half-open connections on a node", node_network_traffic_spike: "Traffic spike on a node", wireguard_peer_stale: "WireGuard peer not answering",
  minecraft_down: "Minecraft server down", minecraft_tick_performance: "Minecraft server running slowly", server_lag: "Server lag",
  plugin_update_broken: "Plugins not working after an update", plugin_malware: "Malware check: plugins", file_malware: "Malware check: files",
  rule_cpu_threshold: "High CPU use", rule_memory_threshold: "High memory use", rule_error_log_rate: "Many errors in the logs", rule_minecraft_tps_low: "Low TPS",
  uptime_down: "Uptime monitor down", provider_signed_out: "Signed out of a hosting provider", provider_unreachable: "Hosting provider can't be reached", database_retired_primary_unstopped: "Old database primary still running",
};
const WAITING: Record<string, string> = { database: "waiting for its database", web: "waiting for the internet", disk: "reading or writing files", chunks: "waiting for chunks" };

/** Where Paper puts the plugins it has converted. */
const REMAPPED = "/plugins/.paper-remapped/";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const date = (v: unknown) => { const d = new Date(str(v)); return str(v) && !Number.isNaN(d.getTime()) ? d : null; };
const label = (kind: string) => { const s = kind.replace(/^rule_/, "").replaceAll("_", " "); return TITLES[kind] ?? s.charAt(0).toUpperCase() + s.slice(1); };
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

/** "3 minutes", "2 hours 5 minutes". */
export function lasted(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  const units: [number, string][] = [[Math.floor(minutes / 1440), "day"], [Math.floor(minutes / 60) % 24, "hour"], [minutes % 60, "minute"]];
  return units.filter(([n]) => n > 0).slice(0, 2).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`).join(" ");
}

/** The page in the panel that an alert is about. Null when the panel has no address others could open. */
export function alertUrl(publicUrl: string, data: Data): string | null {
  let base: URL;
  try { base = new URL(publicUrl); } catch { return null; }
  // Discord turns down a whole message over an address it doesn't like, so "localhost" is left out.
  if (!/^https?:$/.test(base.protocol) || !base.hostname.includes(".")) return null;
  const id = encodeURIComponent(str(data.targetId)), kind = str(data.kind);
  const page = kind === "plugin_malware" || kind.startsWith("plugin_update") ? "/plugins" : kind === "file_malware" ? "/files" : kind === "server_lag" ? "/upkeep" : "";
  const path = !id ? "/monitoring" : ({
    node: `/nodes/${id}`, service: `/services/${id}`, database: `/databases/${id}`,
    minecraft_server: `/minecraft/${id}${page}`, external_server: `/minecraft/external/${id}${page}`, provider_connection: "/providers", uptime_monitor: "/status",
  } as Record<string, string>)[str(data.targetType)] ?? "/monitoring";
  return `${base.origin}${base.pathname.replace(/\/$/, "")}${path}`;
}

export function alertMessage(event: string, payload: unknown): AlertMessage {
  const data: Data = payload && typeof payload === "object" ? payload as Data : {};
  const url = str(data.url) || null, target = str(data.targetLabel), message = str(data.message);
  if (event === "alert.test") return { title: "Test message", body: "This channel works. Arcten will send its alerts here.", facts: [], url, color: COLORS.info, at: new Date() };

  const resolved = event === "alert.resolved", severity = str(data.severity);
  const began = date(data.firstSeenAt), ended = date(data.resolvedAt);
  const lag = data.lag && typeof data.lag === "object" ? data.lag as Lag : null;
  const facts: Fact[] = [];
  let title = label(str(data.kind) || "alert"), body = message;
  if (lag) {
    title = lag.kind === "freeze" ? `${target} froze for ${((lag.worstMs ?? 0) / 1000).toFixed(1)} seconds` : `${target} is running slowly`;
    if (!resolved) {
      body = [lag.headline && `${lag.headline}.`, lag.detail].filter(Boolean).join("\n");
      const causes = (lag.causes ?? []).slice(0, 3);
      if (causes.length) {
        facts.push({ name: "What used the time", short: false, value: causes.map((c) => `${Math.round(c.share * 100)}% ${c.name}${c.waiting && WAITING[c.waiting] ? `, ${WAITING[c.waiting]}` : ""}`).join("\n") });
        if (causes[0]!.method) facts.push({ name: "Method", value: causes[0]!.method, short: false, code: true });
      }
    }
  }
  const found = Array.isArray(data.found) ? data.found as Found[] : [];
  if (!resolved && found.length) {
    const count = typeof data.foundCount === "number" ? data.foundCount : found.length;
    const known = found.some((f) => f.result === "malware");
    title = `${known ? "Malware found" : "Possible malware"} on ${target}`;
    body = known
      ? "Stop the server and delete the file. Then replace your plugins and mods with fresh downloads, and change passwords and keys stored on the server."
      : "This is a sign, not proof: some harmless files do the same things. If you know where the file came from and trust it, mark it as safe in Arcten.";
    if (found.some((f) => f.file.startsWith(REMAPPED))) body += "\n\nPaper keeps its own converted copies of your plugins in .paper-remapped, so check the plugin of the same name too.";
    for (const f of found) facts.push({ name: cut(f.file, 250), short: false, value: (f.signs ?? []).join("\n") || "No details were kept." });
    if (count > found.length) facts.push({ name: "More", short: false, value: `${count - found.length} more in Arcten.` });
  }
  if (resolved) {
    if (lag) { title = `${target} is running normally again`; body = `No new lag for half an hour. Last time: ${message}`; }
    else { title = `Resolved: ${title}`; body = message && `The problem was: ${message}`; }
  }
  if (target) facts.push({ name: str(data.targetType) === "node" ? "Node" : /server/.test(str(data.targetType)) ? "Server" : "Where", value: target, short: true });
  if (!resolved && severity) facts.push({ name: "Severity", value: label(severity), short: true });
  if (!resolved && lag && typeof lag.online === "number") facts.push({ name: "Players online", value: String(lag.online), short: true });
  // Lag stays open for half an hour after the last of it, so its length would mislead.
  if (resolved && !lag && began && ended) facts.push({ name: "Lasted", value: lasted(ended.getTime() - began.getTime()), short: true });
  return { title, body: body || "Open Arcten for details.", facts, url, color: resolved ? COLORS.resolved : COLORS[severity as "critical" | "warning" | "info"] ?? COLORS.warning, at: (resolved ? ended : began) ?? new Date() };
}

/** Names come from servers and plugins. In Discord they could otherwise turn into formatting or links. */
const plain = (s: string) => s.replace(/[\\*_~`|>#[\]()<]/g, "\\$&");

export function discordBody(event: string, payload: unknown) {
  const m = alertMessage(event, payload);
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: cut(plain(m.title), 256),
      ...(m.url ? { url: m.url } : {}),
      description: cut(plain(m.body), 4000),
      color: m.color,
      fields: m.facts.map((f) => ({ name: cut(plain(f.name), 256), value: f.code ? `\`${cut(f.value.replaceAll("`", "'"), 1000)}\`` : cut(plain(f.value), 1000), inline: f.short })),
      footer: { text: "Arcten" },
      timestamp: m.at.toISOString(),
    }],
  };
}

export function alertEmail(event: string, payload: unknown): { subject: string; message: string } {
  const m = alertMessage(event, payload);
  const where = m.facts.find((f) => f.name === "Node" || f.name === "Server" || f.name === "Where")?.value;
  const facts = m.facts.map((f) => (f.value.includes("\n") ? `${f.name}:\n${f.value.replace(/^/gm, "  ")}` : `${f.name}: ${f.value}`));
  return {
    subject: cut(`Arcten: ${m.title}${where && !m.title.includes(where) ? ` (${where})` : ""}`, 200),
    message: `${[m.title, m.body, [...facts, `Time: ${m.at.toISOString().slice(0, 16).replace("T", " ")} UTC`].join("\n"), m.url && `Open in Arcten: ${m.url}`,
      (payload as Data | null)?.personal === true && "You get this because of your notification preferences. Change them on your Account page in Arcten."].filter(Boolean).join("\n\n")}\n`,
  };
}
