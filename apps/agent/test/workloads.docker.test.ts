/**
 * Real Docker: build from a git repo, deploy behind the edge proxy, update,
 * and fail a deploy without disturbing the running revision.
 * Runs only with ARCTEN_DOCKER_TESTS=1 (needs Docker, git, and the images
 * named by TEST_BASE_IMAGE / TEST_EDGE_IMAGE).
 * Needs a node that can enforce disk limits (tests/ci/prepare-node.sh); ARCTEN_TEST_STATE_DIR is its state folder.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerRuntime } from "../src/docker.js";
import { EDGE_CONTAINER } from "../src/edge.js";
import { httpStatus, Workloads } from "../src/workloads.js";

const enabled = process.env.ARCTEN_DOCKER_TESTS === "1";
const BASE = process.env.TEST_BASE_IMAGE ?? "node:22-alpine";
const EDGE_IMAGE = process.env.TEST_EDGE_IMAGE ?? "traefik:v3.3";
const FIXTURE = fileURLToPath(new URL("../../../tests/e2e/fixtures/hello-web", import.meta.url));
const SERVICE = "5e7c1d2a-0000-4000-8000-00000000abcd";
const HOST = "hello.arcten.test";
const edge = { image: EDGE_IMAGE, httpPort: 18080, httpsPort: 18443, acmeEmail: null, acmeStaging: false };

const rt = dockerRuntime();
let repo: string;
let w: Workloads;
const lines: string[] = [];
const log = (t: string) => void lines.push(t);

function get(pathName = "/"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    import("node:http").then(({ default: http }) => {
      http.get(`http://127.0.0.1:${edge.httpPort}${pathName}`, { headers: { host: HOST } }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
      }).on("error", reject);
    });
  });
}

const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@t" } }).toString().trim();

let rev = 0;
async function buildAndDeploy(ref: string, env: Record<string, string> = {}, healthTimeout = 30) {
  rev++;
  const dep = `d${rev}`.padEnd(8, "0") + "-0000-4000-8000-000000000000";
  const b = await w.build({ serviceId: SERVICE, deploymentId: dep, slug: "hello", repoUrl: `file://${repo}`, ref, dockerfilePath: "Dockerfile", buildContext: ".", buildArgs: { BASE_IMAGE: BASE, APP_VERSION: `v${rev}` }, timeoutSeconds: 300 }, log);
  return { build: b, deploy: await w.deploy({ serviceId: SERVICE, slug: "hello", deploymentId: dep, revision: rev, image: b.imageDigest, port: 3000, cpuMillis: 250, memoryBytes: 128 * 1024 * 1024, diskBytes: 1024 ** 3, stabilisationSeconds: 2,
    scanPolicy: "warn", // a new CVE in the base image isn't what this tests
    env, healthPath: "/healthz", healthTimeoutSeconds: healthTimeout, domains: [{ hostname: HOST, https: false }], edge }, log) };
}

describe.skipIf(!enabled)("workloads on real Docker", () => {
  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "arcten-fixture-"));
    cpSync(FIXTURE, repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git("add", ".");
    git("commit", "-qm", "Initial hello-web");
    w = new Workloads(rt, mkdtempSync(path.join(tmpdir(), "arcten-agent-state-")), { allowLocalGit: true });
  });
  afterAll(async () => {
    await w?.remove(SERVICE, () => {});
    const e = await rt.inspect(EDGE_CONTAINER);
    if (e) await rt.remove(e.id);
  });

  it("builds from git, deploys behind the edge and serves traffic", async () => {
    const { build, deploy } = await buildAndDeploy("main", { GREETING: "G'day" });
    expect(build.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(build.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(build.commitMessage).toBe("Initial hello-web");
    expect(deploy.revision).toBe(1);
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body).toContain("G'day from hello-web v1");
  }, 300_000); // the first image scan downloads the vulnerability database

  it("rolls out a new revision with no failed requests and retires the old one", async () => {
    writeFileSync(path.join(repo, "VERSION"), "2");
    git("add", ".");
    git("commit", "-qm", "Second revision");
    // Hammer the edge throughout the rollout.
    let failures = 0, ok = 0, stop = false;
    const load = (async () => {
      while (!stop) {
        const s = await httpStatus(`http://127.0.0.1:${edge.httpPort}/`, 2000, HOST).catch(() => 0);
        if (s === 200) ok++;
        else failures++;
      }
    })();
    const { deploy } = await buildAndDeploy("main");
    await new Promise((r) => setTimeout(r, 1500));
    stop = true;
    await load;
    expect(deploy.retired).toHaveLength(1);
    expect((await get()).body).toContain("v2");
    expect(ok).toBeGreaterThan(20);
    expect(failures).toBe(0);
    const containers = (await rt.listByLabel(`arcten.service=${SERVICE}`)).filter((c) => c.state === "running");
    expect(containers).toHaveLength(1);
  }, 240_000);

  it("a revision that crashes on start fails and the previous revision keeps serving", async () => {
    const before = (await get()).body;
    await expect(buildAndDeploy("main", { CRASH_ON_START: "1" }, 15)).rejects.toMatchObject({ previousKept: true });
    expect(lines.join("\n")).toContain("Refusing to start: CRASH_ON_START=1");
    const after = await get();
    expect(after.status).toBe(200);
    expect(after.body).toBe(before);
    const running = (await rt.listByLabel(`arcten.service=${SERVICE}`)).filter((c) => c.state === "running");
    expect(running).toHaveLength(1);
  }, 240_000);

  it("rejects paths that escape the repository and credentialed URLs", async () => {
    await expect(w.build({ serviceId: SERVICE, deploymentId: "x".repeat(8), slug: "hello", repoUrl: `file://${repo}`, ref: "main", dockerfilePath: "../../etc/passwd", buildContext: ".", buildArgs: {}, timeoutSeconds: 60 }, log)).rejects.toThrow(/escapes the repository/);
    const strict = new Workloads(rt, mkdtempSync(path.join(tmpdir(), "s-")));
    await expect(strict.build({ serviceId: SERVICE, deploymentId: "x".repeat(8), slug: "hello", repoUrl: "https://user:pass@github.com/a/b", ref: "main", dockerfilePath: "Dockerfile", buildContext: ".", buildArgs: {}, timeoutSeconds: 60 }, log)).rejects.toThrow(/without embedded credentials/);
    await expect(strict.build({ serviceId: SERVICE, deploymentId: "x".repeat(8), slug: "hello", repoUrl: `file://${repo}`, ref: "main", dockerfilePath: "Dockerfile", buildContext: ".", buildArgs: {}, timeoutSeconds: 60 }, log)).rejects.toThrow(/Only https/);
  });

  it("logs, stop and start act only on this service's containers", async () => {
    const l = await w.logs(SERVICE, 20);
    expect(l.lines.some((x) => x.text.includes("listening on 3000"))).toBe(true);
    await w.lifecycle(SERVICE, "stop");
    expect((await get()).status).not.toBe(200);
    await w.lifecycle(SERVICE, "start");
    await new Promise((r) => setTimeout(r, 2000));
    expect((await get()).status).toBe(200);
  }, 60_000);
});
