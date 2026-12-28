/**
 * Minimal Docker Engine API client over the local Unix socket. Kept
 * dependency-free so the agent bundles to a single file. Docker is the
 * initial runtime; the agent talks to it only through the Runtime interface.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

const OWN_INITS = new Set(["init", "s6-svscan", "systemd", "tini", "tini-static", "dumb-init"]);

/**
 * Whether the image runs its own init system (s6-overlay, tini, dumb-init),
 * so Docker's init must NOT be inserted in front of it. s6-overlay's `/init`
 * refuses to start under another init, and tini/dumb-init already reap
 * zombies and forward signals.
 */
function imageRunsOwnInit(entrypoint: string[], cmd: string[]): boolean {
  const isInit = (arg: string | undefined) =>
    !!arg && OWN_INITS.has(arg.split("/").pop() ?? "");
  return isInit(entrypoint[0]) || isInit(cmd[0]);
}

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  managed: boolean;
  createdUnix: number;
  serviceId?: string;
  revision?: string;
  kind?: string;
  /** Set only on one-container-per-database instances, never on shared pools. */
  databaseId?: string;
}

export interface ContainerInspect {
  id: string;
  name: string;
  state: { status: string; running: boolean; exitCode: number; startedAt: string; health?: string; restartCount: number };
  ip: string | null;
  labels: Record<string, string>;
  image: string;
  /** "25565/tcp" → host port, from the container's port bindings. */
  hostPorts: Record<string, number>;
  /** Published host bindings, including the interface on which each port listens. */
  hostPortBindings: Record<string, { hostPort: number; hostIp: string }[]>;
  /** Docker networks the container is attached to, with its IP on each. */
  networks: Record<string, string>;
  /** Linux capabilities added back after CapDrop ALL. */
  capAdd?: string[];
  /** The memory limit, or 0 when there is none. */
  memoryLimitBytes?: number;
}

export interface CreateSpec {
  name: string;
  image: string;
  entrypoint?: string[];
  cmd?: string[];
  env: Record<string, string>;
  labels: Record<string, string>;
  network: string;
  cpuMillis: number;
  memoryBytes: number;
  /** Maximum Docker writable-layer size where the storage driver supports it. */
  storageBytes?: number;
  ports?: { container: number; host: number; protocol: "tcp" | "udp"; hostIp?: string }[];
  mounts?: { source: string; target: string; readOnly: boolean }[];
  capAdd?: string[];
  readOnlyRootfs?: boolean;
  /** Keep stdin open so commands can be written to the process (Minecraft console). */
  openStdin?: boolean;
  /** "uid:gid" to run as; defaults to the image's user. */
  user?: string;
  workingDir?: string;
  restartPolicy?: "unless-stopped" | "no";
  stopTimeoutSeconds?: number;
}

export interface FollowHandle { stop(): void; done: Promise<void> }

