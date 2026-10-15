/**
 * Jar library: upload jars in the panel, create a server and a network from them, and confirm real
 * nodes fetch them from the control plane over the signed link (no plain-http download permission
 * needed), check the sha256, and run them. Then switch a server to another uploaded jar.
 */
import { expect, test } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mc from "minecraft-protocol";
import { expectAccessible, signIn } from "./helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });

const AGENT = fileURLToPath(new URL("../../../apps/agent/dist/lodestar-agent.mjs", import.meta.url));
const JAR = readFileSync(fileURLToPath(new URL("../fixtures/mc-test-server/lodestar-test-server.jar", import.meta.url)));
/** Same jar with a different zip comment: a distinct file (new SHA-256) that Java still opens. */
function variant(tag: string): Buffer {
  const eocd = JAR.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const head = Buffer.from(JAR.subarray(0, eocd + 22));
  const comment = Buffer.from(tag);
  head.writeUInt16LE(comment.length, eocd + 20);
  return Buffer.concat([head, comment]);
}
const API = process.env.E2E_API_URL ?? "http://localhost:8080";
const JAVA_IMAGE = process.env.E2E_JAVA_IMAGE ?? "eclipse-temurin:21-jre";
const RUN = Date.now().toString(36);
const NODE = `e2e-jar-${RUN}`;
const H = { "x-lodestar-csrf": "1" };
const stateDir = mkdtempSync(path.join(tmpdir(), "lodestar-e2e-jar-agent-"));
let agent: ChildProcess | null = null;
let orgId = "";
let serverUrl = "";

async function ping(port: number) {
  try {
    const r = (await mc.ping({ host: "127.0.0.1", port, closeTimeout: 3000, noPongTimeout: 3000 } as never)) as unknown as { version: { name: string } };
    return r.version.name;
  } catch { return null; }
}

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  orgId = (await (await page.request.get("/api/v1/auth/me")).json()).organizations[0].id;
  await page.request.put("/api/v1/settings/minecraft", { headers: H, data: { javaImages: { "21": JAVA_IMAGE }, portRangeStart: 25900, portRangeEnd: 25920 } });
  const tok = await (await page.request.post("/api/v1/nodes/enrollment-tokens", { headers: H, data: { name: NODE, roles: ["minecraft"], publicIp: "127.0.0.1" } })).json();
  execFileSync(process.execPath, [AGENT, "enroll", "--url", API, "--token", tok.token, "--state-dir", stateDir]);
  // Deliberately WITHOUT LODESTAR_AGENT_ALLOW_HTTP_DOWNLOADS: uploaded jars come from the control plane itself.
  const env = { ...process.env };
  delete env.LODESTAR_AGENT_ALLOW_HTTP_DOWNLOADS;
  agent = spawn(process.execPath, [AGENT, "run", "--state-dir", stateDir], { stdio: "ignore", env });
  await expect.poll(async () => (await (await page.request.get("/api/v1/nodes")).json()).items.find((n: { name: string }) => n.name === NODE)?.status, { timeout: 20_000 }).toBe("online");
  for (const n of (await (await page.request.get("/api/v1/nodes")).json()).items as { id: string; name: string; status: string; resourceVersion: number }[]) {
    if (n.name !== NODE && n.status === "online") await page.request.patch(`/api/v1/nodes/${n.id}`, { headers: H, data: { resourceVersion: n.resourceVersion, maintenance: true } });
  }
  await ctx.close();
});

test.afterAll(async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page);
  for (const s of (await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/networks`)).json()).items) {
    await page.request.delete(`/api/v1/organizations/${orgId}/minecraft/networks/${s.id}`, { headers: H, data: { confirmSlug: s.slug } });
  }
  for (const s of (await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/servers`)).json()).items) {
    if (!s.network) await page.request.delete(`/api/v1/organizations/${orgId}/minecraft/servers/${s.id}`, { headers: H, data: { confirmSlug: s.slug } });
  }
  for (const n of (await (await page.request.get("/api/v1/nodes")).json()).items as { id: string; status: string; resourceVersion: number }[]) {
    if (n.status === "maintenance") await page.request.patch(`/api/v1/nodes/${n.id}`, { headers: H, data: { resourceVersion: n.resourceVersion, maintenance: false } });
  }
  await new Promise((r) => setTimeout(r, 5000));
  await ctx.close();
  agent?.kill("SIGTERM");
});

