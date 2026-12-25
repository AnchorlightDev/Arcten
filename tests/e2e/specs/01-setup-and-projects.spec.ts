import { expect, test } from "@playwright/test";
import { bootstrapToken, DEV, expectAccessible, OWNER, setTheme, signIn } from "./helpers";

test.describe.configure({ mode: "serial" });

test("first-run setup rejects a bad token, then creates the owner", async ({ page }) => {
  await page.goto("/");
  await page.waitForURL("**/setup");
  await expectAccessible(page);

  await page.getByLabel("Setup token").fill("lsb_not-the-real-token");
  await page.getByLabel("Organisation name").fill("Anchorlight");
  await page.getByLabel("Your name").fill(OWNER.name);
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password", { exact: true }).fill(OWNER.password);
  await page.getByRole("button", { name: "Create owner account" }).click();
  await expect(page.locator("form [role=alert]")).toContainText("invalid or expired");

  await page.getByLabel("Setup token").fill(bootstrapToken());
  await page.getByRole("button", { name: "Create owner account" }).click();
  await page.waitForURL("**/overview");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ben");
  await expect(page.getByText("No nodes yet").first()).toBeVisible(); // nodes/services not faked
});

test("setup cannot be repeated", async ({ page }) => {
  await page.goto("/setup");
  await page.waitForURL("**/login");
});

test("owner creates, edits, filters and archives projects", async ({ page }) => {
  await signIn(page);
  await page.goto("/projects");
  await expect(page.getByText("No projects yet")).toBeVisible();
  await expectAccessible(page);

  for (const [name, env] of [["Crafting For Christ", "Production"], ["Harbour", "Staging"], ["Throwaway", "Development"]] as const) {
    await page.getByRole("button", { name: "New project" }).first().click();
    await page.getByLabel("Name").fill(name);
    await page.getByRole("dialog").getByText(env, { exact: true }).click();
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    await page.goto("/projects");
  }
  await expect(page.getByRole("row")).toHaveCount(4); // header + 3

  // Duplicate name → slug conflict shown on the field
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByLabel("Name").fill("harbour");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("already exists");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Staging" }).click();
  await expect(page.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "All" }).click();
  await page.getByLabel("Search projects").fill("craft");
  await expect(page.getByRole("row")).toHaveCount(2);
  await page.getByLabel("Search projects").fill("");

  // Edit
  await page.getByRole("link", { name: /Throwaway/ }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Description").fill("Scratch project for testing");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Scratch project for testing")).toBeVisible();
  await expect(page.getByText("v2")).toBeVisible();

  // Archive requires typing the slug
  await page.getByRole("button", { name: "Archive" }).click();
  const confirm = page.getByRole("button", { name: "Archive project" });
  await expect(confirm).toBeDisabled();
  await page.getByLabel("Type throwaway to confirm").fill("throwaway");
  await confirm.click();
  await page.waitForURL("**/projects");
  await expect(page.getByRole("row")).toHaveCount(3);
});

test("invited developer gets restricted access", async ({ page, browser }) => {
  await signIn(page);
  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Invite" }).click();
  await page.getByLabel("Email").fill(DEV.email);
  await page.getByRole("dialog").getByText("Developer", { exact: true }).click();
  await page.getByRole("button", { name: "Create invitation" }).click();
  const link = await page.getByLabel("Invitation link").inputValue();
  expect(link).toMatch(/\/invite\/lsi_/);

  const ctx = await browser.newContext();
  const dev = await ctx.newPage();
  await dev.goto(link);
  await expect(dev.getByRole("heading", { name: "Join Anchorlight" })).toBeVisible();
  await dev.getByLabel("Your name").fill(DEV.name);
  await dev.getByLabel("Choose a password").fill(DEV.password);
  await dev.getByRole("button", { name: "Create account and join" }).click();
  await dev.waitForURL("**/overview");

  await dev.goto("/projects");
  await expect(dev.getByRole("link", { name: /Crafting For Christ/ })).toBeVisible();
  await expect(dev.getByRole("button", { name: "New project" })).toHaveCount(0);
  await dev.goto("/activity");
  await expect(dev.getByText("No access")).toBeVisible();

  // The API refuses even if the UI is bypassed
  const res = await dev.request.post(`/api/v1/organizations/${crypto.randomUUID()}/projects`, {
    headers: { "x-arcten-csrf": "1" }, data: { name: "Sneaky project" },
  });
  expect(res.status()).toBe(404); // other tenants are invisible
  const me = await (await dev.request.get("/api/v1/auth/me")).json();
  const own = await dev.request.post(`/api/v1/organizations/${me.organizations[0].id}/projects`, {
    headers: { "x-arcten-csrf": "1" }, data: { name: "Sneaky project" },
  });
  expect(own.status()).toBe(403); // own org, but developers can't create projects
  await ctx.close();

  // The link is single-use
  const again = await browser.newPage();
  await again.goto(link);
  await expect(again.getByText("Invitation unavailable")).toBeVisible();
});

test("audit log records what happened", async ({ page }) => {
  await signIn(page);
  await page.goto("/activity");
  for (const text of ["created project", "archived project", "invited", "joined the organisation", "set up Arcten"]) {
    await expect(page.getByText(text).first()).toBeVisible();
  }
  await page.getByLabel("Category").selectOption({ label: "Authentication" });
  await expect(page.getByText("signed in").first()).toBeVisible();
  await expectAccessible(page);
});

test("wrong password shows a generic error; sign out revokes the session", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password", { exact: true }).fill("definitely not it");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("form [role=alert]")).toHaveText("Email or password is incorrect.");
  await expectAccessible(page);

  await signIn(page);
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL("**/login");
  await page.goto("/overview");
  await page.waitForURL(/\/login/);
});

test("overview and settings pass accessibility checks in dark and light", async ({ page }) => {
  await signIn(page);
  await setTheme(page, "Dark");
  await expectAccessible(page);
  await setTheme(page, "Light");
  await expectAccessible(page);
  await page.goto("/settings");
  await expectAccessible(page);
  await setTheme(page, "Dark");
  await expectAccessible(page);
});
