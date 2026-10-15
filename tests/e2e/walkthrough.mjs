// Drives the real panel against the real API and captures screenshots.
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
const OUT = process.env.OUT ?? "/home/claude/shots";
const token = readFileSync("/tmp/api.log", "utf8").match(/lsb_[A-Za-z0-9_-]+/g).pop();
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const shot = async (name, full = false) => { await page.waitForTimeout(500); await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: full }); console.log("shot", name); };
const base = "http://localhost:3000";

await page.goto(base + "/setup", { waitUntil: "networkidle" });
await page.fill("#token", token);
await page.fill("#name", "Ben");
await page.fill("#email", "ben@anchorlight.dev");
await page.fill("#password", "correct horse battery staple");
await page.click("button[type=submit]");
await page.waitForURL("**/overview");
await page.waitForLoadState("networkidle");
await shot("02-overview-empty");

await page.goto(base + "/projects", { waitUntil: "networkidle" });
await shot("03-projects-empty");
const projects = [
  ["Crafting For Christ", "Velocity network with survival, lobby and creative servers.", "Production"],
  ["Anchorlight Web", "Marketing site and docs.", "Production"],
  ["Harbour", "Release cadence dashboard.", "Staging"],
  ["Gracewave", "In-game church service plugin test server.", "Development"],
];
for (const [i, [name, desc, env]] of projects.entries()) {
  await page.goto(base + "/projects", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.fill("#p-name", name);
  await page.fill("#p-desc", desc);
  await page.getByRole("dialog").getByText(env, { exact: true }).click();
  if (i === 0) await shot("04-new-project-modal");
  await page.getByRole("button", { name: "Create project" }).click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}/);
  await page.waitForLoadState("networkidle");
  if (i === 0) await shot("05-project-detail");
}
await page.goto(base + "/projects", { waitUntil: "networkidle" });
await shot("06-projects-list");

await page.goto(base + "/settings/members", { waitUntil: "networkidle" });
await page.getByRole("button", { name: "Invite" }).click();
await page.fill("#i-email", "sam@anchorlight.dev");
await page.getByRole("dialog").getByText("Operator", { exact: true }).click();
await page.getByRole("button", { name: "Create invitation" }).click();
await page.getByText("Invitation created").waitFor();
await shot("07-invite-link");
const link = await page.inputValue('input[aria-label="Invitation link"]');
await page.getByRole("button", { name: "Done" }).click();
await shot("08-members");

// Accept the invite as a new user in a separate browser context
const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p2 = await ctx2.newPage();
await p2.goto(link, { waitUntil: "networkidle" });
await p2.fill("#name", "Sam Carter");
await p2.fill("#pw", "operator password one");
await p2.screenshot({ path: `${OUT}/09-accept-invite.png` });
await p2.getByRole("button", { name: "Create account and join" }).click();
await p2.waitForURL("**/overview");
await ctx2.close();

await page.goto(base + "/overview", { waitUntil: "networkidle" });
await shot("10-overview");
await page.goto(base + "/activity", { waitUntil: "networkidle" });
await shot("11-activity");
await page.goto(base + "/nodes", { waitUntil: "networkidle" });
await shot("12-nodes-coming");
await page.goto(base + "/settings/security", { waitUntil: "networkidle" });
await shot("13-sessions");
await page.goto(base + "/settings", { waitUntil: "networkidle" });
await shot("14-settings");

// Light mode
await page.goto(base + "/overview", { waitUntil: "networkidle" });
await page.getByRole("button", { name: /Switch to light mode/ }).click();
await shot("15-overview-light");
await page.getByRole("button", { name: /Switch to dark mode/ }).click();

// Mobile
await ctx.storageState({ path: "/tmp/state.json" });
const m = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, storageState: "/tmp/state.json", isMobile: true, hasTouch: true });
const mp = await m.newPage();
await mp.goto(base + "/overview", { waitUntil: "networkidle" });
await mp.waitForTimeout(500);
await mp.screenshot({ path: `${OUT}/16-mobile-overview.png` });
await mp.getByRole("button", { name: "Open navigation" }).click();
await mp.waitForTimeout(400);
await mp.screenshot({ path: `${OUT}/17-mobile-nav.png` });
await mp.keyboard.press("Escape");
await mp.goto(base + "/projects", { waitUntil: "networkidle" });
await mp.waitForTimeout(400);
await mp.screenshot({ path: `${OUT}/18-mobile-projects.png` });

// Signed-out login screen
const anon = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const ap = await anon.newPage();
await ap.goto(base + "/login", { waitUntil: "networkidle" });
await ap.fill("#email", "ben@anchorlight.dev");
await ap.fill("#password", "wrong password here");
await ap.click("button[type=submit]");
await ap.getByRole("alert").waitFor();
await ap.waitForTimeout(300);
await ap.screenshot({ path: `${OUT}/19-login-error.png` });
await browser.close();
