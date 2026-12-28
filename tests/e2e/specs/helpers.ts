import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

export const OWNER = { name: "Ben", email: "ben@anchorlight.dev", password: "correct horse battery staple" };
export const DEV = { name: "Dana Dev", email: "dana@anchorlight.dev", password: "developer passphrase 1" };

export function bootstrapToken(): string {
  if (process.env.E2E_BOOTSTRAP_TOKEN) return process.env.E2E_BOOTSTRAP_TOKEN;
  const log = readFileSync(process.env.E2E_API_LOG ?? "/tmp/api.log", "utf8");
  const m = log.match(/lsb_[A-Za-z0-9_-]+/g);
  if (!m) throw new Error("No bootstrap token found — start the API on a fresh database first.");
  return m[m.length - 1]!;
}

export async function signIn(page: Page, who = OWNER) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/overview");
}

/**
 * An empty state folder for one spec's agent. A node's quota helper only serves one state folder, so on a
 * machine set up by tests/ci/prepare-node.sh (E2E_AGENT_STATE_DIR) the specs take turns using that one.
 */
export function agentStateDir(prefix: string): string {
  const shared = process.env.E2E_AGENT_STATE_DIR;
  if (!shared) return mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(shared, { recursive: true });
  // Playwright also loads every spec once just to list the tests; only empty it when really running.
  if (process.env.TEST_WORKER_INDEX !== undefined) for (const f of readdirSync(shared)) rmSync(path.join(shared, f), { recursive: true, force: true });
  return shared;
}

export async function setTheme(page: Page, theme: "Light" | "Dark") {
  await page.getByRole("button", { name: /^Theme:/ }).click();
  await page.getByRole("menuitemradio", { name: theme }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());
}

/** Fails on serious/critical WCAG 2.1 AA violations. */
export async function expectAccessible(page: Page) {
  // Text is paler while a page fades in, so scan what people read: turn the entrance effects off and
  // let any that already started finish. (Endless ones, such as loading placeholders, never do.)
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Right after a redirect the page is there a moment before its title.
  await page.waitForFunction(() => document.title.trim() !== "");
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().iterations === Infinity));
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}: ${v.nodes.slice(0, 3).map((n) => `${n.html.slice(0, 200)} ${n.any[0]?.message ?? ""}`).join(" | ")} (${v.nodes.length})`)).toEqual([]);
}
