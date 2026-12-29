/**
 * Managed databases (spec §9): a database engine run in a container with a
 * persistent named volume. The password is injected at dispatch (never stored
 * in operations). Engine specifics (port, data directory, env, command) are a
 * pure function so they can be unit-tested.
 */
import type { Runtime } from "./docker.js";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { request as httpsRequest } from "node:https";
import { spawn } from "node:child_process";
import { createGzip, createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { createInterface } from "node:readline";
import os from "node:os";
import { run, writableLayerQuotaSupport, type Log } from "./workloads.js";
import { applyDatabaseVolumeQuota } from "./volume-quota.js";

export type DbEngine = "postgres" | "mysql" | "mariadb" | "redis";
const ID = /^[0-9a-f-]{36}$/;
const DB_LABEL = "arcten.db";
/**
 * Containers run with CapDrop ALL. The official MySQL, MariaDB, PostgreSQL and Redis images start as
 * root, fix ownership of their data directory and then switch to their own user, which needs these
 * back (without them MySQL dies with "setgid: Operation not permitted").
 */
const DB_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"];
const DB_WRITABLE_LAYER_LIMIT_BYTES = 1024 * 1024 * 1024;
const DB_VOLUME_QUOTA_MAX_BYTES = 64 * 1024 * 1024 * 1024 * 1024;

async function databaseWritableLayerLimit(runtime: Runtime, log: Log) {
  const quota = await writableLayerQuotaSupport(runtime);
  if (quota.supported) {
    log(`Docker database writable-layer limit enabled: ${DB_WRITABLE_LAYER_LIMIT_BYTES} bytes; the persistent database volume is separately mounted.`, "system");
    return { storageBytes: DB_WRITABLE_LAYER_LIMIT_BYTES };
  }
  throw new Error(`Database provisioning stopped because this node cannot enforce the configured ${DB_WRITABLE_LAYER_LIMIT_BYTES}-byte Docker writable-layer limit: ${quota.reason}`);
}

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
        env: { REDIS_PASSWORD: creds.password },
        // Keep the secret out of Docker's Cmd metadata; the agent injects it via env.
        cmd: ["sh", "-lc", 'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"'],
      };
  }
}

export const dbContainerName = (slug: string, id: string) => `ls-db-${slug}-${id.slice(0, 8)}`;
export const sharedDbContainerName = (id: string) => `ls-db-shared-${id.slice(0, 12)}`;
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
  volumeQuotaBytes?: number;
}

export interface SharedDbServerParams {
  serverId: string; slug: string; engine: DbEngine; version: string; image: string; volumeQuotaBytes: number;
  adminUsername: string; adminPassword: string; hostPort: number; bindIp?: string; cpuMillis: number; memoryBytes: number;
}
export interface SharedDbInstanceParams { serverId: string; databaseId: string; engine: DbEngine; dbName: string; username: string; password: string }
export interface PostgresPrimaryReplicationParams { serverId: string; adminUsername: string; adminPassword: string; targetAddress: string; replicationUsername: string; replicationPassword: string; slotName: string }
export interface PostgresReplicaParams {
  serverId: string; sourceAddress: string; sourcePort: number; sourceUsername: string;
  replicationUsername: string; replicationPassword: string; slotName: string; image: string; hostPort: number;
  bindIp: string; cpuMillis: number; memoryBytes: number; volumeQuotaBytes: number;
}
export interface DatabaseBackupParams { databaseId: string; serverId?: string; engine: DbEngine; dbName: string; username: string; password: string; keyPrefix?: string; backupId: string; remote: { key: string; uploadUrl?: string } }
export type DatabaseRestoreParams = Omit<DatabaseBackupParams, "remote"> & { sourceKeyPrefix?: string; sha256: string; remote: { key: string; downloadUrl?: string } };
export interface DatabaseImportSource { host: string; port: number; dbName: string; username: string; password: string; ssl: boolean }
export interface DatabaseImportParams { databaseId: string; serverId?: string; engine: DbEngine; dbName: string; username: string; password: string; keyPrefix?: string; source: DatabaseImportSource }
export interface DatabaseBackupDeleteParams { remote: { key: string; deleteUrl?: string } }

export interface DbStatus {
  databaseId: string;
  state: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  exitCode: number;
  restartCount: number;
}

/** Room kept above a running server's current memory use when its limit is lowered. */
const MEMORY_HEADROOM = 1.1;

export class Databases {
  constructor(private runtime: Runtime, private stateDir = process.env.ARCTEN_AGENT_STATE ?? "/var/lib/arcten-agent") {}

