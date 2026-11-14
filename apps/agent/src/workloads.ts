/**
 * Builds and runs web workloads on this node.
 *
 * build:  git fetch (exact ref) → docker build (BuildKit via the docker CLI) → image ID (sha256 digest)
 * deploy: start the new revision beside the old one → wait for HTTP readiness →
 *         switch the edge route → verify through the edge → stop the old revision.
 *         If anything fails before the switch, the new container is removed and
 *         the previous revision keeps serving untouched.
 */
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import http from "node:http";
import { applyPersistentVolumeQuota, chownPersistentVolume, clearPersistentVolumeQuota } from "./volume-quota.js";
import { detectNode, generateDockerfile, resolveAutoBuilder } from "./builders.js";
import { choosePort, COMMON_PORTS, openPorts, parseExposedPorts, tcpOpen } from "./port-detect.js";
import type { Runtime } from "./docker.js";
import { Edge, EDGE_CONTAINER, EDGE_NETWORK, probeHost, type EdgeConfig, type RouteDomain } from "./edge.js";

export type Log = (text: string, stream?: "stdout" | "stderr" | "system") => void;

/** Report Buildx availability so Git workloads can be rejected before dispatch. */
export async function buildxFacts() {
  try {
    const versionOutput = await run("docker", ["buildx", "version"], () => {}, { capture: true, timeoutMs: 5_000 });
    const version = versionOutput.match(/\bv?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?)/)?.[1] ?? "unknown";
    return { buildxAvailable: true, buildxVersion: version };
  } catch {
    return { buildxAvailable: false, buildxVersion: "" };
  }
}

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA = /^[0-9a-f]{40}$/;
const isPrivateHostIp = (value: string) =>
  /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(value) || /^192\.168\.(?:\d{1,3}\.)\d{1,3}$/.test(value) ||
  /^172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3}$/.test(value) || /^f[cd][0-9a-f:]*$/i.test(value);

export interface BuildParams {
  serviceId: string;
  deploymentId: string;
  slug: string;
  repoUrl: string;
  ref: string;                  // branch name or full commit SHA
  dockerfilePath: string;
  buildContext: string;
  buildArgs: Record<string, string>;
  gitToken?: string;            // injected at dispatch; never persisted
  registry?: { host: string; namespace: string; username?: string; password?: string };
  timeoutSeconds: number;
  /** BuildKit container resource ceilings, normally copied from the service reservation. */
  cpuMillis?: number;
  memoryBytes?: number;
  /** "dockerfile" (default) uses dockerfilePath; language builders generate one. */
  builder?: "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java" | "ruby" | "dotnet" | "rust";
  buildCommand?: string | null;
  startCommand?: string | null;
  outputDir?: string | null;
  runtimeVersion?: string | null;
}

export interface DeployParams {
  serviceId: string;
  slug: string;
  kind?: "web_application" | "static_site" | "background_worker" | "scheduled_job";
  deploymentId: string;
  revision: number;
  image: string;                // local image ref or registry/repository@sha256:…
  registry?: { host: string; namespace: string; username?: string; password?: string };
  port: number;
  cpuMillis: number;
  memoryBytes: number;
  diskBytes: number;
  persistentMountPath?: string | null;
  persistentDataLimitBytes?: number | null;
  persistentDataLimitInodes?: number | null;
  env: Record<string, string>;  // injected at dispatch; never persisted
  startCommand?: string | null;
  healthPath: string;
  healthTimeoutSeconds: number;
  /** Blue/green monitoring window after the switch; the previous revision keeps running until it passes. Default 30s, 0 disables. */
  stabilisationSeconds?: number;
  /** blue_green (default) starts the new revision beside the old; recreate stops the old one first. */
  strategy?: "blue_green" | "recreate";
  /** block (default): fixable critical CVEs / critical misconfigurations stop the deploy. warn: logged only. Secrets always block. */
  scanPolicy?: "block" | "warn";
  domains: RouteDomain[];
  edge: EdgeConfig;
  ports?: { container: number; host: number; protocol: "tcp" | "udp"; hostIp: string }[];
  /** Find the port the app really listens on when it isn't `port`, and restart it with that PORT. */
  detectPort?: boolean;
}

export interface ScheduledJobParams {
  serviceId: string;
  scheduleId: string;
  runId: string;
  revision: number;
  image: string;
  command: string;
  env: Record<string, string>;
  cpuMillis: number;
  memoryBytes: number;
  diskBytes: number;
  timeoutSeconds: number;
  persistentMountPath?: string | null;
  persistentDataLimitBytes?: number | null;
  persistentDataLimitInodes?: number | null;
}

export interface ScheduledDataBackupParams {
  serviceId: string;
  scheduleId: string;
  backupId: string;
  backupStorage: { key: string; uploadUrl: string };
}

export interface ScheduledDataRestoreParams extends Omit<ScheduledDataBackupParams, "backupStorage"> {
  restoreId: string;
  sha256: string;
  backupStorage: { key: string; downloadUrl: string };
}

export interface ScheduledDataUsageParams { serviceId: string; scheduleId: string }

export interface ScheduledDataBackupDeleteParams {
  backupStorage: { key: string; deleteUrl: string };
}

export interface ServiceVolumeBackupParams {
  serviceId: string;
  backupId: string;
  backupStorage: { key: string; uploadUrl: string };
}

export interface ServiceVolumeRestoreParams extends Omit<ServiceVolumeBackupParams, "backupStorage"> {
  sha256: string;
  sizeBytes: number;
  persistentDataLimitBytes: number;
  persistentDataLimitInodes: number;
  backupStorage: { key: string; downloadUrl: string };
}

export class Workloads {
  private edge: Edge;

  constructor(
    private runtime: Runtime,
    private stateDir: string,
    private opts: { allowLocalGit?: boolean } = {},
  ) {
    this.edge = new Edge(runtime, stateDir);
  }

  /** Root for an SFTP credential attached to one scheduled job's persistent mount. */
  sftpDataDir(serviceId: string, scheduleId: string) {
    const root = scheduledDataPath(this.stateDir, serviceId, scheduleId);
    const volumes = path.join(this.stateDir, "volumes");
    const serviceRoot = path.join(volumes, serviceId);
    mkdirSync(volumes, { recursive: true, mode: 0o700 });
    if (existsSync(volumes) && (!lstatSync(volumes).isDirectory() || lstatSync(volumes).isSymbolicLink())) throw new Error("The scheduled data root is unsafe.");
    mkdirSync(serviceRoot, { recursive: true, mode: 0o700 });
    if (!lstatSync(serviceRoot).isDirectory() || lstatSync(serviceRoot).isSymbolicLink()) throw new Error("The scheduled service data root is unsafe.");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error("The scheduled job data root is unsafe.");
    return root;
  }

  /** Root for credentials attached to a web service's persistent volume. */
  sftpServiceVolumeDir(serviceId: string) {
    if (!UUID.test(serviceId)) throw new Error("Invalid service volume identity.");
    const volumes = path.resolve(this.stateDir, "volumes");
    const serviceRoot = path.resolve(volumes, serviceId);
    const volumeRoot = path.resolve(serviceRoot, serviceId);
    mkdirSync(volumes, { recursive: true, mode: 0o700 });
    const volumesStat = lstatSync(volumes);
    if (!volumesStat.isDirectory() || volumesStat.isSymbolicLink()) throw new Error("The persistent service SFTP root is unsafe.");
    mkdirSync(serviceRoot, { recursive: true, mode: 0o700 });
    const serviceStat = lstatSync(serviceRoot);
    if (!serviceStat.isDirectory() || serviceStat.isSymbolicLink()) throw new Error("The persistent service SFTP root is unsafe.");
    mkdirSync(volumeRoot, { recursive: true, mode: 0o700 });
    const volumeStat = lstatSync(volumeRoot);
    if (!volumeStat.isDirectory() || volumeStat.isSymbolicLink()) throw new Error("The persistent service SFTP root is unsafe.");
    if (!volumeRoot.startsWith(volumes + path.sep)) throw new Error("Service SFTP path escaped its data root.");
    return volumeRoot;
  }

  // ── Build ───────────────────────────────────────────────────────────────────

  async build(p: BuildParams, log: Log, signal?: AbortSignal) {
    if (!SAFE_NAME.test(p.slug)) throw new Error("Invalid service slug");
    const url = this.checkRepoUrl(p.repoUrl);
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(p.ref) || p.ref.startsWith("-")) throw new Error("Invalid git ref");
    const secrets = [p.gitToken, p.registry?.password].filter((x): x is string => !!x);
    const redact = (s: string) => secrets.reduce((text, secret) => text.split(secret).join("***"), s);
    // git and BuildKit write normal progress to stderr; only our own messages are 'system'.
    const safeLog: Log = (t, s) => log(redact(t), s === "system" ? "system" : "stdout");

