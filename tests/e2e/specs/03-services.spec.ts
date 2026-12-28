/**
 * Milestone 2 acceptance: deploy a real application from Git, expose it on a
 * domain through the edge proxy, ship an update, survive a failed update
 * (previous revision keeps serving) and roll back. Real agent + real Docker.
 *
 * Needs: Docker, git, the agent built, and images named by E2E_BASE_IMAGE (build
 * base for the fixture app) and E2E_EDGE_IMAGE (Traefik). The API and agent must
 * allow local git (ARCTEN_ALLOW_LOCAL_GIT=1 / ARCTEN_AGENT_ALLOW_LOCAL_GIT=1),
 * because the fixture repository is served from disk.
 */
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentStateDir, expectAccessible, signIn } from "./helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });

const AGENT = fileURLToPath(new URL("../../../apps/agent/dist/arcten-agent.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/hello-web", import.meta.url));
const API = process.env.E2E_API_URL ?? "http://localhost:8080";
const BASE_IMAGE = process.env.E2E_BASE_IMAGE ?? "node:22-alpine";
const EDGE_IMAGE = process.env.E2E_EDGE_IMAGE ?? "traefik:v3.3";
const EDGE_PORT = Number(process.env.E2E_EDGE_PORT ?? 80);
const EDGE_HTTPS_PORT = Number(process.env.E2E_EDGE_HTTPS_PORT ?? 443);
const RUN = Date.now().toString(36);
const NODE = `e2e-web-${RUN}`;
const HOST = `e2e-${RUN}.arcten.test`;
const SERVICE = `E2E Web ${RUN}`;

const stateDir = agentStateDir("arcten-e2e-web-agent-");
const repo = mkdtempSync(path.join(tmpdir(), "arcten-e2e-repo-"));
let agent: ChildProcess | null = null;
let serviceUrl = "";

const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=E2E", "-c", "user.email=e2e@arcten.test", ...a]);

/** GET through the node's edge proxy with the service's Host header. */
function viaEdge(): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port: EDGE_PORT, path: "/", headers: { host: HOST }, timeout: 3000 }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    }).on("error", () => resolve({ status: 0, body: "" }));
  });
}

async function waitForDeployment(page: Page, label: RegExp) {
  await expect(page.getByText(label).first()).toBeVisible({ timeout: 180_000 });
}

/** The first project is a production one, so deploying asks to confirm. */
async function deployLatest(page: Page) {
  await page.getByRole("button", { name: "Deploy latest" }).click();
  await page.getByRole("dialog", { name: "Confirm action" }).getByRole("button", { name: "Deploy", exact: true }).click();
  await page.waitForURL(/deployments\/[0-9a-f-]{36}$/);
}

