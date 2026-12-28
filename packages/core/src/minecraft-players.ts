/**
 * Looking after players on a Minecraft server through its console, and reading the lists it keeps about them.
 * The same for Arcten's own servers and those at a hosting provider.
 */
export const PLAYER_ACTIONS = ["kick", "ban", "pardon", "op", "deop", "allowlist_add", "allowlist_remove", "allowlist_on", "allowlist_off"] as const;
export type PlayerAction = (typeof PLAYER_ACTIONS)[number];

/** Actions about the server's allowlist as a whole, which name no player. */
export const isListAction = (a: PlayerAction) => a === "allowlist_on" || a === "allowlist_off";
/** Which permission an action goes by: "players" or "allowlist" (which bans belong to as well). */
export const playerNeed = (a: PlayerAction): "players" | "allowlist" => (a === "kick" || a === "op" || a === "deop" ? "players" : "allowlist");

/** A Java username, or one of a Bedrock player who joins through Floodgate, which starts with a dot. */
export const PLAYER_NAME = /^\.?[A-Za-z0-9_]{1,16}$/;

/** What can be done from a proxy: these count on every server behind it. */
export const NETWORK_ACTIONS = ["kick", "ban", "pardon"] as const satisfies readonly PlayerAction[];
export const isNetworkAction = (a: PlayerAction): a is (typeof NETWORK_ACTIONS)[number] => (NETWORK_ACTIONS as readonly string[]).includes(a);

/**
 * The console command for an action. `player` must match PLAYER_NAME and `reason` must have no control characters.
 * With `liteBans` the server's bans are kept by that plugin, which has its own word for unbanning.
 */
export function playerCommand(action: PlayerAction, player: string, reason = "", liteBans = false): string {
  // LiteBans reads words such as "-s" and "server:lobby" as settings, wherever they are in the reason.
  const why = liteBans ? reason.trim().split(/\s+/).map((w) => w.replace(/^-+/, "").replace(/^(server|template):/i, "$1 ")).join(" ").trim() : reason.trim();
  switch (action) {
    case "pardon": return `${liteBans ? "unban" : "pardon"} ${player}`;
    case "allowlist_add": return `whitelist add ${player}`;
    case "allowlist_remove": return `whitelist remove ${player}`;
    case "allowlist_on": return "whitelist on";
    case "allowlist_off": return "whitelist off";
    case "kick": case "ban": return why ? `${action} ${player} ${why}` : `${action} ${player}`;
    default: return `${action} ${player}`;
  }
}

export interface OnlinePlayer { name: string; /** Which server of the network they are on, when a proxy says so. */ server: string | null }

const isProxy = (software: string | null | undefined) => /velocity/i.test(software ?? "");
/**
 * The command that has a server's console name everyone who is on. Plugins often have a `list` of their own, so
 * the server's is asked for by its full name where there is one.
 */
export const onlineCommand = (software: string | null | undefined) =>
  isProxy(software) ? "glist all" : /paper|purpur|spigot|bukkit|folia/i.test(software ?? "") ? "minecraft:list uuids" : "list uuids";

/** What may come before a line the server itself wrote: the time and thread, and "System chat". Never a player's name, so chat can't pass for an answer. */
const BEFORE = String.raw`^(?:\[[\d:.]+(?: [A-Z]+)?\]:? ?)?(?:\[[^\]/]*/[A-Z]+\]:? ?)?(?:\[[^\]]*\]: )?(?:System chat: )?`;
const LIST = new RegExp(String.raw`${BEFORE}There are (\d+) (?:of a max(?: of)? \d+ )?players online: ?(.*)$`);
const PROXY_SERVER = new RegExp(String.raw`${BEFORE}\[([^\[\]]{1,64})\] \((\d+)\): (.*)$`);
const PROXY_TOTAL = new RegExp(String.raw`${BEFORE}(\d+) players? (?:is|are) currently connected to the proxy\.?$`);

/** Who is on, from what the console printed after `onlineCommand`. Null while the answer isn't there, or when it isn't whole. */
export function onlineFrom(software: string | null | undefined, output: readonly string[]): OnlinePlayer[] | null {
  const lines = output.map((l) => l.replace(/\u001b\[[\d;]*m|\u00a7./g, "").trim());
  const names = (list: string, server: string | null) => list.split(",").map((n) => n.replace(/\s*\([0-9a-f-]{32,36}\)\s*$/i, "").trim()).filter(Boolean).map((name) => ({ name, server }));
  if (isProxy(software)) {
    // The total ends each answer. Someone else may have asked as well: the last whole answer counts.
    const totals = lines.flatMap((l, i) => (PROXY_TOTAL.test(l) ? [i] : []));
    const end = totals.at(-1);
    if (end === undefined) return null;
    const start = (totals.at(-2) ?? -1) + 1;
    const found = new Map<string, OnlinePlayer>();
    for (const line of lines.slice(start, end)) {
      const m = PROXY_SERVER.exec(line);
      const on = m ? names(m[3]!, m[1]!) : [];
      if (m && on.length !== Number(m[2])) return null;
      for (const p of on) found.set(p.name.toLowerCase(), p);
    }
    // Someone still choosing a server is only in the total.
    return Number(PROXY_TOTAL.exec(lines[end]!)![1]) > 0 && !found.size ? null : [...found.values()].filter((p) => PLAYER_NAME.test(p.name));
  }
  const m = lines.map((l) => LIST.exec(l)).filter((x) => x !== null).at(-1);
  if (!m) return null;
  const on = names(m[2]!, null);
  return on.length === Number(m[1]) ? on.filter((p) => PLAYER_NAME.test(p.name)) : null;
}

export interface KnownPlayer { name: string; uuid: string | null; operator: boolean; allowlisted: boolean; banned: boolean; banReason: string | null }

/** The files a server keeps about its players. usercache.json holds who joined lately. */
export const PLAYER_FILES = { seen: "/usercache.json", allowlist: "/whitelist.json", operators: "/ops.json", banned: "/banned-players.json" } as const;

/** Put the server's lists together, by name. A file that is missing or isn't what it should be counts as empty. */
export function knownPlayers(files: Partial<Record<keyof typeof PLAYER_FILES, string | null>>): KnownPlayer[] {
  const players = new Map<string, KnownPlayer>();
  for (const list of Object.keys(PLAYER_FILES) as (keyof typeof PLAYER_FILES)[]) {
    let rows: unknown;
    try { rows = JSON.parse(files[list] ?? "[]"); } catch { continue; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const { name, uuid, reason } = (row ?? {}) as Record<string, unknown>;
      if (typeof name !== "string" || !PLAYER_NAME.test(name)) continue;
      const key = name.toLowerCase();
      const p = players.get(key) ?? { name, uuid: null, operator: false, allowlisted: false, banned: false, banReason: null };
      players.set(key, p);
      if (typeof uuid === "string" && /^[0-9a-f-]{32,36}$/i.test(uuid)) p.uuid = uuid;
      if (list === "allowlist") p.allowlisted = true;
      if (list === "operators") p.operator = true;
      if (list === "banned") { p.banned = true; p.banReason = typeof reason === "string" && reason ? reason.slice(0, 200) : null; }
    }
  }
  return [...players.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

/** Whether only allowlisted players may join, from server.properties. Null when it doesn't say. */
export function allowlistOn(properties: string | null): boolean | null {
  const m = /^\s*white-list\s*[=:]\s*(true|false)\s*$/im.exec(properties ?? "");
  return m ? m[1]!.toLowerCase() === "true" : null;
}
