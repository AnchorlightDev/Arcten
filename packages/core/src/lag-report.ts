/**
 * Works out what made a server lag, from what the Arcten plugin wrote down and spark's profile.
 *
 * Every moment the server's main thread was busy is given to the plugin whose code was running, or to
 * the part of the game that was. spark keeps one total per minute, and a freeze is over in seconds, so
 * for a freeze the ordinary minutes before it are taken off first: what remains is what was unusual.
 * Since 1.5 the plugin also looks at the main thread itself during a freeze. That is exact, so it goes first.
 */
import type { ProfileNode, SparkProfile } from "./spark-profile.js";

export const LAG_FOLDER = "/plugins/Arcten/lag";
export const MAX_LAG_SCENE_BYTES = 128 * 1024;
export const MAX_LAG_PROFILE_BYTES = 40 * 1024 * 1024;

export interface LagPlayer { name: string; world: string; x: number; y: number; z: number; /** Blocks per second. */ speed: number }
export interface LagSpot { world: string; x: number; z: number; entities: number; blockEntities: number; types: { type: string; count: number }[] }
/** What the plugin wrote down when it noticed the lag. */
export interface LagScene {
  id: string; kind: "freeze" | "slow" | "asked"; at: Date; end: Date;
  worstMs: number; averageMs: number; gcMs: number; online: number; entities: number; chunks: number;
  players: LagPlayer[]; busiest: LagSpot[]; profile: boolean; note: string | null;
  /** What the main thread was doing during the lag, as the plugin saw it. Older plugins don't look. */
  seen?: { profile: SparkProfile; ms: number; /** Time in which nothing in the whole server ran. */ stalledMs: number } | null;
}

export interface LagCause {
  kind: "plugin" | "game" | "memory" | "machine";
  /** The plugin's name, or the part of the game. */
  name: string;
  /** How much of the lag this was, from 0 to 1. */
  share: number;
  ms: number;
  /** The method that took the longest: the plugin's own, or the part of the game. */
  method: string | null;
  /** What it was held up by, when that shows. */
  waiting: "database" | "web" | "disk" | "chunks" | null;
}
export interface LagPlace { world: string; x: number; z: number; what: string; players: { name: string; distance: number }[] }
export interface LagDiagnosis {
  headline: string;
  detail: string;
  /** Biggest first. */
  causes: LagCause[];
  /** Where in the world to look, only for causes that have a place. */
  places: LagPlace[];
  /** False when the evidence doesn't point at one thing. */
  sure: boolean;
  /** The method to blame in short, such as "Sync.onJoin". Goes in alerts. */
  culprit?: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown, max: number, min = 0) => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : 0);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, max) : "");
const list = (v: unknown, max: number) => (Array.isArray(v) ? v.slice(0, max).filter(isObject) : []);
const EDGE = 30_000_000;

/** The ids of lag reports in the plugin's status file, newest first. */
export function lagReportIds(status: string): string[] {
  try {
    const j = JSON.parse(status) as { lag?: unknown } | null;
    return Array.isArray(j?.lag) ? j.lag.filter((v): v is string => typeof v === "string" && /^\d{13}$/.test(v)).slice(0, 5) : [];
  } catch { return []; }
}

