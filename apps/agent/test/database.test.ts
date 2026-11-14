import { describe, expect, it } from "vitest";
import { dbContainerName, dbVolumeName, engineConfig } from "../src/database.js";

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
