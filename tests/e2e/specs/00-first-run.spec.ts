import { expect, test } from "@playwright/test";
import { bootstrapToken, expectAccessible, OWNER } from "./helpers";

test("first-run setup rejects a bad token, then creates the owner", async ({ page }) => {
  await page.goto("/");
  await page.waitForURL("**/setup");
  await expectAccessible(page);

  // What a first-time visitor types must survive the service worker taking over the page.
  await page.getByLabel("Your name").fill(OWNER.name);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.waitForTimeout(1_000);
  await expect(page.getByLabel("Your name")).toHaveValue(OWNER.name);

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
