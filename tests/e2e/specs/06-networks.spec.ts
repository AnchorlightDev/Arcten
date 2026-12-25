/**
 * Milestone 4 acceptance: create a Velocity network in the panel and reach it as a client; backends
 * stay private; the proxy reaches every backend over the private network; diagnostics catch and
 * Apply fixes a broken backend; backends can be reordered (live reload), added and detached.
 *
 * Proxy and backends are the Arcten test server jar (Velocity/Paper downloads are blocked in the
 * sandbox). In proxy mode it reads the generated velocity.toml and probes each backend at startup and
 * on reload. It does not forward players — a real Velocity login is in the M4 report's manual check.
 */
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mc from "minecraft-protocol";
import { agentStateDir, expectAccessible, signIn } from "./helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });

const AGENT = fileURLToPath(new URL("../../../apps/agent/dist/arcten-agent.mjs", import.meta.url));
const JAR = fileURLToPath(new URL("../fixtures/mc-test-server/arcten-test-server.jar", import.meta.url));
const API = process.env.E2E_API_URL ?? "http://localhost:8080";
const JAVA_IMAGE = process.env.E2E_JAVA_IMAGE ?? "eclipse-temurin:21-jre";
const RUN = Date.now().toString(36);
const NODE = `e2e-net-${RUN}`;
const NAME = `Net ${RUN}`;
const H = { "x-arcten-csrf": "1" };

const stateDir = agentStateDir("arcten-e2e-net-agent-");
let agent: ChildProcess | null = null;
let jarServer: http.Server;
let jarUrl = "", jarSha = "";
let netUrl = "", port = 0, orgId = "";

async function ping() {
  try {
    const r = (await mc.ping({ host: "127.0.0.1", port, closeTimeout: 3000, noPongTimeout: 3000 } as never)) as unknown as { description: string | { text?: string }; version: { name: string }; players: { max: number } };
    return { motd: typeof r.description === "string" ? r.description : r.description?.text ?? "", version: r.version.name, max: r.players.max };
  } catch { return null; }
}
const network = async (page: Page) => (await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/networks/${netUrl.split("/networks/")[1]}`)).json());
/** The container's published ports, or "" while there's no container (it's removed, then created again, to change them). */
const hostPorts = (name: string) => {
  try { return execFileSync("docker", ["inspect", "-f", "{{json .HostConfig.PortBindings}}", name], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
  catch { return ""; }
};
const containerOf = (serverId: string) => execFileSync("docker", ["ps", "-a", "--filter", `label=arcten.minecraft=${serverId}`, "--format", "{{.Names}}"]).toString().trim();

test.beforeAll(async ({ browser }) => {
  const bytes = readFileSync(JAR);
  jarSha = createHash("sha256").update(bytes).digest("hex");
  jarServer = http.createServer((_q, res) => res.end(bytes));
  await new Promise<void>((r) => jarServer.listen(0, "127.0.0.1", () => r()));
  jarUrl = `http://127.0.0.1:${(jarServer.address() as AddressInfo).port}/server.jar`;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  orgId = (await (await page.request.get("/api/v1/auth/me")).json()).organizations[0].id;
  expect((await page.request.put("/api/v1/settings/minecraft", { headers: H, data: { javaImages: { "21": JAVA_IMAGE }, portRangeStart: 25800, portRangeEnd: 25820 } })).status()).toBe(200);
  const tok = await (await page.request.post("/api/v1/nodes/enrollment-tokens", { headers: H, data: { name: NODE, roles: ["minecraft"], publicIp: "127.0.0.1" } })).json();
  execFileSync(process.execPath, [AGENT, "enroll", "--url", API, "--token", tok.token, "--state-dir", stateDir]);
  agent = spawn(process.execPath, [AGENT, "run", "--state-dir", stateDir], { stdio: "ignore", env: { ...process.env, ARCTEN_AGENT_ALLOW_HTTP_DOWNLOADS: "1" } });
  await expect.poll(async () => (await (await page.request.get("/api/v1/nodes")).json()).items.find((n: { name: string }) => n.name === NODE)?.status, { timeout: 20_000 }).toBe("online");
  // Other online nodes from earlier specs would compete for placement; keep only ours eligible.
  for (const n of (await (await page.request.get("/api/v1/nodes")).json()).items as { id: string; name: string; status: string; resourceVersion: number }[]) {
    if (n.name !== NODE && n.status === "online") await page.request.patch(`/api/v1/nodes/${n.id}`, { headers: H, data: { resourceVersion: n.resourceVersion, maintenance: true } });
  }
  await ctx.close();
});