  private bindIp(override?: string): string {
    if (override) {
      if (!isPrivateIpv4(override)) throw new Error("The database bind address must be a private IPv4 address.");
      return override;
    }
    const configured = process.env.ARCTEN_AGENT_DATABASE_BIND_IP?.trim();
    if (configured) {
      if (!isPrivateIpv4(configured)) throw new Error("ARCTEN_AGENT_DATABASE_BIND_IP must be a private IPv4 address.");
      return configured;
    }
    const privateIp = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4" && isPrivateIpv4(i.address))?.address;
    // If there is no private interface, fail closed. An operator may configure
    // a reachable private interface explicitly with ARCTEN_AGENT_DATABASE_BIND_IP.
    return privateIp ?? "127.0.0.1";
  }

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
    const bindIp = this.bindIp();
    const storageLimit = await databaseWritableLayerLimit(this.runtime, log);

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
      labels: { [DB_LABEL]: p.databaseId, "arcten.db.engine": p.engine },
      network: "bridge",
      cpuMillis: p.cpuMillis,
      memoryBytes: p.memoryBytes,
      ...storageLimit,
      ports: [{ container: cfg.containerPort, host: p.hostPort, protocol: "tcp", hostIp: bindIp }],
      // A named volume lets the image own its data directory (no host-uid mismatch).
      mounts: [{ source: dbVolumeName(p.databaseId), target: cfg.dataDir, readOnly: false }],
      capAdd: DB_CAPABILITIES,
      restartPolicy: p.start ? "unless-stopped" : "no",
      stopTimeoutSeconds: 30,
    });
    log(`Created ${p.engine} container (${p.image}, port ${p.hostPort})`, "system");
    if (p.volumeQuotaBytes != null) await this.applyDedicatedVolumeQuota(p.databaseId, p.volumeQuotaBytes, log);
    if (p.start) await this.runtime.start(id);
    return { containerId: id, bindIp };
  }

  async inspectBindAddress(p: { databaseId: string; serverId?: string; engine: DbEngine; hostPort: number }) {
    if (!ID.test(p.databaseId) || p.serverId && !ID.test(p.serverId) || !Number.isInteger(p.hostPort) || p.hostPort < 1 || p.hostPort > 65535) {
      throw new Error("Invalid database endpoint inspection request.");
    }
    const container = p.serverId ? await this.sharedContainer(p.serverId) : await this.container(p.databaseId);
    if (!container) throw new Error("The managed database container was not found on this node.");
    const inspect = await this.runtime.inspect(container.id);
    if (!inspect) throw new Error("Could not inspect the managed database container.");
    const containerPort = engineConfig(p.engine, { dbName: "postgres", username: "arcten", password: "unused" }).containerPort;
    const binding = inspect.hostPortBindings[`${containerPort}/tcp`]?.find((item) => item.hostPort === p.hostPort);
    if (!binding) throw new Error("The managed database's published host port could not be verified.");
    if (!isPrivateIpv4(binding.hostIp)) throw new Error("The database port is not bound to a private RFC1918 IPv4 address.");
    return { bindIp: binding.hostIp, hostPort: binding.hostPort };
  }

  /** Creates the per-node/per-engine container and its persistent server volume. */
  async provisionSharedServer(p: SharedDbServerParams, log: Log) {
    validateSharedServer(p);
    let bindIp = this.bindIp(p.bindIp);
    const storageLimit = await databaseWritableLayerLimit(this.runtime, log);
    if (!(await this.runtime.imageExists(p.image))) {
      log(`Pulling ${p.image}`, "system");
      await run("docker", ["pull", p.image], (t) => log(t, "stdout"), { timeoutMs: 600_000 });
    }
    const existing = await this.sharedContainer(p.serverId);
    if (!existing) {
      const bootstrapUser = p.engine === "mysql" || p.engine === "mariadb" ? "arcten_admin" : p.adminUsername;
      const cfg = engineConfig(p.engine, { dbName: "postgres", username: bootstrapUser, password: p.adminPassword });
      const containerId = await this.runtime.create({
        name: sharedDbContainerName(p.serverId), image: p.image, cmd: cfg.cmd, env: cfg.env,
        labels: { "arcten.db.server": p.serverId, "arcten.db.engine": p.engine, "arcten.db.mode": "shared" },
        network: "bridge", cpuMillis: p.cpuMillis, memoryBytes: p.memoryBytes, ...storageLimit,
        ports: [{ container: cfg.containerPort, host: p.hostPort, protocol: "tcp", hostIp: bindIp }],
        mounts: [{ source: dbVolumeName(p.serverId), target: cfg.dataDir, readOnly: false }], capAdd: DB_CAPABILITIES, restartPolicy: "unless-stopped", stopTimeoutSeconds: 60,
      });
      await applyDatabaseVolumeQuota("database_server", p.serverId, p.volumeQuotaBytes);
      await this.runtime.start(containerId);
      log(`Created shared ${p.engine} ${p.version} server`, "system");
    } else if (existing.state !== "running") {
      await applyDatabaseVolumeQuota("database_server", p.serverId, p.volumeQuotaBytes);
      await this.runtime.start(await this.withDbCapabilities(existing.id, log));
    } else {
      // Growth is safe to apply online; the privileged helper rejects any
      // attempt to lower an existing hard limit or target a different volume.
      await applyDatabaseVolumeQuota("database_server", p.serverId, p.volumeQuotaBytes);
    }
    const c = await this.sharedContainer(p.serverId);
    if (!c) throw new Error("Shared database server container was not created.");
    const inspect = await this.runtime.inspect(c.id);
    if (!inspect) throw new Error("Could not verify the shared database container's host binding.");
    const containerPort = engineConfig(p.engine, { dbName: "postgres", username: "arcten", password: "unused" }).containerPort;
    const binding = inspect.hostPortBindings[`${containerPort}/tcp`]?.find((item) => item.hostPort === p.hostPort);
    if (!binding) throw new Error("Could not verify the shared database container's host binding.");
    const actualIp = binding.hostIp;
    if (!isPrivateIpv4(actualIp) && !isLoopbackIpv4(actualIp)) {
      throw new Error("The existing shared database container is not bound to a private interface. Recreate it with a private database bind address before adding databases.");
    }
    bindIp = actualIp;
    await this.waitSharedReady(c.id, p.engine, log);
    return { serverId: p.serverId, containerId: c.id, bindIp };
  }

  /** Adds one isolated logical database/user to an existing shared engine server. */
  async createSharedInstance(p: SharedDbInstanceParams, log: Log) {
    validateSharedInstance(p);
    const c = await this.sharedContainer(p.serverId);
    if (!c || c.state !== "running") throw new Error("The shared database server is not running.");
    const sql = sharedCreateSql(p);
    try { await run("docker", sharedClientArgs(c.id, p.engine), () => {}, { timeoutMs: 60_000, input: sql }); }
    catch (error) { throw new Error(`Could not create the logical database: ${(error as Error).message.replaceAll(p.password, "[redacted]")}`); }
    log(`Created logical ${p.engine} database ${p.dbName}`, "system");
    return { databaseId: p.databaseId, serverId: p.serverId, created: true };
  }

  async dropSharedInstance(p: SharedDbInstanceParams, log: Log) {
    validateSharedInstance(p);
    const c = await this.sharedContainer(p.serverId);
    if (!c) return { databaseId: p.databaseId, dropped: true };
    // A stopped (or crashed) shared server can't run the DROP. Start it just for the cleanup and
    // put it back the way it was afterwards, so deleting one database never leaves the server running.
    // "restarting" is a crash loop, not a deliberate stop: once fixed, leave that one running.
    const wasStopped = c.state !== "running";
    const restoreStopped = wasStopped && c.state !== "restarting";
    let containerId = c.id;
    if (wasStopped) {
      log(`Shared ${p.engine} server is ${c.state}; starting it temporarily to remove ${p.dbName}`, "system");
      try {
        containerId = await this.withDbCapabilities(c.id, log);
        await this.runtime.start(containerId);
        await this.waitSharedReady(containerId, p.engine, log);
      } catch (error) {
        await this.runtime.stop(containerId, 60).catch(() => {});
        throw new Error(`Could not drop the logical database: the shared ${p.engine} server is stopped and didn't start (${(error as Error).message}). Start it from the node's databases page and try again.`);
      }
    }
    try {
      if (p.engine === "redis") {
        // Revoke the per-app user first so no connected client can keep writing
        // keys while its namespace is being removed. The operation is
        // idempotent: a retry after partial cleanup scans and removes the rest.
        await run("docker", sharedClientArgs(containerId, p.engine), () => {}, { timeoutMs: 60_000, input: sharedDropSql(p) });
        await deleteSharedRedisNamespace(containerId, p.dbName);
      } else {
        await run("docker", sharedClientArgs(containerId, p.engine), () => {}, { timeoutMs: 60_000, input: sharedDropSql(p) });
      }
    }
    catch (error) { throw new Error(`Could not drop the logical database: ${(error as Error).message.replaceAll(p.password, "[redacted]")}`); }
    finally { if (restoreStopped) await this.runtime.stop(containerId, 60).catch(() => {}); }
    log(`Dropped logical ${p.engine} database ${p.dbName}`, "system");
    return { databaseId: p.databaseId, dropped: true };
  }

  async sharedStatus(serverId: string): Promise<DbStatus> {
    if (!ID.test(serverId)) throw new Error("Invalid shared database server ID.");
    const c = await this.sharedContainer(serverId);
    if (!c) return { databaseId: serverId, state: "absent", cpuPercent: 0, memoryUsedBytes: 0, exitCode: 0, restartCount: 0 };
    const ins = await this.runtime.inspect(c.id);
    const usage = c.state === "running" ? await this.runtime.stats(c.id).catch(() => null) : null;
    return { databaseId: serverId, state: c.state, cpuPercent: usage?.cpuPercent ?? 0, memoryUsedBytes: usage?.memoryUsedBytes ?? 0, exitCode: ins?.state.exitCode ?? 0, restartCount: ins?.state.restartCount ?? 0 };
  }

  /** Changes a shared server's CPU and memory limits without restarting it, so its databases stay online. */
  async resizeSharedServer(serverId: string, cpuMillis: number, memoryBytes: number, log: Log) {
    if (!ID.test(serverId)) throw new Error("Invalid shared database server ID.");
    if (!Number.isSafeInteger(cpuMillis) || cpuMillis < 100 || cpuMillis > 32_000
      || !Number.isSafeInteger(memoryBytes) || memoryBytes < 64 * 1024 * 1024 || memoryBytes > 64 * 1024 * 1024 * 1024) {
      throw new Error("Invalid shared database server limits.");
    }
    const c = await this.sharedContainer(serverId);
    if (!c) throw new Error("The shared database server's container was not found on this node.");
    // Docker accepts a limit below what is in use, and the kernel then kills the server to make it fit.
    // A limit that isn't being lowered is safe, even on a server that is nearly full.
    const current = await this.runtime.inspect(c.id);
    if (!current) throw new Error("The shared database server's container was not found on this node.");
    const lowering = !current.memoryLimitBytes || memoryBytes < current.memoryLimitBytes;
    if (current.state.running && lowering) {
      const usage = await this.runtime.stats(c.id);
      if (!usage) throw new Error("Couldn't read how much memory the server is using, so its limit was not lowered. Try again.");
      const needed = Math.ceil(usage.memoryUsedBytes * MEMORY_HEADROOM);
      if (memoryBytes < needed) {
        const mib = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
        throw new Error(`The server is using ${mib(usage.memoryUsedBytes)} MiB of memory, so the limit can't go below ${mib(needed)} MiB without stopping it.`);
      }
    }
    await this.runtime.updateResources(c.id, { cpuMillis, memoryBytes });
    log(`Shared database server limits set to ${cpuMillis / 1000} vCPU and ${Math.round(memoryBytes / (1024 * 1024))} MiB`, "system");
    return { serverId, cpuMillis, memoryBytes };
  }

  async stopSharedServer(serverId: string) {
    if (!ID.test(serverId)) throw new Error("Invalid shared database server ID.");
    const c = await this.sharedContainer(serverId);
    if (!c) return { serverId, state: "absent" };
    await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
    if (c.state === "running" || c.state === "restarting") await this.runtime.stop(c.id, 60);
    const stopped = await this.sharedContainer(serverId);
    if (stopped?.state === "running") throw new Error("The shared database server did not stop.");
    return { serverId, state: stopped?.state ?? "absent" };
  }

  /** Captures the primary's final WAL position, then stops it for guarded automatic promotion. */
  async stopPostgresPrimaryAtWalLsn(serverId: string, adminUsername: string, adminPassword: string) {
    if (!ID.test(serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(adminUsername) || !adminPassword) throw new Error("Invalid PostgreSQL automatic failover request.");
    const c = await this.sharedContainer(serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL primary must be running to capture its final WAL position.");
    const env = { ...(process.env as Record<string, string>), PGPASSWORD: adminPassword };
    const walLsn = (await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", adminUsername, "-d", "postgres", "-c", "SELECT pg_current_wal_lsn()"], () => {}, {
      capture: true, timeoutMs: 15_000, env,
    })).trim();
    if (!/^[0-9A-F]+\/[0-9A-F]+$/i.test(walLsn)) throw new Error("PostgreSQL did not return a valid final WAL position; automatic promotion was not started.");
    await this.runtime.setRestartPolicy(c.id, "no").catch(() => {});
    try {
      await this.runtime.stop(c.id, 60);
      const stopped = await this.sharedContainer(serverId);
      if (!stopped || stopped.state === "running" || stopped.state === "restarting") throw new Error("The PostgreSQL primary did not stop after its final WAL position was captured.");
      return { serverId, state: stopped.state, walLsn };
    } catch (error) {
      // A failed acknowledgement must not leave a reachable primary stopped while failover is blocked.
      await this.runtime.setRestartPolicy(c.id, "unless-stopped").catch(() => {});
      await this.runtime.start(c.id).catch(() => {});
      throw new Error(`Could not confirm the PostgreSQL primary stopped at its final WAL checkpoint; a restart was attempted. ${(error as Error).message}`);
    }
  }

  async startSharedServer(serverId: string, waitReady = false, log: Log = () => {}) {
    if (!ID.test(serverId)) throw new Error("Invalid shared database server ID.");
    const c = await this.sharedContainer(serverId);
    if (!c) throw new Error("The shared database server is absent.");
    const id = await this.withDbCapabilities(c.id, log);
    await this.runtime.setRestartPolicy(id, "unless-stopped");
    if (c.state !== "running" || id !== c.id) await this.runtime.start(id);
    return { serverId, state: "running", ready: waitReady ? await this.readyAfterStart(id, log) : null };
  }

  /**
   * Database containers created before DB_CAPABILITIES existed crash-loop on start. Recreate them
   * (same config and volume) with the capabilities, once, and return the container to use.
   */
  private async withDbCapabilities(containerId: string, log: Log): Promise<string> {
    const ins = await this.runtime.inspect(containerId);
    const missing = DB_CAPABILITIES.filter((cap) => !(ins?.capAdd ?? []).includes(cap));
    if (!ins?.capAdd || !missing.length || !this.runtime.recreateWithCapabilities) return containerId;
    log(`Recreating the database container with the capabilities its image needs (${missing.join(", ")}); data volume unchanged`, "system");
    return this.runtime.recreateWithCapabilities(containerId, DB_CAPABILITIES);
  }

  /** Waits until a just-started database accepts connections (used to start databases before the apps that need them). */
  private async readyAfterStart(containerId: string, log: Log): Promise<boolean> {
    const engine = (await this.runtime.inspect(containerId))?.labels["arcten.db.engine"] as DbEngine | undefined;
    if (!engine || !["postgres", "mysql", "mariadb", "redis"].includes(engine)) return false;
    try { await this.waitSharedReady(containerId, engine, log); return true; }
    catch (error) { log(`Database didn't report ready: ${(error as Error).message}`, "stderr"); return false; }
  }

  async sharedPostgresSize(serverId: string, adminUsername: string, adminPassword: string) {
    if (!ID.test(serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(adminUsername) || !adminPassword) throw new Error("Invalid PostgreSQL size request.");
    const c = await this.sharedContainer(serverId);
    if (!c || c.state !== "running") throw new Error("The shared PostgreSQL server is not running.");
    const raw = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", adminUsername, "-d", "postgres", "-c", "SELECT coalesce(sum(pg_database_size(datname)), 0) FROM pg_database WHERE datallowconn AND NOT datistemplate"], () => {}, {
      capture: true, timeoutMs: 30_000, env: { ...(process.env as Record<string, string>), PGPASSWORD: adminPassword },
    });
    const sizeBytes = Number(raw.trim());
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new Error("PostgreSQL returned an invalid server data size.");
    return { serverId, sizeBytes };
  }

  async postgresPrimaryReplicationStatus(serverId: string, adminUsername: string, adminPassword: string, slotName: string) {
    if (!ID.test(serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(adminUsername) || !/^[a-z0-9_]{1,63}$/.test(slotName) || !adminPassword) throw new Error("Invalid PostgreSQL replication status request.");
    const c = await this.sharedContainer(serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL primary server is not running.");
    const raw = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-F", "|", "-U", adminUsername, "-d", "postgres", "-c",
      `SELECT state, coalesce(pg_wal_lsn_diff(sent_lsn, replay_lsn)::bigint, 0) FROM pg_stat_replication WHERE slot_name = '${quoteSqlLiteral(slotName)}'`], () => {}, {
      capture: true, timeoutMs: 15_000, env: { ...(process.env as Record<string, string>), PGPASSWORD: adminPassword },
    });
    const [state, lag] = raw.trim().split("|");
    const lagBytes = Number(lag);
    return { serverId, state: state ?? "disconnected", lagBytes: Number.isSafeInteger(lagBytes) && lagBytes >= 0 ? lagBytes : null };
  }

  /** Enables a narrowly scoped physical replication user and slot on a shared PostgreSQL primary. */
  async configurePostgresPrimaryReplication(p: PostgresPrimaryReplicationParams, log: Log) {
    if (!ID.test(p.serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.adminUsername) || !p.adminPassword || !isPrivateIpv4(p.targetAddress) || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.replicationUsername) || !/^[a-z0-9_]{1,63}$/.test(p.slotName) || !p.replicationPassword) throw new Error("Invalid PostgreSQL replication settings.");
    const c = await this.sharedContainer(p.serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL primary server is not running.");
    const env = { ...(process.env as Record<string, string>), PGPASSWORD: p.adminPassword };
    const preflight = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", p.adminUsername, "-d", "postgres", "-c", "SELECT current_setting('wal_level') || '|' || current_setting('max_wal_senders')"], () => {}, { capture: true, timeoutMs: 15_000, env });
    const [walLevel, maxSenders] = preflight.trim().split("|");
    if ((walLevel !== "replica" && walLevel !== "logical") || Number(maxSenders) < 1) throw new Error(`PostgreSQL replication prerequisites aren't met (wal_level=${walLevel ?? "unknown"}, max_wal_senders=${maxSenders ?? "unknown"}).`);
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-v", "ON_ERROR_STOP=1", "-U", p.adminUsername, "-d", "postgres", "-c", "ALTER SYSTEM SET max_slot_wal_keep_size = '4096MB'"], () => {}, { timeoutMs: 15_000, env });
    const role = quoteSqlIdentifier(p.replicationUsername);
    const password = quoteSqlLiteral(p.replicationPassword);
    const hbaRule = `host replication ${p.replicationUsername} ${p.targetAddress}/32 scram-sha-256 # arcten-replication:${p.serverId}`;
    const sql = `DO $arcten$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${quoteSqlLiteral(p.replicationUsername)}') THEN ALTER ROLE ${role} WITH LOGIN REPLICATION PASSWORD '${password}'; ELSE CREATE ROLE ${role} WITH LOGIN REPLICATION PASSWORD '${password}'; END IF; IF NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${quoteSqlLiteral(p.slotName)}') THEN PERFORM pg_create_physical_replication_slot('${quoteSqlLiteral(p.slotName)}'); END IF; END $arcten$;`;
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-v", "ON_ERROR_STOP=1", "-U", p.adminUsername, "-d", "postgres", "-c", sql], () => {}, {
      timeoutMs: 30_000, env,
    });
    const hba = "/var/lib/postgresql/data/pgdata/pg_hba.conf";
    const command = `grep -Fqx ${shellQuote(hbaRule)} ${shellQuote(hba)} || printf '%s\\n' ${shellQuote(hbaRule)} >> ${shellQuote(hba)}; psql -v ON_ERROR_STOP=1 -U ${shellQuote(p.adminUsername)} -d postgres -c 'SELECT pg_reload_conf()'`;
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "sh", "-lc", command], () => {}, { timeoutMs: 30_000, env });
    const wal = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", p.adminUsername, "-d", "postgres", "-c", "SHOW wal_level"], () => {}, {
      capture: true, timeoutMs: 15_000, env,
    });
    if (wal.trim() !== "replica" && wal.trim() !== "logical") throw new Error(`PostgreSQL wal_level is ${wal.trim() || "unknown"}; physical replication requires replica or logical.`);
    log(`Configured PostgreSQL physical replication for peer ${p.targetAddress}`, "system");
    return { ready: true, slotName: p.slotName, walLevel: wal.trim() };
  }

  /** Removes only the replication role, inactive slot, and tagged pg_hba rule for one failed standby. */
  async removePostgresPrimaryReplication(p: PostgresPrimaryReplicationParams, log: Log) {
    if (!ID.test(p.serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.adminUsername) || !p.adminPassword || !isPrivateIpv4(p.targetAddress) || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.replicationUsername) || !/^[a-z0-9_]{1,63}$/.test(p.slotName)) throw new Error("Invalid PostgreSQL replication cleanup settings.");
    const c = await this.sharedContainer(p.serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL primary must be running to safely remove its replication configuration.");
    const env = { ...(process.env as Record<string, string>), PGPASSWORD: p.adminPassword };
    const active = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", p.adminUsername, "-d", "postgres", "-c",
      `SELECT coalesce(active, false) FROM pg_replication_slots WHERE slot_name = '${quoteSqlLiteral(p.slotName)}'`], () => {}, { capture: true, timeoutMs: 15_000, env });
    if (active.trim() === "t") throw new Error("The replication slot is still active; refusing to detach a connected standby.");
    const sql = `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${quoteSqlLiteral(p.slotName)}'; DROP ROLE IF EXISTS ${quoteSqlIdentifier(p.replicationUsername)};`;
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-v", "ON_ERROR_STOP=1", "-U", p.adminUsername, "-d", "postgres", "-c", sql], () => {}, { timeoutMs: 30_000, env });
    const hba = "/var/lib/postgresql/data/pgdata/pg_hba.conf";
    const marker = `# arcten-replication:${p.serverId}`;
    const command = `if grep -Fq ${shellQuote(marker)} ${shellQuote(hba)}; then tmp=$(mktemp); grep -Fv ${shellQuote(marker)} ${shellQuote(hba)} > "$tmp"; cat "$tmp" > ${shellQuote(hba)}; rm -f "$tmp"; fi; psql -v ON_ERROR_STOP=1 -U ${shellQuote(p.adminUsername)} -d postgres -c 'SELECT pg_reload_conf()'`;
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "sh", "-lc", command], () => {}, { timeoutMs: 30_000, env });
    log(`Removed PostgreSQL replication configuration for standby ${p.slotName}`, "system");
    return { removed: true };
  }

  /** Deletes a standby's own container and volume. The primary is never touched. */
  async discardPostgresReplica(serverId: string, log: Log) {
    if (!ID.test(serverId)) throw new Error("Invalid PostgreSQL standby server ID.");
    const existing = await this.sharedContainer(serverId);
    if (existing) {
      const inspect = await this.runtime.inspect(existing.id);
      if (inspect?.labels["arcten.db.replica"] !== serverId) throw new Error("Refusing to remove a shared database container that isn't labelled as this standby.");
      await this.runtime.setRestartPolicy(existing.id, "no").catch(() => {});
      if (inspect.state.running || existing.state === "restarting") await this.runtime.stop(existing.id, 60);
      await this.runtime.remove(existing.id);
    }
    const volume = dbVolumeName(serverId);
    const listed = await run("docker", ["volume", "ls", "-q"], () => {}, { capture: true, timeoutMs: 15_000 });
    if (listed.trim().split(/\r?\n/).includes(volume)) await run("docker", ["volume", "rm", volume], () => {}, { timeoutMs: 30_000 });
    rmSync(path.join(this.stateDir, "database-replication", serverId), { recursive: true, force: true });
    log("Removed the failed PostgreSQL standby container and its private data volume", "system");
    return { serverId, removed: true };
  }

  /** Seeds a fresh standby volume with pg_basebackup, then runs it in hot-standby mode. */
  async provisionPostgresReplica(p: PostgresReplicaParams, log: Log) {
    if (!ID.test(p.serverId) || !isPrivateIpv4(p.sourceAddress) || !isPrivateIpv4(p.bindIp) || !Number.isInteger(p.sourcePort) || p.sourcePort < 1024 || p.sourcePort > 65535 || !Number.isInteger(p.hostPort) || p.hostPort < 1024 || p.hostPort > 65535 || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.sourceUsername) || !/^[a-z_][a-z0-9_]{0,62}$/.test(p.replicationUsername) || !/^[a-z0-9_]{1,63}$/.test(p.slotName) || !/^[\w.\-/:@]+$/.test(p.image)) throw new Error("Invalid PostgreSQL standby settings.");
    if (!p.replicationPassword || p.memoryBytes < 64 * 1024 * 1024 || !Number.isSafeInteger(p.volumeQuotaBytes) || p.volumeQuotaBytes < 64 * 1024 * 1024 || p.volumeQuotaBytes > DB_VOLUME_QUOTA_MAX_BYTES) throw new Error("PostgreSQL standby credentials or resources are invalid.");
    const existing = await this.sharedContainer(p.serverId);
    if (existing?.state === "running") {
      await this.waitReplicaStreaming(existing.id, p.sourceUsername, log);
      return { serverId: p.serverId, containerId: existing.id, state: "streaming", alreadyProvisioned: true };
    }
    if (existing) throw new Error("A stopped PostgreSQL standby container already exists; refusing to replace its data volume.");
    if (!(await this.runtime.imageExists(p.image))) {
      log(`Pulling ${p.image}`, "system");
      await run("docker", ["pull", p.image], (text) => log(text, "stdout"), { timeoutMs: 600_000 });
    }
    const secretDir = path.join(this.stateDir, "database-replication", p.serverId);
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const passFile = path.join(secretDir, "pgpass");
    const passLine = `${p.sourceAddress}:${p.sourcePort}:replication:${p.replicationUsername}:${p.replicationPassword.replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`;
    writeFileSync(passFile, passLine, { mode: 0o600 });
    const pgdata = "/var/lib/postgresql/data/pgdata";
    const script = `set -eu; cp /run/arcten/pgpass /var/lib/postgresql/.pgpass; chown postgres:postgres /var/lib/postgresql/.pgpass; chmod 600 /var/lib/postgresql/.pgpass; if [ ! -s ${shellQuote(`${pgdata}/PG_VERSION`)} ]; then pg_basebackup -D ${shellQuote(pgdata)} -h ${shellQuote(p.sourceAddress)} -p ${p.sourcePort} -U ${shellQuote(p.replicationUsername)} -Fp -Xs -P -R -S ${shellQuote(p.slotName)}; fi; chown -R postgres:postgres ${shellQuote(pgdata)}; exec gosu postgres postgres -D ${shellQuote(pgdata)} -c hot_standby=on`;
    const storageLimit = await databaseWritableLayerLimit(this.runtime, log);
    const id = await this.runtime.create({
      name: sharedDbContainerName(p.serverId), image: p.image, entrypoint: ["/bin/sh"], cmd: ["-lc", script],
      env: { PGDATA: pgdata, POSTGRES_USER: p.sourceUsername, PGPASSFILE: "/var/lib/postgresql/.pgpass" },
      labels: { "arcten.db.server": p.serverId, "arcten.db.engine": "postgres", "arcten.db.mode": "shared", "arcten.db.replica": p.serverId },
      network: "bridge", cpuMillis: p.cpuMillis, memoryBytes: p.memoryBytes, ...storageLimit,
      ports: [{ container: 5432, host: p.hostPort, protocol: "tcp", hostIp: p.bindIp }],
      mounts: [{ source: dbVolumeName(p.serverId), target: "/var/lib/postgresql/data", readOnly: false }, { source: passFile, target: "/run/arcten/pgpass", readOnly: true }],
      user: "0:0", capAdd: ["CHOWN", "SETUID", "SETGID"], restartPolicy: "unless-stopped", stopTimeoutSeconds: 60,
    });
    try {
      await applyDatabaseVolumeQuota("database_server", p.serverId, p.volumeQuotaBytes);
      await this.runtime.start(id);
      await this.waitSharedReady(id, "postgres", log);
      await this.waitReplicaStreaming(id, p.sourceUsername, log);
    } catch (error) {
      // Preserve a seeded standby volume if connectivity is interrupted. The
      // operator can retry after restoring the overlay; never discard copied data.
      if (!(await this.runtime.inspect(id).catch(() => null))?.state.running) await this.runtime.remove(id).catch(() => {});
      throw error;
    }
    log(`Seeded PostgreSQL standby from ${p.sourceAddress}:${p.sourcePort}`, "system");
    return { serverId: p.serverId, containerId: id, state: "streaming" };
  }

  private async waitReplicaStreaming(containerId: string, adminUsername: string, log: Log) {
    log("Waiting for PostgreSQL standby to receive WAL", "system");
    const deadline = Date.now() + 120_000;
    let lastError = "no WAL receiver is active";
    while (Date.now() < deadline) {
      try {
        const status = await run("docker", ["exec", containerId, "psql", "-At", "-U", adminUsername, "-d", "postgres", "-c", "SELECT status FROM pg_stat_wal_receiver"], () => {}, { capture: true, timeoutMs: 10_000 });
        if (status.trim() === "streaming") return;
        lastError = status.trim() ? `WAL receiver status is ${status.trim()}` : "no WAL receiver is active";
      } catch (error) { lastError = (error as Error).message.slice(0, 300); }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new Error(`PostgreSQL standby did not start streaming within 120 seconds (${lastError}).`);
  }

  async promotePostgresReplica(serverId: string, adminUsername: string, adminPassword: string) {
    if (!ID.test(serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(adminUsername) || !adminPassword) throw new Error("Invalid PostgreSQL promotion request.");
    const c = await this.sharedContainer(serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL standby server is not running.");
    const env = { ...(process.env as Record<string, string>), PGPASSWORD: adminPassword };
    const before = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", adminUsername, "-d", "postgres", "-c", "SELECT pg_is_in_recovery()"], () => {}, { capture: true, timeoutMs: 15_000, env });
    if (before.trim() !== "t") throw new Error("This PostgreSQL server is not in recovery; refusing to promote it as a standby.");
    await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-v", "ON_ERROR_STOP=1", "-U", adminUsername, "-d", "postgres", "-c", "SELECT pg_promote(true, 60)"], () => {}, { timeoutMs: 75_000, env });
    const after = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-U", adminUsername, "-d", "postgres", "-c", "SELECT pg_is_in_recovery()"], () => {}, { capture: true, timeoutMs: 15_000, env });
    if (after.trim() !== "f") throw new Error("PostgreSQL did not leave recovery after promotion.");
    return { serverId, state: "primary" };
  }

  async checkPostgresReplicaReady(serverId: string, adminUsername: string, adminPassword: string, expectedWalLsn?: string) {
    if (!ID.test(serverId) || !/^[a-z_][a-z0-9_]{0,62}$/.test(adminUsername) || !adminPassword) throw new Error("Invalid PostgreSQL replica readiness request.");
    if (expectedWalLsn != null && !/^[0-9A-F]+\/[0-9A-F]+$/i.test(expectedWalLsn)) throw new Error("Invalid PostgreSQL primary WAL checkpoint.");
    const c = await this.sharedContainer(serverId);
    if (!c || c.state !== "running") throw new Error("The PostgreSQL standby server is not running.");
    const env = { ...(process.env as Record<string, string>), PGPASSWORD: adminPassword };
    const caughtUpExpr = expectedWalLsn
      ? `coalesce(pg_wal_lsn_diff(pg_last_wal_replay_lsn(), '${expectedWalLsn}') >= 0, false)`
      : "coalesce(pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn(), false)";
    const raw = await run("docker", ["exec", "-e", "PGPASSWORD", c.id, "psql", "-At", "-F", "|", "-U", adminUsername, "-d", "postgres", "-c",
      `SELECT pg_is_in_recovery(), ${caughtUpExpr}`], () => {}, { capture: true, timeoutMs: 15_000, env });
    const [recovering, caughtUp] = raw.trim().split("|");
    return { serverId, inRecovery: recovering === "t", caughtUp: caughtUp === "t", ...(expectedWalLsn ? { expectedWalLsn } : {}) };
  }

  /** Creates a consistent logical dump and uploads only the compressed artifact off-node. */
  async backup(p: DatabaseBackupParams, log: Log) {
    validateBackup(p);
    if (p.engine === "redis" && p.keyPrefix === undefined) throw new Error("Redis backups require an explicit key scope.");
    const container = p.serverId ? await this.sharedContainer(p.serverId) : await this.container(p.databaseId);
    if (!container || container.state !== "running") throw new Error("The database server must be running to take a backup.");
    if (!p.remote.key || !p.remote.uploadUrl) throw new Error("Off-node database backup storage is not configured.");
    const dir = mkdtempSync(path.join(tmpdir(), "arcten-db-backup-"));
    const file = path.join(dir, `${p.backupId}.sql.gz`);
    try {
      log(`Creating logical ${p.engine} backup`, "system");
      if (p.engine === "redis") await createRedisBackup(container.id, p, file);
      else {
        const dump = databaseDumpArgs(container.id, p);
        await commandToGzipFile("docker", dump.args, dump.env, file, 3_600_000);
      }
      const sha256 = await hashFile(file);
      const sizeBytes = statSync(file).size;
      log("Uploading database backup off-node", "system");
      await putRemoteBackup(p.remote.uploadUrl, file, sizeBytes);
      return { sizeBytes, sha256, storageKey: p.remote.key };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  /** Verifies the object checksum before applying its logical dump to this database. */
  async restore(p: DatabaseRestoreParams, log: Log) {
    validateBackup(p);
    if (p.engine === "redis" && p.keyPrefix === undefined) throw new Error("Redis restore requires an explicit key scope.");
    const container = p.serverId ? await this.sharedContainer(p.serverId) : await this.container(p.databaseId);
    if (!container || container.state !== "running") throw new Error("The target database server must be running before restore.");
    if (!p.remote.key || !p.remote.downloadUrl) throw new Error("This backup has no reachable off-node copy.");
    const dir = mkdtempSync(path.join(tmpdir(), "arcten-db-restore-"));
    const file = path.join(dir, `${p.backupId}.sql.gz`);
    try {
      log("Downloading off-node database backup", "system");
      await getRemoteBackup(p.remote.downloadUrl, file);
      if (await hashFile(file) !== p.sha256) throw new Error("Database backup checksum doesn't match; refusing to restore a damaged archive.");
      log("Applying logical database restore", "system");
      if (p.engine === "redis") await restoreRedisBackup(container.id, p, file);
      else {
        await applyLogicalDump(container.id, p, file, dir);
      }
      return { databaseId: p.databaseId, restored: true, sha256: p.sha256 };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  /**
   * Copies an external database into this one. The source is dumped completely before the target is
   * touched, using the client tools in the target's own container. Tables (or keys) with the same
   * name are replaced; anything else in the target stays.
   */
  async importExternal(p: DatabaseImportParams, log: Log) {
    const target: DatabaseTargetParams = { ...p, backupId: p.databaseId };
    validateBackup(target);
    const source = validateImportSource(p.engine, p.source);
    if (p.engine === "redis" && p.serverId && !p.keyPrefix) throw new Error("Redis imports into a shared server require a key prefix.");
    const container = p.serverId ? await this.sharedContainer(p.serverId) : await this.container(p.databaseId);
    if (!container || container.state !== "running") throw new Error("The database server must be running to import data.");
    const dir = mkdtempSync(path.join(tmpdir(), "arcten-db-import-"));
    const file = path.join(dir, "source.gz");
    try {
      log(`Copying data from ${source.host}`, "system");
      try {
        if (p.engine === "redis") {
          await createRedisBackup(container.id, { ...target, serverId: undefined, username: source.username, password: source.password, keyPrefix: "" }, file, redisSourceArgs(source));
        } else {
          const dump = importDumpArgs(container.id, p.engine, source);
          await commandToGzipFile("docker", dump.args, dump.env, file, IMPORT_TIMEOUT_MS, p.engine === "postgres" ? undefined : stripDefiners());
        }
      } catch (error) {
        throw new Error(`Could not copy the source database, so nothing was changed: ${(error as Error).message}`);
      }
      log("Loading the data into this database", "system");
      if (p.engine === "redis") await restoreRedisBackup(container.id, { ...target, sourceKeyPrefix: "" } as DatabaseTargetParams, file);
      else await applyLogicalDump(container.id, target, file, dir, IMPORT_TIMEOUT_MS);
      return { databaseId: p.databaseId, imported: true };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  async deleteBackup(p: DatabaseBackupDeleteParams) {
    if (!p.remote.key || !p.remote.deleteUrl) throw new Error("Off-node database backup delete instructions are incomplete.");
    await deleteRemoteBackup(p.remote.deleteUrl);
    return { deleted: true };
  }

  private async sharedContainer(serverId: string) {
    const list = await this.runtime.listByLabel(`arcten.db.server=${serverId}`);
    return list[0] ?? null;
  }

  private async waitSharedReady(containerId: string, engine: DbEngine, log: Log) {
    const checks: Record<DbEngine, string[]> = {
      postgres: ["sh", "-lc", 'until pg_isready -U "$POSTGRES_USER" -d postgres; do sleep 1; done'],
      // Sign in over TCP. "ping" succeeds even when the login is refused, and first-time setup runs a
      // temporary server on the socket only, before the root password is set.
      mysql: ["sh", "-lc", 'until MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -h127.0.0.1 -uroot -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done'],
      mariadb: ["sh", "-lc", 'until MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -h127.0.0.1 -uroot -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done'],
      redis: ["sh", "-lc", 'until redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG; do sleep 1; done'],
    };
    log("Waiting for shared database server readiness", "system");
    await run("docker", ["exec", containerId, ...checks[engine]], (t) => log(t, "stdout"), { timeoutMs: 120_000 });
  }

  async start(databaseId: string, waitReady = false, log: Log = () => {}) {
    const c = await this.container(databaseId);
    if (!c) throw new Error("This database hasn't been set up on the node yet.");
    const id = await this.withDbCapabilities(c.id, log);
    await this.runtime.setRestartPolicy(id, "unless-stopped");
    await this.runtime.start(id);
    return { containerId: id, ready: waitReady ? await this.readyAfterStart(id, log) : null };
  }

  async applySharedVolumeQuota(serverId: string, volumeQuotaBytes: number, log: Log) {
    if (!ID.test(serverId) || !Number.isSafeInteger(volumeQuotaBytes) || volumeQuotaBytes < 64 * 1024 * 1024 || volumeQuotaBytes > DB_VOLUME_QUOTA_MAX_BYTES) {
      throw new Error("Invalid shared database volume quota request.");
    }
    await applyDatabaseVolumeQuota("database_server", serverId, volumeQuotaBytes);
    log(`Applied the shared database-server XFS quota (${volumeQuotaBytes} bytes and 10,000,000 inodes).`, "system");
    return { serverId, volumeQuotaBytes };
  }

  async applyDedicatedVolumeQuota(databaseId: string, volumeQuotaBytes: number, log: Log) {
    if (!ID.test(databaseId) || !Number.isSafeInteger(volumeQuotaBytes) || volumeQuotaBytes < 64 * 1024 * 1024 || volumeQuotaBytes > DB_VOLUME_QUOTA_MAX_BYTES) {
      throw new Error("Invalid dedicated database volume quota request.");
    }
    await applyDatabaseVolumeQuota("database", databaseId, volumeQuotaBytes);
    log(`Applied the dedicated database XFS quota (${volumeQuotaBytes} bytes and 10,000,000 inodes).`, "system");
    return { databaseId, volumeQuotaBytes };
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

function validateSharedServer(p: SharedDbServerParams) {
  if (!/^[0-9a-f-]{36}$/.test(p.serverId)) throw new Error("Invalid shared database server ID.");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.slug)) throw new Error("Invalid shared database server slug.");
  if (!/^[\w.\-/:@]+$/.test(p.image)) throw new Error("Invalid database server image.");
  if (!Number.isInteger(p.hostPort) || p.hostPort < 1 || p.hostPort > 65535) throw new Error("Invalid database server port.");
  if (!p.adminUsername || !p.adminPassword) throw new Error("Shared database administrator credentials are missing.");
  if (!Number.isSafeInteger(p.volumeQuotaBytes) || p.volumeQuotaBytes < 64 * 1024 * 1024 || p.volumeQuotaBytes > DB_VOLUME_QUOTA_MAX_BYTES) throw new Error("Invalid shared database volume quota.");
}

function validateSharedInstance(p: SharedDbInstanceParams) {
  if (!/^[0-9a-f-]{36}$/.test(p.serverId) || !/^[0-9a-f-]{36}$/.test(p.databaseId)) throw new Error("Invalid shared database instance ID.");
  for (const [label, value] of [["Database name", p.dbName], ["Username", p.username]] as const) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(value)) throw new Error(`Invalid ${label.toLowerCase()}.`);
  }
  if (!p.password) throw new Error("The logical database password is missing.");
}

function sharedClientArgs(containerId: string, engine: DbEngine): string[] {
  const client: Record<DbEngine, string[]> = {
    postgres: ["sh", "-lc", 'PGPASSWORD="$POSTGRES_PASSWORD" psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres'],
    mysql: ["sh", "-lc", 'mysql --user=root --password="$MYSQL_ROOT_PASSWORD"'],
    mariadb: ["sh", "-lc", 'mariadb --user=root --password="$MARIADB_ROOT_PASSWORD"'],
    redis: ["sh", "-lc", 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning'],
  };
  return ["exec", "-i", containerId, ...client[engine]];
}

const pgIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sqlLiteral = (s: string) => `'${s.replace(/'/g, "''").replace(/\\/g, "\\\\")}'`;
const mysqlIdent = (s: string) => `\`${s.replace(/`/g, "``")}\``;

function sharedCreateSql(p: SharedDbInstanceParams): string {
  if (p.engine === "postgres") {
    return `DO $arcten$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${sqlLiteral(p.username)}) THEN CREATE ROLE ${pgIdent(p.username)} LOGIN PASSWORD ${sqlLiteral(p.password)}; END IF; END $arcten$;\nALTER ROLE ${pgIdent(p.username)} WITH LOGIN PASSWORD ${sqlLiteral(p.password)};\nSELECT format('CREATE DATABASE %I OWNER %I', ${sqlLiteral(p.dbName)}, ${sqlLiteral(p.username)}) WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${sqlLiteral(p.dbName)}) \\gexec\n`;
  }
  if (p.engine === "mysql" || p.engine === "mariadb") {
    return `CREATE DATABASE IF NOT EXISTS ${mysqlIdent(p.dbName)};\nCREATE USER IF NOT EXISTS '${p.username}'@'%' IDENTIFIED BY ${sqlLiteral(p.password)};\nALTER USER '${p.username}'@'%' IDENTIFIED BY ${sqlLiteral(p.password)};\nGRANT ALL PRIVILEGES ON ${mysqlIdent(p.dbName)}.* TO '${p.username}'@'%';\nFLUSH PRIVILEGES;\n`;
  }
  // Redis 7 ACL command categories include server-wide operations such as
  // FLUSHDB/FLUSHALL and commands that can interrupt other tenants. Keep the
  // app-facing data, scripting, transaction, and pub/sub categories, but deny
  // operations whose scope is the shared server rather than this key prefix.
  return `ACL SETUSER ${p.username} reset on >${p.password} ~${p.dbName}:* &${p.dbName}:* +@read +@write +@connection +@transaction +@scripting +@pubsub +ping -flushdb -flushall -swapdb -migrate -script|flush -script|kill -script|debug -function -client|kill -client|unblock -client|pause -client|unpause -pubsub|channels -pubsub|numsub -pubsub|numpat -pubsub|shardchannels -pubsub|shardnumsub\n`;
}

function sharedDropSql(p: SharedDbInstanceParams): string {
  if (p.engine === "postgres") return `DROP DATABASE IF EXISTS ${pgIdent(p.dbName)} WITH (FORCE);\nDROP ROLE IF EXISTS ${pgIdent(p.username)};\n`;
  if (p.engine === "mysql" || p.engine === "mariadb") return `DROP DATABASE IF EXISTS ${mysqlIdent(p.dbName)};\nDROP USER IF EXISTS '${p.username}'@'%';\n`;
  return `ACL DELUSER ${p.username}\n`;
}

async function deleteSharedRedisNamespace(containerId: string, dbName: string) {
  const script = "local page=redis.call('SCAN',ARGV[1],'MATCH',ARGV[2],'COUNT',500); for _,key in ipairs(page[2]) do redis.call('UNLINK',key) end; return {page[1],#page[2]}";
  const pattern = `${dbName}:*`;
  let cursor = "0";
  let scans = 0;
  do {
    if (scans++ >= 1_000_000) throw new Error("Redis namespace cleanup exceeded its scan limit.");
    const output = await run("docker", [
      "exec", "-i", containerId, "sh", "-lc", 'redis-cli --raw --no-auth-warning -a "$REDIS_PASSWORD" "$@"', "--",
      "EVAL", script, "0", cursor, pattern,
    ], () => {}, { capture: true, timeoutMs: 60_000 });
    const [next, removed] = output.trim().split(/\r?\n/);
    if (!next || !/^\d+$/.test(next) || !removed || !/^\d+$/.test(removed)) throw new Error("Redis namespace cleanup returned an invalid scan result.");
    cursor = next;
  } while (cursor !== "0");
}

function validateBackup(p: Pick<DatabaseBackupParams, "databaseId" | "serverId" | "backupId" | "dbName" | "username" | "password">) {
  if (!ID.test(p.databaseId) || p.serverId && !ID.test(p.serverId) || !ID.test(p.backupId)) throw new Error("Invalid database backup identifier.");
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(p.dbName) || !/^[a-z_][a-z0-9_]{0,62}$/i.test(p.username)) throw new Error("Invalid database backup credentials.");
  if (!p.password) throw new Error("The database password is missing.");
}

type DatabaseTargetParams = Pick<DatabaseBackupParams, "databaseId" | "serverId" | "engine" | "dbName" | "username" | "password" | "keyPrefix" | "backupId">;

/** Every key that matches. "redis-cli --scan" can't be used: it prints keys raw even with --json, so a key with a line break would split. */
async function listRedisKeys(containerId: string, username: string, pattern: string, env: Record<string, string>, connection: string[] = []): Promise<string[]> {
  const keys = new Set<string>();
  let cursor = "0";
  do {
    const raw = await run("docker", ["exec", "-e", "REDISCLI_AUTH", containerId, "redis-cli", ...connection, "--json", "--user", username, "SCAN", cursor, "MATCH", pattern, "COUNT", "1000"], () => {}, { capture: true, timeoutMs: 60_000, env });
    let page: unknown;
    try { page = JSON.parse(raw); } catch { throw new Error(`Redis couldn't list its keys: ${raw.trim().slice(0, 300) || "no answer"}`); }
    if (!Array.isArray(page) || !Array.isArray(page[1])) throw new Error(`Redis couldn't list its keys: ${raw.trim().slice(0, 300)}`);
    cursor = String(page[0]);
    for (const key of page[1] as unknown[]) keys.add(String(key));
  } while (cursor !== "0");
  return [...keys];
}

/** Base64 of a DUMP payload: a type byte, the value, then a 10-byte version and checksum that Redis verifies on RESTORE. */
const REDIS_DUMP = /^[A-Za-z0-9+/]{15,}={0,2}$/;

async function createRedisBackup(containerId: string, p: DatabaseTargetParams, file: string, connection: string[] = []) {
  const prefix = p.keyPrefix ?? "";
  if (p.serverId && !prefix.endsWith(":")) throw new Error("Invalid Redis backup key prefix.");
  const env = { ...(process.env as Record<string, string>), REDISCLI_AUTH: p.password };
  const keys = await listRedisKeys(containerId, p.username, `${prefix}*`, env, connection);
  const rows = Readable.from((async function* () {
    for (const key of keys) {
      if (!key.startsWith(prefix)) throw new Error("Redis returned a key outside this database's namespace.");
      const keyEnv = { ...env, REDIS_KEY: key };
      const args = ["exec", "-e", "REDISCLI_AUTH", "-e", "REDIS_KEY", "-e", "REDIS_USER", containerId, "sh", "-lc", 'redis-cli "$@" -e --raw -D "" --user "$REDIS_USER" DUMP "$REDIS_KEY" | base64 | tr -d "\\n"', "sh", ...connection];
      const dump = await run("docker", args, () => {}, { capture: true, timeoutMs: 60_000, env: { ...keyEnv, REDIS_USER: p.username } });
      const ttlRaw = await run("docker", ["exec", "-e", "REDISCLI_AUTH", "-e", "REDIS_KEY", containerId, "redis-cli", ...connection, "--raw", "--user", p.username, "PTTL", key], () => {}, { capture: true, timeoutMs: 60_000, env: keyEnv });
      const ttlMs = Number(ttlRaw.trim());
      if (ttlMs === -2) continue; // Key expired between SCAN and DUMP.
      if (!ttlRaw.trim() || !Number.isInteger(ttlMs) || ttlMs < -1 || !REDIS_DUMP.test(dump.trim())) throw new Error("Redis couldn't export a key in this database's namespace.");
      yield `${JSON.stringify({ key: Buffer.from(key).toString("base64"), ttlMs, dump: dump.trim() })}\n`;
    }
  })());
  await pipeline(rows, createGzip(), createWriteStream(file, { mode: 0o600 }));
}

async function restoreRedisBackup(containerId: string, p: DatabaseTargetParams, file: string) {
  const prefix = p.keyPrefix ?? "";
  const sourcePrefix = "sourceKeyPrefix" in p && typeof p.sourceKeyPrefix === "string" ? p.sourceKeyPrefix : prefix;
  if (p.serverId && !prefix.endsWith(":")) throw new Error("Invalid target Redis key prefix.");
  if (sourcePrefix && !sourcePrefix.endsWith(":")) throw new Error("Invalid source Redis key prefix.");
  // Snapshot the target namespace first so an interrupted or malformed import
  // cannot leave the customer's existing keys deleted or partially replaced.
  const safetyDir = mkdtempSync(path.join(tmpdir(), "arcten-redis-before-restore-"));
  const safetyFile = path.join(safetyDir, "target.jsonl.gz");
  try {
    await createRedisBackup(containerId, { ...p, keyPrefix: prefix }, safetyFile);
    try {
      await applyRedisBackup(containerId, p, file, sourcePrefix, prefix);
    } catch (restoreError) {
      try { await applyRedisBackup(containerId, p, safetyFile, prefix, prefix); }
      catch (rollbackError) {
        throw new Error(`Redis restore failed and the target snapshot could not be fully restored: ${(rollbackError as Error).message}`);
      }
      throw restoreError;
    }
  } finally { rmSync(safetyDir, { recursive: true, force: true }); }
}

async function applyRedisBackup(containerId: string, p: DatabaseTargetParams, file: string, sourcePrefix: string, targetPrefix: string) {
  const env = { ...(process.env as Record<string, string>), REDISCLI_AUTH: p.password };
  await validateRedisBackupFile(file, sourcePrefix);
  const existing = await listRedisKeys(containerId, p.username, `${targetPrefix}*`, env);
  for (const key of existing) {
    if (!key.startsWith(targetPrefix)) throw new Error("Redis returned a key outside this database's namespace.");
    await run("docker", ["exec", "-e", "REDISCLI_AUTH", containerId, "redis-cli", "-e", "--user", p.username, "DEL", key], () => {}, { timeoutMs: 60_000, env });
  }
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) {
    const row = JSON.parse(line) as { key: string; ttlMs: number; dump: string };
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(row.key)) throw new Error("Redis backup contains an invalid key encoding.");
    const key = Buffer.from(row.key, "base64").toString();
    if (!key.startsWith(sourcePrefix) || !Number.isSafeInteger(row.ttlMs) || row.ttlMs < -1 || !REDIS_DUMP.test(row.dump)) throw new Error("Redis backup contains invalid or out-of-scope key data.");
    const targetKey = `${targetPrefix}${key.slice(sourcePrefix.length)}`;
    const ttl = Math.max(0, row.ttlMs);
    const args = ["exec", "-i", "-e", "REDISCLI_AUTH", "-e", "REDIS_KEY", "-e", "REDIS_TTL", "-e", "REDIS_USER", containerId, "sh", "-lc", 'base64 -d | redis-cli -e --raw --user "$REDIS_USER" -x RESTORE "$REDIS_KEY" "$REDIS_TTL"'];
    await run("docker", args, () => {}, { input: row.dump, timeoutMs: 60_000, env: { ...env, REDIS_KEY: targetKey, REDIS_TTL: String(ttl), REDIS_USER: p.username } });
  }
}

async function validateRedisBackupFile(file: string, prefix: string) {
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) {
    const row = JSON.parse(line) as { key: string; ttlMs: number; dump: string };
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(row.key)) throw new Error("Redis backup contains an invalid key encoding.");
    const key = Buffer.from(row.key, "base64").toString();
    if (!key.startsWith(prefix) || !Number.isSafeInteger(row.ttlMs) || row.ttlMs < -1 || !REDIS_DUMP.test(row.dump)) throw new Error("Redis backup contains invalid or out-of-scope key data.");
  }
}

