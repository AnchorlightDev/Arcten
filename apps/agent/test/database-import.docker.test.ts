/**
 * Imports from real external servers into real target servers. Needs Docker:
 *   ARCTEN_DOCKER_TESTS=1 npx vitest run test/database-import.docker.test.ts
 */
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Databases, type DatabaseImportParams, type DbEngine } from "../src/database.js";
import type { Runtime } from "../src/docker.js";

const RUN = `arcten-import-${Date.now().toString(36)}`;
const ROOT = 'r00t "p@ss$1';
const TARGET_PASSWORD = "target-secret-1";
const SOURCE_PASSWORD = "source p@ss:'1";
const DB_ID = "11111111-2222-3333-4444-555555555555";
const SERVER_ID = "66666666-2222-3333-4444-555555555555";
const docker = (args: string[], input?: string) => execFileSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const names: string[] = [];

function start(role: string, image: string, env: Record<string, string>, cmd: string[] = []) {
  const name = `${RUN}-${role}`;
  names.push(name);
  docker(["run", "-d", "--name", name, "--memory", "900m", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image, ...cmd]);
  return name;
}
const address = (name: string) => docker(["inspect", "-f", "{{.NetworkSettings.Networks.bridge.IPAddress}}", name]).trim();
async function ready(name: string, check: string[]) {
  for (let i = 0; i < 90; i++) {
    try { docker(["exec", name, ...check]); return; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  throw new Error(`${name} did not become ready: ${docker(["logs", "--tail", "20", name])}`);
}
const databases = (container: string) => new Databases({ listByLabel: async () => [{ id: container, state: "running" }] } as unknown as Runtime, ".");
const params = (engine: DbEngine, host: string, port: number, over: Partial<DatabaseImportParams["source"]> = {}): DatabaseImportParams => ({
  databaseId: DB_ID, serverId: SERVER_ID, engine, dbName: "app_1", username: "app_1", password: TARGET_PASSWORD,
  source: { host, port, dbName: "shop", username: "reader", password: SOURCE_PASSWORD, ssl: true, ...over },
});
const quiet = () => {};

afterAll(() => { if (names.length) docker(["rm", "-f", "-v", ...names]); });

describe.skipIf(process.env.ARCTEN_DOCKER_TESTS !== "1")("database import", () => {
  const family = (engine: "mysql" | "mariadb", sourceImage: string, targetImage: string, ssl: boolean) => describe(`${sourceImage} into ${targetImage}`, () => {
    const client = engine === "mysql" ? "mysql" : "mariadb";
    const query = (name: string, sql: string, db = "") => docker(["exec", "-i", "-e", `MYSQL_PWD=${ROOT}`, name, client, "--default-character-set=utf8mb4", "-uroot", "-N", "-B", ...(db ? [db] : [])], sql).trim();
    let source: string, target: string;
    beforeAll(async () => {
      const env = { [engine === "mysql" ? "MYSQL_ROOT_PASSWORD" : "MARIADB_ROOT_PASSWORD"]: ROOT };
      source = start(`${engine}-${ssl}-src`, sourceImage, env);
      target = start(`${engine}-${ssl}-dst`, targetImage, env);
      const check = ["sh", "-c", `MYSQL_PWD='${ROOT}' ${client} -h127.0.0.1 -uroot -e "SELECT 1"`];
      await Promise.all([ready(source, check), ready(target, check)]);
      query(source, `CREATE DATABASE shop CHARACTER SET utf8mb4; USE shop;
        CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(100), note LONGTEXT, raw LONGBLOB, seen DATETIME);
        CREATE TABLE orders (id INT PRIMARY KEY, customer INT, total DECIMAL(10,2), FOREIGN KEY (customer) REFERENCES customers(id));
        INSERT INTO customers VALUES (1, 'Zoë 🐟', 'line one\\nline two; DEFINER=\`root\`@\`%\` stays', x'00FF0A0D27225C', '2026-01-02 03:04:05'), (2, NULL, REPEAT('x', 3000000), NULL, NULL);
        INSERT INTO orders VALUES (10, 1, 12.34), (11, 2, 0.10);
        CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 1;
        CREATE USER 'reader'@'%' IDENTIFIED BY '${SOURCE_PASSWORD.replace(/'/g, "''")}';
        GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON shop.* TO 'reader'@'%';`);
      await databases(target).createSharedInstance({ serverId: SERVER_ID, databaseId: DB_ID, engine, dbName: "app_1", username: "app_1", password: TARGET_PASSWORD }, quiet);
      query(target, "CREATE TABLE keep_me (id INT); INSERT INTO keep_me VALUES (7); CREATE TABLE orders (id INT); INSERT INTO orders VALUES (99);", "app_1");
    }, 150_000);

    it("changes nothing when the source refuses the login", async () => {
      const error = await databases(target).importExternal(params(engine, address(source), 3306, { ssl, password: "wrong-password" }), quiet).catch((e: Error) => e);
      expect((error as Error).message).toMatch(/nothing was changed.*Access denied/s);
      expect((error as Error).message).not.toContain("wrong-password");
      expect(query(target, "SELECT id FROM orders", "app_1")).toBe("99");
    }, 60_000);

    it("copies rows exactly, replaces same-named tables and keeps the rest", async () => {
      await databases(target).importExternal(params(engine, address(source), 3306, { ssl }), quiet);
      const sums = "SELECT id, name, MD5(note), LENGTH(note), HEX(raw), seen FROM customers ORDER BY id; SELECT * FROM orders ORDER BY id; SELECT * FROM big_orders;";
      expect(query(target, sums, "app_1")).toBe(query(source, sums, "shop"));
      expect(query(target, "SELECT note FROM customers WHERE id = 1", "app_1")).toContain("DEFINER=`root`@`%` stays");
      expect(query(target, "SELECT id FROM keep_me", "app_1")).toBe("7");
    }, 90_000);

    it("puts the old data back when loading fails partway", async () => {
      query(target, "DROP VIEW big_orders; DROP TABLE orders; CREATE TABLE orders (id INT); INSERT INTO orders VALUES (99);", "app_1");
      // The view refers to a table in another database, which this database's user can't read.
      query(source, "CREATE DATABASE other; CREATE TABLE other.t (id INT); CREATE VIEW zz_foreign AS SELECT * FROM other.t; GRANT SELECT ON other.* TO 'reader'@'%';", "shop");
      await expect(databases(target).importExternal(params(engine, address(source), 3306, { ssl }), quiet)).rejects.toThrow(/denied|exist/i);
      expect(query(target, "SELECT id FROM orders; SELECT id FROM keep_me", "app_1").split(/\s+/)).toEqual(["99", "7"]);
    }, 90_000);
  });
  family("mysql", "mysql:9.3", "mysql:8.4", true);
  family("mariadb", "mariadb:10.11", "mariadb:11.8", false);

  it("copies PostgreSQL 16 into 17", async () => {
    const source = start("pg-src", "postgres:16-alpine", { POSTGRES_PASSWORD: ROOT, POSTGRES_USER: "arcten_admin" });
    const target = start("pg-dst", "postgres:17-alpine", { POSTGRES_PASSWORD: ROOT, POSTGRES_USER: "arcten_admin" });
    const check = ["psql", "-h", "127.0.0.1", "-U", "arcten_admin", "-d", "postgres", "-c", "SELECT 1"];
    await Promise.all([ready(source, check), ready(target, check)]);
    const query = (name: string, sql: string, db: string) => docker(["exec", "-i", name, "psql", "-v", "ON_ERROR_STOP=1", "-At", "-U", "arcten_admin", "-d", db], sql).trim();
    query(source, "CREATE DATABASE shop;", "postgres");
    query(source, `CREATE TABLE t (id serial PRIMARY KEY, name text, raw bytea); INSERT INTO t (name, raw) VALUES ('Zoë 🐟', '\\x00ff0a'), (NULL, NULL);
      CREATE ROLE reader LOGIN PASSWORD '${SOURCE_PASSWORD.replace(/'/g, "''")}'; GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader; GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO reader;`, "shop");
    await databases(target).createSharedInstance({ serverId: SERVER_ID, databaseId: DB_ID, engine: "postgres", dbName: "app_1", username: "app_1", password: TARGET_PASSWORD }, quiet);
    await databases(target).importExternal(params("postgres", address(source), 5432, { ssl: false }), quiet);
    expect(query(target, "SELECT id, name, encode(raw, 'hex') FROM t ORDER BY id; SELECT nextval('t_id_seq')", "app_1")).toBe("1|Zoë 🐟|00ff0a\n2||\n3");
  }, 110_000);

  it("copies Redis keys under this database's prefix", async () => {
    const source = start("redis-src", "redis:7-alpine", {}, ["redis-server", "--requirepass", SOURCE_PASSWORD]);
    const target = start("redis-dst", "redis:7-alpine", {}, ["redis-server", "--requirepass", TARGET_PASSWORD]);
    const cli = (name: string, password: string, ...args: string[]) => docker(["exec", "-e", `REDISCLI_AUTH=${password}`, name, "redis-cli", "--raw", ...args]).trim();
    await Promise.all([ready(source, ["redis-cli", "ping"]), ready(target, ["redis-cli", "ping"])]);
    cli(source, SOURCE_PASSWORD, "-n", "2", "SET", "greeting one", "héllo");
    cli(source, SOURCE_PASSWORD, "-n", "2", "RPUSH", "list", "a", "b");
    cli(target, TARGET_PASSWORD, "SET", "other:x", "safe");
    cli(source, SOURCE_PASSWORD, "-n", "2", "SET", 'odd\nkey "q"', "odd");
    cli(source, SOURCE_PASSWORD, "-n", "2", "EVAL", "for i = 1, 2500 do redis.call('SET', 'many:' .. i, i) end", "0");
    cli(source, SOURCE_PASSWORD, "-n", "2", "EVAL", "for i = 11, 2500 do redis.call('DEL', 'many:' .. i) end", "0");
    cli(target, TARGET_PASSWORD, "SET", "app_1:old", "replaced namespace");
    cli(source, SOURCE_PASSWORD, "-n", "2", "SET", "short", "1", "EX", "5000");
    await databases(target).importExternal({ ...params("redis", address(source), 6379, { ssl: false, dbName: "2", username: "default" }), username: "default", keyPrefix: "app_1:" }, quiet);
    expect(cli(target, TARGET_PASSWORD, "GET", "app_1:greeting one")).toBe("héllo");
    expect(cli(target, TARGET_PASSWORD, "LRANGE", "app_1:list", "0", "-1")).toBe("a\nb");
    expect(cli(target, TARGET_PASSWORD, "GET", 'app_1:odd\nkey "q"')).toBe("odd");
    expect(Number(cli(target, TARGET_PASSWORD, "TTL", "app_1:short"))).toBeGreaterThan(4000);
    expect(cli(target, TARGET_PASSWORD, "TTL", "app_1:list")).toBe("-1");
    expect(cli(target, TARGET_PASSWORD, "GET", "app_1:many:10")).toBe("10");
    expect(cli(target, TARGET_PASSWORD, "GET", "other:x")).toBe("safe");
  }, 60_000);
});