/** The main thread as the plugin saw it, in the shape of a spark profile with one window. */
function parseSeen(v: unknown, at: number, end: number): LagScene["seen"] {
  if (!isObject(v) || !Array.isArray(v.frames) || !Array.isArray(v.tree)) return null;
  const classSources = new Map<string, string>(), methodSources = new Map<string, string>();
  const frames = v.frames.slice(0, 20_000).map((f) => {
    const [className, method, plugin] = Array.isArray(f) ? [text(f[0], 300), text(f[1], 200), text(f[2], 80)] : ["", "", ""];
    if (plugin) methodSources.set(`${className};${method};`, plugin);
    return { className, method };
  });
  const nodes: ProfileNode[] = [], roots: number[] = [];
  const todo: { calls: any[]; into: number[] }[] = [{ calls: v.tree, into: roots }];
  while (todo.length) {
    const { calls, into } = todo.pop()!;
    for (const c of calls) {
      const frame = Array.isArray(c) ? frames[c[0]] : undefined;
      if (!frame || nodes.length >= 50_000) continue;
      const node: ProfileNode = { ...frame, desc: "", line: 0, times: [num(c[1], 1e8)], children: [] };
      into.push(nodes.length);
      nodes.push(node);
      if (Array.isArray(c[2])) todo.push({ calls: c[2], into: node.children });
    }
  }
  const window = { id: 0, start: at, end, ticks: 1, tps: 0, msptMedian: 0, msptMax: 0, players: 0 };
  return { ms: num(v.ms, 1e8), stalledMs: num(v.stalledMs, 1e8), profile: { threads: [{ name: "Server thread", nodes, roots }], windows: [window], classSources, methodSources, lineSources: new Map() } };
}

/** Read a report's own file. It comes from the server, so nothing in it is taken on trust. Null when it isn't one. */
export function parseLagScene(id: string, raw: string): LagScene | null {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!isObject(j) || j.v !== 1 || j.id !== id || (j.kind !== "freeze" && j.kind !== "slow" && j.kind !== "asked")) return null;
  const at = num(j.at, 8e15), end = num(j.end, 8e15);
  if (!at || end < at) return null;
  return {
    id, kind: j.kind, at: new Date(at), end: new Date(end), worstMs: num(j.worstMs, 1e8), averageMs: num(j.averageMs, 1e8), gcMs: num(j.gcMs, 1e8),
    online: Math.round(num(j.online, 1e6)), entities: Math.round(num(j.entities, 1e8)), chunks: Math.round(num(j.chunks, 1e8)),
    players: list(j.players, 100).map((p) => ({ name: text(p.name, 40), world: text(p.world, 100), x: Math.round(num(p.x, EDGE, -EDGE)), y: Math.round(num(p.y, 1e5, -1e5)), z: Math.round(num(p.z, EDGE, -EDGE)), speed: num(p.speed, 1e4) })).filter((p) => p.name),
    busiest: list(j.busiest, 10).map((b) => ({
      world: text(b.world, 100), x: Math.round(num(b.x, EDGE, -EDGE)), z: Math.round(num(b.z, EDGE, -EDGE)), entities: Math.round(num(b.entities, 1e7)), blockEntities: Math.round(num(b.blockEntities, 1e7)),
      types: Object.entries(isObject(b.types) ? b.types : {}).slice(0, 4).map(([type, count]) => ({ type: text(type, 60).toLowerCase().replaceAll("_", " "), count: Math.round(num(count, 1e7)) })),
    })),
    profile: j.profile === true, note: text(j.note, 200) || null, seen: parseSeen(j.stacks, at, end),
  };
}

// --- Who the time belongs to ---