/** Saves edits on the Environment tab through the review dialog. */
async function saveVariables(page: Page) {
  await page.getByRole("button", { name: "Review and save" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm and save" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);
}

/** Link of the newest entry on the Deployments tab. */
async function newestDeployment(page: Page) {
  return (await page.locator('a[href*="/deployments/"]').first().getAttribute("href"))!;
}

test.beforeAll(async ({ browser }) => {
  cpSync(FIXTURE, repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("add", ".");
  git("commit", "-qm", "Initial hello-web");

  // Configure the edge and enroll a node through the API as the owner.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  const headers = { "x-arcten-csrf": "1" };
  // No rate limit: the update test sends requests flat out, and a 429 would look like a dropped request.
  const edge = await page.request.put("/api/v1/settings/edge", { headers, data: { image: EDGE_IMAGE, httpPort: EDGE_PORT, httpsPort: EDGE_HTTPS_PORT, acmeEmail: null, acmeStaging: false, rateLimitAverage: 0, rateLimitBurst: 2000 } });
  expect(edge.status()).toBe(200);
  const tok = await (await page.request.post("/api/v1/nodes/enrollment-tokens", { headers, data: { name: NODE, roles: ["web"], publicIp: "127.0.0.1" } })).json();
  execFileSync(process.execPath, [AGENT, "enroll", "--url", API, "--token", tok.token, "--state-dir", stateDir]);
  agent = spawn(process.execPath, [AGENT, "run", "--state-dir", stateDir], { stdio: "ignore", env: { ...process.env, ARCTEN_AGENT_ALLOW_LOCAL_GIT: "1" } });
  await expect.poll(async () => (await (await page.request.get("/api/v1/nodes")).json()).items.find((n: { name: string }) => n.name === NODE)?.status, { timeout: 20_000 }).toBe("online");
  await ctx.close();
});

test.afterAll(async ({ browser }) => {
  // Clean up: delete the service (removes containers and routes), then stop the agent.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  if (serviceUrl) {
    const id = serviceUrl.split("/services/")[1]!.split("/")[0]!;
    const me = await (await page.request.get("/api/v1/auth/me")).json();
    const svc = await (await page.request.get(`/api/v1/organizations/${me.organizations[0].id}/services/${id}`)).json();
    // The project is a production one, so deleting has to be confirmed.
    const gone = await page.request.delete(`/api/v1/organizations/${me.organizations[0].id}/services/${id}?confirmed=true`, { headers: { "x-arcten-csrf": "1" }, data: { confirmSlug: svc.slug } });
    expect(gone.status()).toBe(204);
    await new Promise((r) => setTimeout(r, 4000));
  }
  await ctx.close();
  agent?.kill("SIGTERM");
});

test("create a web service from Git and it goes live on its domain", async ({ page }) => {
  await signIn(page);
  await page.goto("/services/new");
  await page.getByLabel("Name").first().fill(SERVICE);
  await page.getByRole("radio", { name: "Public Git URL" }).click();
  await page.getByLabel("Repository URL").fill(`file://${repo}`);
  await page.getByRole("radio", { name: /^Dockerfile/ }).click();
  await page.getByLabel("Port the app listens on").fill("3000");
  await page.getByLabel("Health check path").fill("/healthz");
  await page.getByLabel("CPU (vCPU)").fill("0.25");
  await page.getByLabel("Memory (MiB)").fill("128");
  await page.getByLabel("Domain", { exact: true }).fill(HOST);
  for (const [k, v, secret] of [["GREETING", "Kia ora", false], ["SESSION_SECRET", "e2e-secret-value-xyz", true], ["BASE_IMAGE", BASE_IMAGE, false]] as const) {
    await page.getByRole("button", { name: "Add variable" }).click();
    await page.getByLabel("Variable name").last().fill(k);
    await page.getByLabel("Value").last().fill(v);
    if (!secret) await page.getByRole("button", { name: "Secret" }).last().click(); // rows default to secret
  }
  await expectAccessible(page);
  await page.getByRole("button", { name: "Create and deploy" }).click();
  await page.waitForURL(/\/services\/[0-9a-f-]{36}\/deployments$/);
  serviceUrl = page.url();
  // Let the first deployment finish. The scanner may refuse it: official base images often have known
  // vulnerabilities. What's in the base image isn't what this spec tests, so report findings without blocking.
  const orgId = (await (await page.request.get("/api/v1/auth/me")).json()).organizations[0].id;
  const service = `/api/v1/organizations/${orgId}/services/${serviceUrl.split("/services/")[1]!.split("/")[0]}`;
  const newest = async () => (await (await page.request.get(`${service}/deployments`)).json()).items[0] as { number: number; status: string };
  await expect.poll(async () => (await newest()).status, { timeout: 240_000, intervals: [2_000] }).not.toMatch(/queued|building|deploying/);
  const before = await (await page.request.get(service)).json();
  const patched = await page.request.patch(service, { headers: { "x-arcten-csrf": "1" }, data: { resourceVersion: before.resourceVersion, imageScanPolicy: "warn" } });
  expect(patched.status()).toBe(200);

  // BASE_IMAGE must be a build-time variable: flip it on the Environment tab, then deploy from scratch.
  await page.goto(serviceUrl.replace(/\/deployments$/, "/environment"));
  const row = page.locator("div.grid").filter({ has: page.locator('input[value="BASE_IMAGE"]') });
  await row.getByRole("button", { name: "Build-time" }).click();
  const last = (await newest()).number;
  await saveVariables(page);
  // If something is already live, saving redeploys it by itself; let that finish before the fresh build.
  if (before.currentRevision) await expect.poll(async () => { const d = await newest(); return d.number > last && d.status; }, { timeout: 180_000, intervals: [2_000] }).toBe("succeeded");
  await deployLatest(page);
  await waitForDeployment(page, /went live/);
  await expect.poll(async () => (await viaEdge()).body, { timeout: 30_000 }).toContain("Kia ora from hello-web");
  await expectAccessible(page);
});

test("secrets are write-only in the panel and never reach logs", async ({ page }) => {
  await signIn(page);
  await page.goto(serviceUrl.replace(/\/deployments$/, "/environment"));
  const secret = page.locator('input[aria-label="Value for SESSION_SECRET"]');
  await expect(secret).toHaveValue("");
  await expect(secret).toHaveAttribute("type", "password");
  await page.goto(serviceUrl.replace(/\/deployments$/, "/deployments"));
  await page.locator("a:has-text('went live'), a:has-text('Initial hello-web')").first().click();
  await expect(page.getByText(/Revision r\d+/)).toBeVisible();
  await expect(page.getByText("e2e-secret-value-xyz")).toHaveCount(0);
});

test("an update rolls out without dropping requests", async ({ page }) => {
  await signIn(page);
  writeFileSync(path.join(repo, "server.js"), (await import("node:fs")).readFileSync(path.join(repo, "server.js"), "utf8").replace("from hello-web", "from hello-web (update 2)"));
  git("commit", "-qam", "Update 2");
  const answers: Record<string, number> = {}; // by status code; 0 is no answer at all
  let stop = false;
  const load = (async () => {
    while (!stop) {
      const r = await viaEdge();
      answers[r.status] = (answers[r.status] ?? 0) + 1;
    }
  })();
  await page.goto(serviceUrl.replace(/\/deployments$/, ""));
  await deployLatest(page);
  await waitForDeployment(page, /went live/);
  await expect.poll(async () => (await viaEdge()).body, { timeout: 20_000 }).toContain("update 2");
  stop = true;
  await load;
  console.log(`answers during the update: ${JSON.stringify(answers)}`);
  expect(answers).toEqual({ 200: expect.any(Number) });
  expect(answers[200]).toBeGreaterThan(20);
});

test("a failing update keeps the previous revision serving; rollback works", async ({ page }) => {
  await signIn(page);
  const before = (await viaEdge()).body;
  await page.goto(serviceUrl);
  const newestBefore = await newestDeployment(page);
  await page.goto(serviceUrl.replace(/\/deployments$/, "/environment"));
  await page.getByRole("button", { name: "Add variable" }).click();
  await page.getByLabel("Variable name").last().fill("CRASH_ON_START");
  await page.getByLabel(/Value for/).last().fill("1");
  await saveVariables(page);

  // Saving a variable redeploys by itself: wait for a deployment newer than the last one.
  await expect.poll(async () => { await page.goto(serviceUrl); return newestDeployment(page); }, { timeout: 30_000, intervals: [2_000] }).not.toBe(newestBefore);
  await page.goto(await newestDeployment(page));
  await waitForDeployment(page, /crashed during startup/);
  await expect(page.getByText("Nothing changed for users: the previous revision kept serving.")).toBeVisible();
  expect((await viaEdge()).body).toBe(before);

  // Roll back to the first revision: exact image + its original environment.
  await page.goto(serviceUrl);
  await page.getByRole("button", { name: "Roll back" }).last().click();
  await page.getByRole("dialog", { name: /^Roll back to revision/ }).getByRole("button", { name: "Roll back" }).click();
  await page.getByRole("dialog", { name: "Confirm action" }).getByRole("button", { name: "Roll back" }).click();
  await page.waitForURL(/deployments\/[0-9a-f-]{36}$/);
  await waitForDeployment(page, /went live/);
  await expect.poll(async () => (await viaEdge()).body, { timeout: 20_000 }).toMatch(/Kia ora from hello-web dev/);
  expect((await viaEdge()).body).not.toContain("update 2");
});

test("runtime logs come live from the node", async ({ page }) => {
  await signIn(page);
  await page.goto(serviceUrl.replace(/\/deployments$/, "/logs"));
  await expect(page.getByText(/hello-web .* listening on 3000/).first()).toBeVisible({ timeout: 20_000 });
});
