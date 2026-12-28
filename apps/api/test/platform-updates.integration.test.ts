import { afterAll, beforeAll, expect, it } from "vitest";
import { updaterTokenHash } from "../src/platform-updates.js";
import { setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
const TOKEN = "test-updater-token", COMMIT = "a".repeat(40);
const post = (path: string, payload: object) =>
  t.app.inject({ method: "POST", url: `/api/v1/updater/${path}`, headers: { authorization: `Bearer ${TOKEN}` }, payload });

beforeAll(async () => {
  t = await setupTestApp();
  await t.sql`INSERT INTO platform_settings (key, value) VALUES ('platform_updater', ${t.sql.json({ tokenHash: updaterTokenHash(TOKEN) })})`;
});
afterAll(() => t.close());

// These are the exact shapes deploy/docker/arcten-updater.sh sends: null where a value doesn't apply.
it.each([
  { status: "succeeded", deployedCommit: COMMIT, logTail: "done", error: null },
  { status: "failed", deployedCommit: null, logTail: "oops", error: "Update failed." },
])("records the host updater's report: $status", async (report) => {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO platform_update_runs (id, branch, commit_sha, scheduled_for, roll_out_agents) VALUES (${id}, 'staging', ${COMMIT}, now(), false)`;
  await t.sql`UPDATE platform_update_runs SET status = 'running', started_at = now(), updater_host = 'host' WHERE id = ${id}`;
  const res = await post(`runs/${id}/report`, report);
  expect(res.statusCode, res.body).toBe(200);
  const [run] = await t.sql`SELECT status, error, log_tail FROM platform_update_runs WHERE id = ${id}`;
  expect(run).toMatchObject({ status: report.status, error: report.error, log_tail: report.logTail });
});
