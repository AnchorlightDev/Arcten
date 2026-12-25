/**
 * Milestone 3 acceptance: a Minecraft server created and managed entirely through the panel,
 * reachable by a Minecraft client, on a real agent with real Docker.
 *
 * The client side uses the independent `minecraft-protocol` library's status ping.
 *
 * Where Paper can't be downloaded (sandboxed CI), the server is the Arcten test server jar
 * (tests/e2e/fixtures/mc-test-server) installed as a Custom JAR. It speaks the real status protocol
 * and Paper's console lines but can't be played; a real Paper join is covered by the manual check
 * in docs/milestones/m3-report.md.
 *
 * Needs: E2E_JAVA_IMAGE (a Java 21 image), the test jar built, the API with ARCTEN_ALLOW_HTTP_DOWNLOADS=1.
 */
import { expect, test } from "@playwright/test";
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
const NODE = `e2e-mc-${RUN}`;
const NAME = `Survival ${RUN}`;
const PORT_START = 25700;

const stateDir = agentStateDir("arcten-e2e-mc-agent-");
let agent: ChildProcess | null = null;
let jarServer: http.Server;
let jarUrl = "";
let jarSha = "";
let serverUrl = "";
let port = 0;

async function ping(): Promise<{ motd: string; online: number; max: number; version: string } | null> {
  try {
    const r = (await mc.ping({ host: "127.0.0.1", port, closeTimeout: 3000, noPongTimeout: 3000 } as never)) as unknown as {
      description: string | { text?: string }; players: { online: number; max: number }; version: { name: string };
    };
    const motd = typeof r.description === "string" ? r.description : (r.description?.text ?? "");
    return { motd, online: r.players.online, max: r.players.max, version: r.version.name };
  } catch {
    return null;
  }
}

test.beforeAll(async ({ browser }) => {
  const bytes = readFileSync(JAR);
  jarSha = createHash("sha256").update(bytes).digest("hex");
  jarServer = http.createServer((_q, res) => res.end(bytes));
  await new Promise<void>((r) => jarServer.listen(0, "127.0.0.1", () => r()));
  jarUrl = `http://127.0.0.1:${(jarServer.address() as AddressInfo).port}/arcten-test-server.jar`;

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  const headers = { "x-arcten-csrf": "1" };
  const settings = await page.request.put("/api/v1/settings/minecraft", { headers, data: { javaImages: { "21": JAVA_IMAGE }, portRangeStart: PORT_START, portRangeEnd: PORT_START + 20 } });
  expect(settings.status()).toBe(200);
  const tok = await (await page.request.post("/api/v1/nodes/enrollment-tokens", { headers, data: { name: NODE, roles: ["minecraft"], publicIp: "127.0.0.1" } })).json();
  execFileSync(process.execPath, [AGENT, "enroll", "--url", API, "--token", tok.token, "--state-dir", stateDir]);
  agent = spawn(process.execPath, [AGENT, "run", "--state-dir", stateDir], { stdio: "ignore", env: { ...process.env, ARCTEN_AGENT_ALLOW_HTTP_DOWNLOADS: "1" } });
  await expect.poll(async () => (await (await page.request.get("/api/v1/nodes")).json()).items.find((n: { name: string }) => n.name === NODE)?.status, { timeout: 20_000 }).toBe("online");
  await ctx.close();
});