type Part = "entities" | "blocks" | "redstone" | "chunks" | "spawning" | "saving" | "commands" | "players" | "other";
const PARTS: Record<Part, { name: string; advice: string }> = {
  entities: { name: "Mobs and other entities", advice: "Look for farms or pens with too many animals, villagers, item frames or dropped items." },
  blocks: { name: "Hoppers and other working blocks", advice: "Look for large rooms of hoppers, furnaces or chests." },
  redstone: { name: "Redstone and block updates", advice: "Look for a redstone clock or a machine that never stops, or for flowing water and lava." },
  chunks: { name: "Loading and creating chunks", advice: "This happens when players fly or teleport to new land. Creating the world ahead of time, with a plugin like Chunky, prevents it." },
  spawning: { name: "Mob spawning", advice: "Lowering the spawn limits in bukkit.yml helps." },
  saving: { name: "Saving the world", advice: "The server's disk may be slow." },
  commands: { name: "Commands and data packs", advice: "Look at command blocks and data packs that run every tick." },
  players: { name: "Handling what players do", advice: "Look at what players were doing at the time." },
  other: { name: "The rest of the game", advice: "No single part of the game stands out." },
};
/** The deepest match on the way to a method wins. Names are the ones Paper has used since 1.20.5; older versions share most class names. */
const PART_OF: [Part, RegExp][] = [
  ["chunks", /\.(ChunkGenerator|NoiseBasedChunkGenerator|ChunkStatusTasks|ChunkFullTask|NewChunkHolder|ChunkHolderManager|SerializableChunkData|ChunkSerializer|ChunkProviderServer|ServerChunkCache)(\$\w+)?\.(syncLoad\w*|getChunkFallback|getChunk|managedBlock|awaitChunk\w*|run|scheduleChunkLoad\w*|processTicketUpdates\w*|processUnloads|applyBiomeDecoration|fill\w*|read|onChunk\w*)$/],
  ["spawning", /\.(NaturalSpawner|SpawnerCreature)(\$\w+)?\./],
  ["redstone", /\.(RedStoneWire\w*|RedstoneWire\w*|BlockRedstone\w*|Piston\w*Block|PistonBaseBlock|LevelTicks|TickListServer|NeighborUpdater|CollectingNeighborUpdater|WireHandler|LiquidBlock|FlowingFluid)(\$\w+)?\.|\.(ServerLevel|WorldServer)\.(runBlockEvents|tickBlock|tickFluid)$/],
  ["blocks", /\.(BoundTickingBlockEntity|LevelChunk\$\w*TickingBlockEntity\w*|HopperBlockEntity|TileEntityHopper)\.|\.(Level|World|ServerLevel)\.tickBlockEntities$/],
  ["entities", /\.(EntityTickList|ActivationRange|ServerEntity|ChunkMap\$TrackedEntity)(\$\w+)?\.|\.(Level|World|ServerLevel|WorldServer)\.(guardEntityTick|tickNonPassenger|tickPassenger|entityJoinedWorld)$/],
  ["saving", /\.(MinecraftServer|ServerLevel|PlayerList|ServerChunkCache|ChunkMap)\.(saveAllChunks|saveEverything|autoSave|saveIncrementally|saveAll|save)$/],
  ["commands", /\.(ServerFunctionManager|BaseCommandBlock|CommandFunction|ExecutionContext)(\$\w+)?\./],
  ["players", /\.(ServerGamePacketListenerImpl|PlayerConnection|PacketProcessor|PacketUtils|ServerConnectionListener)(\$\w+)?\./],
];
const WAITING: [NonNullable<LagCause["waiting"]>, RegExp][] = [
  ["chunks", /\.(ServerChunkCache|ChunkProviderServer)(\$\w+)?\.(syncLoad\w*|getChunkFallback|getChunk|managedBlock)$/],
  ["database", /^(java\.sql|com\.mysql|org\.mariadb|org\.sqlite|org\.h2|org\.postgresql|com\.mongodb|redis\.clients|com\.zaxxer\.hikari)\.|\.(hikari|mysql|mariadb|sqlite|jedis|lettuce|mongodb)\./],
  ["web", /^(java\.net|sun\.net|jdk\.internal\.net|sun\.nio\.ch\.(Socket|NioSocket)|okhttp3|org\.apache\.http)\b/],
  ["disk", /^(java\.io\.(File|RandomAccess)|sun\.nio\.(fs|ch\.FileChannel)|java\.nio\.file\.)/],
];
const IDLE_IN = /\.(MinecraftServer|DedicatedServer)\.(waitUntilNextTick|recordTaskExecutionTimeWhileWaiting|waitForTasks)$/;
const PARK = /^(java\.util\.concurrent\.locks\.LockSupport|jdk\.internal\.misc\.Unsafe|java\.lang\.Thread)\.(park\w*|sleep\w*|yield\w*|onSpinWait)$/;

