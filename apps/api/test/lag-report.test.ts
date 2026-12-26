import { describe, expect, it } from "vitest";
import { diagnoseLag, lagReportIds, parseLagScene, type LagScene } from "@arcten/core/lag-report";
import { readSparkProfile } from "@arcten/core/spark-profile";
import { sparkFile, type Call } from "./spark-file.js";

const T = 1_798_000_000_000;
/** Four ordinary minutes, then the one with the lag. */
const minutes = [0, 1, 2, 3, 4].map((i) => ({ start: T + i * 60_000, msptMax: i === 4 ? 3000 : 20 }));
const MC = "net.minecraft.server.";
const tick = (calls: Call[]): Call => ({ at: `${MC}MinecraftServer.tickServer`, ms: sum(calls), calls });
const sum = (calls: Call[]) => [0, 1, 2, 3, 4].map((i) => calls.reduce((n, c) => n + c.ms[i]!, 0));
const idle: Call = { at: `${MC}MinecraftServer.waitUntilNextTick`, ms: Array(5).fill(40_000), calls: [{ at: "java.util.concurrent.locks.LockSupport.parkNanos", ms: Array(5).fill(40_000) }] };
const profile = (calls: Call[], sources: Record<string, string> = {}) => readSparkProfile(sparkFile(minutes, [tick(calls), idle], sources));
const scene = (more: Partial<LagScene> = {}): LagScene => ({
  id: "1798000250000", kind: "freeze", at: new Date(T + 250_000), end: new Date(T + 256_000), worstMs: 3000, averageMs: 3000, gcMs: 0, online: 2, entities: 900, chunks: 400,
  players: [{ name: "Alex", world: "world", x: 120, y: 70, z: 40, speed: 0 }, { name: "Sam", world: "world", x: 5000, y: 120, z: -300, speed: 33.4 }],
  busiest: [{ world: "world", x: 104, z: 40, entities: 600, blockEntities: 2, types: [{ type: "cow", count: 580 }] }, { world: "world", x: -56, z: 8, entities: 3, blockEntities: 400, types: [{ type: "hopper", count: 390 }] }],
  profile: true, note: null, ...more,
});
const mobs = (ms: number[]): Call => ({ at: `${MC}level.ServerLevel.tickNonPassenger`, ms });

