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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { detectNode, generateDockerfile } from "./builders.js";
import type { Runtime } from "./docker.js";
import { Edge, EDGE_NETWORK, probeHost, type EdgeConfig, type RouteDomain } from "./edge.js";

export type Log = (text: string, stream?: "stdout" | "stderr" | "system") => void;

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA = /^[0-9a-f]{40}$/;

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
  /** "dockerfile" (default) uses dockerfilePath; "node"/"static" generate one. */
  builder?: "auto" | "dockerfile" | "node" | "static" | "python" | "php" | "go" | "java";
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
  env: Record<string, string>;  // injected at dispatch; never persisted
  startCommand?: string | null;
  healthPath: string;
  healthTimeoutSeconds: number;
  domains: RouteDomain[];
  edge: EdgeConfig;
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
  timeoutSeconds: number;
  persistentMountPath?: string | null;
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
        const builder = p.builder === "auto"
          ? detected.runtime !== "unknown"
            ? detected.runtime === "node" && !detected.hasStartScript && detected.hasBuildScript ? "static" : detected.runtime
            : detected.hasStaticEntry ? "static" : null
          : p.builder;
        if (!builder) throw new Error("Couldn't detect a supported runtime. Add a Dockerfile or choose a builder explicitly.");
        const generated = generateDockerfile(builder, { buildCommand: p.buildCommand, startCommand: p.startCommand, outputDir: p.outputDir, runtimeVersion: p.runtimeVersion }, detected);
        dockerfile = path.join(context, ".arcten.Dockerfile");
        writeFileSync(dockerfile, generated);
        safeLog(`Generated ${p.builder} Dockerfile (${detected.packageManager}${detected.hasBuildScript ? ", build script" : ""})`, "system");
      }
      const tag = `arcten/${p.slug}:${p.deploymentId.slice(0, 8)}`;
      const iid = path.join(dir, ".arcten-iid");
      const args = [
        "build", "--progress=plain", "--pull=false",
        "-f", dockerfile, "-t", tag, "--iidfile", iid,
        "--label", "arcten.managed=true", "--label", `arcten.service=${p.serviceId}`, "--label", `arcten.commit=${commitSha}`,
        ...Object.entries(p.buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
        context,
      ];
      safeLog(`Building image ${tag}`, "system");
      await run("docker", args, safeLog, { signal, timeoutMs: p.timeoutSeconds * 1000, env: { DOCKER_BUILDKIT: "1" } });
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
    if (isWorker && p.domains.length) throw new Error("Background workers cannot be assigned public domains.");
    if (isScheduledJob && p.domains.length) throw new Error("Scheduled jobs cannot be assigned public domains.");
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

    // Scheduled-only workloads prepare an immutable revision on this node,
    // but don't keep an idle container running between isolated job runs.
    if (isScheduledJob) {
      if (!await this.runtime.imageExists(p.image)) throw new Error("The scheduled workload image wasn't available after deployment.");
      log(`Scheduled workload image for revision ${p.revision} is ready`, "system");
      return { containerName: "", revision: p.revision, retired: [] };
    }

    const name = `ls-${p.slug}-${p.serviceId.slice(0, 8)}-r${p.revision}-${p.deploymentId.slice(0, 6)}`;
    const previous = (await this.runtime.listByLabel(`arcten.service=${p.serviceId}`)).filter((c) => c.managed && c.kind !== "scheduled_job" && c.name !== name);
    const previousRunning = previous.filter((c) => c.state === "running");

    let id: string;
    const existing = await this.runtime.inspect(name);
    if (existing) {
      log(`Resuming with existing container ${name}`, "system"); // replay after an agent restart
      id = existing.id;
    } else {
      log(`Starting revision ${p.revision} as ${name} (${(p.cpuMillis / 1000).toFixed(2)} vCPU, ${Math.round(p.memoryBytes / 1048576)} MiB)`, "system");
      id = await this.runtime.create({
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
        },
        network: EDGE_NETWORK,
        cpuMillis: p.cpuMillis,
        memoryBytes: p.memoryBytes,
      });
    }

    try {
      await this.runtime.start(id);
      if (isWorker) await this.waitWorkerReady(id, p.healthTimeoutSeconds, log);
      else await this.waitHealthy(id, p, log);
    } catch (err) {
      const tail = await this.runtime.logs(id, 30).catch(() => []);
      for (const l of tail) log(l.text, l.stream);
      log("Removing the failed revision. The previous revision keeps serving.", "system");
      await this.runtime.remove(id).catch(() => {});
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
          const e = new Error("Edge routing check failed") as Error & { previousKept?: boolean };
          e.previousKept = previousRunning.length > 0;
          throw e;
        }
      } else {
        log("No domains configured: the service is reachable only on the internal network.", "system");
      }
    }

    for (const c of previous) {
      log(`Retiring ${c.name}`, "system");
      await this.runtime.stop(c.id, 15).catch(() => {});
      await this.runtime.remove(c.id).catch(() => {});
    }
    log(isWorker ? `Worker revision ${p.revision} is running` : `Revision ${p.revision} is live`, "system");
    return { containerName: name, revision: p.revision, retired: previous.map((c) => c.name) };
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
    for (let i = 0; i < 30; i++) {
      const s = await httpStatus(`http://127.0.0.1:${port}${pathName}`, 3000, probeHost(revisionName)).catch(() => 0);
      if (s >= 200 && s < 400) {
        log(`Edge check passed: new route for ${host} is live (${pathName} → ${s})`, "system");
        // Give in-flight requests on the old revision a moment to drain before it's stopped.
        await sleep(2000);
        return true;
      }
      await sleep(500);
    }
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

  async routes(serviceId: string, domains: RouteDomain[], healthPath: string, edge: EdgeConfig, log: Log) {
    const c = await this.current(serviceId);
    await this.edge.ensure(edge, (t) => log(t, "system"));
    const inspect = c ? await this.runtime.inspect(c.id) : null;
    const port = Number(inspect?.labels["arcten.port"] ?? 0);
    this.edge.writeRoutes({ serviceId, target: c && port ? { host: c.name, port } : null, domains, healthPath }, edge);
    return { domains: domains.map((d) => d.hostname), target: c?.name ?? null };
  }

  async logs(serviceId: string, tail: number) {
    const c = await this.current(serviceId);
    if (!c) return { container: null, lines: [] };
    return { container: c.name, lines: await this.runtime.logs(c.id, tail) };
  }

  async runScheduledJob(p: ScheduledJobParams, log: Log) {
    if (![p.serviceId, p.scheduleId, p.runId].every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) throw new Error("Invalid scheduled job identity.");
    if (!/^sha256:[0-9a-f]{64}$/.test(p.image) && !/^arcten\/[a-z0-9-]+:[0-9a-f]{8}$/.test(p.image) && !/^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/.test(p.image)) throw new Error("Scheduled jobs must use an Arcten image or immutable registry digest.");
    if (!p.command.trim() || p.command.length > 1000 || !p.env || typeof p.env !== "object" || Object.values(p.env).some((value) => typeof value !== "string") || !Number.isInteger(p.timeoutSeconds) || p.timeoutSeconds < 10 || p.timeoutSeconds > 3600 || !Number.isInteger(p.cpuMillis) || p.cpuMillis < 50 || p.cpuMillis > 64000 || !Number.isSafeInteger(p.memoryBytes) || p.memoryBytes < 32 * 1024 * 1024) throw new Error("Invalid scheduled job parameters.");
    if (p.persistentMountPath != null && !validPersistentMountPath(p.persistentMountPath)) throw new Error("Invalid scheduled job persistent mount path.");
    if (!await this.runtime.imageExists(p.image)) throw new Error("The scheduled job image is not present on this node. Redeploy the service before retrying.");
    const name = `ls-job-${p.serviceId.slice(0, 8)}-${p.scheduleId.slice(0, 6)}-${p.runId.slice(0, 6)}`;
    const existing = await this.runtime.inspect(name);
    let id: string;
    if (existing) {
      if (existing.labels["arcten.managed"] !== "true" || existing.labels["arcten.kind"] !== "scheduled_job" || existing.labels["arcten.run"] !== p.runId || existing.labels["arcten.schedule"] !== p.scheduleId || existing.labels["arcten.service"] !== p.serviceId) throw new Error("Refused to reuse a container that doesn't belong to this scheduled run.");
      id = existing.id;
      log(`Resuming scheduled command container ${name}`, "system");
    } else {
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

function validPersistentMountPath(value: string) {
  const parts = value.split("/").slice(1);
  return value.length <= 240 && value.length > 1 && /^\/[A-Za-z0-9._/-]+$/.test(value) && value !== "/" &&
    parts.every((part) => part.length > 0 && part !== "." && part !== "..") &&
    !/^\/(proc|sys|dev|run|etc|usr|bin|sbin|lib|lib64)(\/|$)/.test(value);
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