export interface Runtime {
  version(): Promise<string>;
  list(): Promise<ContainerSummary[]>;
  start(id: string): Promise<void>;
  stop(id: string, timeoutSeconds: number): Promise<void>;
  restart(id: string, timeoutSeconds: number): Promise<void>;
  isManaged(id: string): Promise<boolean>;
  info(): Promise<Record<string, unknown>>;
  listByLabel(label: string): Promise<ContainerSummary[]>;
  inspect(id: string): Promise<ContainerInspect | null>;
  create(spec: CreateSpec): Promise<string>;
  remove(id: string): Promise<void>;
  logs(id: string, tail: number): Promise<{ at: string; stream: "stdout" | "stderr"; text: string }[]>;
  ensureNetwork(name: string): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  imageExists(ref: string): Promise<boolean>;
  /** The image's configured user (`Config.User`), e.g. "10001:10001" or "" when it runs as root. */
  imageUser(ref: string): Promise<string>;
  /** The image's entrypoint and cmd, for init-detection. */
  imageEntrypoint(ref: string): Promise<{ entrypoint: string[]; cmd: string[] }>;
  removeImage(ref: string): Promise<void>;
  /** Writes to the container's stdin (requires openStdin). */
  writeStdin(id: string, data: string): Promise<void>;
  /** Streams new log lines until the container stops or stop() is called. sinceUnix: seconds (fractional). */
  follow(id: string, sinceUnix: number, onLine: (l: { at: string; stream: "stdout" | "stderr"; text: string }) => void): FollowHandle;
  /** One-shot resource usage. */
  stats(id: string): Promise<{ cpuPercent: number; memoryUsedBytes: number; netRxBytes?: number; netTxBytes?: number } | null>;
  setRestartPolicy(id: string, policy: "unless-stopped" | "no"): Promise<void>;
  /** Changes a container's CPU and memory limits in place. The container keeps running. */
  updateResources(id: string, limits: { cpuMillis: number; memoryBytes: number }): Promise<void>;
  /** Waits for the container to stop; resolves false on timeout. */
  waitStopped(id: string, timeoutMs: number): Promise<boolean>;
  /**
   * Recreates a stopped container with exactly the same configuration plus extra capabilities
   * (capabilities can't be changed on an existing container). Named volumes are untouched. The old
   * container is kept, renamed, until the new one exists, so a failure leaves it as it was.
   */
  recreateWithCapabilities?(id: string, add: string[]): Promise<string>;
  /**
   * Runs a command inside a running container (docker exec, no TTY, no stdin) and streams its
   * output. Resolves with the exit code, or timedOut when the deadline passed and it was killed.
   */
  exec?(id: string, cmd: string[], opts: ExecOptions): Promise<ExecResult>;
  /** Prune build cache older than the given age (e.g. "168h"). Returns bytes reclaimed. */
  pruneBuilderCache?(filters?: { until?: string }): Promise<number>;
  /**
   * Remove leftover images: older than the given age, with neither a tag nor a registry digest, and not
   * used by any container. Returns their approximate size in bytes.
   */
  pruneLeftoverImages?(olderThanMs: number): Promise<number>;
  /** What containers have written outside volumes, and the size of each volume. Slow: Docker walks the files. */
  diskUsage?(): Promise<DockerDiskUsage>;
}

export interface DockerDiskUsage {
  containers: { labels: Record<string, string>; writtenBytes: number; volumes: string[] }[];
  volumeBytes: Map<string, number>;
}

export interface ExecOptions {
  timeoutMs: number;
  onOutput: (stream: "stdout" | "stderr", chunk: string) => void;
}
export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
  /** Only set on timeout: whether the command's processes were stopped. */
  killed?: boolean;
}

export const MANAGED_LABEL = "arcten.managed";
const DISK_USAGE_TIMEOUT_MS = 5 * 60_000;

