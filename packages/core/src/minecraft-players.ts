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

/** The console command for an action. `player` must match PLAYER_NAME and `reason` must have no control characters. */
export function playerCommand(action: PlayerAction, player: string, reason = ""): string {
  const why = reason.trim();
  switch (action) {
    case "allowlist_add": return `whitelist add ${player}`;
    case "allowlist_remove": return `whitelist remove ${player}`;
    case "allowlist_on": return "whitelist on";
    case "allowlist_off": return "whitelist off";
    case "kick": case "ban": return why ? `${action} ${player} ${why}` : `${action} ${player}`;
    default: return `${action} ${player}`;
  }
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