function databaseDumpArgs(containerId: string, p: DatabaseTargetParams) {
  const args: Record<Exclude<DbEngine, "redis">, string[]> = {
    postgres: ["exec", "-e", "PGPASSWORD", containerId, "pg_dump", "-Fc", "--no-owner", "-U", p.username, "-d", p.dbName],
    mysql: ["exec", "-e", "MYSQL_PWD", containerId, "mysqldump", "--single-transaction", "--skip-lock-tables", "--add-drop-table", "--routines", "--events", "-u", p.username, p.dbName],
    mariadb: ["exec", "-e", "MYSQL_PWD", containerId, "mariadb-dump", "--single-transaction", "--skip-lock-tables", "--add-drop-table", "--routines", "--events", "-u", p.username, p.dbName],
  };
  const variable = p.engine === "postgres" ? "PGPASSWORD" : "MYSQL_PWD";
  return { args: args[p.engine as Exclude<DbEngine, "redis">], env: { ...(process.env as Record<string, string>), [variable]: p.password } };
}

function databaseRestoreArgs(containerId: string, p: DatabaseTargetParams) {
  const args: Record<Exclude<DbEngine, "redis">, string[]> = {
    postgres: ["exec", "-i", "-e", "PGPASSWORD", containerId, "pg_restore", "--single-transaction", "--exit-on-error", "--clean", "--if-exists", "--no-owner", "--no-privileges", "-U", p.username, "-d", p.dbName],
    mysql: ["exec", "-i", "-e", "MYSQL_PWD", containerId, "mysql", "-u", p.username, p.dbName],
    mariadb: ["exec", "-i", "-e", "MYSQL_PWD", containerId, "mariadb", "-u", p.username, p.dbName],
  };
  const variable = p.engine === "postgres" ? "PGPASSWORD" : "MYSQL_PWD";
  return { args: args[p.engine as Exclude<DbEngine, "redis">], env: { ...(process.env as Record<string, string>), [variable]: p.password } };
}

