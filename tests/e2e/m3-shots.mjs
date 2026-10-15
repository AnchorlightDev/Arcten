// Milestone 3 screenshots against the live stack (real agent, real Docker, test server jar).
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
const OUT = "/home/claude/shots/m3";
const base = "http://localhost:3000";
const JAR = new URL("./fixtures/mc-test-server/lodestar-test-server.jar", import.meta.url).pathname;
const AGENT = new URL("../../apps/agent/dist/lodestar-agent.mjs", import.meta.url).pathname;
const bytes = readFileSync(JAR);
const sha = createHash("sha256").update(bytes).digest("hex");
const srv = http.createServer((_q, r) => r.end(bytes)); await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const jarUrl = `http://127.0.0.1:${srv.address().port}/survival-server.jar`;

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const shot = async (n, full = false) => { await p.waitForTimeout(900); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); console.log("shot", n); };
await p.goto(base + "/login"); await p.fill("#email", "ben@anchorlight.dev"); await p.fill("#password", "correct horse battery staple");
await p.click("button[type=submit]"); await p.waitForURL("**/overview");
const H = { "x-lodestar-csrf": "1" };
await p.request.put(base + "/api/v1/settings/minecraft", { headers: H, data: { javaImages: { "17": "eclipse-temurin:17-jre", "21": process.env.JAVA_IMAGE ?? "lodestar/java:21" }, portRangeStart: 25565, portRangeEnd: 25600 } });
const tok = await (await p.request.post(base + "/api/v1/nodes/enrollment-tokens", { headers: H, data: { name: "mc-syd-01", roles: ["minecraft"], publicIp: "203.0.113.10" } })).json();
const dir = mkdtempSync(path.join(tmpdir(), "lodestar-shots-agent-"));
execFileSync(process.execPath, [AGENT, "enroll", "--url", "http://localhost:8080", "--token", tok.token, "--state-dir", dir]);
const agent = spawn(process.execPath, [AGENT, "run", "--state-dir", dir], { stdio: "ignore", env: { ...process.env, LODESTAR_AGENT_ALLOW_HTTP_DOWNLOADS: "1" } });
await p.waitForTimeout(4000);

await p.goto(base + "/minecraft", { waitUntil: "networkidle" }); await shot("01-empty");
await p.goto(base + "/minecraft/new", { waitUntil: "networkidle" });
await p.fill("#m-name", "CFC Survival");
await p.getByRole("radio", { name: /Paper/ }).first().click(); await p.waitForTimeout(1500);
await shot("02-new-server-paper"); // shows how Paper looks when the upstream is unreachable from this sandbox
await p.getByRole("radio", { name: /Custom JAR/ }).click();
await p.fill("#m-url", jarUrl); await p.fill("#m-sha", sha); await p.fill("#m-cver", "1.21.4");
await p.fill("#m-mem", "2"); await p.fill("#m-cpu", "1"); await p.fill("#m-motd", "Crafting For Christ — Survival"); await p.fill("#m-max", "40");
await p.getByRole("checkbox", { name: /I accept the Minecraft EULA/ }).check();
await p.locator("#m-mem").scrollIntoViewIfNeeded(); await shot("03-new-server-form");
await p.getByRole("button", { name: "Create and start" }).click();
await p.waitForURL(/\/console$/); const url = p.url().replace(/\/console$/, "");
await p.getByText(/Done \(/).first().waitFor({ timeout: 90000 });
for (const c of ["list", "say Welcome to the new map!", "version"]) {
  await p.getByLabel("Console command").fill(c); await p.getByLabel("Console command").press("Enter"); await p.waitForTimeout(700);
}
await p.waitForTimeout(1500); await shot("04-console");
await p.waitForTimeout(45000); // let a few metric samples arrive
await p.goto(url, { waitUntil: "networkidle" }); await shot("05-overview");
await p.goto(url + "/files", { waitUntil: "networkidle" }); await p.getByRole("button", { name: "server.properties", exact: true }).waitFor(); await shot("06-files");
await p.getByRole("button", { name: "server.properties", exact: true }).click(); await p.getByLabel("Contents of server.properties").waitFor(); await shot("07-file-editor");
await p.goto(url + "/backups", { waitUntil: "networkidle" });
await p.fill("#b-note", "Before the 1.21.5 update"); await p.getByRole("button", { name: "Back up now" }).click();
await p.getByText("Complete").first().waitFor({ timeout: 60000 }); await shot("08-backups");
await p.getByRole("button", { name: "Restore" }).first().click(); await shot("09-restore-confirm");
await p.keyboard.press("Escape");
await p.goto(url + "/settings", { waitUntil: "networkidle" }); await shot("10-settings");
await p.goto(base + "/minecraft", { waitUntil: "networkidle" }); await shot("11-servers-list");
await p.goto(base + "/settings/integrations", { waitUntil: "networkidle" }); await p.getByText("Minecraft runtime").scrollIntoViewIfNeeded(); await shot("12-integrations-minecraft");
const m = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
const mp = await m.newPage(); await mp.goto(base + "/login"); await mp.fill("#email", "ben@anchorlight.dev"); await mp.fill("#password", "correct horse battery staple");
await mp.click("button[type=submit]"); await mp.waitForURL("**/overview");
await mp.goto(url + "/console", { waitUntil: "networkidle" }); await mp.waitForTimeout(2000); await mp.screenshot({ path: `${OUT}/13-mobile-console.png` }); console.log("shot 13");
await b.close(); agent.kill("SIGTERM"); srv.close();
console.log("SERVER_URL", url);
