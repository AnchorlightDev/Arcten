// Milestone 2 screenshots against the live stack.
import { chromium } from "@playwright/test";
import { execSync } from "node:child_process";
const OUT = "/home/claude/shots/m2";
const base = "http://localhost:3000";
const SVC = process.argv[2];
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const shot = async (n, full = false) => { await p.waitForTimeout(800); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); console.log("shot", n); };
await p.goto(base + "/login"); await p.fill("#email", "ben@anchorlight.dev"); await p.fill("#password", "correct horse battery staple");
await p.click("button[type=submit]"); await p.waitForURL("**/overview");
await p.goto(base + "/services", { waitUntil: "networkidle" }); await shot("01-services");
await p.goto(base + "/services/new", { waitUntil: "networkidle" });
await p.fill("#s-name", "Docs site"); await p.fill("#s-url", "https://github.com/anchorlight/docs.git");
await p.fill("#s-domain", "docs.anchorlight.dev"); await p.getByRole("button", { name: "Add variable" }).click();
await p.getByLabel("Variable name").fill("NODE_ENV"); await p.getByLabel("Value").fill("production");
await shot("02-new-service", true);

// New commit, then deploy from the UI and catch the build mid-flight.
execSync(`cd /srv/git/hello-web && sed -i 's/(v2 build)/(v3 build)/' server.js && git -c user.name=Ben -c user.email=ben@anchorlight.dev commit -qam "Update greeting to v3"`);
await p.goto(`${base}/services/${SVC}`, { waitUntil: "networkidle" });
await p.getByRole("button", { name: "Deploy latest" }).click();
await p.waitForURL(/deployments\/[0-9a-f-]{36}$/);
await p.getByText(/#\d+ \[/).first().waitFor({ timeout: 20000 }).catch(() => {});
await p.waitForTimeout(400);
await shot("03-deploy-building");
await p.getByText("went live").waitFor({ timeout: 60000 });
await shot("04-deploy-live");
await p.goto(`${base}/services/${SVC}`, { waitUntil: "networkidle" }); await shot("05-service-overview");
await p.goto(`${base}/services/${SVC}/deployments`, { waitUntil: "networkidle" }); await shot("06-deployments");
// Failed deployment detail
const failed = p.getByRole("link", { name: /CRASH|Failed|crashed/ }).first();
await p.goto(`${base}/services/${SVC}/deployments`, { waitUntil: "networkidle" });
await p.locator("a:has-text('crashed during startup')").first().click();
await p.waitForURL(/deployments\/[0-9a-f-]{36}$/); await p.getByText("Deploy output").waitFor();
await p.getByRole("tab", { name: /Deploy output/ }).click();
await shot("07-deploy-failed");
await p.goto(`${base}/services/${SVC}/environment`, { waitUntil: "networkidle" });
await p.getByRole("button", { name: "Reveal API_KEY" }).click(); await shot("08-environment");
await p.goto(`${base}/services/${SVC}/domains`, { waitUntil: "networkidle" }); await shot("09-domains");
await p.goto(`${base}/services/${SVC}/logs`, { waitUntil: "networkidle" }); await p.waitForTimeout(2500); await shot("10-runtime-logs");
await p.goto(`${base}/deployments`, { waitUntil: "networkidle" }); await shot("11-org-deployments");
await p.goto(`${base}/settings/integrations`, { waitUntil: "networkidle" }); await shot("12-integrations", true);
await b.close();
void failed;
