import { defineConfig, devices } from "@playwright/test";

/**
 * Runs against a live stack (API + web + Postgres + Redis) on a FRESH database.
 * Start it with `pnpm dev` after `tests/e2e/reset-dev.sh`, or point E2E_BASE_URL elsewhere.
 * The bootstrap token is read from E2E_BOOTSTRAP_TOKEN or the API log (E2E_API_LOG).
 */
export default defineConfig({
  timeout: 60_000,
  testDir: "./specs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // Creates the owner account. Everything else signs in with it, so nothing else runs if this fails.
    { name: "first-run", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, testMatch: /00-first-run\.spec/ },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, dependencies: ["first-run"], testIgnore: /(mobile|00-first-run)\.spec/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, dependencies: ["desktop"], testMatch: /mobile\.spec/ },
  ],
});