const IMPORT_TIMEOUT_MS = 3 * 3_600_000;

/** Applies a gzipped logical dump. "dir" holds the safety copy of the current data. */
async function applyLogicalDump(containerId: string, p: DatabaseTargetParams, file: string, dir: string, timeoutMs = 3_600_000) {
  const restore = databaseRestoreArgs(containerId, p);
  if (p.engine !== "mysql" && p.engine !== "mariadb") {
    await gzipFileToCommand(file, "docker", restore.args, restore.env, timeoutMs);
    return;
  }
  // MySQL-family DDL cannot be wrapped in one transaction. Save the
  // current logical database so a failed import can be rolled back.
  const safetyFile = path.join(dir, "target-before-restore.sql.gz");
  const dump = databaseDumpArgs(containerId, p);
  await commandToGzipFile("docker", dump.args, dump.env, safetyFile, timeoutMs);
  try {
    await gzipFileToCommand(file, "docker", restore.args, restore.env, timeoutMs);
  } catch (restoreError) {
    try {
      await gzipFileToCommand(safetyFile, "docker", restore.args, restore.env, timeoutMs);
    } catch (rollbackError) {
      throw new Error(`Database restore failed and the pre-restore snapshot could not be fully reapplied: ${(rollbackError as Error).message}`);
    }
    throw restoreError;
  }
}