    mkdirSync(path.join(this.stateDir, "builds"), { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(path.join(this.stateDir, "builds", `${p.slug}-`));
    try {
      const auth = p.gitToken ? ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${p.gitToken}`).toString("base64")}`] : [];
      safeLog(`Fetching ${redactUrl(url)} @ ${p.ref}`, "system");
      await run("git", ["init", "-q", dir], safeLog, { signal });
      await run("git", ["-C", dir, "remote", "add", "origin", url], safeLog, { signal });
      await run("git", ["-C", dir, ...auth, "-c", "protocol.version=2", "fetch", "--depth", "1", "--no-tags", "origin", p.ref], safeLog, { signal, timeoutMs: 300_000 });
      await run("git", ["-C", dir, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"], safeLog, { signal });
      const meta = (await run("git", ["-C", dir, "log", "-1", "--format=%H%n%an%n%s"], () => {}, { capture: true })).split("\n");
      const commitSha = meta[0]!.trim();
      if (!SHA.test(commitSha)) throw new Error("Couldn't determine the commit that was fetched");
      safeLog(`Commit ${commitSha.slice(0, 12)}: ${meta[2] ?? ""}`, "system");

      const context = within(dir, p.buildContext);
      let dockerfile = within(dir, p.dockerfilePath);
      // Builders without a Dockerfile: detect the runtime and generate one.
      if (p.builder && p.builder !== "dockerfile") {
        const detected = detectNode(context);
        const builder = p.builder === "auto" ? resolveAutoBuilder(detected) : p.builder;
        if (!builder) throw new Error("Couldn't detect a supported runtime. Add a Dockerfile or choose a builder explicitly.");
        const generated = generateDockerfile(builder, { buildCommand: p.buildCommand, startCommand: p.startCommand, outputDir: p.outputDir, runtimeVersion: p.runtimeVersion }, detected);
        dockerfile = path.join(context, ".arcten.Dockerfile");
        writeFileSync(dockerfile, generated);
        safeLog(`Generated ${builder}${p.builder === "auto" ? " (auto-detected)" : ""} Dockerfile (${detected.packageManager}${detected.hasBuildScript ? ", build script" : ""})`, "system");
      }
      const tag = `arcten/${p.slug}:${p.deploymentId.slice(0, 8)}`;
      const iid = path.join(dir, ".arcten-iid");
      const cpuMillis = p.cpuMillis ?? 1000;
      const memoryBytes = p.memoryBytes ?? 1024 * 1024 * 1024;
      if (!Number.isSafeInteger(cpuMillis) || cpuMillis < 50 || cpuMillis > 128_000) throw new Error("Invalid build CPU limit.");
      if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 32 * 1024 * 1024 || memoryBytes > 1024 * 1024 * 1024 * 1024) throw new Error("Invalid build memory limit.");
      const builderName = `arcten-b${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const builderDir = mkdtempSync(path.join(this.stateDir, "builds", ".builder-"));
      const buildkitConfig = path.join(builderDir, "buildkitd.toml");
      writeFileSync(buildkitConfig, "[worker.oci]\n  max-parallelism = 1\n", { mode: 0o600 });
      // Per-service layer cache. The builder itself stays throwaway (isolation), but its layers are
      // exported here and imported next time, so unchanged base images and dependency installs are
      // reused instead of rebuilt. Bounded: a cache over the cap is dropped and rebuilt.
      const cacheDir = path.join(this.stateDir, "build-cache", p.serviceId.replace(/[^A-Za-z0-9-]/g, ""));
      const cacheCap = (Number(process.env.ARCTEN_BUILD_CACHE_MAX_MB) || 3072) * 1024 * 1024;
      if (existsSync(cacheDir) && dirSize(cacheDir, cacheCap) > cacheCap) {
        safeLog("Build cache is over its size limit; starting a fresh one", "system");
        rmSync(cacheDir, { recursive: true, force: true });
      }
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const hasCache = existsSync(path.join(cacheDir, "index.json"));
      safeLog(hasCache ? "Reusing this service's build cache" : "No build cache yet; this build will create one", "system");
      const args = [
        "build", "--builder", builderName, "--progress=plain", "--pull=false", "--load",
        ...(hasCache ? ["--cache-from", `type=local,src=${cacheDir}`] : []),
        "--cache-to", `type=local,dest=${cacheDir},mode=max,ignore-error=true`,
        // One key=value per --resource flag: buildx parses each value as a single number.
        "--resource", `memory=${memoryBytes}`, "--resource", `cpu-quota=${cpuMillis * 100}`, "--resource", "cpu-period=100000",
        "-f", dockerfile, "-t", tag, "--iidfile", iid,
        "--label", "arcten.managed=true", "--label", `arcten.service=${p.serviceId}`, "--label", `arcten.commit=${commitSha}`,
        ...Object.entries(p.buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
        context,
      ];
      try {
        safeLog(`Creating isolated BuildKit builder with ${cpuMillis}m CPU and ${Math.floor(memoryBytes / 1024 / 1024)} MiB memory ceiling`, "system");
        await run("docker", ["buildx", "create", "--name", builderName, "--driver", "docker-container",
          "--driver-opt", `memory=${memoryBytes}`, "--driver-opt", `cpu-quota=${cpuMillis * 100}`, "--driver-opt", "cpu-period=100000",
          "--buildkitd-config", buildkitConfig, "--bootstrap"], safeLog,
        { signal, timeoutMs: Math.min(p.timeoutSeconds * 1000, 10 * 60_000), env: { BUILDX_DEFAULT_POLICY: "1" } });
        safeLog(`Building image ${tag}`, "system");
        await run("docker", args, safeLog, { signal, timeoutMs: p.timeoutSeconds * 1000, env: { BUILDX_DEFAULT_POLICY: "1" } });
      } finally {
        // Cleanup must run even when the operation was cancelled, so do not reuse its aborted signal.
        await run("docker", ["buildx", "rm", "--force", builderName], () => {}, { timeoutMs: 30_000 }).catch((err) => {
          safeLog(`Couldn't remove temporary BuildKit builder ${builderName}: ${err instanceof Error ? err.message : String(err)}`, "system");
        });
        rmSync(builderDir, { recursive: true, force: true });
      }
      const digest = readFileSync(iid, "utf8").trim();
      if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error("Build finished without an image ID");
      let imageRef = tag;
      let imageDigest = digest;
      if (p.registry) {
        validateRegistry(p.registry);
        const repository = `${p.registry.host}/${[p.registry.namespace, `arcten-${p.slug}-${p.serviceId.slice(0, 8)}`].filter(Boolean).join("/")}`;
        const registryTag = `${repository}:${p.deploymentId}`;
        const dockerConfig = this.dockerConfigDir();
        try {
          await this.registryLogin(p.registry, dockerConfig, safeLog, signal);
          await run("docker", ["tag", tag, registryTag], safeLog, { signal, env: { DOCKER_CONFIG: dockerConfig } });
          safeLog(`Pushing image to ${repository}`, "system");
          await run("docker", ["push", registryTag], safeLog, { signal, timeoutMs: p.timeoutSeconds * 1000, env: { DOCKER_CONFIG: dockerConfig } });
          const repoDigests = (await run("docker", ["image", "inspect", registryTag, "--format", "{{range .RepoDigests}}{{println .}}{{end}}"], () => {}, { capture: true, env: { DOCKER_CONFIG: dockerConfig } }))
            .split(/\r?\n/).filter(Boolean);
          const repoDigest = repoDigests.find((value) => new RegExp(`^${escapeRegex(repository)}@sha256:[0-9a-f]{64}$`).test(value));
          if (!repoDigest) throw new Error("Registry push finished, but Docker didn't return an immutable repository digest.");
          imageRef = repoDigest;
          imageDigest = repoDigest.slice(repoDigest.lastIndexOf("@") + 1);
        } finally {
          rmSync(dockerConfig, { recursive: true, force: true });
        }
      }
      safeLog(`Built ${imageDigest}`, "system");
      return { imageRef, imageDigest, commitSha, commitAuthor: meta[1] ?? "", commitMessage: (meta[2] ?? "").slice(0, 300) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private checkRepoUrl(u: string): string {
    if (/^https:\/\/[^\s]+$/.test(u) && !/@/.test(u.replace(/^https:\/\//, "").split("/")[0]!)) return u;
    // Local repositories are only for development/testing and must be enabled explicitly on the node.
    if (this.opts.allowLocalGit && /^(file:\/\/|\/)[^\s]+$/.test(u)) return u;
    throw new Error("Only https:// repository URLs without embedded credentials are allowed.");
  }

  // ── Deploy ──────────────────────────────────────────────────────────────────

  async deploy(p: DeployParams, log: Log) {
    if (!SAFE_NAME.test(p.slug)) throw new Error("Invalid service slug");
    const isWorker = p.kind === "background_worker";
    const isScheduledJob = p.kind === "scheduled_job";
    const isStaticSite = p.kind === "static_site";
    if (isWorker && p.domains.length) throw new Error("Background workers cannot be assigned public domains.");
    if (isScheduledJob && p.domains.length) throw new Error("Scheduled jobs cannot be assigned public domains.");
    if (isScheduledJob && p.ports?.length) throw new Error("Scheduled jobs cannot publish host ports.");
    if (p.persistentMountPath != null && !validPersistentMountPath(p.persistentMountPath)) throw new Error("Invalid persistent service mount path.");
    if (p.persistentMountPath && (isScheduledJob || isStaticSite)) throw new Error("Persistent service volumes are supported only for web applications and background workers.");
    if ((p.persistentDataLimitBytes == null) !== (p.persistentDataLimitInodes == null)) throw new Error("Persistent service byte and inode quotas must be configured together.");
    if (p.persistentMountPath && (!Number.isSafeInteger(p.persistentDataLimitBytes) || p.persistentDataLimitBytes! < 64 * 1024 * 1024
      || p.persistentDataLimitBytes! > 1024 * 1024 * 1024 * 1024 || !Number.isSafeInteger(p.persistentDataLimitInodes)
      || p.persistentDataLimitInodes! < 1000 || p.persistentDataLimitInodes! > 10_000_000)) {
      throw new Error("Persistent service volumes require valid byte and inode quotas.");
    }
    if (!p.persistentMountPath && (p.persistentDataLimitBytes != null || p.persistentDataLimitInodes != null)) throw new Error("Persistent service quotas require a persistent mount path.");
    if ((p.ports?.length ?? 0) > 10) throw new Error("A service may publish at most 10 additional ports.");
    if (!Number.isSafeInteger(p.diskBytes) || p.diskBytes < 256 * 1024 * 1024) throw new Error("Invalid service writable-layer disk limit.");
    const portKeys = new Set<string>();
    for (const port of p.ports ?? []) {
      if (!Number.isInteger(port.container) || port.container < 1 || port.container > 65535 || !Number.isInteger(port.host) || port.host < 1024 || port.host > 65535 || !["tcp", "udp"].includes(port.protocol)) throw new Error("Invalid additional port mapping.");
      if (port.hostIp !== "0.0.0.0" && port.hostIp !== "127.0.0.1" && !isPrivateHostIp(port.hostIp)) throw new Error("Additional ports may bind only to the public wildcard, loopback, or a private node address.");
      const key = `${port.host}/${port.protocol}`;
      if (portKeys.has(key)) throw new Error("Duplicate additional host port mapping.");
      portKeys.add(key);
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(p.image) && !/^arcten\/[a-z0-9-]+:[0-9a-f]{8}$/.test(p.image) && !/^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/.test(p.image)) throw new Error("Deployments must reference a local Arcten image or an immutable registry digest.");
    if (!isScheduledJob) await this.edge.ensure(p.edge, (t) => log(t, "system"));
    const deploySecrets = [p.registry?.password].filter((x): x is string => !!x);
    const safeLog: Log = (text, stream) => log(deploySecrets.reduce((value, secret) => value.split(secret).join("***"), text), stream);

    if (p.image.includes("@sha256:")) {
      if (!p.registry || !p.image.startsWith(`${p.registry.host}/`)) throw new Error("Registry credentials or matching registry configuration are missing for this image.");
      validateRegistry(p.registry);
      const dockerConfig = this.dockerConfigDir();
      try {
        await this.registryLogin(p.registry, dockerConfig, safeLog);
        safeLog(`Pulling ${p.image}`, "system");
        await run("docker", ["pull", p.image], safeLog, { timeoutMs: 10 * 60_000, env: { DOCKER_CONFIG: dockerConfig } });
      } finally {
        rmSync(dockerConfig, { recursive: true, force: true });
      }
    }

    await this.scanImage(p.image, safeLog, p.scanPolicy ?? "block");

    // Scheduled-only workloads prepare an immutable revision on this node,
    // but don't keep an idle container running between isolated job runs.
    if (isScheduledJob) {
      if (!await this.runtime.imageExists(p.image)) throw new Error("The scheduled workload image wasn't available after deployment.");
      log(`Scheduled workload image for revision ${p.revision} is ready`, "system");
      return { containerName: "", revision: p.revision, retired: [] };
    }

    const quota = await writableLayerQuotaSupport(this.runtime);
    if (!quota.supported) throw new Error(`Deployment stopped because this node cannot enforce the configured ${p.diskBytes}-byte Docker writable-layer limit: ${quota.reason}`);
    log(`Docker writable-layer limit enabled: ${p.diskBytes} bytes`, "system");
    const persistentMounts = p.persistentMountPath ? [{
      source: scheduledDataPath(this.stateDir, p.serviceId, p.serviceId), target: p.persistentMountPath, readOnly: false,
    }] : [];
    if (persistentMounts.length) {
      const volumesRoot = path.join(this.stateDir, "volumes");
      const serviceRoot = path.join(volumesRoot, p.serviceId);
      mkdirSync(serviceRoot, { recursive: true, mode: 0o700 });
      if (!lstatSync(volumesRoot).isDirectory() || lstatSync(volumesRoot).isSymbolicLink()
        || !lstatSync(serviceRoot).isDirectory() || lstatSync(serviceRoot).isSymbolicLink()) throw new Error("The persistent service data root is unsafe.");
      mkdirSync(persistentMounts[0]!.source, { recursive: true, mode: 0o700 });
      if (!lstatSync(persistentMounts[0]!.source).isDirectory() || lstatSync(persistentMounts[0]!.source).isSymbolicLink()) throw new Error("The persistent service volume is unsafe.");
      await applyPersistentVolumeQuota(p.serviceId, p.serviceId, p.persistentDataLimitBytes!, p.persistentDataLimitInodes!);
      log(`Persistent service volume quotas enforced: ${p.persistentDataLimitBytes} bytes and ${p.persistentDataLimitInodes} inodes`, "system");
      // Bind mounts are not chowned to the image user the way Docker named volumes are, so give the
      // volume to the container's user. Images with no USER run as root (0:0); buildpack images use a
      // numeric uid:gid. A non-numeric (named) user can't be resolved to an id here, so it's left alone.
      const owner = parseImageUserIds(await this.runtime.imageUser(p.image).catch(() => ""));
      if (owner) {
        // Best effort: a quota helper too old to support chown (node not yet reinstalled) must not
        // fail the deploy. The container then crashes with "permission denied" as before, no worse.
        try {
          await chownPersistentVolume(p.serviceId, p.serviceId, owner[0], owner[1]);
          log(`Persistent service volume owned by ${owner[0]}:${owner[1]} (the container's user)`, "system");
        } catch (e) {
          log(`Could not give the persistent volume to the container's user (${owner[0]}:${owner[1]}); the container may fail to write it. Re-run the node installer to update the volume-quota helper. ${(e as Error).message}`, "system");
        }
      } else {
        log("Persistent service volume left as is: the image runs as a named user whose id can't be resolved; it must run as root or a numeric uid to write the volume.", "system");
      }
    }
    const name = `ls-${p.slug}-${p.serviceId.slice(0, 8)}-r${p.revision}-${p.deploymentId.slice(0, 6)}`;
    const previous = (await this.runtime.listByLabel(`arcten.service=${p.serviceId}`)).filter((c) => c.managed && c.kind !== "scheduled_job" && c.name !== name);
    const previousRunning = previous.filter((c) => c.state === "running");

    let id: string;
    const existing = await this.runtime.inspect(name);
    const createRevision = () => this.runtime.create({
        name,
        image: p.image,
        cmd: p.startCommand ? ["/bin/sh", "-c", p.startCommand] : undefined,
        env: { PORT: String(p.port), ...p.env },
        labels: {
          "arcten.service": p.serviceId,
          "arcten.kind": p.kind ?? "web_application",
          "arcten.revision": String(p.revision),
          "arcten.deployment": p.deploymentId,
          "arcten.port": String(p.port),
          "arcten.health_path": p.healthPath,
        },
        network: EDGE_NETWORK,
        mounts: persistentMounts,
        cpuMillis: p.cpuMillis,
        memoryBytes: p.memoryBytes,
        ...(quota.supported ? { storageBytes: p.diskBytes } : {}),
        ports: p.ports,
      });
    if (existing) {
      log(`Resuming with existing container ${name}`, "system"); // replay after an agent restart
      id = existing.id;
    } else {
      log(`Starting revision ${p.revision} as ${name} (${(p.cpuMillis / 1000).toFixed(2)} vCPU, ${Math.round(p.memoryBytes / 1048576)} MiB)`, "system");
      id = await createRevision();
    }

    // Docker binds published ports when a container starts. For services with
    // host ports, stop the old revision first, then restore it if startup fails.
    try {
      if (p.ports?.length || p.strategy === "recreate") {
        for (const c of previousRunning) {
          log(p.strategy === "recreate" ? `Recreate strategy: stopping ${c.name} first` : `Pausing ${c.name} to transfer published ports`, "system");
          await this.runtime.stop(c.id, 15);
        }
      }
      await this.runtime.start(id);
      if (!isWorker && p.detectPort && !existing) {
        const found = await this.detectListeningPort(id, p, log);
        if (found !== null && found !== p.port) {
          // Recreate so PORT, the container's port label (used for routing and health probes) and
          // the route all agree on the detected port.
          log(`The app is listening on port ${found}, not ${p.port}. Restarting it with PORT=${found} and routing to ${found}.`, "system");
          await this.runtime.remove(id);
          p = { ...p, port: found };
          id = await createRevision();
          await this.runtime.start(id);
        }
      }
      if (isWorker) await this.waitWorkerReady(id, p.healthTimeoutSeconds, log);
      else await this.waitHealthy(id, p, log);
    } catch (err) {
      const tail = await this.runtime.logs(id, 30).catch(() => []);
      for (const l of tail) log(l.text, l.stream);
      log("Removing the failed revision and restoring the previous revision when published ports are assigned.", "system");
      await this.runtime.remove(id).catch(() => {});
      for (const c of previousRunning) await this.runtime.start(c.id).catch((restoreError) => log(`Could not resume previous revision ${c.name}: ${(restoreError as Error).message}`, "stderr"));
      const e = err as Error & { previousKept?: boolean };
      e.previousKept = previousRunning.length > 0;
      throw e;
    }

    if (!isWorker) {
      // Switch traffic, then verify through the edge before retiring the old revision.
      const priorTarget = this.edge.currentTarget(p.serviceId);
      this.edge.writeRoutes({ serviceId: p.serviceId, target: { host: name, port: p.port }, domains: p.domains, healthPath: p.healthPath }, p.edge);
      if (p.domains.length) {
        const ok = await this.verifyEdge(p.domains[0]!.hostname, p.healthPath, p.edge.httpPort, name, log);
        if (!ok) {
          log("The edge proxy couldn't reach the new revision. Restoring the previous route.", "system");
          if (priorTarget) {
            const u = new URL(priorTarget);
            this.edge.writeRoutes({ serviceId: p.serviceId, target: { host: u.hostname, port: Number(u.port) }, domains: p.domains, healthPath: p.healthPath }, p.edge);
          } else this.edge.removeRoutes(p.serviceId);
          await this.runtime.remove(id).catch(() => {});
          for (const c of previousRunning) await this.runtime.start(c.id).catch((restoreError) => log(`Could not resume previous revision ${c.name}: ${(restoreError as Error).message}`, "stderr"));
          const e = new Error("Edge routing check failed") as Error & { previousKept?: boolean };
          e.previousKept = previousRunning.length > 0;
          throw e;
        }
      } else {
        log("No domains configured: the service is reachable only on the internal network.", "system");
      }
    }

    // Blue/green monitoring window: watch the new revision while the previous one is still
    // running, and switch straight back to it if the new one restarts or stops answering.
    const windowSeconds = Math.max(0, Math.min(1800, p.stabilisationSeconds ?? 30));
    if (windowSeconds > 0) {
      const problem = await this.monitorRevision(id, p, isWorker, windowSeconds, log);
      if (problem) {
        log(`Monitoring failed: ${problem}. Rolling back to the previous revision.`, "system");
        const tail = await this.runtime.logs(id, 30).catch(() => []);
        for (const l of tail) log(l.text, l.stream);
        for (const c of previousRunning) await this.runtime.start(c.id).catch((restoreError) => log(`Could not resume previous revision ${c.name}: ${(restoreError as Error).message}`, "stderr"));
        if (!isWorker) {
          const prior = previousRunning[0];
          const priorPort = Number((prior ? (await this.runtime.inspect(prior.id))?.labels?.["arcten.port"] : undefined) ?? p.port);
          if (prior) this.edge.writeRoutes({ serviceId: p.serviceId, target: { host: prior.name, port: priorPort }, domains: p.domains, healthPath: p.healthPath }, p.edge);
          else this.edge.removeRoutes(p.serviceId);
        }
        await this.runtime.remove(id).catch(() => {});
        const e = new Error(previousRunning.length ? `Rolled back: ${problem}` : `Revision failed during monitoring: ${problem}`) as Error & { previousKept?: boolean };
        e.previousKept = previousRunning.length > 0;
        throw e;
      }
    }

    for (const c of previous) {
      log(`Retiring ${c.name}`, "system");
      await this.runtime.stop(c.id, 15).catch(() => {});
      await this.runtime.remove(c.id).catch(() => {});
    }
    log(isWorker ? `Worker revision ${p.revision} is running` : `Revision ${p.revision} is live`, "system");
    return { containerName: name, revision: p.revision, retired: previous.map((c) => c.name), port: p.port };
  }

  /**
   * Waits for the new revision to listen on a TCP port and returns it: PORT if the app honours it,
   * otherwise the port it chose (see port-detect.ts). Returns null if nothing listens before the
   * health timeout, so the normal health check reports the failure.
   */
  private async detectListeningPort(id: string, p: DeployParams, log: Log): Promise<number | null> {
    const exposed = parseExposedPorts(await run("docker", ["image", "inspect", "--format", "{{json .Config.ExposedPorts}}", p.image], () => {}, { capture: true, timeoutMs: 15_000 }).catch(() => ""));
    const quick = [...new Set([p.port, ...exposed, ...COMMON_PORTS])];
    const all = Array.from({ length: 65535 }, (_, i) => i + 1);
    const deadline = Date.now() + p.healthTimeoutSeconds * 1000;
    let lastFullScan = 0;
    let announced = false;
    while (Date.now() < deadline) {
      const c = await this.runtime.inspect(id);
      if (!c || !c.state.running || c.state.restartCount > 0) return null; // waitHealthy reports the crash
      if (c.ip) {
        if (await tcpOpen(c.ip, p.port)) return p.port;
        if (!announced) { log(`Port detection: waiting for the app to listen (trying PORT=${p.port}${exposed.length ? `, EXPOSE ${exposed.join(", ")}` : ""} and common ports)`, "system"); announced = true; }
        let listening = await openPorts(c.ip, quick);
        if (!listening.length && Date.now() - lastFullScan > 5_000) {
          lastFullScan = Date.now();
          listening = await openPorts(c.ip, all);
        }
        if (listening.length) {
          // Give an app that also opens PORT a moment, so a side port (debugger, metrics) doesn't win the race.
          await sleep(2_000);
          if (await tcpOpen(c.ip, p.port)) return p.port;
          const ip = c.ip;
          const chosen = await choosePort(listening, {
            preferred: p.port, exposed,
            answersHealth: async (port) => { const st = await httpStatus(`http://${ip}:${port}${p.healthPath}`, 2000).catch(() => 0); return st >= 200 && st < 400; },
          });
          if (chosen !== null) {
            log(`Port detection: found ${listening.length === 1 ? "port" : `ports ${listening.join(", ")}; using`} ${chosen}`, "system");
            return chosen;
          }
        }
      }
      await sleep(1_000);
    }
    log("Port detection: nothing was listening before the health timeout.", "system");
    return null;
  }

  /** One Trivy scan at a time: concurrent scans block on Trivy's cache lock. */
  private scanQueue: Promise<unknown> = Promise.resolve();
  private scanning = 0;

  private async scanImage(image: string, log: Log, policy: "block" | "warn" = "block") {
    const cacheDir = path.join(this.stateDir, "trivy-cache");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (this.scanning) log("Waiting for another image scan on this node to finish", "system");
    const turn = this.scanQueue.then(() => undefined, () => undefined);
    let release!: () => void;
    this.scanQueue = new Promise<void>((r) => { release = r; });
    this.scanning++;
    await turn;
    // A scan left running by an earlier agent process (killed during an update or restart) keeps
    // Trivy's cache locked, and every later scan would wait on it until its time limit.
    const stale = killStaleTrivy(cacheDir);
    if (stale) log(`Stopped ${stale} leftover image scan${stale === 1 ? "" : "s"} from an earlier agent run that ${stale === 1 ? "was" : "were"} holding the scanner's cache`, "system");
    log(`Scanning image ${image} for vulnerabilities, embedded secrets, and image configuration issues`, "system");
    const started = Date.now();
    const heartbeat = setInterval(() => log(`Still scanning (${Math.round((Date.now() - started) / 60_000)} min). The first scan of the day also refreshes the vulnerability database.`, "system"), 60_000);
    let output: string;
    try {
      output = await run("trivy", ["image", "--cache-dir", cacheDir, "--timeout", "9m", "--scanners", "vuln,secret", "--image-config-scanners", "misconfig,secret", "--severity", "HIGH,CRITICAL", "--format", "json", "--quiet", image], () => {}, { capture: true, timeoutMs: 10 * 60_000 });
    } catch (error) {
      throw new Error(`Image security scan could not complete; deployment was stopped. ${String((error as Error).message).slice(0, 400)}`);
    } finally {
      clearInterval(heartbeat);
      this.scanning--;
      release();
    }
    log(`Image scan took ${Math.round((Date.now() - started) / 1000)}s`, "system");
    let report: { SchemaVersion?: number; ArtifactName?: string; Results?: Array<{
      Target?: string;
      Vulnerabilities?: Array<{ VulnerabilityID?: string; PkgName?: string; InstalledVersion?: string; FixedVersion?: string; Severity?: string }> | null;
      Secrets?: Array<{ RuleID?: string; Category?: string; Severity?: string; Title?: string; StartLine?: number; EndLine?: number }> | null;
      Misconfigurations?: Array<{ ID?: string; Severity?: string }> | null;
    }> };
    try { report = JSON.parse(output) as typeof report; }
    catch { throw new Error("Image security scan returned an invalid report; deployment was stopped."); }
    if (report.SchemaVersion !== 2 || !report.ArtifactName || !Array.isArray(report.Results)) throw new Error("Image security scan returned an incomplete report; deployment was stopped.");
    const findings = (report.Results ?? []).flatMap((result) => (result.Vulnerabilities ?? []).map((finding) => ({ ...finding, target: result.Target ?? "image" })));
    const secretFindings = (report.Results ?? []).flatMap((result) => (result.Secrets ?? []).map((finding) => ({ ...finding, target: result.Target ?? "image" })));
    const misconfigFindings = (report.Results ?? []).flatMap((result) => (result.Misconfigurations ?? []).map((finding) => ({ ...finding, target: result.Target ?? "image" })));
    const high = findings.filter((finding) => finding.Severity === "HIGH");
    const critical = findings.filter((finding) => finding.Severity === "CRITICAL");
    const fixableCritical = critical.filter((finding) => !!finding.FixedVersion);
    const highSecrets = secretFindings.filter((finding) => finding.Severity === "HIGH");
    const criticalSecrets = secretFindings.filter((finding) => finding.Severity === "CRITICAL");
    const blockedSecrets = [...highSecrets, ...criticalSecrets];
    const criticalMisconfigurations = misconfigFindings.filter((finding) => finding.Severity === "CRITICAL");
    log(`Image scan completed: ${critical.length} critical, ${high.length} high vulnerabilities; ${secretFindings.length} secret findings (${blockedSecrets.length} high/critical); ${misconfigFindings.length} high/critical image configuration findings (${criticalMisconfigurations.length} critical); ${fixableCritical.length} fixable critical vulnerabilities`, fixableCritical.length || blockedSecrets.length || criticalMisconfigurations.length ? "stderr" : "system");
    for (const finding of findings.slice(0, 20)) {
      log(`${finding.Severity ?? "UNKNOWN"} ${finding.VulnerabilityID ?? "unknown"} · ${finding.PkgName ?? "package"} ${finding.InstalledVersion ?? ""}${finding.FixedVersion ? ` → ${finding.FixedVersion}` : " · no fixed version known"} · ${finding.target}`, finding.Severity === "CRITICAL" ? "stderr" : "system");
    }
    for (const finding of secretFindings.slice(0, 20)) {
      // Never include Trivy's Match field: it can contain the secret itself.
      const location = finding.StartLine ? `:${finding.StartLine}${finding.EndLine && finding.EndLine !== finding.StartLine ? `-${finding.EndLine}` : ""}` : "";
      log(`${finding.Severity ?? "UNKNOWN"} secret ${finding.RuleID ?? finding.Category ?? "unknown"} · ${finding.target}${location}`, finding.Severity === "HIGH" || finding.Severity === "CRITICAL" ? "stderr" : "system");
    }
    for (const finding of misconfigFindings.slice(0, 20)) {
      // Keep diagnostics to stable scanner metadata; don't echo config-derived messages into deployment logs.
      log(`${finding.Severity ?? "UNKNOWN"} image configuration ${finding.ID ?? "unknown"} · ${finding.target}`, finding.Severity === "CRITICAL" ? "stderr" : "system");
    }
    if (fixableCritical.length && policy === "warn") log(`Image scan policy is warn: deploying despite ${fixableCritical.length} fixable critical vulnerabilities. Update the affected packages soon.`, "stderr");
    else if (fixableCritical.length) throw new Error(`Image scan blocked deployment: found ${fixableCritical.length} fixable critical vulnerabilities. Review the findings above, update the image, and deploy again, or set the service's image scan policy to warn.`);
    if (findings.length > 20) log(`Additional scan findings omitted from deployment log: ${findings.length - 20}`, "system");
    if (secretFindings.length > 20) log(`Additional secret findings omitted from deployment log: ${secretFindings.length - 20}`, "system");
    if (misconfigFindings.length > 20) log(`Additional image configuration findings omitted from deployment log: ${misconfigFindings.length - 20}`, "system");
    if (blockedSecrets.length) throw new Error(`Image scan blocked deployment: found ${blockedSecrets.length} high or critical secret findings. Remove embedded credentials and rotate any exposed secrets before deploying again.`);
    if (criticalMisconfigurations.length && policy === "warn") log(`Image scan policy is warn: deploying despite ${criticalMisconfigurations.length} critical image configuration findings.`, "stderr");
    else if (criticalMisconfigurations.length) throw new Error(`Image scan blocked deployment: found ${criticalMisconfigurations.length} critical image configuration findings. Review the findings above and correct the image before deploying again.`);
  }

  private dockerConfigDir() {
    const root = path.join(this.stateDir, "builds");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(path.join(root, ".docker-config-"));
    return dir;
  }

  private async registryLogin(registry: NonNullable<BuildParams["registry"]>, dockerConfig: string, log: Log, signal?: AbortSignal) {
    if (!registry.username || !registry.password) return;
    await run("docker", ["login", registry.host, "--username", registry.username, "--password-stdin"], log, {
      signal, timeoutMs: 30_000, env: { DOCKER_CONFIG: dockerConfig }, input: registry.password,
    });
  }

  private async waitHealthy(id: string, p: DeployParams, log: Log) {
    const deadline = Date.now() + p.healthTimeoutSeconds * 1000;
    let lastErr = "";
    let attempt = 0;
    while (Date.now() < deadline) {
      const c = await this.runtime.inspect(id);
      if (!c) throw new Error("The container disappeared during startup");
      // The restart policy would keep a crashing process "restarting" forever: any restart during startup is a crash.
      if (c.state.restartCount > 0 || c.state.status === "restarting" || (!c.state.running && ["exited", "dead"].includes(c.state.status))) {
        throw new Error(`The container crashed during startup (exit code ${c.state.exitCode}${c.state.restartCount ? `, restarted ${c.state.restartCount}×` : ""}). See the output above.`);
      }
      if (c.ip) {
        const status = await httpStatus(`http://${c.ip}:${p.port}${p.healthPath}`, 3000).catch((e: Error) => {
          lastErr = e.message;
          return 0;
        });
        if (status >= 200 && status < 400) {
          log(`Health check passed: GET ${p.healthPath} → ${status}`, "system");
          return;
        }
        if (status) lastErr = `HTTP ${status}`;
      }
      if (attempt++ % 5 === 0) log(`Waiting for GET ${p.healthPath} on port ${p.port}…${lastErr ? ` (${lastErr})` : ""}`, "system");
      await sleep(1000);
    }
    throw new Error(`Health check didn't pass within ${p.healthTimeoutSeconds}s (${lastErr || "no response"}). Check the port and health path.`);
  }

  /** Returns a problem description if the revision restarts, stops or fails health checks during the window. */
  private async monitorRevision(id: string, p: DeployParams, isWorker: boolean, seconds: number, log: Log): Promise<string | null> {
    log(`Monitoring revision ${p.revision} for ${seconds}s before retiring the previous revision`, "system");
    const deadline = Date.now() + seconds * 1000;
    let failures = 0;
    while (Date.now() < deadline) {
      await sleep(Math.min(5000, Math.max(0, deadline - Date.now())));
      const c = await this.runtime.inspect(id);
      if (!c) return "the container disappeared";
      if (!c.state.running || c.state.restartCount > 0) return `the container ${c.state.restartCount > 0 ? `restarted ${c.state.restartCount}×` : `stopped (exit code ${c.state.exitCode})`}`;
      if (!isWorker && c.ip) {
        const status = await httpStatus(`http://${c.ip}:${p.port}${p.healthPath}`, 3000).catch(() => 0);
        if (status >= 200 && status < 400) failures = 0;
        else if (++failures >= 3) return `GET ${p.healthPath} failed 3 times in a row (${status ? `HTTP ${status}` : "no response"})`;
      }
    }
    log(`Revision ${p.revision} stayed healthy through the monitoring window`, "system");
    return null;
  }

  private async waitWorkerReady(id: string, timeoutSeconds: number, log: Log) {
    const stableForMs = Math.min(5_000, Math.max(1_000, timeoutSeconds * 1000));
    const deadline = Date.now() + stableForMs;
    while (Date.now() < deadline) {
      const c = await this.runtime.inspect(id);
      if (!c) throw new Error("The worker container disappeared during startup");
      if (!c.state.running || c.state.status !== "running" || c.state.restartCount > 0) {
        throw new Error(`The worker exited during startup (status ${c.state.status}, exit code ${c.state.exitCode}).`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, deadline - Date.now())));
    }
    log("Worker process remained running through its startup check", "system");
  }

  /**
   * Confirms the edge has loaded the NEW route before the old revision is retired: the
   * probe router only exists in the new config, and only answers for this revision.
   */
  private async verifyEdge(host: string, pathName: string, port: number, revisionName: string, log: Log) {
    let last = "no response";
    for (let i = 0; i < 30; i++) {
      const s = await httpStatus(`http://127.0.0.1:${port}${pathName}`, 3000, probeHost(revisionName)).catch((e: Error) => { last = e.message; return 0; });
      // The app's own health was already checked directly; this only proves the edge routes to the
      // new revision. Traefik itself answers 404 (route not loaded) or 502/503/504 (can't reach it);
      // any other answer came from the app.
      if (s > 0 && s !== 404 && s !== 502 && s !== 503 && s !== 504) {
        log(`Edge check passed: new route for ${host} is live (${pathName} → ${s})`, "system");
        // Give in-flight requests on the old revision a moment to drain before it's stopped.
        await sleep(2000);
        return true;
      }
      if (s) last = `HTTP ${s}`;
      await sleep(500);
    }
    // Say why, so a failed check can be fixed without shell access to the node.
    const hint = last.startsWith("HTTP 404") ? " (the edge hasn't loaded the new route)"
      : /^HTTP 50[234]/.test(last) ? " (the edge can't reach the container on the arcten-edge network)"
      : /^HTTP 403/.test(last) ? " (refused by the app or an allow-list)"
      : /ECONNREFUSED|ECONNRESET|socket hang up/.test(last) ? ` (nothing is answering on 127.0.0.1:${port}; is the edge proxy running?)` : "";
    log(`Edge check via 127.0.0.1:${port} → ${probeHost(revisionName)}${pathName}: last result ${last}${hint}`, "stderr");
    const edge = await this.runtime.inspect(EDGE_CONTAINER).catch(() => null);
    log(`Edge proxy container: ${edge ? (edge.state.running ? "running" : "not running") : "missing"}`, "stderr");
    if (edge) for (const l of (await this.runtime.logs(edge.id, 15).catch(() => []))) log(`edge: ${l.text}`, "stderr");
    return false;
  }

  ensureEdge(edge: EdgeConfig, log: Log) {
    return this.edge.ensure(edge, (t) => log(t, "system"));
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  private async current(serviceId: string) {
    const all = (await this.runtime.listByLabel(`arcten.service=${serviceId}`)).filter((c) => c.managed && c.kind !== "scheduled_job");
    return all.sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0) || b.createdUnix - a.createdUnix)[0] ?? null;
  }

  async lifecycle(serviceId: string, action: "start" | "stop" | "restart") {
    const c = await this.current(serviceId);
    if (!c) throw new Error("This service has no container on this node. Deploy it first.");
    if (action === "start") await this.runtime.start(c.id);
    if (action === "stop") await this.runtime.stop(c.id, 30);
    if (action === "restart") await this.runtime.restart(c.id, 30);
    return { container: c.name };
  }

  /** Probe an active web revision over its private Docker bridge address. */
  async probeHealth(containerId: string): Promise<{ available: boolean; healthy: boolean }> {
    const c = await this.runtime.inspect(containerId).catch(() => null);
    if (!c?.state.running) return { available: false, healthy: false };
    const kind = c.labels["arcten.kind"];
    if (kind !== "web_application" && kind !== "static_site") return { available: false, healthy: false };
    const port = Number(c.labels["arcten.port"]);
    const healthPath = c.labels["arcten.health_path"];
    const ip = c.networks[EDGE_NETWORK];
    if (!ip || !Number.isInteger(port) || port < 1 || port > 65535 || !healthPath || !/^\/[^\s]{0,199}$/.test(healthPath)) {
      return { available: false, healthy: false };
    }
    try {
      const status = await httpStatus(`http://${ip}:${port}${healthPath}`, 3000);
      return { available: true, healthy: status >= 200 && status < 400 };
    } catch {
      return { available: true, healthy: false };
    }
  }

  async routes(serviceId: string, domains: RouteDomain[], healthPath: string, edge: EdgeConfig, log: Log) {
    const c = await this.current(serviceId);
    await this.edge.ensure(edge, (t) => log(t, "system"));
    const inspect = c ? await this.runtime.inspect(c.id) : null;
    const port = Number(inspect?.labels["arcten.port"] ?? 0);
    this.edge.writeRoutes({ serviceId, target: c && port ? { host: c.name, port } : null, domains, healthPath }, edge);
    return { domains: domains.map((d) => d.hostname), target: c?.name ?? null };
  }

  /** What the edge proxy is doing for this service right now: the upstream it forwards to and the hostnames it answers. */
  async routeInfo(serviceId: string) {
    const c = await this.current(serviceId).catch(() => null);
    return { container: c?.name ?? null, upstream: this.edge.currentTarget(serviceId), routes: this.edge.routedHosts(serviceId) };
  }

  async logs(serviceId: string, tail: number) {
    const c = await this.current(serviceId);
    if (!c) return { container: null, lines: [] };
    return { container: c.name, lines: await this.runtime.logs(c.id, tail) };
  }

  /**
   * Runs a one-off shell command inside the service's running container (like `docker exec`),
   * streaming output into the operation log. Non-interactive: no TTY and no stdin.
   */
  async exec(serviceId: string, command: string, timeoutSeconds: number, log: Log) {
    if (!command.trim() || command.length > 4000 || command.includes("\0")) throw new Error("Invalid command.");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 3600) throw new Error("Invalid command timeout.");
    if (!this.runtime.exec) throw new Error("This agent's container runtime can't run commands. Update the node agent.");
    const c = await this.current(serviceId);
    if (!c) throw new Error("This service has no container on this node. Deploy it first.");
    if (c.state !== "running") throw new Error("The service isn't running. Start it, then run the command again.");
    // The control plane keeps at most 5,000 log lines per operation; stop just short so the notice is stored.
    const MAX_LINES = 4_990;
    let emitted = 0;
    let truncated = false;
    const partial = { stdout: "", stderr: "" };
    const emit = (stream: "stdout" | "stderr", line: string) => {
      if (emitted >= MAX_LINES) {
        if (!truncated) { truncated = true; log(`Output truncated after ${MAX_LINES.toLocaleString("en-AU")} lines; the command keeps running until it finishes or hits the time limit.`, "system"); }
        return;
      }
      emitted++;
      log(line.replace(/\r$/, ""), stream);
    };
    const r = await this.runtime.exec(c.id, ["/bin/sh", "-c", command], {
      timeoutMs: timeoutSeconds * 1000,
      onOutput: (stream, chunk) => {
        const parts = (partial[stream] + chunk).split("\n");
        partial[stream] = parts.pop() ?? "";
        for (const line of parts) emit(stream, line);
      },
    });
    for (const stream of ["stdout", "stderr"] as const) if (partial[stream]) emit(stream, partial[stream]);
    if (r.timedOut) throw new Error(r.killed === false
      ? `The command hit its ${timeoutSeconds}-second limit, but Arcten couldn't stop it; it may still be running in the container.`
      : `The command was stopped after ${timeoutSeconds} seconds.`);
    if ((r.exitCode === 126 || r.exitCode === 127) && emitted === 0) log("The container may not include /bin/sh (distroless or scratch images can't run shell commands).", "system");
    return { container: c.name, exitCode: r.exitCode };
  }

  async runScheduledJob(p: ScheduledJobParams, log: Log) {
    if (![p.serviceId, p.scheduleId, p.runId].every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) throw new Error("Invalid scheduled job identity.");
    if (!/^sha256:[0-9a-f]{64}$/.test(p.image) && !/^arcten\/[a-z0-9-]+:[0-9a-f]{8}$/.test(p.image) && !/^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/.test(p.image)) throw new Error("Scheduled jobs must use an Arcten image or immutable registry digest.");
    if (!p.command.trim() || p.command.length > 1000 || !p.env || typeof p.env !== "object" || Object.values(p.env).some((value) => typeof value !== "string") || !Number.isInteger(p.timeoutSeconds) || p.timeoutSeconds < 10 || p.timeoutSeconds > 3600 || !Number.isInteger(p.cpuMillis) || p.cpuMillis < 50 || p.cpuMillis > 64000 || !Number.isSafeInteger(p.memoryBytes) || p.memoryBytes < 32 * 1024 * 1024) throw new Error("Invalid scheduled job parameters.");
    if (!Number.isSafeInteger(p.diskBytes) || p.diskBytes < 64 * 1024 * 1024) throw new Error("Invalid scheduled job writable-layer disk limit.");
    if (p.persistentMountPath != null && !validPersistentMountPath(p.persistentMountPath)) throw new Error("Invalid scheduled job persistent mount path.");
    if ((p.persistentDataLimitBytes == null) !== (p.persistentDataLimitInodes == null)) throw new Error("Scheduled job data byte and inode quotas must be configured together.");
    if ((p.persistentDataLimitBytes != null || p.persistentDataLimitInodes != null) && !p.persistentMountPath) throw new Error("Scheduled job data quotas require a persistent data path.");
    if (!await this.runtime.imageExists(p.image)) throw new Error("The scheduled job image is not present on this node. Redeploy the service before retrying.");
    if (p.persistentMountPath && p.persistentDataLimitBytes != null && p.persistentDataLimitInodes != null) {
      const dataDir = path.join(this.stateDir, "volumes", p.serviceId, p.scheduleId);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      await applyPersistentVolumeQuota(p.serviceId, p.scheduleId, p.persistentDataLimitBytes, p.persistentDataLimitInodes);
      log(`Persistent data quotas enforced: ${p.persistentDataLimitBytes} bytes and ${p.persistentDataLimitInodes} inodes`, "system");
    } else if (p.persistentMountPath) {
      await clearPersistentVolumeQuota(p.serviceId, p.scheduleId).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
    const name = `ls-job-${p.serviceId.slice(0, 8)}-${p.scheduleId.slice(0, 6)}-${p.runId.slice(0, 6)}`;
    const existing = await this.runtime.inspect(name);
    let id: string;
    if (existing) {
      if (existing.labels["arcten.managed"] !== "true" || existing.labels["arcten.kind"] !== "scheduled_job" || existing.labels["arcten.run"] !== p.runId || existing.labels["arcten.schedule"] !== p.scheduleId || existing.labels["arcten.service"] !== p.serviceId) throw new Error("Refused to reuse a container that doesn't belong to this scheduled run.");
      id = existing.id;
      log(`Resuming scheduled command container ${name}`, "system");
    } else {
      const quota = await writableLayerQuotaSupport(this.runtime);
      if (!quota.supported) throw new Error(`Scheduled run stopped because this node cannot enforce the configured ${p.diskBytes}-byte Docker writable-layer limit: ${quota.reason}`);
      log(`Docker writable-layer limit enabled: ${p.diskBytes} bytes`, "system");
      const mounts = p.persistentMountPath ? [{
        source: path.join(this.stateDir, "volumes", p.serviceId, p.scheduleId),
        target: p.persistentMountPath,
        readOnly: false,
      }] : [];
      if (mounts.length) mkdirSync(mounts[0]!.source, { recursive: true, mode: 0o700 });
      id = await this.runtime.create({
        name, image: p.image, cmd: ["/bin/sh", "-c", p.command], env: p.env,
        labels: { "arcten.service": p.serviceId, "arcten.kind": "scheduled_job", "arcten.schedule": p.scheduleId, "arcten.run": p.runId, "arcten.revision": String(p.revision) },
        network: EDGE_NETWORK, cpuMillis: p.cpuMillis, memoryBytes: p.memoryBytes,
        ...(quota.supported ? { storageBytes: p.diskBytes } : {}),
        mounts,
        restartPolicy: "no", stopTimeoutSeconds: 10,
      });
      log(`Starting scheduled command on service revision ${p.revision}`, "system");
    }
    try {
      const before = await this.runtime.inspect(id);
      if (!before) throw new Error("Scheduled job container disappeared before it could start.");
      if (before.state.status === "created") await this.runtime.start(id);
      const current = await this.runtime.inspect(id);
      const stopped = current && !current.state.running ? true : await this.runtime.waitStopped(id, p.timeoutSeconds * 1000);
      if (!stopped) {
        await this.runtime.stop(id, 10).catch(() => {});
        const timeoutLines = await this.runtime.logs(id, 50).catch(() => []);
        const redactTimeout = (text: string) => Object.values(p.env).filter(Boolean).reduce((out, secret) => out.split(secret).join("***"), text);
        for (const line of timeoutLines) log(redactTimeout(line.text), line.stream);
        throw Object.assign(new Error(`Scheduled command exceeded its ${p.timeoutSeconds}s time limit.`), { scheduledJobContainerId: id });
      }
      const lines = await this.runtime.logs(id, 200).catch(() => []);
      const redact = (text: string) => Object.values(p.env).filter(Boolean).reduce((out, secret) => out.split(secret).join("***"), text);
      for (const line of lines) log(redact(line.text), line.stream);
      const state = await this.runtime.inspect(id);
      if (!state) throw Object.assign(new Error("Scheduled job container disappeared before completion."), { scheduledJobContainerId: id });
      if (state.state.exitCode !== 0) throw Object.assign(new Error(`Scheduled command exited with status ${state.state.exitCode}.`), { scheduledJobContainerId: id });
      return { containerId: id, containerName: name, exitCode: 0, revision: p.revision };
    } catch (error) {
      if (!(error as { scheduledJobContainerId?: string }).scheduledJobContainerId) Object.assign(error as object, { scheduledJobContainerId: id });
      throw error;
    }
  }

  async cleanupScheduledJobContainer(id: string) {
    if (!/^[a-f0-9]{12,64}$/.test(id)) return;
    const c = await this.runtime.inspect(id);
    if (c?.labels["arcten.managed"] === "true" && c.labels["arcten.kind"] === "scheduled_job") await this.runtime.remove(id);
  }

  async backupScheduledData(p: ScheduledDataBackupParams, log: Log) {
    if (!UUID.test(p.backupId)) throw new Error("Invalid scheduled workload backup ID.");
    const volume = scheduledDataPath(this.stateDir, p.serviceId, p.scheduleId);
    if (!p.backupStorage?.key || !p.backupStorage.uploadUrl) throw new Error("Off-node scheduled data backup instructions are incomplete.");
    if (!existsSync(volume) || !lstatSync(volume).isDirectory() || lstatSync(volume).isSymbolicLink()) throw new Error("The scheduled workload data directory is missing or unsafe.");
    const volumeBytes = directorySize(volume);
    const disk = statfsSync(tmpdir());
    const availableBytes = Number(disk.bavail) * Number(disk.bsize);
    const totalBytes = Number(disk.blocks) * Number(disk.bsize);
    const reserve = Math.max(512 * 1024 * 1024, Math.min(4 * 1024 * 1024 * 1024, Math.floor(totalBytes * 0.05)));
    if (volumeBytes * 1.02 + reserve > availableBytes) throw new Error("There isn't enough temporary disk space to archive this data while preserving node recovery headroom.");
    const temp = mkdtempSync(path.join(tmpdir(), "arcten-job-backup-"));
    const archive = path.join(temp, `${p.backupId}.tar.gz`);
    try {
      log("Creating a consistent archive of scheduled workload data", "system");
      await run("tar", ["-czf", archive, "-C", volume, "."], log, { timeoutMs: 3_600_000 });
      const sizeBytes = statSync(archive).size;
      if (!sizeBytes) throw new Error("The scheduled data archive is empty.");
      const sha256 = await hashFile(archive);
      await putWorkloadBackup(p.backupStorage.uploadUrl, archive, sizeBytes);
      log("Scheduled workload data copied off-node", "system");
      return { sizeBytes, sha256, storageKey: p.backupStorage.key };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  async restoreScheduledData(p: ScheduledDataRestoreParams, log: Log) {
    if (!UUID.test(p.backupId) || !UUID.test(p.restoreId)) throw new Error("Invalid scheduled workload restore identity.");
    const volume = scheduledDataPath(this.stateDir, p.serviceId, p.scheduleId);
    if (!p.backupStorage?.key || !p.backupStorage.downloadUrl || !/^[0-9a-f]{64}$/.test(p.sha256)) throw new Error("Off-node scheduled data restore instructions are incomplete.");
    if (existsSync(volume) && (!lstatSync(volume).isDirectory() || lstatSync(volume).isSymbolicLink())) throw new Error("The scheduled workload data directory is unsafe; refusing to replace it.");
    const parent = path.dirname(volume);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const temp = mkdtempSync(path.join(tmpdir(), "arcten-job-restore-"));
    const archive = path.join(temp, `${p.backupId}.tar.gz`);
    const stage = mkdtempSync(path.join(parent, `.arcten-restore-${p.scheduleId.slice(0, 8)}-`));
    const previous = `${volume}.arcten-previous-${p.restoreId}`;
    let movedPrevious = false;
    try {
      log("Downloading scheduled workload backup", "system");
      await getWorkloadBackup(p.backupStorage.downloadUrl, archive);
      if (await hashFile(archive) !== p.sha256) throw new Error("Scheduled workload backup checksum mismatch; current data was left untouched.");
      const members = (await run("tar", ["-tzf", archive], log, { timeoutMs: 120_000, capture: true })).split(/\r?\n/).filter(Boolean);
      if (members.length > 2_000_000 || members.some((name) => name.startsWith("/") || /^[a-z]:/i.test(name) || name.includes("\\") || name.split("/").includes(".."))) {
        throw new Error("The backup contains an unsafe or oversized file listing; current data was left untouched.");
      }
      log("Extracting backup into a staging directory", "system");
      await run("tar", ["-xzf", archive, "-C", stage, "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir"], log, { timeoutMs: 3_600_000 });
      if (existsSync(previous)) throw new Error("A previous restore snapshot already exists; refusing to overwrite it.");
      if (existsSync(volume)) { renameSync(volume, previous); movedPrevious = true; }
      try {
        renameSync(stage, volume);
      } catch (err) {
        if (movedPrevious && !existsSync(volume)) renameSync(previous, volume);
        throw err;
      }
      let previousSnapshotRetained = false;
      if (movedPrevious) {
        try { rmSync(previous, { recursive: true, force: true }); }
        catch { previousSnapshotRetained = true; log("Restore succeeded, but the previous data snapshot could not be removed; it remains on the node", "stderr"); }
      }
      log("Scheduled workload data restored", "system");
      return { restored: true, previousSnapshotRetained, storageKey: p.backupStorage.key };
    } finally {
      rmSync(temp, { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
    }
  }

  async deleteScheduledDataBackup(p: ScheduledDataBackupDeleteParams) {
    await deleteWorkloadBackup(p.backupStorage.deleteUrl);
    return { deleted: true };
  }

  async backupServiceVolume(p: ServiceVolumeBackupParams, log: Log) {
    if (!UUID.test(p.serviceId) || !UUID.test(p.backupId)) throw new Error("Invalid service-volume backup identity.");
    const volume = scheduledDataPath(this.stateDir, p.serviceId, p.serviceId);
    if (!p.backupStorage?.key || !p.backupStorage.uploadUrl) throw new Error("Off-node service-volume backup instructions are incomplete.");
    const root = lstatSync(volume);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("The service persistent volume is missing or unsafe.");
    const volumeBytes = directorySize(volume, true);
    const disk = statfsSync(tmpdir());
    const availableBytes = Number(disk.bavail) * Number(disk.bsize);
    const totalBytes = Number(disk.blocks) * Number(disk.bsize);
    const reserve = Math.max(512 * 1024 * 1024, Math.min(4 * 1024 * 1024 * 1024, Math.floor(totalBytes * 0.05)));
    if (volumeBytes * 1.02 + reserve > availableBytes) throw new Error("There isn't enough temporary disk space to archive this service data while preserving node recovery headroom.");
    const temp = mkdtempSync(path.join(tmpdir(), "arcten-service-backup-"));
    const archive = path.join(temp, `${p.backupId}.tar.gz`);
    try {
      log("Creating a checksum-verified archive of stopped service data", "system");
      await run("tar", ["-czf", archive, "-C", volume, "."], log, { timeoutMs: 3_600_000 });
      const sizeBytes = statSync(archive).size;
      if (!sizeBytes) throw new Error("The service-volume archive is empty.");
      const sha256 = await hashFile(archive);
      await putWorkloadBackup(p.backupStorage.uploadUrl, archive, sizeBytes);
      log("Service data copied to off-node backup storage", "system");
      return { sizeBytes, sha256, storageKey: p.backupStorage.key };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  async restoreServiceVolume(p: ServiceVolumeRestoreParams, log: Log) {
    if (!UUID.test(p.serviceId) || !UUID.test(p.backupId)) throw new Error("Invalid service-volume restore identity.");
    if (!Number.isSafeInteger(p.persistentDataLimitBytes) || p.persistentDataLimitBytes < 64 * 1024 * 1024
      || !Number.isSafeInteger(p.persistentDataLimitInodes) || p.persistentDataLimitInodes < 1000) throw new Error("Invalid target service-volume quota.");
    const volume = scheduledDataPath(this.stateDir, p.serviceId, p.serviceId);
    if (!p.backupStorage?.key || !p.backupStorage.downloadUrl || !/^[0-9a-f]{64}$/.test(p.sha256)) throw new Error("Off-node service-volume restore instructions are incomplete.");
    if (!Number.isSafeInteger(p.sizeBytes) || p.sizeBytes < 1) throw new Error("Invalid service-volume backup size.");
    const disk = statfsSync(tmpdir());
    const availableBytes = Number(disk.bavail) * Number(disk.bsize);
    const totalBytes = Number(disk.blocks) * Number(disk.bsize);
    const reserve = Math.max(512 * 1024 * 1024, Math.min(4 * 1024 * 1024 * 1024, Math.floor(totalBytes * 0.05)));
    if (p.sizeBytes * 1.02 + reserve > availableBytes) throw new Error("There isn't enough temporary disk space to download this backup while preserving node recovery headroom.");
    const parent = path.dirname(volume);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    let createdVolume = false;
    if (existsSync(volume)) {
      const root = lstatSync(volume);
      if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("The target service volume is unsafe; refusing to restore.");
      if (directoryUsage(volume).inodeCount > 1) throw new Error("The target service volume is not empty; current data was left untouched.");
    } else {
      mkdirSync(volume, { mode: 0o700 });
      createdVolume = true;
    }
    await applyPersistentVolumeQuota(p.serviceId, p.serviceId, p.persistentDataLimitBytes, p.persistentDataLimitInodes);
    const temp = mkdtempSync(path.join(tmpdir(), "arcten-service-restore-"));
    const archive = path.join(temp, `${p.backupId}.tar.gz`);
    const stageInside = mkdtempSync(path.join(volume, `.arcten-restore-${p.backupId.slice(0, 8)}-`));
    const stage = `${volume}.arcten-restore-${p.backupId}`;
    const previous = `${volume}.arcten-empty-${p.backupId}`;
    let movedEmptyVolume = false;
    let movedStage = false;
    try {
      log("Downloading service-volume backup", "system");
      await getWorkloadBackup(p.backupStorage.downloadUrl, archive);
      if (await hashFile(archive) !== p.sha256) throw new Error("Service-volume backup checksum mismatch; target data was left untouched.");
      const members = (await run("tar", ["-tzf", archive], log, { timeoutMs: 120_000, capture: true })).split(/\r?\n/).filter(Boolean);
      if (members.length > 2_000_000 || members.some((name) => name.startsWith("/") || /^[a-z]:/i.test(name) || name.includes("\\") || name.split("/").includes(".."))) {
        throw new Error("The backup contains an unsafe or oversized file listing; target data was left untouched.");
      }
      const verboseMembers = (await run("tar", ["-tvzf", archive], log, { timeoutMs: 120_000, capture: true })).split(/\r?\n/).filter(Boolean);
      if (verboseMembers.length !== members.length || verboseMembers.some((line) => /^[lh]/.test(line))) throw new Error("The backup contains links or an invalid archive listing; target data was left untouched.");
      log("Extracting backup into a staging directory", "system");
      await run("tar", ["-xzf", archive, "-C", stageInside, "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir"], log, { timeoutMs: 3_600_000 });
      const restoredUsage = directoryUsage(stageInside);
      if (restoredUsage.allocatedBytes > p.persistentDataLimitBytes || restoredUsage.inodeCount > p.persistentDataLimitInodes) throw new Error("The backup contents exceed the target service volume's byte or inode quota; the target was left untouched.");
      if (existsSync(previous) || existsSync(stage)) throw new Error("A previous restore staging directory already exists; refusing to overwrite it.");
      renameSync(stageInside, stage);
      renameSync(volume, previous);
      movedEmptyVolume = true;
      try {
        renameSync(stage, volume);
        movedStage = true;
        await applyPersistentVolumeQuota(p.serviceId, p.serviceId, p.persistentDataLimitBytes, p.persistentDataLimitInodes);
      } catch (error) {
        if (movedStage && existsSync(volume)) renameSync(volume, stage);
        if (movedEmptyVolume && existsSync(previous)) renameSync(previous, volume);
        throw error;
      }
      if (movedEmptyVolume) rmSync(previous, { recursive: true, force: true });
      log("Service data restored onto the empty target volume", "system");
      return { restored: true, storageKey: p.backupStorage.key };
    } finally {
      rmSync(temp, { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
      rmSync(stageInside, { recursive: true, force: true });
      if (createdVolume && !movedStage && existsSync(volume) && directoryUsage(volume).inodeCount <= 1) rmSync(volume, { recursive: true, force: true });
    }
  }

  async deleteServiceVolumeBackup(p: ScheduledDataBackupDeleteParams) {
    await deleteWorkloadBackup(p.backupStorage.deleteUrl);
    return { deleted: true };
  }

  scheduledDataUsage(p: ScheduledDataUsageParams) {
    if (!UUID.test(p.serviceId) || !UUID.test(p.scheduleId)) throw new Error("Invalid scheduled workload identity.");
    const volume = scheduledDataPath(this.stateDir, p.serviceId, p.scheduleId);
    if (!existsSync(volume)) return { initialized: false, allocatedBytes: 0, inodeCount: 0, sampledAt: new Date().toISOString() };
    const root = lstatSync(volume);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("The scheduled workload data directory is unsafe.");
    const usage = directoryUsage(volume);
    return { initialized: true, allocatedBytes: usage.allocatedBytes, inodeCount: usage.inodeCount, sampledAt: new Date().toISOString() };
  }

  async remove(serviceId: string, log: Log) {
    this.edge.removeRoutes(serviceId);
    for (const c of await this.runtime.listByLabel(`arcten.service=${serviceId}`)) {
      if (!c.managed) continue;
      log(`Removing ${c.name}`, "system");
      await this.runtime.remove(c.id);
    }
    return { removed: true };
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

function within(root: string, rel: string): string {
  const abs = path.resolve(root, rel || ".");
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`Path escapes the repository: ${rel}`);
  return abs;
}

/**
 * The numeric [uid, gid] a container runs as, from an image's `Config.User`. "" (no USER) is root,
 * [0, 0]. "uid" or "uid:gid" with numeric parts is parsed; a group left off follows the uid (either
 * way the uid owns the 0700 volume). A named user or group returns null: its id can't be resolved here.
 */
export function parseImageUserIds(user: string): [number, number] | null {
  const value = (user || "").trim();
  if (!value) return [0, 0];
  const [uidPart, gidPart] = value.split(":");
  if (!uidPart || !/^\d+$/.test(uidPart)) return null;
  const uid = Number(uidPart);
  if (!Number.isSafeInteger(uid)) return null;
  if (gidPart === undefined) return [uid, uid];
  if (!/^\d+$/.test(gidPart)) return null;
  const gid = Number(gidPart);
  if (!Number.isSafeInteger(gid)) return null;
  return [uid, gid];
}

function validPersistentMountPath(value: string) {
  const parts = value.split("/").slice(1);
  return value.length <= 240 && value.length > 1 && /^\/[A-Za-z0-9._/-]+$/.test(value) && value !== "/" &&
    parts.every((part) => part.length > 0 && part !== "." && part !== "..") &&
    !/^\/(proc|sys|dev|run|etc|usr|bin|sbin|lib|lib64)(\/|$)/.test(value);
}

export async function writableLayerQuotaSupport(runtime: Runtime): Promise<{ supported: boolean; reason: string }> {
  if (process.platform !== "linux") return { supported: false, reason: "Docker writable-layer size limits are only supported by the configured Linux storage drivers." };
  let info: Record<string, unknown>;
  try { info = await runtime.info(); }
  catch { return { supported: false, reason: "Docker storage capabilities could not be read." }; }
  const driver = typeof info.Driver === "string" ? info.Driver : "unknown";
  if (driver === "btrfs" || driver === "zfs") return { supported: true, reason: "" };
  if (driver !== "overlay2") return { supported: false, reason: `storage driver ${driver} does not expose a verified per-container size limit.` };
  const root = typeof info.DockerRootDir === "string" ? path.resolve(info.DockerRootDir) : "";
  const status = Array.isArray(info.DriverStatus) ? info.DriverStatus as unknown[][] : [];
  const backing = status.find((x) => x[0] === "Backing Filesystem")?.[1];
  if (!root || backing !== "xfs") return { supported: false, reason: "overlay2 requires an XFS Docker backing filesystem with project quotas enabled." };
  try {
    const mounts = readFileSync("/proc/mounts", "utf8").split(/\r?\n/).flatMap((line) => {
      const fields = line.split(" ");
      if (fields.length < 4) return [];
      const mountPath = fields[1]!.replace(/\\040/g, " ").replace(/\\011/g, "\t");
      return [{ mountPath, type: fields[2]!, options: fields[3]! }];
    });
    const mount = mounts.filter((x) => root === x.mountPath || root.startsWith(x.mountPath.endsWith(path.sep) ? x.mountPath : `${x.mountPath}${path.sep}`))
      .sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
    if (mount?.type === "xfs" && /(?:^|,)(?:pquota|prjquota)(?:,|$)/.test(mount.options)) return { supported: true, reason: "" };
    return { supported: false, reason: "overlay2's XFS mount for DockerRootDir does not advertise pquota or prjquota." };
  } catch {
    return { supported: false, reason: "the agent could not verify project-quota mount options for DockerRootDir." };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function scheduledDataPath(stateDir: string, serviceId: string, scheduleId: string) {
  if (!UUID.test(serviceId) || !UUID.test(scheduleId)) throw new Error("Invalid scheduled workload identity.");
  const root = path.resolve(stateDir, "volumes");
  const resolved = path.resolve(root, serviceId, scheduleId);
  if (!resolved.startsWith(root + path.sep)) throw new Error("Scheduled workload path escaped its data root.");
  return resolved;
}

function directorySize(root: string, rejectLinks = false) {
  let bytes = 0;
  let entries = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (++entries > 1_000_000) throw new Error("The scheduled data directory has too many entries to archive safely.");
      const file = path.join(current, entry.name);
      const info = lstatSync(file);
      if (info.isDirectory()) pending.push(file);
      else if (info.isFile()) {
        if (rejectLinks && info.nlink > 1) throw new Error("The data directory contains a hard link that cannot be backed up safely.");
        bytes += info.size;
      }
      else if (info.isSymbolicLink() && rejectLinks) throw new Error("The data directory contains a symbolic link that cannot be backed up safely.");
      else if (!info.isSymbolicLink()) throw new Error("The scheduled data directory contains a special file that cannot be backed up safely.");
    }
  }
  return bytes;
}

/** Reports allocated bytes and inode count without following links or mutating data. */
function directoryUsage(root: string) {
  let allocatedBytes = 0;
  let inodeCount = 0;
  let entries = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    const info = lstatSync(current);
    inodeCount++;
    allocatedBytes += Number(info.blocks ?? 0) * 512;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (++entries > 1_000_000) throw new Error("The scheduled data directory has too many entries to measure safely.");
      const file = path.join(current, entry.name);
      const child = lstatSync(file);
      inodeCount++;
      allocatedBytes += Number(child.blocks ?? 0) * 512;
      if (child.isDirectory()) pending.push(file);
    }
  }
  return { allocatedBytes, inodeCount };
}

async function hashFile(file: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

function signedBackupUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || !url.searchParams.has("X-Amz-Signature")) throw new Error("Invalid off-node scheduled data backup URL.");
  return url;
}

async function putWorkloadBackup(raw: string, file: string, sizeBytes: number) {
  const url = signedBackupUrl(raw);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(url, { method: "PUT", headers: { "content-length": sizeBytes, "content-type": "application/gzip" }, timeout: 3_600_000 }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Off-node scheduled data backup upload returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node scheduled data backup upload timed out.")));
    req.on("error", reject);
    void pipeline(createReadStream(file), req).catch(reject);
  });
}

async function getWorkloadBackup(raw: string, file: string) {
  const url = signedBackupUrl(raw);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(url, { method: "GET", timeout: 3_600_000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Off-node scheduled data backup download returned HTTP ${res.statusCode ?? "unknown"}.`)); return; }
      void pipeline(res, createWriteStream(file, { mode: 0o600 })).then(resolve, reject);
    });
    req.on("timeout", () => req.destroy(new Error("Off-node scheduled data backup download timed out.")));
    req.on("error", reject);
    req.end();
  });
}

async function deleteWorkloadBackup(raw: string) {
  const url = signedBackupUrl(raw);
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(url, { method: "DELETE", timeout: 30_000 }, (res) => {
      res.resume();
      if (res.statusCode && (res.statusCode >= 200 && res.statusCode < 300 || res.statusCode === 404)) resolve();
      else reject(new Error(`Off-node scheduled data backup delete returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Off-node scheduled data backup delete timed out.")));
    req.on("error", reject);
    req.end();
  });
}

function redactUrl(u: string) {
  return u.replace(/\/\/[^@/]+@/, "//***@");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function httpStatus(url: string, timeoutMs: number, host?: string, extra: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs, headers: { ...(host ? { host } : {}), ...extra } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => reject(e));
  });
}

/** Kills Trivy processes using `cacheDir` (left over from an earlier agent run). Returns how many. */
export function killStaleTrivy(cacheDir: string, procRoot = "/proc"): number {
  let killed = 0;
  let entries: string[] = [];
  try { entries = readdirSync(procRoot); } catch { return 0; }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    let args: string[];
    try { args = readFileSync(path.join(procRoot, pid, "cmdline"), "utf8").split("\0"); } catch { continue; }
    const i = args.indexOf("--cache-dir");
    if (!/(^|\/)trivy$/.test(args[0] ?? "") || i < 0 || args[i + 1] !== cacheDir) continue;
    try { process.kill(Number(pid), "SIGKILL"); killed++; } catch { /* already gone */ }
  }
  return killed;
}

/** Runs a command, streaming each output line to the log. Rejects on non-zero exit. */
export function run(
  cmd: string,
  args: string[],
  log: Log,
  o: { signal?: AbortSignal; timeoutMs?: number; capture?: boolean; env?: Record<string, string>; input?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...o.env },
      stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (o.input !== undefined && child.stdin) {
      child.stdin.write(o.input);
      child.stdin.end();
    }
    let captured = "";
    let tail: string[] = [];
    const onData = (stream: "stdout" | "stderr") => {
      let buf = "";
      return (d: Buffer) => {
        if (o.capture) captured += d.toString();
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) {
          if (!l.trim()) continue;
          log(l.slice(0, 2000), stream);
          tail = [...tail.slice(-4), l];
        }
      };
    };
    child.stdout!.on("data", onData("stdout"));
    child.stderr!.on("data", onData("stderr"));
    const t = o.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), o.timeoutMs) : undefined;
    const abort = () => child.kill("SIGKILL");
    o.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (e) => reject(new Error(`${cmd} isn't available on this node: ${e.message}`)));
    child.on("close", (code, sig) => {
      clearTimeout(t);
      o.signal?.removeEventListener("abort", abort);
      if (code === 0) resolve(captured);
      else reject(new Error(sig ? `${cmd} was stopped (${sig}${o.timeoutMs ? ", time limit reached" : ""})` : `${cmd} ${args[0]} failed (exit ${code})${tail.length ? `: ${tail[tail.length - 1]}` : ""}`));
    });
  });
}

function validateRegistry(registry: NonNullable<BuildParams["registry"]>) {
  if (!/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::[0-9]{1,5})?$/.test(registry.host)) throw new Error("Invalid container registry host.");
  if (registry.namespace && !/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(registry.namespace)) throw new Error("Invalid container registry namespace.");
  if (!!registry.username !== !!registry.password) throw new Error("Container registry username and password must be configured together.");
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Total size of regular files under dir, stopping early once it passes stopAt. */
function dirSize(dir: string, stopAt: number): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) { try { total += statSync(full).size; } catch { /* vanished */ } }
      if (total > stopAt) return total;
    }
  }
  return total;
}