test.afterAll(async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  if (serverUrl) {
    const id = serverUrl.split("/minecraft/")[1]!.split("/")[0]!;
    const me = await (await page.request.get("/api/v1/auth/me")).json();
    const orgId = me.organizations[0].id;
    const s = await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/servers/${id}`)).json();
    await page.request.delete(`/api/v1/organizations/${orgId}/minecraft/servers/${id}`, { headers: { "x-arcten-csrf": "1" }, data: { confirmSlug: s.slug } });
    await new Promise((r) => setTimeout(r, 6000)); // let the node stop and remove it
  }
  await ctx.close();
  agent?.kill("SIGTERM");
  jarServer?.close();
});

test("create a server in the panel; it starts and a Minecraft client can reach it", async ({ page }) => {
  await signIn(page);
  await page.goto("/minecraft");
  await expect(page.getByText("No Minecraft servers yet").or(page.getByRole("link", { name: /Survival/ }).first())).toBeVisible();
  await page.goto("/minecraft/new");
  await page.getByLabel("Name").first().fill(NAME);
  await page.getByRole("radio", { name: /Custom JAR/ }).click();
  await page.getByLabel("Jar URL").fill(jarUrl);
  await page.getByLabel("SHA-256").fill(jarSha);
  await page.getByLabel("Minecraft version").fill("1.21.4");
  await page.getByLabel("Memory (GiB)").fill("1");
  await page.getByLabel("CPU (vCPU)").fill("1");
  await page.getByLabel("Message of the day").fill("Kia ora from Arcten");
  await page.getByLabel("Max players").fill("12");
  const create = page.getByRole("button", { name: "Create and start" });
  await expect(create).toBeDisabled(); // EULA not accepted yet
  await page.getByRole("checkbox", { name: /I accept the Minecraft EULA/ }).check();
  await expectAccessible(page);
  await create.click();

  await page.waitForURL(/\/minecraft\/[0-9a-f-]{36}\/console$/);
  serverUrl = page.url();
  await expect(page.getByRole("log", { name: "Server console" }).getByText(/Done \([\d.]+s\)! For help/)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText("Running", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expectAccessible(page);

  const addr = await page.getByTitle("Copy server address").innerText();
  port = Number(/:(\d+)/.exec(addr)?.[1] ?? 25565);
  expect(port).toBeGreaterThanOrEqual(PORT_START);
  const status = await ping();
  expect(status).toMatchObject({ motd: "Kia ora from Arcten", online: 0, max: 12, version: "1.21.4" });

  // Overview shows the live player count from the node.
  await page.goto(serverUrl.replace(/\/console$/, ""));
  await expect(page.getByText("0 / 12")).toBeVisible({ timeout: 30_000 });
  await expectAccessible(page);
});

test("the console runs commands and shows their output", async ({ page }) => {
  await signIn(page);
  await page.goto(serverUrl);
  const input = page.getByLabel("Console command");
  await input.fill("say Hello from the panel");
  await input.press("Enter");
  const log = page.getByRole("log", { name: "Server console" });
  await expect(log.getByText("> say Hello from the panel")).toBeVisible({ timeout: 15_000 });
  await expect(log.getByText(/\[Server\] Hello from the panel/)).toBeVisible({ timeout: 15_000 });
  // History: arrow-up recalls the last command.
  await input.press("ArrowUp");
  await expect(input).toHaveValue("say Hello from the panel");
});

test("settings changes apply on restart", async ({ page }) => {
  await signIn(page);
  await page.goto(serverUrl.replace(/\/console$/, "/settings"));
  await page.getByLabel("Value for motd").fill("Updated by Arcten");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved. Restart the server to apply.")).toBeVisible();
  await expectAccessible(page);
  await page.goto(serverUrl.replace(/\/console$/, ""));
  await expect(page.getByText(/Settings changed since the server last started/)).toBeVisible();
  await page.getByRole("button", { name: "Restart" }).click();
  await expect.poll(async () => (await ping())?.motd, { timeout: 120_000, intervals: [1000] }).toBe("Updated by Arcten");
  await expect(page.getByText(/Settings changed since the server last started/)).toHaveCount(0, { timeout: 15_000 });
});

test("files: browse, create a folder, upload, edit and save", async ({ page }) => {
  await signIn(page);
  await page.goto(serverUrl.replace(/\/console$/, "/files"));
  await expect(page.getByRole("button", { name: "server.properties", exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "world", exact: true })).toBeVisible();
  await expect(page.getByText(".arcten")).toHaveCount(0);
  await expectAccessible(page);

  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("plugins");
  await page.getByRole("dialog").getByRole("button", { name: "Create" }).click();
  await page.getByRole("button", { name: "plugins", exact: true }).click();
  await page.getByLabel("Upload a file").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("first line\n") });
  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  const editor = page.getByLabel("Contents of plugins/notes.txt");
  await expect(editor).toHaveValue("first line\n");
  await editor.fill("first line\nsecond line\n");
  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Save file" }).click();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await expect(page.getByLabel("Contents of plugins/notes.txt")).toHaveValue("first line\nsecond line\n");
});

test("back up live, break the world, restore it", async ({ page }) => {
  await signIn(page);
  await page.goto(serverUrl.replace(/\/console$/, "/backups"));
  await page.getByLabel("Note (optional)").fill("Before the grief");
  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Complete")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Before the grief")).toBeVisible();
  await expectAccessible(page);

  // "Grief": delete the world's level.dat through the file manager.
  await page.goto(serverUrl.replace(/\/console$/, "/files"));
  await page.getByRole("button", { name: "world", exact: true }).click();
  await page.getByRole("button", { name: "Delete level.dat" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("cell", { name: "level.dat", exact: true })).toHaveCount(0);

  await page.goto(serverUrl.replace(/\/console$/, "/backups"));
  await page.getByRole("button", { name: "Restore" }).first().click();
  await page.getByRole("dialog").getByRole("checkbox", { name: /I have stopped applications and players/ }).check();
  await page.getByRole("dialog").getByRole("button", { name: "Restore" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Restored (just now|.* ago)/ })).toBeVisible({ timeout: 120_000 });
  await expect.poll(async () => (await ping())?.motd, { timeout: 120_000, intervals: [1000] }).toBe("Updated by Arcten");

  await page.goto(serverUrl.replace(/\/console$/, "/files"));
  await page.getByRole("button", { name: "world", exact: true }).click();
  await expect(page.getByRole("cell", { name: "level.dat", exact: true })).toBeVisible({ timeout: 20_000 });
});

test("stop saves the world and shuts down; start brings it back", async ({ page }) => {
  await signIn(page);
  await page.goto(serverUrl);
  await page.getByRole("button", { name: "Stop" }).click();
  const log = page.getByRole("log", { name: "Server console" });
  await expect(log.getByText(/Stopping the server/).last()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Stopped", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  expect(await ping()).toBeNull();
  await expect(page.getByLabel("Console command")).toBeDisabled();

  await page.getByRole("button", { name: "Start" }).click();
  await expect.poll(async () => (await ping())?.motd, { timeout: 120_000, intervals: [1000] }).toBe("Updated by Arcten");
  await expect(page.getByText("Running", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
});

test("the audit log records EULA acceptance and console commands", async ({ page }) => {
  await signIn(page);
  const me = await (await page.request.get("/api/v1/auth/me")).json();
  const r = await (await page.request.get(`/api/v1/organizations/${me.organizations[0].id}/audit-events?limit=100`)).json();
  const actions = r.items.map((e: { action: string }) => e.action);
  expect(actions).toEqual(expect.arrayContaining(["minecraft.create", "minecraft.console.command", "minecraft.backup.create", "minecraft.backup.restore", "minecraft.file.upload"]));
  const created = r.items.find((e: { action: string }) => e.action === "minecraft.create");
  expect(created.metadata.eulaAccepted).toBe(true);
});
