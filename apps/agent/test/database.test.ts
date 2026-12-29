import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { Databases, dbContainerName, dbVolumeName, engineConfig, importDumpArgs, stripDefiners, validateImportSource } from "../src/database.js";
import type { Runtime } from "../src/docker.js";

const creds = { dbName: "app", username: "app", password: "s3cret-pw" };

describe("engineConfig", () => {
  it("postgres: port, PGDATA subdir and credentials", () => {
    const c = engineConfig("postgres", creds);
    expect(c.containerPort).toBe(5432);
    expect(c.env).toMatchObject({ POSTGRES_PASSWORD: "s3cret-pw", POSTGRES_USER: "app", POSTGRES_DB: "app", PGDATA: "/var/lib/postgresql/data/pgdata" });
    expect(c.cmd).toBeUndefined();
  });

  it("mysql and mariadb use their own env var names on 3306", () => {
    expect(engineConfig("mysql", creds).env).toMatchObject({ MYSQL_ROOT_PASSWORD: "s3cret-pw", MYSQL_DATABASE: "app", MYSQL_USER: "app", MYSQL_PASSWORD: "s3cret-pw" });
    const m = engineConfig("mariadb", creds);
    expect(m.containerPort).toBe(3306);
    expect(m.env).toMatchObject({ MARIADB_ROOT_PASSWORD: "s3cret-pw", MARIADB_DATABASE: "app" });
  });

  it("redis requires a password passed through env, never on the command line", () => {
    const c = engineConfig("redis", creds);
    expect(c.containerPort).toBe(6379);
    expect(c.env).toEqual({ REDIS_PASSWORD: "s3cret-pw" });
    expect(c.cmd).toEqual(["sh", "-lc", 'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"']);
    expect(c.cmd!.join(" ")).not.toContain("s3cret-pw");
  });

  it("derives stable container and volume names", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    expect(dbContainerName("survivaldb", id)).toBe("ls-db-survivaldb-11111111");
    expect(dbVolumeName(id)).toBe("ls-db-vol-11111111-222");
  });
});