/** Checks a source address before it reaches a command line. */
export function validateImportSource(engine: DbEngine, s: DatabaseImportSource): DatabaseImportSource {
  const host = s.host.replace(/^\[(.*)\]$/, "$1");
  if (!/^[A-Za-z0-9_:][A-Za-z0-9._:-]{0,252}$/.test(host)) throw new Error("The source host name isn't valid.");
  if (/^(localhost|127\..*|0\.0\.0\.0|::1|::)$/i.test(host)) {
    throw new Error("The source can't be localhost: to the node, that means the new database itself. Use the source computer's network address.");
  }
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("The source port isn't valid.");
  if (engine === "redis" ? !/^\d{1,5}$/.test(s.dbName) : !/^[^\s\0=/\\-][^\0=/\\]{0,63}$/.test(s.dbName)) throw new Error("The source database name isn't valid.");
  if (!/^[^\0\r\n]{1,128}$/.test(s.username)) throw new Error("The source username isn't valid.");
  return { ...s, host };
}

/** Dump command for an external source. The password goes through the environment, never the arguments. */
export function importDumpArgs(containerId: string, engine: Exclude<DbEngine, "redis">, s: DatabaseImportSource) {
  const env = { ...(process.env as Record<string, string>) };
  if (engine === "postgres") {
    return {
      args: ["exec", "-e", "PGPASSWORD", "-e", "PGSSLMODE", "-e", "PGCONNECT_TIMEOUT", containerId, "pg_dump", "-Fc", "--no-owner", "--no-privileges",
        `--host=${s.host}`, `--port=${s.port}`, `--username=${s.username}`, `--dbname=${s.dbName}`],
      env: { ...env, PGPASSWORD: s.password, PGSSLMODE: s.ssl ? "require" : "disable", PGCONNECT_TIMEOUT: "20" },
    };
  }
  const common = ["--protocol=TCP", `--host=${s.host}`, `--port=${s.port}`, `--user=${s.username}`,
    "--single-transaction", "--skip-lock-tables", "--add-drop-table", "--routines", "--events", "--hex-blob", "--no-tablespaces", "--default-character-set=utf8mb4"];
  const tool = engine === "mysql"
    ? ["mysqldump", ...common, "--set-gtid-purged=OFF", "--column-statistics=0", ...(s.ssl ? ["--ssl-mode=REQUIRED"] : ["--ssl-mode=DISABLED", "--get-server-public-key"])]
    : ["mariadb-dump", ...common, ...(s.ssl ? ["--ssl", "--skip-ssl-verify-server-cert"] : ["--skip-ssl"])];
  return { args: ["exec", "-e", "MYSQL_PWD", containerId, ...tool, s.dbName], env: { ...env, MYSQL_PWD: s.password } };
}