interface Owner { key: string; kind: "plugin" | "game"; name: string; part: Part | null }
interface Tally { owner: Owner; times: Float64Array; methods: Map<string, Float64Array>; waits: Map<string, Float64Array> }

const readable = (n: ProfileNode) => `${n.className.replace(/\$\$Lambda.*|\/0x[0-9a-f]+.*/, "")}.${n.method}`.slice(0, 200);
/** "com.shop.Sync.lambda$load$3" as "Sync.load". */
const short = (method: string) => {
  const [name = "", at = ""] = method.split(".").reverse();
  return `${at.replace(/\$\d+$/, "").replaceAll("$", ".")}.${name.replace(/^lambda\$(\w+?)\$\d+$/, "$1")}`;
};
/** Sorts of mob and block, as opposed to the classes they are all built on. */
const SORT_OF = /^net\.minecraft\.world\.(?:entity\.(?!ai\.)(?:[a-z_.]+\.)?|level\.block\.entity\.)([A-Z]\w+)$/;
const BASE = /^(Entity\w*|LivingEntity|Mob|PathfinderMob|AgeableMob|Animal|TamableAnimal|Monster|WaterAnimal|FlyingMob|Projectile|AbstractArrow|BlockEntity\w*|\w*Ticker|\w*Container\w*)$/;
/** Code that only passes the work on, so it says nothing about what the game was doing. */
const PASSES_ON = /^(java|jdk|sun)\.|\.(MinecraftServer|DedicatedServer|Level|ServerLevel|BlockableEventLoop|ReentrantBlockableEventLoop|TickTask|Main)(\$\w+)*\.|\.Server\w*Level\.tick$|Lambda/;
const sortOf = (n: ProfileNode) => { const s = SORT_OF.exec(n.className.replace(/\$.*/, ""))?.[1]; return s && !BASE.test(s) ? s : null; };

/** Give each moment of the main thread to one owner, per time window. */
function tally(p: SparkProfile): { owners: Map<string, Tally>; busy: Float64Array } | null {
  const size = p.windows.length;
  const thread = p.threads.find((t) => t.name === "Server thread") ?? p.threads.find((t) => /^server thread/i.test(t.name));
  if (!thread) return null;
  const owners = new Map<string, Tally>(), busy = new Float64Array(size), { nodes } = thread;
  const other: Owner = { key: "game:other", kind: "game", name: PARTS.other.name, part: "other" };
  const add = (into: Map<string, Float64Array>, key: string, times: Float64Array) => {
    let sum = into.get(key);
    if (!sum) into.set(key, (sum = new Float64Array(size)));
    for (let i = 0; i < size; i++) sum[i]! += times[i]!;
  };
  const visited = new Uint8Array(nodes.length);
  // `exact` once the method names a sort of mob or block, which nothing deeper can improve on.
  const stack: { i: number; owner: Owner; method: string | null; waiting: string | null; idle: boolean; exact: boolean }[] =
    thread.roots.map((i) => ({ i, owner: other, method: null, waiting: null, idle: false, exact: false }));
  while (stack.length) {
    let { i, owner, method, waiting, idle, exact } = stack.pop()!;
    const n = nodes[i];
    // A damaged file could send this round in circles.
    if (!n || visited[i]) continue;
    visited[i] = 1;
    const at = `${n.className}.${n.method}`;
    if (IDLE_IN.test(at)) idle = true;
    // Between ticks the server sleeps. Anything else it does there is work.
    if (idle && owner === other && PARK.test(at)) continue;
    const plugin = p.classSources.get(n.className) ?? p.methodSources.get(`${n.className};${n.method};${n.desc}`) ?? p.lineSources.get(`${n.className}:${n.line}`);
    if (plugin) {
      const key = `plugin:${plugin}`;
      if (owner.key !== key) { owner = { key, kind: "plugin", name: plugin.slice(0, 80), part: null }; waiting = null; method = null; }
      // A plugin often brings its own copy of a database driver. The method that called it says more.
      const library = WAITING.find(([, re]) => re.test(at))?.[0];
      if (library && method) waiting = waiting ?? library;
      else if (!waiting) method = readable(n);
    } else {
      // The game's own work inside a plugin's call still belongs to the plugin.
      if (owner.kind === "game") {
        const part = PART_OF.find(([, re]) => re.test(at))?.[0];
        if (part && part !== owner.part) { owner = { key: `game:${part}`, kind: "game", name: PARTS[part].name, part }; waiting = null; method = readable(n); exact = false; }
        else if (owner.part === "other" && !method && !PASSES_ON.test(at)) method = readable(n);
        if (!exact && sortOf(n)) { method = readable(n); exact = true; }
      }
      waiting = waiting ?? WAITING.find(([, re]) => re.test(at) || re.test(n.className))?.[0] ?? null;
    }
    const own = new Float64Array(size);
    let any = false;
    for (let w = 0; w < size; w++) {
      let left = n.times[w] ?? 0;
      for (const c of n.children) left -= nodes[c]?.times[w] ?? 0;
      if (left > 0.001) { own[w] = left; busy[w]! += left; any = true; }
    }
    if (any) {
      let t = owners.get(owner.key);
      if (!t) owners.set(owner.key, (t = { owner, times: new Float64Array(size), methods: new Map(), waits: new Map() }));
      for (let w = 0; w < size; w++) t.times[w]! += own[w]!;
      if (method) add(t.methods, method, own);
      if (waiting) add(t.waits, waiting, own);
    }
    for (const c of n.children) stack.push({ i: c, owner, method, waiting, idle, exact });
  }
  return { owners, busy };
}