describe("finding the cause of lag", () => {
  it("blames what was unusual in a freeze, not what is always busy", () => {
    // Mobs take 9 seconds of every minute. The plugin took 2.8 seconds once.
    const p = profile([mobs([9000, 9000, 9000, 9000, 9000]), {
      at: "com.shop.Sync.onJoin", ms: [10, 10, 10, 10, 2810],
      calls: [{ at: "com.mysql.cj.jdbc.ClientPreparedStatement.executeQuery", ms: [0, 0, 0, 0, 2790], calls: [{ at: "java.net.SocketInputStream.read", ms: [0, 0, 0, 0, 2780] }] }],
    }], { "com.shop.Sync": "Shop" });
    const d = diagnoseLag(scene(), p);
    expect(d).toMatchObject({ headline: "Shop caused the lag", sure: true, places: [] });
    expect(d.causes).toEqual([{ kind: "plugin", name: "Shop", share: expect.closeTo(0.933, 2), ms: 2800, method: "com.shop.Sync.onJoin", waiting: "database" }]);
    expect(d.detail).toContain("93% of the 3.0 second freeze, mostly waiting for its database");
  });
  it("points at the place and the players near it", () => {
    const d = diagnoseLag(scene({ kind: "slow", worstMs: 90, averageMs: 70 }), profile([mobs([9000, 9000, 9000, 9000, 45_000]), { at: "com.shop.Sync.run", ms: [500, 500, 500, 500, 500] }], { "com.shop.Sync": "Shop" }));
    expect(d).toMatchObject({ headline: "Mobs and other entities", sure: true });
    expect(d.places).toEqual([{ world: "world", x: 104, z: 40, what: "580 cow", players: [{ name: "Alex", distance: 16 }] }]);
    const hoppers = diagnoseLag(scene({ kind: "slow" }), profile([{ at: `${MC}level.block.entity.HopperBlockEntity.pushItemsTick`, ms: [0, 0, 0, 0, 30_000] }]));
    expect(hoppers.places.map((p) => [p.x, p.what])).toEqual([[-56, "390 hopper"]]);
    const land = diagnoseLag(scene(), profile([{ at: `${MC}level.ServerChunkCache.syncLoad`, ms: [0, 0, 0, 0, 2900] }]));
    expect(land).toMatchObject({ headline: "Loading and creating chunks", places: [{ x: 5000, z: -300, what: "Sam moving at 33 blocks a second" }] });
  });
  it("gives the game's work inside a plugin to that plugin, and the inner plugin its own", () => {
    const d = diagnoseLag(scene(), profile([{
      at: "com.outer.Main.run", ms: [0, 0, 0, 0, 2900], calls: [mobs([0, 0, 0, 0, 1900]), { at: "com.inner.Listener.onEvent", ms: [0, 0, 0, 0, 900] }],
    }], { "com.outer.Main": "Outer", "com.inner.Listener": "Inner" }));
    expect(d.causes.map((c) => [c.name, c.ms])).toEqual([["Outer", 2000], ["Inner", 900]]);
  });
  it("says so when it isn't the server's code, or when nothing can be known", () => {
    const quiet = profile([mobs([100, 100, 100, 100, 100])]);
    expect(diagnoseLag(scene(), quiet)).toMatchObject({ headline: "Something outside the server's code held it up", sure: false });
    expect(diagnoseLag(scene({ gcMs: 2500 }), quiet)).toMatchObject({ headline: "The server stopped to free up memory", causes: [{ kind: "memory" }] });
    expect(diagnoseLag(scene({ note: "spark isn't on this server." }), null)).toMatchObject({ headline: "No cause found", detail: "spark isn't on this server.", causes: [] });
    expect(diagnoseLag(scene({ kind: "asked" }), quiet).headline).toBe("The server is running well");
    const spread = profile([1, 2, 3, 4, 5].map((n) => ({ at: `com.p${n}.Main.run`, ms: Array(5).fill(9000 + n) as number[] })), Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`com.p${n}.Main`, `P${n}`])));
    expect(diagnoseLag(scene({ kind: "slow" }), spread)).toMatchObject({ headline: "No single cause stands out", sure: false });
  });
  it("takes nothing in the files on trust", () => {
    expect(lagReportIds(JSON.stringify({ lag: ["1798000250000", "../../x", 5] }))).toEqual(["1798000250000"]);
    for (const bad of ["", "null", "{}", '{"lag":"x"}']) expect(lagReportIds(bad)).toEqual([]);
    const ok = { v: 1, id: "1798000250000", kind: "freeze", at: T, end: T + 5, worstMs: 1500, players: [{ name: "A\u0007", world: "w", x: 1e99, y: 1, z: "x" }, 7], busiest: [{ world: "w", x: 1, z: 2, entities: 3, types: { ZOMBIE_VILLAGER: 3 } }], profile: true };
    expect(parseLagScene(ok.id, JSON.stringify(ok))).toMatchObject({ players: [{ name: "A", x: 30_000_000, z: 0, speed: 0 }], busiest: [{ blockEntities: 0, types: [{ type: "zombie villager", count: 3 }] }] });
    for (const bad of ["", "[]", JSON.stringify({ ...ok, id: "1" }), JSON.stringify({ ...ok, kind: "x" }), JSON.stringify({ ...ok, at: T + 9 })]) expect(parseLagScene(ok.id, bad)).toBeNull();
    const file = sparkFile(minutes, [idle], {});
    for (const bad of [Buffer.alloc(0), Buffer.from("not a profile"), file.subarray(0, file.length - 9), Buffer.alloc(50, 255)]) expect(() => readSparkProfile(bad)).toThrow();
    // A method that calls itself forever.
    const p = readSparkProfile(file);
    p.threads[0]!.nodes[0]!.children = [0, 1, 99];
    expect(() => diagnoseLag(scene(), p)).not.toThrow();
  });
});