describe("resizeSharedServer", () => {
  const serverId = "11111111-2222-3333-4444-555555555555";
  const MiB = 1024 ** 2;
  function setup(containers: { id: string; state: string }[] = [{ id: "abc123", state: "running" }], now: { limit?: number; used?: number | null } = {}) {
    const calls: unknown[] = [];
    const runtime = {
      listByLabel: async (label: string) => { calls.push(["list", label]); return containers; },
      inspect: async () => ({ state: { running: containers[0]?.state === "running" }, memoryLimitBytes: now.limit ?? 512 * MiB }),
      stats: async () => (now.used === null ? null : { cpuPercent: 0, memoryUsedBytes: now.used ?? 200 * MiB }),
      updateResources: async (id: string, limits: object) => { calls.push(["update", id, limits]); },
      stop: async () => { calls.push(["stop"]); },
      restart: async () => { calls.push(["restart"]); },
    } as unknown as Runtime;
    return { db: new Databases(runtime, "/tmp/arcten-test"), calls, lines: [] as string[] };
  }

  it("changes the limits of the server's container without stopping it", async () => {
    const { db, calls, lines } = setup();
    const result = await db.resizeSharedServer(serverId, 1500, 1024 * MiB, (text) => lines.push(text));
    expect(result).toEqual({ serverId, cpuMillis: 1500, memoryBytes: 1024 * MiB });
    expect(calls).toEqual([["list", `arcten.db.server=${serverId}`], ["update", "abc123", { cpuMillis: 1500, memoryBytes: 1024 * MiB }]]);
    expect(lines.join(" ")).toContain("1.5 vCPU and 1024 MiB");
  });

  it("refuses limits outside the allowed range before touching Docker", async () => {
    for (const [cpu, memory] of [[50, 512 * MiB], [64_000, 512 * MiB], [1000, 32 * MiB], [1000.5, 512 * MiB], [NaN, 512 * MiB], [1000, NaN]] as const) {
      const { db, calls } = setup();
      await expect(db.resizeSharedServer(serverId, cpu, memory, () => {})).rejects.toThrow("Invalid shared database server limits");
      expect(calls).toEqual([]);
    }
  });

  const updated = (calls: unknown[]) => calls.some((call) => (call as string[])[0] === "update");

  it("refuses to lower memory below what a running server uses, because the kernel would kill it", async () => {
    const low = setup(undefined, { limit: 1024 * MiB, used: 500 * MiB });
    await expect(low.db.resizeSharedServer(serverId, 1000, 256 * MiB, () => {})).rejects.toThrow("using 500 MiB of memory, so the limit can't go below 550 MiB");
    expect(updated(low.calls)).toBe(false);
    const tight = setup(undefined, { limit: 1024 * MiB, used: 500 * MiB });
    await expect(tight.db.resizeSharedServer(serverId, 1000, 510 * MiB, () => {})).rejects.toThrow("can't go below");
    const enough = setup(undefined, { limit: 1024 * MiB, used: 500 * MiB });
    await enough.db.resizeSharedServer(serverId, 1000, 600 * MiB, () => {});
    expect(updated(enough.calls)).toBe(true);
  });

  it("doesn't lower memory when the server's use can't be read", async () => {
    const { db, calls } = setup(undefined, { limit: 1024 * MiB, used: null });
    await expect(db.resizeSharedServer(serverId, 1000, 512 * MiB, () => {})).rejects.toThrow("Couldn't read how much memory");
    expect(updated(calls)).toBe(false);
  });

  it("can raise the limits of a server that is nearly full, and lower those of a stopped one", async () => {
    const full = setup(undefined, { limit: 512 * MiB, used: 511 * MiB });
    await full.db.resizeSharedServer(serverId, 2000, 512 * MiB, () => {}); // more CPU, same memory
    await full.db.resizeSharedServer(serverId, 2000, 520 * MiB, () => {});
    expect(full.calls.filter((call) => (call as string[])[0] === "update")).toHaveLength(2);
    const stopped = setup([{ id: "abc123", state: "exited" }], { limit: 1024 * MiB, used: null });
    await stopped.db.resizeSharedServer(serverId, 1000, 128 * MiB, () => {});
    expect(updated(stopped.calls)).toBe(true);
  });

  it("refuses a malformed server ID and a server with no container", async () => {
    const bad = setup();
    await expect(bad.db.resizeSharedServer("../etc", 1000, 512 * MiB, () => {})).rejects.toThrow("Invalid shared database server ID");
    expect(bad.calls).toEqual([]);
    const missing = setup([]);
    await expect(missing.db.resizeSharedServer(serverId, 1000, 512 * MiB, () => {})).rejects.toThrow("was not found");
    expect(missing.calls.some((call) => (call as string[])[0] === "update")).toBe(false);
  });
});

describe("database imports", () => {
  const source = { host: "192.168.1.20", port: 3306, dbName: "shop", username: "reader", password: "s0urce-pw", ssl: true };

  it("never puts the source password in the command", () => {
    for (const engine of ["mysql", "mariadb", "postgres"] as const) {
      expect(importDumpArgs("abc", engine, source).args.join(" ")).not.toContain("s0urce-pw");
    }
  });

  it("refuses addresses and names that could be read as options or mean the container itself", () => {
    for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "-oProxy=x", "a b", ""]) expect(() => validateImportSource("mysql", { ...source, host })).toThrow();
    for (const dbName of ["--all-databases", "host=evil", "postgres://x", ""]) expect(() => validateImportSource("postgres", { ...source, dbName })).toThrow();
    expect(validateImportSource("mysql", { ...source, dbName: "my shop-2" }).dbName).toBe("my shop-2");
  });

  it("removes definers from statements only, however the dump is split into chunks", async () => {
    const dump = "/*!50013 DEFINER=`root`@`%` SQL SECURITY DEFINER */\nCREATE DEFINER=`a``b`@`h` PROCEDURE `p`()\n"
      + "INSERT INTO `t` VALUES (1,'DEFINER=`root`@`%` é\\n');\nINSERT INTO `t` VALUES\n(2,'DEFINER=`root`@`%`'),\n(3,'CREATE x');\n/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER x */;;";
    const expected = dump.replace("DEFINER=`root`@`%` SQL", " SQL").replace("DEFINER=`a``b`@`h`", "").replace("DEFINER=`root`@`localhost`", "");
    for (const size of [1, 3, 7, 50, 4096]) {
      const bytes = Buffer.from(dump);
      const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
      const out: Buffer[] = [];
      for await (const c of Readable.from(chunks).pipe(stripDefiners())) out.push(c as Buffer);
      expect(Buffer.concat(out).toString()).toBe(expected);
    }
  });
});
