/**
 * Milestone 1 acceptance: a real Linux node registers through the panel,
 * reports resources over mutual TLS and executes authorised lifecycle
 * operations. Spawns the real agent bundle against the local Docker engine.
 * Requires: agent built (pnpm --filter @lodestar/agent build), Docker running,
 * and an image to run as a managed test container (E2E_TEST_IMAGE).
 */
import { expect, test } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectAccessible, signIn } from "./helpers";

test.describe.configure({ mode: "serial" });

const AGENT = fileURLToPath(new URL("../../../apps/agent/dist/lodestar-agent.mjs", import.meta.url));
const API = process.env.E2E_API_URL ?? "http://localhost:8080";
const IMAGE = process.env.E2E_TEST_IMAGE ?? "lodestar/probe:test";
const NAME = `e2e-node-${Date.now().toString(36)}`;
const CONTAINER = `lodestar-e2e-${Date.now().toString(36)}`;
const stateDir = mkdtempSync(path.join(tmpdir(), "lodestar-e2e-agent-"));
let agent: ChildProcess | null = null;
let containerId = "";

const runAgent = () => {
  agent = spawn(process.execPath, [AGENT, "run", "--state-dir", stateDir], { stdio: "ignore" });
};

test.beforeAll(() => {
  containerId = execFileSync("docker", ["run", "-d", "--name", CONTAINER, "--label", "lodestar.managed=true", IMAGE]).toString().trim().slice(0, 12);
});
test.afterAll(() => {
  agent?.kill("SIGKILL");
  try {
    execFileSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  } catch {
    /* already gone */
  }
});

test("add a node: enroll a real agent through the wizard", async ({ page }) => {
  await signIn(page);
  await page.goto("/nodes");
  await page.getByRole("button", { name: "Add node" }).click();
  await page.getByLabel("Node name").fill(NAME);
  await page.getByRole("dialog").getByRole("button", { name: "Minecraft" }).click();
  await page.getByRole("button", { name: "Generate install command" }).click();
  await expect(page.getByText("Waiting for the node to enroll")).toBeVisible();

  const install = await page.locator("pre").first().innerText();
  const token = install.match(/lse_[A-Za-z0-9_-]+/)?.[0];
  expect(token).toBeTruthy();
  expect(install).toContain("install.sh");

  execFileSync(process.execPath, [AGENT, "enroll", "--url", API, "--token", token!, "--state-dir", stateDir]);
  runAgent();
  await expect(page.getByRole("status")).toContainText("is online", { timeout: 20_000 });
  await expectAccessible(page);
});

test("node reports real resources and containers", async ({ page }) => {
  await signIn(page);
  await page.goto("/nodes");
  const card = page.getByRole("link", { name: new RegExp(NAME) });
  await expect(card.getByText("Online")).toBeVisible();
  await card.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(NAME);
  await expect(page.getByText("Docker", { exact: true })).toBeVisible();
  const row = page.getByRole("row", { name: new RegExp(CONTAINER) });
  await expect(row).toContainText("running");
  await expect(row).toContainText("Yes");
  await expectAccessible(page);
});

test("executes authorised lifecycle operations on the managed container", async ({ page }) => {
  await signIn(page);
  await page.goto("/nodes");
  await page.getByRole("link", { name: new RegExp(NAME) }).click();
  const row = page.getByRole("row", { name: new RegExp(CONTAINER) });

  await row.getByRole("button", { name: "Stop" }).click();
  await expect(row).toContainText("exited", { timeout: 20_000 });
  expect(execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER]).toString().trim()).toBe("false");

  await row.getByRole("button", { name: "Start" }).click();
  await expect(row).toContainText("running", { timeout: 20_000 });
  expect(execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER]).toString().trim()).toBe("true");

  await page.getByRole("button", { name: "Run runtime check" }).click();
  await expect(page.getByText(/Docker \d+\.\d+.* running/)).toBeVisible({ timeout: 15_000 });
});

test("workloads keep running when the agent disappears; work queues until it returns", async ({ page }) => {
  await signIn(page);
  await page.goto("/nodes");
  await page.getByRole("link", { name: new RegExp(NAME) }).click();
  agent?.kill("SIGKILL");
  await expect(page.getByText("The agent isn't connected")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Offline").first()).toBeVisible();
  expect(execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER]).toString().trim()).toBe("true");

  // Queue a restart while offline via the API (the UI hides actions for offline nodes).
  const nodeId = page.url().split("/").pop()!;
  const res = await page.request.post(`/api/v1/nodes/${nodeId}/operations`, {
    headers: { "x-lodestar-csrf": "1" },
    data: { kind: "container.restart", params: { containerId, timeoutSeconds: 2 } },
  });
  expect(res.status()).toBe(202);
  const opId = (await res.json()).id;
  const started = execFileSync("docker", ["inspect", "-f", "{{.State.StartedAt}}", CONTAINER]).toString().trim();

  runAgent();
  await expect(page.getByText("Online").first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await (await page.request.get(`/api/v1/operations/${opId}`)).json()).status, { timeout: 20_000 }).toBe("succeeded");
  expect(execFileSync("docker", ["inspect", "-f", "{{.State.StartedAt}}", CONTAINER]).toString().trim()).not.toBe(started);
});

test("revoking credentials disconnects the node for good", async ({ page }) => {
  await signIn(page);
  await page.goto("/nodes");
  await page.getByRole("link", { name: new RegExp(NAME) }).click();
  await page.getByRole("button", { name: "Revoke" }).click();
  await page.getByLabel(/Reason/).fill("e2e decommission");
  await page.getByRole("button", { name: "Revoke credentials" }).click();
  await expect(page.getByText("Offline").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Revoked").first()).toBeVisible();
  // The agent exits with status 3 (re-enrollment required) instead of retrying forever.
  await expect.poll(() => agent?.exitCode, { timeout: 20_000 }).toBe(3);

  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByLabel(`Type ${NAME} to confirm`).fill(NAME);
  await page.getByRole("button", { name: "Remove node" }).click();
  await page.waitForURL("**/nodes");
  await expect(page.getByRole("link", { name: new RegExp(NAME) })).toHaveCount(0);
});
