/**
 * Managed databases (spec §9): a database engine run in a container with a
 * persistent named volume. The password is injected at dispatch (never stored
 * in operations). Engine specifics (port, data directory, env, command) are a
 * pure function so they can be unit-tested.
 */
import type { Runtime } from "./docker.js";
import { run, type Log } from "./workloads.js";

export type DbEngine = "postgres" | "mysql" | "mariadb" | "redis";
const ID = /^[0-9a-f-]{36}$/;
const DB_LABEL = "lodestar.db";

export interface DbCreds {
  dbName: string;
  username: string;
  password: string;
}

export interface EngineConfig {
  containerPort: number;
  dataDir: string;
  env: Record<string, string>;
  cmd?: string[];
}

/** Container port, data directory, environment and command for an engine. */
export function engineConfig(engine: DbEngine, creds: DbCreds): EngineConfig {
  switch (engine) {
    case "postgres":
      return {
        containerPort: 5432,
        dataDir: "/var/lib/postgresql/data",
        // PGDATA points at a subdirectory so an empty volume's lost+found never blocks init.
        env: { POSTGRES_PASSWORD: creds.password, POSTGRES_USER: creds.username, POSTGRES_DB: creds.dbName, PGDATA: "/var/lib/postgresql/data/pgdata" },
      };
    case "mysql":
      return {
        containerPort: 3306,
        dataDir: "/var/lib/mysql",
        env: { MYSQL_ROOT_PASSWORD: creds.password, MYSQL_DATABASE: creds.dbName, MYSQL_USER: creds.username, MYSQL_PASSWORD: creds.password },
      };
    case "mariadb":
      return {
        containerPort: 3306,
        dataDir: "/var/lib/mysql",
        env: { MARIADB_ROOT_PASSWORD: creds.password, MARIADB_DATABASE: creds.dbName, MARIADB_USER: creds.username, MARIADB_PASSWORD: creds.password },
      };
    case "redis":
      return {
        containerPort: 6379,
        dataDir: "/data",
        env: {},
        cmd: ["redis-server", "--requirepass", creds.password, "--appendonly", "yes"],
      };
  }
}

export const dbContainerName = (slug: string, id: string) => `ls-db-${slug}-${id.slice(0, 8)}`;
export const dbVolumeName = (id: string) => `ls-db-vol-${id.slice(0, 12)}`;

export interface DbProvisionParams {
  databaseId: string;
  slug: string;
  engine: DbEngine;
  image: string;
  dbName: string;
  username: string;
  password: string; // injected at dispatch
  hostPort: number;
  cpuMillis: number;
  memoryBytes: number;
  start: boolean;
}

export interface DbStatus {
  databaseId: string;
  state: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  exitCode: number;
  restartCount: number;
}

export class Databases {
  constructor(private runtime: Runtime) {}

  private async container(databaseId: string) {
    const list = await this.runtime.listByLabel(`${DB_LABEL}=${databaseId}`);
    return list[0] ?? null;
  }

  async provision(p: DbProvisionParams, log: Log) {
    if (!ID.test(p.databaseId)) throw new Error("Invalid database ID.");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.slug)) throw new Error("Invalid slug.");
    if (!/^[\w.\-/:@]+$/.test(p.image)) throw new Error("Invalid image reference.");
    if (!Number.isInteger(p.hostPort) || p.hostPort < 1 || p.hostPort > 65535) throw new Error("Invalid port.");
    if (!p.password) throw new Error("The database password wasn't provided.");

    const cfg = engineConfig(p.engine, { dbName: p.dbName, username: p.username, password: p.password });

    if (!(await this.runtime.imageExists(p.image))) {
      log(`Pulling ${p.image}`, "system");
      await run("docker", ["pull", p.image], (t) => log(t, "stdout"), { timeoutMs: 600_000 });
    }

    const existing = await this.container(p.databaseId);
    if (existing) {
      if (existing.state === "running") await this.runtime.stop(existing.id, 30);
      await this.runtime.remove(existing.id);
    }

    const id = await this.runtime.create({
      name: dbContainerName(p.slug, p.databaseId),
      image: p.image,
      cmd: cfg.cmd,
      env: cfg.env,
      labels: { [DB_LABEL]: p.databaseId, "lodestar.db.engine": p.engine },
      network: "bridge",
      cpuMillis: p.cpuMillis,
      memoryBytes: p.memoryBytes,
      ports: [{ container: cfg.containerPort, host: p.hostPort, protocol: "tcp" }],
      // A named volume lets the image own its data directory (no host-uid mismatch).
      mounts: [{ source: dbVolumeName(p.databaseId), target: cfg.dataDir, readOnly: false }],
      restartPolicy: p.start ? "unless-stopped" : "no",
      stopTimeoutSeconds: 30,
    });
    log(`Created ${p.engine} container (${p.image}, port ${p.hostPort})`, "system");
    if (p.start) await this.runtime.start(id);
    return { containerId: id };
  }

  async start(databaseId: string) {
    const c = await this.container(databaseId);
    if (!c) throw new Error("This database hasn't been set up on the node yet.");
    await this.runtime.setRestartPolicy(c.id, "unless-stopped");
    await this.runtime.start(c.id);
    return { containerId: c.id };
  }

  async stop(databaseId: string) {
    const c = await this.container(databaseId);
    if (!c) return { stopped: true };
    await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
    if (c.state === "running" || c.state === "restarting") await this.runtime.stop(c.id, 30);
    return { stopped: true };
  }

  async restart(databaseId: string) {
    await this.stop(databaseId);
    return this.start(databaseId);
  }

  async remove(databaseId: string, deleteData: boolean, log: Log) {
    const c = await this.container(databaseId);
    if (c) {
      await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
      if (c.state === "running") await this.runtime.stop(c.id, 30).catch(() => {});
      await this.runtime.remove(c.id);
    }
    if (deleteData) {
      await run("docker", ["volume", "rm", "-f", dbVolumeName(databaseId)], (t) => log(t, "stdout")).catch(() => {});
      log("Removed the database volume", "system");
    }
    return { removed: true };
  }

  async status(databaseId: string): Promise<DbStatus> {
    const c = await this.container(databaseId);
    if (!c) return { databaseId, state: "absent", cpuPercent: 0, memoryUsedBytes: 0, exitCode: 0, restartCount: 0 };
    const ins = await this.runtime.inspect(c.id);
    const usage = c.state === "running" ? await this.runtime.stats(c.id).catch(() => null) : null;
    return {
      databaseId,
      state: c.state,
      cpuPercent: usage?.cpuPercent ?? 0,
      memoryUsedBytes: usage?.memoryUsedBytes ?? 0,
      exitCode: ins?.state.exitCode ?? 0,
      restartCount: ins?.state.restartCount ?? 0,
    };
  }
}