const near = (spot: { world: string; x: number; z: number }, players: LagPlayer[]) => players.filter((p) => p.world === spot.world)
  .map((p) => ({ name: p.name, distance: Math.round(Math.hypot(p.x - spot.x, p.z - spot.z)) })).filter((p) => p.distance <= 160).sort((a, b) => a.distance - b.distance).slice(0, 5);

const MACHINE = "The machine under the server held it up";

/**
 * Two servers that freeze at the same moment have the same cause, and it isn't a plugin on one of them.
 * Null when this server's own code is known to be the cause.
 */
export function sharedFreeze(d: LagDiagnosis): LagDiagnosis | null {
  if (d.sure && d.causes[0]?.kind !== "machine") return null;
  const why = "Another of your servers froze at the same moment.";
  if (d.detail.startsWith(why)) return null;
  return {
    ...d, headline: MACHINE, sure: true,
    detail: `${why} ${d.causes[0]?.kind === "machine" ? d.detail : "That points to the machine or disk they share, not to a plugin. If it keeps happening, tell your hosting provider when it did."}`,
  };
}

/** Where in the world to look for a part of the game. */
function placesFor(part: Part, scene: LagScene): LagPlace[] {
  const spot = (s: LagSpot) => ({ world: s.world, x: s.x, z: s.z, what: s.types.map((t) => `${t.count} ${t.type}`).join(", ") || "Many entities", players: near(s, scene.players) });
  if (part === "entities" || part === "spawning") return scene.busiest.filter((s) => s.entities >= 20).sort((a, b) => b.entities - a.entities).slice(0, 3).map(spot);
  if (part === "blocks" || part === "redstone") return scene.busiest.filter((s) => s.blockEntities >= 20).sort((a, b) => b.blockEntities - a.blockEntities).slice(0, 3).map(spot);
  // Faster than sprinting: flying, gliding or riding into land that has to be loaded.
  if (part === "chunks") {
    return scene.players.filter((p) => p.speed >= 8).sort((a, b) => b.speed - a.speed).slice(0, 3)
      .map((p) => ({ world: p.world, x: p.x, z: p.z, what: `${p.name} moving at ${Math.round(p.speed)} blocks a second`, players: [{ name: p.name, distance: 0 }] }));
  }
  return [];
}

