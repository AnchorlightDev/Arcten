import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deploymentOrchestrator } from "../../worker/src/deployments.js";
import { envRedeployer } from "../../worker/src/env-redeploy.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let base: string;
let serviceId: string;
let projectId: string;
let revisionId: string;
const COMMIT = "c".repeat(40);

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  base = `/api/v1/organizations/${s.body.organizationId}`;
  projectId = (await owner.post(`${base}/projects`, { name: "Web" })).body.id;
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
    VALUES (${crypto.randomUUID()}, 'n1', ${["web"]}, 'connected', ${t.sql.json({ cpuCores: 4, memoryTotalBytes: 8 * 1024 ** 3, storageQuotaSupported: true, buildxAvailable: true } as never)},
            ${t.sql.json({ diskFreeBytes: 100 * 1024 ** 3 } as never)}, '203.0.113.7')`;
  const r = await owner.post(`${base}/projects/${projectId}/services`, {
    name: "Hello", source: { type: "git", repoUrl: "https://example.com/hello.git", branch: "main" }, port: 3000,
    healthPath: "/", cpuMillis: 500, memoryBytes: 512 * 1024 * 1024, env: [{ key: "GREETING", value: "hi", isSecret: false }],
  });
  serviceId = r.body.id;
});
afterAll(() => t.close());

beforeEach(async () => {
  await t.sql`UPDATE projects SET environment = 'staging' WHERE id = ${projectId}`;
  await t.sql`DELETE FROM deployments WHERE service_id = ${serviceId}`;
  await t.sql`UPDATE services SET current_revision_id = NULL, env_redeploy = NULL, env_changed_at = NULL, desired_state = 'running' WHERE id = ${serviceId}`;
  await t.sql`DELETE FROM service_revisions WHERE service_id = ${serviceId}`;
  await t.sql`DELETE FROM service_env_vars WHERE service_id = ${serviceId} AND key <> 'GREETING'`;
  await t.sql`UPDATE service_env_vars SET updated_at = now() - interval '1 hour', build_time = false WHERE service_id = ${serviceId}`;
  await put({ set: [{ key: "GREETING", value: "hi", isSecret: false }] });
  revisionId = await goLive();
});

/** Make a revision live, as a finished deployment does. */
async function goLive() {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO service_revisions (id, service_id, number, image_ref, image_digest, commit_sha, config)
    VALUES (${id}, ${serviceId}, (SELECT coalesce(max(number), 0) + 1 FROM service_revisions WHERE service_id = ${serviceId}), 'x', ${"sha256:" + "a".repeat(64)}, ${COMMIT}, '{}')`;
  await t.sql`UPDATE services SET current_revision_id = ${id} WHERE id = ${serviceId}`;
  return id;
}
const put = (body: object) => owner.put(`${base}/services/${serviceId}/env`, body);
const deployments = () => t.sql`SELECT trigger, status, from_revision_id, commit_sha, requested_by FROM deployments WHERE service_id = ${serviceId} ORDER BY number`;
const pending = async () => (await owner.get(`${base}/services/${serviceId}`)).body.envPendingRedeploy;