test.afterAll(async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  for (const n of (await (await page.request.get("/api/v1/nodes")).json()).items as { id: string; name: string; status: string; resourceVersion: number }[]) {
    if (n.status === "maintenance") await page.request.patch(`/api/v1/nodes/${n.id}`, { headers: H, data: { resourceVersion: n.resourceVersion, maintenance: false } });
  }
  await ctx.close();
  agent?.kill("SIGTERM");
  jarServer?.close();
});

test("the wizard creates a proxy and two private backends; players reach the proxy", async ({ page }) => {
  await signIn(page);
  await page.goto("/networks");
  await expect(page.getByRole("tab", { name: "Networks", selected: true })).toBeVisible();
  // PaperMC's version list is down, whether or not this machine can really reach it.
  await page.route(/\/minecraft\/versions\?/, (r) => r.fulfill({ status: 502, json: { error: { code: "upstream_unreachable", message: "PaperMC is down (simulated by the test)." } } }));
  await page.goto("/networks/new");
  await page.getByLabel("Network name").fill(NAME);
  await page.getByRole("button", { name: "Next" }).click();
  // The wizard says so and offers other sources.
  await expect(page.getByText(/Couldn't reach PaperMC/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("radio", { name: "Jar URL" }).click();
  await page.getByLabel("Proxy jar URL").fill(jarUrl);
  await page.getByLabel("Proxy jar SHA-256").fill(jarSha);
  await page.getByLabel("Velocity version").fill("3.4.0");
  await page.getByLabel("Message of the day").fill("Kia ora, network");
  await page.getByLabel("Max players shown").fill("250");
  await page.getByLabel("Proxy CPU (vCPU)").fill("0.4");
  await expectAccessible(page);
  await page.getByRole("button", { name: "Next" }).click();
  for (const i of [0, 1]) {
    await page.locator(`#b-sw-${i}`).selectOption("custom");
    await page.locator(`#b-ver-${i}`).fill("1.21.4");
    await page.locator(`#b-url-${i}`).fill(jarUrl);
    await page.locator(`#b-sha-${i}`).fill(jarSha);
    await page.locator(`#b-mem-${i}`).fill("0.75");
    await page.locator(`#b-cpu-${i}`).fill("0.4");
  }
  await expectAccessible(page);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("lobby → survival")).toBeVisible();
  await page.getByRole("checkbox", { name: /I accept the Minecraft EULA/ }).check();
  await page.getByRole("button", { name: "Create network" }).click();
  await page.waitForURL(/\/networks\/[0-9a-f-]{36}$/);
  netUrl = page.url();

  const topo = page.getByRole("group", { name: "Network topology" });
  await expect(topo.getByText("Running")).toHaveCount(3, { timeout: 150_000 });
  await expectAccessible(page);
  const n = await network(page);
  port = n.proxy.port;
  expect(n.address).toBe(`127.0.0.1:${port}`);
  expect(await ping()).toMatchObject({ motd: "Kia ora, network", version: "Velocity 3.4.0", max: 250 });
  // Backends publish nothing; the proxy publishes only the game port.
  for (const b of n.backends) expect(hostPorts(containerOf(b.id))).toMatch(/^(\{\}|null)$/);
  expect(hostPorts(containerOf(n.proxy.id))).toContain(`"HostPort":"${port}"`);
});

test("the proxy reaches every backend over the private network", async ({ page }) => {
  await signIn(page);
  const n = await network(page);
  await page.goto(`/minecraft/${n.proxy.id}/console`);
  const log = page.getByRole("log", { name: "Server console" });
  // Backends may still have been booting when the proxy started; re-check now from the proxy's own console.
  await page.getByLabel("Console command").fill("velocity reload");
  await page.getByLabel("Console command").press("Enter");
  await expect(log.getByText("Configuration successfully reloaded.")).toBeVisible({ timeout: 30_000 });
  await expect(log.getByText(/\[server connection\] lobby \(ls-mc-.*-lobby-[0-9a-f]{8}:25565\) reachable \(1\.21\.4\)/).last()).toBeVisible();
  await expect(log.getByText(/\[server connection\] survival .* reachable/).last()).toBeVisible();
  await expect(page.getByText(new RegExp(`Proxy for ${NAME}`))).toBeVisible();
});

test("connection checks pass on a healthy network", async ({ page }) => {
  await signIn(page);
  await page.goto(netUrl);
  await page.getByRole("button", { name: "Check connections" }).click();
  await expect(page.getByText(/^All \d+ checks passed\.$/)).toBeVisible({ timeout: 60_000 });
  await expectAccessible(page);
});

test("reordering backends reloads the proxy without restarting it", async ({ page }) => {
  await signIn(page);
  const before = (await network(page)).proxy.startedAt;
  await page.goto(netUrl);
  await page.getByRole("button", { name: "Move survival up" }).click();
  await page.getByRole("button", { name: "Save order" }).click();
  await expect(page.getByText("Try #1").locator("..").locator("..").getByText("survival")).toBeVisible({ timeout: 15_000 });
  const n = await network(page);
  expect(n.tryOrder).toEqual(["survival", "lobby"]);
  await page.goto(`/minecraft/${n.proxy.id}/console`);
  await expect(page.getByRole("log", { name: "Server console" }).getByText("Configuration successfully reloaded.")).toHaveCount(2, { timeout: 30_000 });
  expect((await network(page)).proxy.startedAt).toBe(before);
});

test("checks catch a misconfigured backend and Apply fixes it", async ({ page }) => {
  await signIn(page);
  const n = await network(page);
  const lobby = n.backends.find((b: { network: { backendName: string } }) => b.network.backendName === "lobby");
  // Someone turns online-mode back on by hand: players coming through the proxy would be rejected.
  await page.goto(`/minecraft/${lobby.id}/files`);
  await page.getByRole("button", { name: "server.properties", exact: true }).click();
  const editor = page.getByLabel("Contents of server.properties");
  await editor.fill((await editor.inputValue()).replace("online-mode=false", "online-mode=true"));
  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Save file" }).click();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await page.goto(netUrl);
  await page.getByRole("button", { name: "Check connections" }).click();
  await expect(page.getByText(/checks need attention/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("lobby: online-mode off")).toBeVisible();
  await expect(page.getByText(/players coming through the proxy will be rejected/)).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "Apply to all servers" }).click();
  const topo = page.getByRole("group", { name: "Network topology" });
  await expect(topo.getByText("Running")).toHaveCount(3, { timeout: 150_000 });
  await expect.poll(async () => {
    const r = await page.request.post(`/api/v1/organizations/${orgId}/minecraft/networks/${n.id}/diagnose`, { headers: H });
    return (await r.json()).checks?.filter((c: { status: string }) => c.status !== "ok").map((c: { id: string }) => c.id);
  }, { timeout: 90_000, intervals: [3000] }).toEqual([]);
});