const seconds = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} seconds` : `${Math.round(ms)} ms`);
const percent = (share: number) => (share < 0.01 ? "less than 1%" : `${Math.round(share * 100)}%`);
const HELD_UP = { database: "waiting for its database", web: "waiting for an answer from the internet", disk: "reading or writing files", chunks: "waiting for chunks to load" } as const;

const sumOver = (times: Float64Array, windows: number[]) => windows.reduce((sum, w) => sum + times[w]!, 0);
const top = (m: Map<string, Float64Array>, value: (t: Float64Array) => number) => {
  let best: [string, number] | null = null;
  for (const [key, times] of m) { const v = value(times); if (v > 0 && (!best || v > best[1])) best = [key, v]; }
  return best;
};

/** Put what is known into words. `profile` is spark's, or null when there is none. */
export function diagnoseLag(scene: LagScene, spark: SparkProfile | null): LagDiagnosis {
  const { seen } = scene;
  // What the plugin saw of a freeze beats spark's minutes. For slowness spark has seen more, if its profile is there.
  const exact = !!seen && (scene.kind === "freeze" ? seen.ms + seen.stalledMs >= scene.worstMs * 0.5 : !spark && seen.ms > 0);
  const profile = exact ? seen.profile : spark;
  const freeze = scene.kind === "freeze";
  const nothing = (headline: string, detail: string, causes: LagCause[] = []): LagDiagnosis => ({ headline, detail, causes, places: [], sure: false });
  const gcShare = scene.worstMs > 0 && freeze ? Math.min(1, scene.gcMs / scene.worstMs) : scene.kind === "slow" ? Math.min(1, scene.gcMs / 10_000) : 0;
  if (gcShare >= 0.5) {
    return {
      headline: "The server stopped to free up memory", sure: true, places: [],
      detail: `${percent(gcShare)} of ${freeze ? `the ${seconds(scene.worstMs).replace("seconds", "second")} freeze` : "the time"} went to clearing memory. The server may need more memory, or a plugin may be using too much of it.`,
      causes: [{ kind: "memory", name: "Freeing up memory", share: gcShare, ms: scene.gcMs, method: null, waiting: null }],
    };
  }
  const stood = exact && freeze && scene.worstMs > 0 ? Math.min(1, Math.max(0, seen.stalledMs - scene.gcMs) / scene.worstMs) : 0;
  if (stood >= 0.5) {
    return {
      headline: MACHINE, sure: true, places: [],
      detail: `For ${percent(stood)} of the ${seconds(scene.worstMs).replace("seconds", "second")} freeze nothing on this server could run, not only the game. No plugin does that: the machine was too busy, or the server used up its share of the processor. If it keeps happening, ask your hosting provider.`,
      causes: [{ kind: "machine", name: "The machine it runs on", share: stood, ms: Math.round(seen!.stalledMs - scene.gcMs), method: null, waiting: null }],
    };
  }
  const found = profile ? tally(profile) : null;
  if (!profile || !found) return nothing("No cause found", scene.note ?? "spark's profile couldn't be read, so there is nothing to go on.");

  const all = profile.windows.map((_, i) => i);
  let during = all.filter((i) => { const w = profile.windows[i]!; return w.end > scene.at.getTime() && w.start > 0 && w.start < scene.end.getTime(); });
  if (!during.length) during = [all.length - 1];
  // Ordinary minutes: not part of this, and without a freeze of their own.
  const before = all.filter((i) => !during.includes(i) && profile.windows[i]!.msptMax < 500 && profile.windows[i]!.ticks > 0);
  const length = (ws: number[]) => ws.reduce((sum, i) => { const w = profile.windows[i]!; return sum + (w.end > w.start ? w.end - w.start : 60_000); }, 0);
  const usual = freeze && before.length ? length(during) / length(before) : 0;
  const value = (t: Float64Array) => sumOver(t, during) - usual * sumOver(t, before);

  const busy = sumOver(found.busy, during);
  // A freeze is measured against its own length, anything else against all the work the server did.
  const whole = freeze ? scene.worstMs : busy;
  const ranked = [...found.owners.values()].map((t) => {
    const ms = value(t.times), wait = top(t.waits, value), method = top(t.methods, value);
    return {
      methodShare: method && ms > 0 ? method[1] / ms : 0,
      kind: t.owner.kind, name: t.owner.name, ms: Math.max(0, Math.round(ms)), share: whole > 0 ? Math.min(1, Math.max(0, ms / whole)) : 0,
      method: method?.[0] ?? null, waiting: wait && wait[1] >= ms * 0.5 ? (wait[0] as LagCause["waiting"]) : null,
    };
  }).filter((c) => c.share >= 0.02).sort((a, b) => b.ms - a.ms).slice(0, 6);
  const listed: LagCause[] = ranked.map(({ methodShare: _, ...c }) => c);
  const partOf = (c: LagCause) => (Object.keys(PARTS) as Part[]).find((k) => c.kind === "game" && PARTS[k].name === c.name) ?? null;

  const load = length(during) > 0 ? busy / length(during) : 0;
  if (scene.kind === "asked" && load < 0.5) {
    return { ...nothing("The server is running well", `It was busy ${percent(load)} of the time${ranked[0] ? `. ${ranked[0].name} used the most of that, ${percent(ranked[0].share)}` : ""}.`, listed), sure: true };
  }
  if (!exact && freeze && ranked.reduce((sum, c) => sum + c.share, 0) < 0.3) {
    return nothing("Something outside the server's code held it up",
      `The server stood still for ${seconds(scene.worstMs)}, but spark saw very little of its code running then. That usually means the machine it runs on was busy, or its disk was slow. If it keeps happening, ask your hosting provider.`, listed);
  }
  // "The rest of the game" is a last resort in spark's totals, but in what the plugin saw it is an answer.
  const first = (exact && freeze ? null : ranked.find((c) => partOf(c) !== "other")) ?? ranked[0];
  if (!first) return nothing("No cause found", "Nothing shows what the server was doing.");
  const of = freeze ? `${percent(first.share)} of the ${seconds(scene.worstMs).replace("seconds", "second")} freeze` : `${percent(first.share)} of the server's working time`;
  const part = partOf(first);
  const sort = first.method && SORT_OF.exec(first.method.replace(/\.[^.]*$/, "").replace(/\$.*/, ""))?.[1];
  // Only worth saying when it is a good part of it.
  const mostly = first.kind === "game" && sort && !BASE.test(sort) && first.methodShare >= 0.3 ? ` Most of that was ${sort.replace(/BlockEntity$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}.` : "";
  if (exact && part === "other" && first.share >= 0.4 && first.method) {
    return { headline: "The game itself caused the lag", sure: true, causes: listed, places: [], culprit: short(first.method), detail: `Minecraft's own code used ${of}, in the method below. No plugin was running then.` };
  }
  if (first.share < 0.25 || part === "other") {
    return { ...nothing("No single cause stands out", `${first.name} used the most, ${of}. The load is spread over many things, so the server may simply have too much to do.`, listed), places: part ? placesFor(part, scene) : [] };
  }
  const sure = first.share >= 0.4;
  if (first.kind === "plugin") {
    return {
      headline: `${sure ? "" : "Probably "}${first.name}${sure ? " caused the lag" : ""}`, sure, causes: listed,
      culprit: first.method && short(first.method),
      detail: `This plugin used ${of}${first.waiting ? `, mostly ${HELD_UP[first.waiting]}` : ""}. Look for an update, or show its author the method below.`,
      places: first.waiting === "chunks" ? placesFor("chunks", scene) : [],
    };
  }
  return { headline: `${sure ? "" : "Probably "}${sure ? first.name : first.name.toLowerCase()}`, sure, causes: listed, detail: `This took ${of}.${mostly} ${PARTS[part!].advice}`, places: placesFor(part!, scene) };
}