describe("environment changes redeploy a running service", () => {
  it("queues one redeploy of the live revision, however many saves there were", async () => {
    const r = await put({ set: [{ key: "GREETING", value: "hello", isSecret: false }] });
    expect(r.body.redeploying).toBe(true);
    await put({ set: [{ key: "EXTRA", value: "1" }] });
    expect(await pending()).toBe(true);
    await envRedeployer(t.sql);
    await envRedeployer(t.sql);
    const rows = await deployments();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "redeploy", status: "queued", from_revision_id: revisionId, commit_sha: null });
    expect(rows[0]!.requested_by).toBeTruthy();
  });

  it("deploys the same image with the new values", async () => {
    await put({ set: [{ key: "ADDED", value: "1", isSecret: false }] });
    await envRedeployer(t.sql);
    const tick = deploymentOrchestrator(t.sql, async () => {}, () => {});
    await tick();
    const [d] = await t.sql`SELECT d.status, d.error, o.kind, o.params FROM deployments d LEFT JOIN operations o ON o.id = d.deploy_operation_id WHERE d.service_id = ${serviceId}`;
    expect(d).toMatchObject({ status: "deploying", kind: "service.deploy" });
    expect(d!.params.image).toBe("x"); // the live revision's image
    const [r] = await t.sql`SELECT config FROM service_revisions WHERE id <> ${revisionId} AND service_id = ${serviceId}`;
    expect(r!.config.envKeys).toEqual(["ADDED", "GREETING"]);
    await t.sql`UPDATE operations SET status = 'succeeded', result = '{}' WHERE id = (SELECT deploy_operation_id FROM deployments WHERE service_id = ${serviceId})`;
    await tick();
    expect(await pending()).toBe(false);
  });

  it("applies removals too, and ignores a save that changes nothing", async () => {
    expect((await put({ set: [{ key: "GREETING", value: "hi", isSecret: false }], remove: ["NOT_THERE"] })).body.redeploying).toBe(false);
    expect(await pending()).toBe(false);
    expect((await put({ set: [{ key: "GREETING", isSecret: true }] })).body.redeploying).toBe(false);
    expect((await put({ set: [{ key: "GREETING", value: "hi", isSecret: true }] })).body.redeploying).toBe(false);
    expect(await pending()).toBe(false);
    expect((await put({ set: [{ key: "BRAND_NEW" }] })).status).toBe(400);
    expect((await put({ remove: ["GREETING"] })).body.redeploying).toBe(true);
    expect(await pending()).toBe(true);
    await put({ set: [{ key: "GREETING", value: "hi", isSecret: false }] });
  });

  it("waits for a deployment in progress, then starts from the revision it left live", async () => {
    await t.sql`INSERT INTO deployments (id, service_id, number, trigger, status) VALUES (${crypto.randomUUID()}, ${serviceId}, 1, 'push', 'deploying')`;
    const newer = await goLive();
    await put({ set: [{ key: "GREETING", value: "later", isSecret: false }] });
    await envRedeployer(t.sql);
    expect(await deployments()).toHaveLength(1);
    await t.sql`UPDATE deployments SET status = 'succeeded' WHERE service_id = ${serviceId}`;
    await envRedeployer(t.sql);
    expect((await deployments())[1]).toMatchObject({ trigger: "redeploy", from_revision_id: newer });
  });

  it("doesn't redeploy again when another deployment already applied the change", async () => {
    await put({ set: [{ key: "GREETING", value: "again", isSecret: false }] });
    await goLive();
    expect(await envRedeployer(t.sql)).toMatchObject({ queued: 0, cleared: 1 });
    expect(await pending()).toBe(false);
  });

  it("rebuilds the running commit for build-time variables", async () => {
    await put({ set: [{ key: "BASE_IMAGE", value: "node", isSecret: false, buildTime: true }] });
    await put({ set: [{ key: "GREETING", value: "runtime too", isSecret: false }] });
    await envRedeployer(t.sql);
    expect((await deployments())[0]).toMatchObject({ trigger: "config", from_revision_id: null, commit_sha: COMMIT });
  });

  it("leaves a stopped service stopped, and applies the change once it's started", async () => {
    await t.sql`UPDATE services SET desired_state = 'stopped' WHERE id = ${serviceId}`;
    await put({ set: [{ key: "GREETING", value: "quiet", isSecret: false }] });
    await envRedeployer(t.sql);
    expect(await deployments()).toHaveLength(0);
    await t.sql`UPDATE services SET desired_state = 'running' WHERE id = ${serviceId}`;
    await envRedeployer(t.sql);
    expect(await deployments()).toHaveLength(1);
  });

  it("needs confirmation in production, and can be turned off per request", async () => {
    await t.sql`UPDATE projects SET environment = 'production' WHERE id = ${projectId}`;
    expect((await put({ set: [{ key: "GREETING", value: "p1", isSecret: false }] })).body.redeploying).toBe(false);
    expect((await put({ set: [{ key: "GREETING", value: "p2", isSecret: false }], redeploy: false, confirmed: true })).body.redeploying).toBe(false);
    await envRedeployer(t.sql);
    expect(await deployments()).toHaveLength(0);
    expect(await pending()).toBe(true);
    expect((await put({ set: [{ key: "GREETING", value: "p3", isSecret: false }], confirmed: true })).body.redeploying).toBe(true);
  });
});