test("an existing server joins as a backend, then leaves again", async ({ page }) => {
  await signIn(page);
  const n = await network(page);
  const project = n.projectId;
  const s = await (await page.request.post(`/api/v1/organizations/${orgId}/projects/${project}/minecraft/servers`, { headers: H, data: {
    name: `Creative ${RUN}`, software: "custom", version: "1.21.4", customJar: { url: jarUrl, sha256: jarSha }, memoryBytes: 768 * 1024 * 1024, cpuMillis: 250, acceptEula: true } })).json();
  expect(s.port).toBeGreaterThan(0);
  await page.goto(netUrl);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("radio", { name: "Existing server" }).click();
  await dlg.getByLabel("Backend name").fill("creative");
  await dlg.getByLabel("Server", { exact: true }).selectOption(s.id);
  await dlg.getByRole("button", { name: "Add backend" }).click();
  await expect(page.getByRole("group", { name: "Network topology" }).getByText("creative")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => hostPorts(containerOf(s.id)), { timeout: 120_000 }).toMatch(/^(\{\}|null)$/); // recreated without a public port
  await expect(page.getByRole("group", { name: "Network topology" }).getByText("Running")).toHaveCount(4, { timeout: 120_000 });

  await page.getByRole("button", { name: "Detach creative" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Detach" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 20_000 }); // it closes once the server has left, and hides the page until then
  await expect(page.getByRole("group", { name: "Network topology" }).getByText("creative")).toHaveCount(0, { timeout: 20_000 });
  const after = await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/servers/${s.id}`)).json();
  expect(after).toMatchObject({ network: null, properties: { "online-mode": "true" } });
  expect(after.address).toMatch(/^127\.0\.0\.1:\d+$/);
  await expect.poll(() => hostPorts(containerOf(s.id)), { timeout: 120_000 }).toContain(`"HostPort":"${after.port}"`);
  await page.request.delete(`/api/v1/organizations/${orgId}/minecraft/servers/${s.id}`, { headers: H, data: { confirmSlug: after.slug } });
});

test("deleting the network removes its servers and its private network", async ({ page }) => {
  await signIn(page);
  const n = await network(page);
  const ids = [n.proxy.id, ...n.backends.map((b: { id: string }) => b.id)];
  await page.goto(netUrl);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByLabel(`Type ${n.slug} to confirm`).fill(n.slug);
  await page.getByRole("button", { name: "Delete forever" }).click();
  await page.waitForURL(/\/networks$/);
  await expect.poll(() => ids.map(containerOf).join(""), { timeout: 120_000 }).toBe("");
  await expect.poll(() => execFileSync("docker", ["network", "ls", "--filter", `name=ls-net-${n.id.slice(0, 8)}`, "--format", "{{.Name}}"]).toString().trim(), { timeout: 120_000 }).toBe("");
  expect(await ping()).toBeNull();
});