function redisSourceArgs(s: DatabaseImportSource) {
  return ["-h", s.host, "-p", String(s.port), "-n", s.dbName, ...(s.ssl ? ["--tls", "--insecure"] : [])];
}

/**
 * Removes DEFINER clauses from a MySQL dump: they name accounts that only exist on the source, and
 * this database's user may not create objects for others. Only statement lines are changed: rows
 * start with INSERT or "(", and line breaks inside values are escaped, so they pass through untouched.
 */
export function stripDefiners(): Transform {
  const statement = /^(?:\/\*M?!|CREATE )/;
  const clean = (line: string) => !statement.test(line) ? line : line.replace(/DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`/g, "");
  let carry = "", inRow = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      // latin1 maps every byte to one character, so binary-safe both ways.
      let text = carry + chunk.toString("latin1"), out = "";
      carry = "";
      while (text) {
        const end = text.indexOf("\n") + 1;
        if (!end) {
          // Rows can be many megabytes long: pass them on instead of collecting the whole line.
          if (inRow || text.length >= 8 && !statement.test(text)) { inRow = true; out += text; } else carry = text;
          break;
        }
        const line = text.slice(0, end);
        out += inRow ? line : clean(line);
        inRow = false;
        text = text.slice(end);
      }
      done(null, Buffer.from(out, "latin1"));
    },
    flush(done) { done(null, Buffer.from(clean(carry), "latin1")); },
  });
}

async function commandToGzipFile(command: string, args: string[], env: Record<string, string>, file: string, timeoutMs: number, transform?: Transform) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${command} failed with exit ${code}: ${stderr.trim().slice(-1000)}`)));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try { await Promise.all([transform
    ? pipeline(child.stdout, transform, createGzip(), createWriteStream(file, { mode: 0o600 }))
    : pipeline(child.stdout, createGzip(), createWriteStream(file, { mode: 0o600 })), exit]); }
  finally { clearTimeout(timer); }
}