export class DockerError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function dockerRuntime(socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock"): Runtime {
  function call<T>(method: string, path: string, timeoutMs = 30_000, apiVersion = "v1.41"): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: `/${apiVersion}${path}`, method, timeout: timeoutMs }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString();
          const status = res.statusCode ?? 0;
          // 304 = already started/stopped: idempotent success.
          if (status === 304 || (status >= 200 && status < 300)) {
            resolve((body ? JSON.parse(body) : undefined) as T);
          } else {
            let msg = body;
            try {
              msg = JSON.parse(body).message ?? body;
            } catch {
              /* plain text */
            }
            reject(new DockerError(status, msg || `Docker returned HTTP ${status}`));
          }
        });
      });
      req.on("timeout", () => req.destroy(new Error(`Docker API timed out after ${timeoutMs} ms`)));
      req.on("error", (e) => reject(e));
      req.end();
    });
  }

  type Raw = { Mounts?: { Type: string; Name?: string }[]; Id: string; Names: string[]; Image: string; State: string; Status: string; Labels: Record<string, string> | null; Created: number };
  const toSummary = (c: Raw): ContainerSummary => ({
    id: c.Id,
    name: (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, ""),
    image: c.Image,
    state: c.State,
    status: c.Status,
    managed: c.Labels?.[MANAGED_LABEL] === "true",
    createdUnix: c.Created,
    serviceId: c.Labels?.["arcten.service"],
    revision: c.Labels?.["arcten.revision"],
    kind: c.Labels?.["arcten.kind"],
    databaseId: c.Labels?.["arcten.db.id"],
  });

  /** Raw buffer request (for multiplexed log streams). */
  function raw(path: string, timeoutMs = 15_000): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: `/v1.41${path}`, method: "GET", timeout: timeoutMs }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      req.on("timeout", () => req.destroy(new Error("Docker API timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  function send<T>(method: string, path: string, body: unknown, timeoutMs = 30_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(body));
      const req = http.request(
        { socketPath, path: `/v1.41${path}`, method, timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": payload.length } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) resolve((text ? JSON.parse(text) : undefined) as T);
            else {
              let msg = text;
              try { msg = JSON.parse(text).message ?? text; } catch { /* plain */ }
              reject(new DockerError(status, msg || `Docker returned HTTP ${status}`));
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Docker API timed out after ${timeoutMs} ms`)));
      req.on("error", reject);
      req.end(payload);
    });
  }

  /** Starts a created exec and streams its multiplexed output. Resolves true if the deadline passed first. */
  function streamExec(execId: string, onOutput: ExecOptions["onOutput"], timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (v: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const fail = (e: Error) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };
      // One decoder per stream so a UTF-8 character split across frames isn't mangled.
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const out = (stream: "stdout" | "stderr", b: Buffer) => { const t = decoders[stream].write(b); if (t) onOutput(stream, t); };
      const payload = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
      const req = http.request({
        socketPath, method: "POST", path: `/v1.41/exec/${execId}/start`,
        headers: { "content-type": "application/json", "content-length": payload.length },
      }, (res) => {
        if ((res.statusCode ?? 0) >= 300) {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => {
            let msg = b;
            try { msg = JSON.parse(b).message ?? b; } catch { /* plain */ }
            fail(new DockerError(res.statusCode ?? 0, msg.slice(0, 300) || "Docker couldn't start the command"));
          });
          return;
        }
        let buf = Buffer.alloc(0);
        const done = () => {
          for (const stream of ["stdout", "stderr"] as const) { const t = decoders[stream].end(); if (t) onOutput(stream, t); }
          finish(false);
        };
        res.on("data", (c: Buffer) => {
          buf = Buffer.concat([buf, c]);
          while (buf.length >= 8) {
            if ((buf[0] !== 1 && buf[0] !== 2) || buf[1] !== 0) { out("stdout", buf); buf = Buffer.alloc(0); break; }
            const len = buf.readUInt32BE(4);
            if (buf.length < 8 + len) break;
            out(buf[0] === 2 ? "stderr" : "stdout", buf.subarray(8, 8 + len));
            buf = buf.subarray(8 + len);
          }
        });
        res.on("end", done);
        res.on("error", done);
      });
      const timer = setTimeout(() => { finish(true); req.destroy(); }, timeoutMs);
      req.on("error", (e) => fail(e));
      req.end(payload);
    });
  }

  /**
   * Stops a timed-out exec and everything it started. The agent isn't root, so it can't signal container
   * processes from the host; instead it maps the exec's process tree to PIDs inside the container and
   * runs `kill` there as root. The tree is only trusted if the exec's cgroup names this container.
   */
  async function killExecTree(containerId: string, hostPid: number): Promise<boolean> {
    try {
      const full = (await call<{ Id: string }>("GET", `/containers/${encodeURIComponent(containerId)}/json`, 5000)).Id;
      if (!readFileSync(`/proc/${hostPid}/cgroup`, "utf8").includes(full)) return false;
      const children = new Map<number, number[]>();
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const stat = readFileSync(`/proc/${name}/stat`, "utf8");
          const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
          children.set(ppid, [...(children.get(ppid) ?? []), Number(name)]);
        } catch { /* exited while listing */ }
      }
      const tree: number[] = [];
      for (const queue = [hostPid]; queue.length;) {
        const pid = queue.shift()!;
        tree.push(pid);
        queue.push(...(children.get(pid) ?? []));
      }
      const nsPids = tree.flatMap((pid) => {
        try {
          const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("NSpid:"));
          const inner = Number(line?.trim().split(/\s+/).at(-1));
          return Number.isInteger(inner) && inner > 1 ? [inner] : [];
        } catch { return []; }
      });
      if (!nsPids.length) return false;
      const k = await send<{ Id: string }>("POST", `/containers/${encodeURIComponent(containerId)}/exec`, {
        AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, User: "0",
        Cmd: ["/bin/sh", "-c", `kill -KILL ${nsPids.join(" ")} 2>/dev/null; true`],
      }, 10_000);
      await streamExec(encodeURIComponent(k.Id), () => {}, 10_000);
      for (let i = 0; i < 20; i++) {
        if (!existsSync(`/proc/${hostPid}`)) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    } catch {
      return false;
    }
  }

  return {
    async version() {
      const v = await call<{ Version: string }>("GET", "/version", 5000);
      return v.Version;
    },
    async info() {
      return call("GET", "/info", 5000);
    },
    async diskUsage() {
      const [containers, disk] = await Promise.all([
        call<(Raw & { SizeRw?: number })[]>("GET", "/containers/json?all=true&size=true", DISK_USAGE_TIMEOUT_MS),
        // Asking for volumes only, which needs 1.42, spares Docker measuring images and the build cache.
        call<{ Volumes?: { Name: string; UsageData?: { Size: number } | null }[] | null }>("GET", "/system/df?type=volume", DISK_USAGE_TIMEOUT_MS, "v1.42").catch(() => null),
      ]);
      return {
        containers: containers.map((c) => ({
          labels: c.Labels ?? {}, writtenBytes: c.SizeRw ?? 0,
          volumes: (c.Mounts ?? []).flatMap((m) => m.Type === "volume" && m.Name ? [m.Name] : []),
        })),
        // Docker reports -1 for a volume it couldn't measure.
        volumeBytes: new Map((disk?.Volumes ?? []).flatMap((v) => v.UsageData && v.UsageData.Size >= 0 ? [[v.Name, v.UsageData.Size] as const] : [])),
      };
    },
    async list() {
      return (await call<Raw[]>("GET", "/containers/json?all=true", 10_000)).map(toSummary);
    },
    async listByLabel(label) {
      const f = encodeURIComponent(JSON.stringify({ label: [label] }));
      return (await call<Raw[]>("GET", `/containers/json?all=true&filters=${f}`, 10_000)).map(toSummary);
    },
    async inspect(id) {
      try {
        const c = await call<{
          Id: string; Name: string; Image: string; RestartCount: number;
          State: { Status: string; Running: boolean; ExitCode: number; StartedAt: string; Health?: { Status: string } };
          Config: { Labels: Record<string, string> | null };
          HostConfig?: { PortBindings?: Record<string, { HostPort: string; HostIp?: string }[] | null> | null; CapAdd?: string[] | null; Memory?: number };
          NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
        }>("GET", `/containers/${encodeURIComponent(id)}/json`, 10_000);
        const nets = Object.values(c.NetworkSettings.Networks ?? {});
        return {
          id: c.Id,
          name: c.Name.replace(/^\//, ""),
          image: c.Image,
          state: { status: c.State.Status, running: c.State.Running, exitCode: c.State.ExitCode, startedAt: c.State.StartedAt, health: c.State.Health?.Status, restartCount: c.RestartCount ?? 0 },
          ip: nets.find((n) => n.IPAddress)?.IPAddress ?? null,
          labels: c.Config.Labels ?? {},
          networks: Object.fromEntries(Object.entries(c.NetworkSettings.Networks ?? {}).map(([k, v]) => [k, v.IPAddress])),
          hostPorts: Object.fromEntries(Object.entries(c.HostConfig?.PortBindings ?? {}).map(([k, v]) => [k, Number(v?.[0]?.HostPort ?? 0)])),
          capAdd: c.HostConfig?.CapAdd ?? [],
          memoryLimitBytes: c.HostConfig?.Memory ?? 0,
          hostPortBindings: Object.fromEntries(Object.entries(c.HostConfig?.PortBindings ?? {}).map(([k, v]) => [k, (v ?? []).map((binding) => ({ hostPort: Number(binding.HostPort), hostIp: binding.HostIp ?? "0.0.0.0" }))])),
        };
      } catch (e) {
        if (e instanceof DockerError && e.status === 404) return null;
        throw e;
      }
    },
    async create(spec) {
      const exposed: Record<string, object> = {};
      const bindings: Record<string, { HostPort: string; HostIp?: string }[]> = {};
      // Per-port bindings let private allocations stay off public interfaces.
      const bindIp = process.env.ARCTEN_AGENT_BIND_IP?.trim();
      for (const p of spec.ports ?? []) {
        exposed[`${p.container}/${p.protocol}`] = {};
        bindings[`${p.container}/${p.protocol}`] = [{ HostPort: String(p.host), ...((p.hostIp ?? bindIp) ? { HostIp: p.hostIp ?? bindIp } : {}) }];
      }
      // Docker's init (tini) reaps zombies and forwards signals. Skip it only
      // when the image ships its own init system (s6-overlay, tini, dumb-init)
      // that refuses to run unless it is PID 1.
      let useInit = true;
      try {
        const img = await call<{ Config?: { Entrypoint?: string[] | null; Cmd?: string[] | null } }>(
          "GET", `/images/${encodeURIComponent(spec.image)}/json`, 5000);
        const ep = img?.Config?.Entrypoint ?? [];
        const cmd = spec.cmd ?? spec.entrypoint ?? img?.Config?.Cmd ?? [];
        useInit = !imageRunsOwnInit(ep, cmd);
      } catch { /* image inspect failed: default to init */ }
      const res = await send<{ Id: string }>("POST", `/containers/create?name=${encodeURIComponent(spec.name)}`, {
        Image: spec.image,
        ...(spec.entrypoint ? { Entrypoint: spec.entrypoint } : {}),
        ...(spec.cmd ? { Cmd: spec.cmd } : {}),
        Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
        ...(spec.openStdin ? { OpenStdin: true, StdinOnce: false, AttachStdin: false, Tty: false } : {}),
        ...(spec.user ? { User: spec.user } : {}),
        ...(spec.workingDir ? { WorkingDir: spec.workingDir } : {}),
        ...(spec.stopTimeoutSeconds ? { StopTimeout: spec.stopTimeoutSeconds } : {}),
        Labels: { ...spec.labels, [MANAGED_LABEL]: "true" },
        ExposedPorts: exposed,
        HostConfig: {
          NetworkMode: spec.network,
          PortBindings: bindings,
          Memory: spec.memoryBytes,
          MemorySwap: spec.memoryBytes, // no swap beyond the limit
          NanoCpus: spec.cpuMillis * 1_000_000,
          ...(spec.storageBytes ? { StorageOpt: { size: `${spec.storageBytes}b` } } : {}),
          Init: useInit,
          PidsLimit: 1024,
          CapDrop: ["ALL"],
          CapAdd: spec.capAdd ?? [],
          SecurityOpt: ["no-new-privileges:true"],
          ReadonlyRootfs: spec.readOnlyRootfs ?? false,
          // Keeps running across agent/control-plane outages and node reboots.
          RestartPolicy: { Name: spec.restartPolicy ?? "unless-stopped" },
          LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
          Binds: (spec.mounts ?? []).map((m) => `${m.source}:${m.target}:${m.readOnly ? "ro" : "rw"}`),
        },
      });
      return res.Id;
    },
    async recreateWithCapabilities(id, add) {
      const c = await call<{ Name: string; State: { Running: boolean; Restarting: boolean }; Config: Record<string, unknown>; HostConfig: Record<string, unknown> & { CapAdd?: string[] | null } }>(
        "GET", `/containers/${encodeURIComponent(id)}/json`, 10_000);
      const name = c.Name.replace(/^\//, "");
      if (c.State.Running || c.State.Restarting) await call("POST", `/containers/${encodeURIComponent(id)}/stop?t=30`, 60_000);
      const caps = [...new Set([...(c.HostConfig.CapAdd ?? []), ...add])];
      const parked = `${name}-recreate-${Date.now()}`;
      await call("POST", `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(parked)}`, 10_000);
      let created: { Id: string };
      try {
        created = await send<{ Id: string }>("POST", `/containers/create?name=${encodeURIComponent(name)}`, { ...c.Config, HostConfig: { ...c.HostConfig, CapAdd: caps } });
      } catch (error) {
        await call("POST", `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`, 10_000).catch(() => {});
        throw error;
      }
      await call("DELETE", `/containers/${encodeURIComponent(id)}?force=true&v=false`, 30_000).catch(() => {});
      return created.Id;
    },
    async remove(id) {
      try {
        await call("DELETE", `/containers/${encodeURIComponent(id)}?force=true&v=false`, 30_000);
      } catch (e) {
        if (!(e instanceof DockerError && e.status === 404)) throw e;
      }
    },
    async logs(id, tail) {
      const r = await raw(`/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${Math.max(1, Math.min(5000, tail))}`);
      if (r.status === 404) return [];
      if (r.status >= 300) throw new DockerError(r.status, r.body.toString().slice(0, 300));
      return demux(r.body);
    },
    async ensureNetwork(name) {
      try {
        await call("GET", `/networks/${encodeURIComponent(name)}`, 5000);
      } catch (e) {
        if (!(e instanceof DockerError && e.status === 404)) throw e;
        try {
          await send("POST", "/networks/create", { Name: name, Driver: "bridge", CheckDuplicate: true, Labels: { [MANAGED_LABEL]: "true" } });
        } catch (err) {
          // Another operation (e.g. a sibling backend provisioning in parallel) created it first: that's fine.
          if (!(err instanceof DockerError && (err.status === 409 || /already exists/i.test(err.message)))) throw err;
        }
      }
    },
    async removeNetwork(name) {
      try {
        await call("DELETE", `/networks/${encodeURIComponent(name)}`, 10_000);
      } catch (e) {
        if (!(e instanceof DockerError && e.status === 404)) throw e;
      }
    },
    async imageExists(ref) {
      try {
        await call("GET", `/images/${encodeURIComponent(ref)}/json`, 5000);
        return true;
      } catch (e) {
        if (e instanceof DockerError && e.status === 404) return false;
        throw e;
      }
    },
    async imageUser(ref) {
      const image = await call<{ Config?: { User?: string } }>("GET", `/images/${encodeURIComponent(ref)}/json`, 5000);
      return image?.Config?.User ?? "";
    },
    async imageEntrypoint(ref) {
      const image = await call<{ Config?: { Entrypoint?: string[] | null; Cmd?: string[] | null } }>("GET", `/images/${encodeURIComponent(ref)}/json`, 5000);
      return { entrypoint: image?.Config?.Entrypoint ?? [], cmd: image?.Config?.Cmd ?? [] };
    },
    async removeImage(ref) {
      try {
        await call("DELETE", `/images/${encodeURIComponent(ref)}`, 30_000);
      } catch {
        /* in use or already gone: best effort */
      }
    },
    writeStdin(id, data) {
      // Hijacked HTTP connection: POST /attach with Upgrade, then write raw bytes to stdin.
      return new Promise((resolve, reject) => {
        const req = http.request({
          socketPath, method: "POST", path: `/v1.41/containers/${encodeURIComponent(id)}/attach?stream=1&stdin=1`,
          headers: { Connection: "Upgrade", Upgrade: "tcp", "content-type": "application/vnd.docker.raw-stream" }, timeout: 10_000,
        });
        req.on("upgrade", (_res, socket) => {
          socket.write(data, () => {
            // Give the daemon a moment to forward before closing our end (closing stdin of the attach only).
            setTimeout(() => { socket.destroy(); resolve(); }, 100);
          });
        });
        req.on("response", (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => reject(new DockerError(res.statusCode ?? 0, b.slice(0, 300) || "attach failed")));
        });
        req.on("timeout", () => req.destroy(new Error("Docker attach timed out")));
        req.on("error", reject);
        req.end();
      });
    },
    follow(id, sinceUnix, onLine) {
      let req: http.ClientRequest | null = null;
      const done = new Promise<void>((resolve) => {
        req = http.request({ socketPath, method: "GET", path: `/v1.41/containers/${encodeURIComponent(id)}/logs?follow=1&stdout=1&stderr=1&timestamps=1&since=${sinceUnix.toFixed(6)}` }, (res) => {
          if ((res.statusCode ?? 0) >= 300) { res.resume(); res.on("end", resolve); return; }
          let buf = Buffer.alloc(0);
          const partial: Record<string, string> = { stdout: "", stderr: "" };
          const emit = (stream: "stdout" | "stderr", chunk: string) => {
            const parts = (partial[stream] + chunk).split("\n");
            partial[stream] = parts.pop() ?? "";
            for (const line of parts) {
              if (!line) continue;
              const sp = line.indexOf(" ");
              const ts = sp > 0 && /^\d{4}-\d\d-\d\dT/.test(line) ? line.slice(0, sp) : "";
              onLine({ at: ts, stream, text: ts ? line.slice(sp + 1) : line });
            }
          };
          res.on("data", (c: Buffer) => {
            buf = Buffer.concat([buf, c]);
            while (buf.length >= 8) {
              if ((buf[0] !== 1 && buf[0] !== 2) || buf[1] !== 0) { emit("stdout", buf.toString()); buf = Buffer.alloc(0); break; }
              const len = buf.readUInt32BE(4);
              if (buf.length < 8 + len) break;
              emit(buf[0] === 2 ? "stderr" : "stdout", buf.subarray(8, 8 + len).toString());
              buf = buf.subarray(8 + len);
            }
          });
          res.on("end", resolve);
          res.on("error", () => resolve());
        });
        req.on("error", () => resolve());
        req.end();
      });
      return { stop: () => req?.destroy(), done };
    },
    async stats(id) {
      try {
        const s = await call<{
          cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
          precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
          memory_stats: { usage?: number; stats?: { inactive_file?: number; cache?: number } };
          networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
        }>("GET", `/containers/${encodeURIComponent(id)}/stats?stream=false`, 10_000);
        const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
        const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
        const cpus = s.cpu_stats.online_cpus ?? 1;
        const cpuPercent = sysDelta > 0 && cpuDelta >= 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
        const cache = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.cache ?? 0;
        const networks = Object.values(s.networks ?? {});
        const rxTotal = networks.length && networks.every((network) => Number.isSafeInteger(network.rx_bytes) && network.rx_bytes! >= 0)
          ? networks.reduce((sum, network) => sum + network.rx_bytes!, 0) : undefined;
        const txTotal = networks.length && networks.every((network) => Number.isSafeInteger(network.tx_bytes) && network.tx_bytes! >= 0)
          ? networks.reduce((sum, network) => sum + network.tx_bytes!, 0) : undefined;
        const netRxBytes = rxTotal != null && Number.isSafeInteger(rxTotal) ? rxTotal : undefined;
        const netTxBytes = txTotal != null && Number.isSafeInteger(txTotal) ? txTotal : undefined;
        return { cpuPercent, memoryUsedBytes: Math.max(0, (s.memory_stats.usage ?? 0) - cache), netRxBytes, netTxBytes };
      } catch {
        return null;
      }
    },
    async exec(id, cmd, o) {
      const created = await send<{ Id: string }>("POST", `/containers/${encodeURIComponent(id)}/exec`, {
        AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: cmd,
      }, 10_000);
      const execId = encodeURIComponent(created.Id);
      const timedOut = await streamExec(execId, o.onOutput, o.timeoutMs);
      if (timedOut) {
        const info = await call<{ Pid?: number; Running?: boolean }>("GET", `/exec/${execId}/json`, 5000).catch(() => null);
        if (!info?.Running) return { exitCode: null, timedOut: true, killed: true };
        return { exitCode: null, timedOut: true, killed: info.Pid ? await killExecTree(id, info.Pid) : false };
      }
      // The stream can close a moment before the daemon records the exit code.
      for (let i = 0; i < 10; i++) {
        const info = await call<{ ExitCode: number | null; Running: boolean }>("GET", `/exec/${execId}/json`, 5000);
        if (!info.Running) return { exitCode: info.ExitCode, timedOut: false };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { exitCode: null, timedOut: false };
    },
    async setRestartPolicy(id, policy) {
      await send("POST", `/containers/${encodeURIComponent(id)}/update`, { RestartPolicy: { Name: policy } });
    },
    async updateResources(id, limits) {
      // Swap is sent with memory so the pair stays valid whether the limit grows or shrinks.
      await send("POST", `/containers/${encodeURIComponent(id)}/update`, {
        NanoCpus: limits.cpuMillis * 1_000_000, Memory: limits.memoryBytes, MemorySwap: limits.memoryBytes,
      });
    },
    async waitStopped(id, timeoutMs) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const c = await call<{ State: { Running: boolean } }>("GET", `/containers/${encodeURIComponent(id)}/json`, 5000).catch(() => null);
        if (!c || !c.State.Running) return true;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    },
    async pruneBuilderCache(filters) {
      try {
        const params = new URLSearchParams();
        if (filters?.until) params.set("filters", JSON.stringify({ until: { [filters.until]: true } }));
        const r = await call<{ SpaceReclaimed?: number }>("POST", `/build/prune${params.toString() ? `?${params}` : ""}`, 300_000);
        return r?.SpaceReclaimed ?? 0;
      } catch {
        return 0;
      }
    },
    async pruneLeftoverImages(olderThanMs) {
      // Docker's own "prune unused" would also delete images that are still needed but have no container
      // right now: a scheduled job's image between runs, and the previous versions rollbacks start from.
      // Those always have a tag (built here) or a registry digest (pulled), so only remove images with neither.
      const images = await call<{ Id: string; RepoTags: string[] | null; RepoDigests: string[] | null; Created: number; Size: number }[]>("GET", "/images/json");
      const referenced = (names: string[] | null) => (names ?? []).some((name) => !name.startsWith("<none>"));
      const cutoff = (Date.now() - olderThanMs) / 1000;
      let bytes = 0;
      for (const image of images) {
        if (image.Created > cutoff || referenced(image.RepoTags) || referenced(image.RepoDigests)) continue;
        try {
          await call("DELETE", `/images/${encodeURIComponent(image.Id)}`); // refused while a container uses it
          bytes += image.Size;
        } catch (e) {
          if (!(e instanceof DockerError)) throw e;
        }
      }
      return bytes;
    },
    async isManaged(id) {
      const c = await call<{ Config: { Labels: Record<string, string> | null } }>("GET", `/containers/${encodeURIComponent(id)}/json`, 10_000);
      return c.Config.Labels?.[MANAGED_LABEL] === "true";
    },
    async start(id) {
      await call("POST", `/containers/${encodeURIComponent(id)}/start`);
    },
    async stop(id, t) {
      await call("POST", `/containers/${encodeURIComponent(id)}/stop?t=${t}`, (t + 30) * 1000);
    },
    async restart(id, t) {
      await call("POST", `/containers/${encodeURIComponent(id)}/restart?t=${t}`, (t + 30) * 1000);
    },
  };
}

/** Decodes Docker's multiplexed stdout/stderr frames (non-TTY containers). */
export function demux(buf: Buffer): { at: string; stream: "stdout" | "stderr"; text: string }[] {
  const out: { at: string; stream: "stdout" | "stderr"; text: string }[] = [];
  let i = 0;
  let pending = "";
  const push = (stream: "stdout" | "stderr", chunk: string) => {
    for (const line of (pending + chunk).split("\n")) {
      if (!line) continue;
      const sp = line.indexOf(" ");
      const ts = sp > 0 && /^\d{4}-\d\d-\d\dT/.test(line) ? line.slice(0, sp) : "";
      out.push({ at: ts, stream, text: ts ? line.slice(sp + 1) : line });
    }
    pending = "";
  };
  // TTY containers produce a raw stream without headers.
  if (buf.length < 8 || (buf[0] !== 1 && buf[0] !== 2) || buf[1] !== 0) {
    push("stdout", buf.toString());
    return out;
  }
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const len = buf.readUInt32BE(i + 4);
    const chunk = buf.subarray(i + 8, i + 8 + len).toString();
    push(type === 2 ? "stderr" : "stdout", chunk);
    i += 8 + len;
  }
  return out;
}