test("upload server and proxy jars to the library", async ({ page }) => {
  await signIn(page);
  await page.goto("/minecraft");
  await page.getByRole("link", { name: "Jar library" }).click();
  await expect(page).toHaveURL(/\/minecraft\/jars$/, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Jar library" })).toBeVisible({ timeout: 30_000 });
  for (const [btn, name, version] of [["Upload server jar", `Patched Paper ${RUN}`, "1.21.4"], ["Upload proxy jar", `Velocity build ${RUN}`, "3.4.0"]] as const) {
    await page.getByRole("button", { name: btn }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Jar file").setInputFiles({ name: `custom-${version}.jar`, mimeType: "application/java-archive", buffer: version === "3.4.0" ? variant("proxy") : JAR });
    await expect(dlg.getByLabel(/version/)).toHaveValue(version); // guessed from the file name
    await dlg.getByLabel("Name").fill(name);
    await expectAccessible(page);
    await dlg.getByRole("button", { name: "Upload" }).click();
    await expect(page.getByText(`Uploaded ${name}.`)).toBeVisible({ timeout: 30_000 });
  }
  await expect(page.getByRole("row", { name: new RegExp(`Patched Paper ${RUN}`) })).toContainText("Not used");
  // Same file again: recognised, not stored twice.
  await page.getByRole("button", { name: "Upload server jar" }).click();
  await page.getByRole("dialog").getByLabel("Jar file").setInputFiles({ name: "again.jar", mimeType: "application/java-archive", buffer: JAR });
  await page.getByRole("dialog").getByLabel(/version/).fill("1.21.4");
  await page.getByRole("dialog").getByRole("button", { name: "Upload" }).click();
  await expect(page.getByText(/already in the library/)).toBeVisible();
});

test("a server created from an uploaded jar is downloaded by the node and runs", async ({ page }) => {
  await signIn(page);
  await page.goto("/minecraft/new");
  await page.getByLabel("Name").first().fill(`From upload ${RUN}`);
  await page.getByRole("radio", { name: /Uploaded JAR/ }).click();
  await page.getByLabel("Uploaded jar").selectOption({ label: `Patched Paper ${RUN} (1.21.4)` });
  await page.getByLabel("Memory (GiB)").fill("0.75");
  await page.getByLabel("CPU (vCPU)").fill("0.5");
  await page.getByRole("checkbox", { name: /I accept the Minecraft EULA/ }).check();
  await page.getByRole("button", { name: "Create and start" }).click();
  await page.waitForURL(/\/minecraft\/[0-9a-f-]{36}\/console$/);
  serverUrl = page.url();
  const log = page.getByRole("log", { name: "Server console" });
  await expect(log.getByText(/Done \(/).first()).toBeVisible({ timeout: 120_000 });
  const id = serverUrl.split("/minecraft/")[1]!.split("/")[0]!;
  const s = await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/servers/${id}`)).json();
  expect(s).toMatchObject({ softwareName: "Uploaded JAR", jar: { name: `Patched Paper ${RUN}` } });
  expect(await ping(s.port)).toBe("1.21.4");
  // The download link was created at dispatch and never stored.
  const [op] = (await (await page.request.get(`/api/v1/nodes`)).json()).items.filter((n: { name: string }) => n.name === NODE);
  const ops = await (await page.request.get(`/api/v1/nodes/${op.id}/operations?limit=50`)).json();
  expect(JSON.stringify(ops)).not.toMatch(/\/api\/v1\/agent\/jars\/[0-9a-f-]+\?node=/);
  await page.goto("/minecraft/jars");
  await expect(page.getByRole("row", { name: new RegExp(`Patched Paper ${RUN}`) })).toContainText(`From upload ${RUN}`);
});

test("a network can run uploaded jars for its proxy and backends", async ({ page }) => {
  await signIn(page);
  await page.goto("/networks/new");
  await page.getByLabel("Network name").fill(`Uploaded Net ${RUN}`);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("radio", { name: "Uploaded jar" }).click();
  await page.getByLabel("Proxy jar", { exact: true }).selectOption({ label: `Velocity build ${RUN} (3.4.0)` });
  await page.getByLabel("Proxy CPU (vCPU)").fill("0.25");
  await page.getByLabel("Proxy memory (GiB)").fill("0.75");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Remove survival" }).click();
  await page.locator("#b-sw-0").selectOption("upload");
  await page.locator("#b-jar-0").selectOption({ label: `Patched Paper ${RUN} (1.21.4)` });
  await page.locator("#b-mem-0").fill("0.75");
  await page.locator("#b-cpu-0").fill("0.25");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("checkbox", { name: /I accept the Minecraft EULA/ }).check();
  await page.getByRole("button", { name: "Create network" }).click();
  await page.waitForURL(/\/networks\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("group", { name: "Network topology" }).getByText("Running")).toHaveCount(2, { timeout: 150_000 });
  const n = await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/networks/${page.url().split("/networks/")[1]}`)).json();
  expect(await ping(n.proxy.port)).toBe("Velocity 3.4.0");
});

test("switch a server to another uploaded jar", async ({ page }) => {
  await signIn(page);
  await page.goto("/minecraft/jars");
  await page.getByRole("button", { name: "Upload server jar" }).click();
  const dlg = page.getByRole("dialog");
  // A different file (the same jar with an extra byte appended is still a valid zip for the JVM).
  await dlg.getByLabel("Jar file").setInputFiles({ name: "paper-1.21.5.jar", mimeType: "application/java-archive", buffer: variant("1.21.5") });
  await dlg.getByLabel("Name").fill(`Paper next ${RUN}`);
  await dlg.getByRole("button", { name: "Upload" }).click();
  await expect(page.getByText(`Uploaded Paper next ${RUN}.`)).toBeVisible();

  await page.goto(serverUrl.replace(/\/console$/, "/settings"));
  await page.getByLabel("Switch to an uploaded jar").selectOption({ label: `Paper next ${RUN} (1.21.5)` });
  await page.getByRole("button", { name: "Use this jar" }).click();
  await expect(page.getByText("Switched. Restart the server to use it.")).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Restart" }).click();
  const log = page.getByRole("log", { name: "Server console" });
  await page.goto(serverUrl);
  await expect(log.getByText("Downloading the uploaded jar from the control plane").or(log.getByText(/Done \(/)).first()).toBeVisible({ timeout: 120_000 });
  const id = serverUrl.split("/minecraft/")[1]!.split("/")[0]!;
  await expect.poll(async () => (await (await page.request.get(`/api/v1/organizations/${orgId}/minecraft/servers/${id}`)).json()), { timeout: 120_000 })
    .toMatchObject({ status: "running", version: "1.21.5", jar: { name: `Paper next ${RUN}` }, restartRequired: false });
  // The old jar is now free to delete.
  await page.goto("/minecraft/jars");
  await expect(page.getByRole("row", { name: new RegExp(`Patched Paper ${RUN}`) })).not.toContainText(`From upload ${RUN}`);
});