async function gzipFileToCommand(file: string, command: string, args: string[], env: Record<string, string>, timeoutMs: number) {
  const child = spawn(command, args, { env, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${command} restore failed with exit ${code}: ${stderr.trim().slice(-1000)}`)));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try { await Promise.all([pipeline(createReadStream(file), createGunzip(), child.stdin), exit]); }
  finally { clearTimeout(timer); }
}

async function hashFile(file: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

function remoteBackupUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || !url.searchParams.has("X-Amz-Signature")) throw new Error("Invalid off-node database backup URL.");
  return url;
}

async function putRemoteBackup(url: string, file: string, size: number) {
  const dest = remoteBackupUrl(url);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(dest, { method: "PUT", headers: { "content-length": size, "content-type": "application/gzip" }, timeout: 3_600_000 }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Off-node database backup upload returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node database backup upload timed out.")));
    req.on("error", reject);
    void pipeline(createReadStream(file), req).catch(reject);
  });
}

async function getRemoteBackup(url: string, file: string) {
  const source = remoteBackupUrl(url);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(source, { method: "GET", timeout: 3_600_000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Off-node database backup download returned HTTP ${res.statusCode ?? "unknown"}.`)); return; }
      void pipeline(res, createWriteStream(file, { mode: 0o600 })).then(resolve, reject);
    });
    req.on("timeout", () => req.destroy(new Error("Off-node database backup download timed out.")));
    req.on("error", reject);
    req.end();
  });
}

async function deleteRemoteBackup(raw: string) {
  const url = remoteBackupUrl(raw);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(url, { method: "DELETE", timeout: 30_000 }, (res) => {
      res.resume();
      if (res.statusCode && (res.statusCode >= 200 && res.statusCode < 300 || res.statusCode === 404)) resolve();
      else reject(new Error(`Off-node database backup delete returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node database backup delete timed out.")));
    req.on("error", reject);
    req.end();
  });
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  return parts[0] === 10 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31;
}

function isLoopbackIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && parts[0] === 127;
}

function quoteSqlIdentifier(value: string) { return `"${value.replaceAll('"', '""')}"`; }
function quoteSqlLiteral(value: string) { return value.replaceAll("'", "''"); }
function shellQuote(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }
