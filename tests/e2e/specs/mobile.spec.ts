import { expect, test } from "@playwright/test";
import { expectAccessible, signIn } from "./helpers";

test("mobile navigation drawer and projects work", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("dialog").getByRole("link", { name: "Projects" }).click();
  await page.waitForURL("**/projects");
  await expect(page.getByRole("link", { name: /Crafting For Christ/ })).toBeVisible();
  // No horizontal overflow
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expectAccessible(page);
});
