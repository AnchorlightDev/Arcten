import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploymentOrchestrator } from "../../worker/src/deployments.js";
import { appJwt, saveAppConfig, signState, verifyState, verifyWebhookSignature } from "../src/github.js";
import { expand } from "../src/inject.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;
let orgId: string;
let projectId: string;
let nodeId: string;
let serviceId: string;
const WEBHOOK_SECRET = "whsec_test_0123456789abcdef";

const GiB = 1024 ** 3;
const base = () => `/api/v1/organizations/${orgId}`;

async function addNode(name: string, opts: { connected?: boolean; memGiB?: number } = {}) {
  const id = crypto.randomUUID();
  await t.sql`INSERT INTO nodes (id, name, roles, connection_state, facts, last_metrics, public_ip)
              VALUES (${id}, ${name}, ${["web"]}, ${opts.connected === false ? "disconnected" : "connected"},
                      ${t.sql.json({ cpuCores: 4, memoryTotalBytes: (opts.memGiB ?? 8) * GiB, storageQuotaSupported: true, buildxAvailable: true } as never)},
                      ${t.sql.json({ diskFreeBytes: 100 * GiB } as never)}, '203.0.113.7')`;
  return id;
}

const serviceBody = (over: Record<string, unknown> = {}) => ({
  name: "Hello Web",
  kind: "web_application",
  source: { type: "git", repoUrl: "https://example.com/hello.git", branch: "main" },
  port: 3000,
  healthPath: "/healthz",
  cpuMillis: 500,
  memoryBytes: 512 * 1024 * 1024,
  domains: ["hello.example.com"],
  env: [
    { key: "GREETING", value: "G'day", isSecret: false },
    { key: "API_KEY", value: "sk_live_never_in_plaintext", isSecret: true },
  ],
  ...over,
});

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  const s = await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  orgId = s.body.organizationId;
  projectId = (await owner.post(`${base()}/projects`, { name: "Anchorlight Web" })).body.id;
});
afterAll(() => t.close());

describe("placement", () => {
  it("refuses to create a service when no node can host it, and explains why", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("no_nodes");
    expect(r.body.error.message).toMatch(/Add a node before deploying/);
  });

  it("never overcommits a node", async () => {
    nodeId = await addNode("web-01", { memGiB: 2 }); // 1 GiB allocatable after the 1 GiB system reserve
    const big = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ memoryBytes: 2 * GiB }));
    expect(big.status).toBe(409);
    expect(big.body.error.message).toMatch(/Insufficient memory/);
  });

  it("places the service, reserves capacity and queues the first deployment", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody());
    expect(r.status).toBe(201);
    serviceId = r.body.id;
    expect(r.body).toMatchObject({ slug: "hello-web", status: "deploying", node: { name: "web-01" }, domains: ["hello.example.com"] });
    const [res] = await t.sql`SELECT cpu_millis, memory_bytes FROM resource_reservations WHERE owner_id = ${serviceId}`;
    expect(Number(res!.memory_bytes)).toBe(512 * 1024 * 1024);
    const [d] = await t.sql`SELECT status, trigger FROM deployments WHERE service_id = ${serviceId}`;
    expect(d).toMatchObject({ status: "queued", trigger: "manual" });
    // A second service that would exceed the remaining capacity is refused.
    const second = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ name: "Too big", domains: [], memoryBytes: 600 * 1024 * 1024 }));
    expect(second.status).toBe(409);
  });

  it("rejects duplicate domains and slugs", async () => {
    await addNode("web-02");
    const dup = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ name: "Other", domains: ["hello.example.com"] }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("domain_taken");
    const slug = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ domains: [] }));
    expect(slug.body.error.code).toBe("slug_taken");
  });
});

describe("build providers (§10.2)", () => {
  it("creates a Node.js service without a Dockerfile", async () => {
    await addNode("builders", { memGiB: 8 });
    const r = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ name: "Node App", domains: [], builder: "node", startCommand: "node index.js", runtimeVersion: "22" }));
    expect(r.status).toBe(201);
    expect(r.body.source.builder).toBe("node");
    expect(r.body.source.runtimeVersion).toBe("22");
    expect(r.body.kind).toBe("web_application");
  });

  it("creates a static site, typed static_site", async () => {
    const r = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({ name: "Static Site", domains: [], builder: "static", buildCommand: "npm run build", outputDir: "dist" }));
    expect(r.status).toBe(201);
    expect(r.body.source.builder).toBe("static");
    expect(r.body.source.outputDir).toBe("dist");
    expect(r.body.kind).toBe("static_site");
  });
});

describe("environment variables", () => {
  it("are encrypted at rest — the plaintext never appears in the database", async () => {
    const rows = await t.sql`SELECT encode(value_cipher, 'escape') AS c FROM service_env_vars WHERE service_id = ${serviceId}`;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.c).not.toContain("sk_live_never_in_plaintext");
    const ops = await t.sql`SELECT count(*)::int AS n FROM operations WHERE params::text LIKE '%sk_live%'`;
    expect(ops[0]!.n).toBe(0);
  });

  it("never returns secret values in listings", async () => {
    const r = await owner.get(`${base()}/services/${serviceId}/env`);
    const byKey = Object.fromEntries(r.body.items.map((v: { key: string }) => [v.key, v]));
    expect(byKey.GREETING.value).toBe("G'day");
    expect(byKey.API_KEY.value).toBeNull();
  });

  it("lets admins reveal a secret (audited) but not developers", async () => {
    const ok = await owner.post(`${base()}/services/${serviceId}/env/API_KEY/reveal`);
    expect(ok.body.value).toBe("sk_live_never_in_plaintext");

    const inv = await owner.post(`${base()}/invitations`, { email: "dev@anchorlight.dev", role: "developer" });
    const dev = client(t.app);
    await dev.post("/api/v1/invitations/accept", { token: inv.body.inviteUrl.split("/invite/")[1], displayName: "Dev", password: "developer password 1" });
    expect((await dev.post(`${base()}/services/${serviceId}/env/API_KEY/reveal`)).status).toBe(403);
    // Without access to the project, a developer can't change anything in it.
    expect((await dev.put(`${base()}/services/${serviceId}/env`, { set: [{ key: "X", value: "1" }] })).status).toBe(403);
    expect((await dev.post(`${base()}/services/${serviceId}/deployments`, { confirmed: true })).status).toBe(403);
    // With Developer access to the project they can deploy, but still not reveal secrets.
    const members = (await owner.get(`${base()}/members`)).body.members as { email: string; userId: string }[];
    const devId = members.find((m) => m.email === "dev@anchorlight.dev")!.userId;
    await owner.post(`${base()}/access/grants`, { subject: { kind: "user", id: devId }, roleKey: "developer", scopeType: "project", scopeId: projectId });
    expect((await dev.post(`${base()}/services/${serviceId}/deployments`, {})).status).toBe(409); // production needs confirming
    expect((await dev.post(`${base()}/services/${serviceId}/deployments`, { confirmed: true })).status).toBe(202);
    expect((await dev.post(`${base()}/services/${serviceId}/env/API_KEY/reveal`)).status).toBe(403);

    const audit = await t.sql`SELECT outcome FROM audit_events WHERE action = 'secret.reveal' ORDER BY occurred_at`;
    expect(audit.map((a) => a.outcome)).toEqual(["success", "denied", "denied"]);
    const meta = await t.sql`SELECT metadata::text AS m FROM audit_events WHERE action LIKE 'secret.%' OR action LIKE 'service.%'`;
    for (const m of meta) expect(m.m).not.toContain("sk_live");
  });

  it("refuses secret build-time variables and reserved names", async () => {
    const a = await owner.put(`${base()}/services/${serviceId}/env`, { set: [{ key: "NPM_TOKEN", value: "x", isSecret: true, buildTime: true }] });
    expect(a.body.error.code).toBe("secret_build_arg");
    const b = await owner.put(`${base()}/services/${serviceId}/env`, { set: [{ key: "PORT", value: "1", isSecret: false }] });
    expect(b.body.error.code).toBe("reserved_env");
  });

  it("keeps an existing secret when it's saved without a value", async () => {
    await owner.put(`${base()}/services/${serviceId}/env`, { set: [{ key: "API_KEY", isSecret: true }] });
    expect((await owner.post(`${base()}/services/${serviceId}/env/API_KEY/reveal`)).body.value).toBe("sk_live_never_in_plaintext");
  });
});

describe("dispatch-time injection", () => {
  it("freezes the env into a revision on first run, so rollbacks are exact", async () => {
    const revId = crypto.randomUUID();
    await t.sql`INSERT INTO service_revisions (id, service_id, number, image_ref, image_digest, config)
                VALUES (${revId}, ${serviceId}, 1, 'arcten/hello:1', ${"sha256:" + "a".repeat(64)}, '{}')`;
    const first = await expand(t.sql, t.mk, { $inject: { env: { serviceId, revisionId: revId } } });
    expect(first.env).toEqual({ GREETING: "G'day", API_KEY: "sk_live_never_in_plaintext" });
    expect(first.$inject).toBeUndefined();
    await owner.put(`${base()}/services/${serviceId}/env`, { set: [{ key: "GREETING", value: "Changed", isSecret: false }] });
    const again = await expand(t.sql, t.mk, { $inject: { env: { serviceId, revisionId: revId } } });
    expect(again.env).toEqual(first.env); // the revision's own snapshot, not today's values
    const [r] = await t.sql`SELECT encode(env_cipher, 'escape') AS c FROM service_revisions WHERE id = ${revId}`;
    expect(r!.c).not.toContain("sk_live");
  });
});

describe("deployments", () => {
  it("allow only one active deployment per service", async () => {
    const mk = (status: string, n: number) => t.sql`INSERT INTO deployments (id, service_id, number, trigger, status) VALUES (${crypto.randomUUID()}, ${serviceId}, ${n}, 'manual', ${status})`;
    await mk("building", 900);
    await expect(mk("deploying", 901)).rejects.toMatchObject({ code: "23505" });
    await t.sql`DELETE FROM deployments WHERE number IN (900, 901) AND service_id = ${serviceId}`;
  });

  it("orchestrator: build → revision → deploy → live, from recorded agent results", async () => {
    await t.sql`DELETE FROM deployments WHERE service_id = ${serviceId}`;
    await t.sql`DELETE FROM service_revisions WHERE service_id = ${serviceId}`;
    const d = await owner.post(`${base()}/services/${serviceId}/deployments`, { confirmed: true });
    const published: string[] = [];
    const tick = deploymentOrchestrator(t.sql, async (n) => void published.push(n), () => {});
    await tick();
    const [b] = await t.sql`SELECT d.status, o.kind, o.params FROM deployments d JOIN operations o ON o.id = d.build_operation_id WHERE d.id = ${d.body.id}`;
    expect(b).toMatchObject({ status: "building", kind: "image.build" });
    expect(b!.params.$inject.buildArgs).toEqual({ serviceId });
    expect(JSON.stringify(b!.params)).not.toContain("sk_live");
    expect(published).toContain(nodeId);

    // The agent reports a successful build.
    await t.sql`UPDATE operations SET status = 'succeeded', result = ${t.sql.json({ imageRef: "arcten/hello:x", imageDigest: "sha256:" + "b".repeat(64), commitSha: "c".repeat(40), commitMessage: "Initial", commitAuthor: "Ben" } as never)}
                WHERE kind = 'image.build' AND params->>'deploymentId' = ${d.body.id}`;
    await tick();
    const [dep] = await t.sql`SELECT d.status, d.commit_sha, o.kind, o.params FROM deployments d JOIN operations o ON o.id = d.deploy_operation_id WHERE d.id = ${d.body.id}`;
    expect(dep).toMatchObject({ status: "deploying", kind: "service.deploy", commit_sha: "c".repeat(40) });
    expect(dep!.params.image).toBe("arcten/hello:x");
    expect(dep!.params.domains).toMatchObject([{ hostname: "hello.example.com", https: true, redirectTo: null }]);
    expect(dep!.params.env).toBeUndefined(); // placeholder only

    await t.sql`UPDATE operations SET status = 'succeeded', result = '{}' WHERE kind = 'service.deploy' AND params->>'deploymentId' = ${d.body.id}`;
    await tick();
    const svc = await owner.get(`${base()}/services/${serviceId}`);
    expect(svc.body.currentRevision).toMatchObject({ number: 1, commitSha: "c".repeat(40) });
    const list = await owner.get(`${base()}/services/${serviceId}/deployments`);
    expect(list.body.items[0]).toMatchObject({ status: "succeeded", revision: { number: 1 } });
  });

  it("orchestrator: a failed deploy leaves the current revision in place and says so", async () => {
    const before = (await owner.get(`${base()}/services/${serviceId}`)).body.currentRevision.id;
    const d = await owner.post(`${base()}/services/${serviceId}/deployments`, { revisionId: before, confirmed: true });
    expect(d.body.trigger).toBe("redeploy");
    const tick = deploymentOrchestrator(t.sql, async () => {}, () => {});
    await tick();
    const [row] = await t.sql`SELECT deploy_operation_id, revision_id FROM deployments WHERE id = ${d.body.id}`;
    expect(row!.revision_id).not.toBe(before); // redeploy = new revision with today's config
    await t.sql`UPDATE operations SET status = 'failed', error = 'The container crashed during startup', result = '{"previousKept": true}' WHERE id = ${row!.deploy_operation_id}`;
    await tick();
    const after = await owner.get(`${base()}/services/${serviceId}`);
    expect(after.body.currentRevision.id).toBe(before);
    const [f] = (await owner.get(`${base()}/services/${serviceId}/deployments`)).body.items;
    expect(f).toMatchObject({ status: "failed", previousKept: true, error: "The container crashed during startup" });
  });

  it("rollback reuses the old revision exactly (no build)", async () => {
    const revs = (await owner.get(`${base()}/services/${serviceId}/revisions`)).body.items as { id: string; number: number; current: boolean }[];
    const r1 = revs.find((r) => r.number === 1)!;
    const tick = deploymentOrchestrator(t.sql, async () => {}, () => {});
    // Redeploy the live revision successfully, so there's a newer one to roll back from.
    const d = await owner.post(`${base()}/services/${serviceId}/deployments`, { revisionId: r1.id, confirmed: true });
    expect(d.body.trigger).toBe("redeploy");
    await tick();
    await t.sql`UPDATE operations SET status = 'succeeded', result = '{}' WHERE kind = 'service.deploy' AND params->>'deploymentId' = ${d.body.id}`;
    await tick();
    expect((await owner.get(`${base()}/services/${serviceId}`)).body.currentRevision.id).not.toBe(r1.id);

    const rb = await owner.post(`${base()}/services/${serviceId}/deployments`, { revisionId: r1.id, confirmed: true });
    expect(rb.body.trigger).toBe("rollback");
    await tick();
    const [row] = await t.sql`SELECT build_operation_id, revision_id FROM deployments WHERE id = ${rb.body.id}`;
    expect(row!.build_operation_id).toBeNull();
    expect(row!.revision_id).toBe(r1.id);
  });

  it("other tenants can't see or touch the service", async () => {
    const otherOrg = crypto.randomUUID();
    await t.sql`INSERT INTO organizations (id, slug, name) VALUES (${otherOrg}, 'other', 'Other')`;
    expect((await owner.get(`/api/v1/organizations/${otherOrg}/services/${serviceId}`)).status).toBe(404);
    const stranger = client(t.app);
    expect((await stranger.get(`${base()}/services/${serviceId}`)).status).toBe(401);
  });
});

describe("GitHub", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

  it("signs a valid RS256 App JWT", () => {
    const jwt = appJwt({ appId: "12345", privateKeyPem: privateKey }, 1_800_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: "12345" });
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("verifies webhook signatures in constant time", () => {
    const body = '{"zen":"ok"}';
    const sig = "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body, sig)).toBe(true);
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body + " ", sig)).toBe(false);
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body, undefined)).toBe(false);
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body, "sha256=00")).toBe(false);
  });

  it("rejects tampered or expired install state", () => {
    const key = Buffer.alloc(32, 1);
    const st = signState(key, { orgId, userId: "u" });
    expect(verifyState(key, st)).toEqual({ orgId, userId: "u" });
    expect(verifyState(key, st.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).toBeNull();
    expect(verifyState(key, signState(key, { orgId, userId: "u" }, -1))).toBeNull();
  });

  describe("push webhooks", () => {
    let ghService: string;
    const send = (event: string, payload: object, delivery = crypto.randomUUID(), secret = WEBHOOK_SECRET) => {
      const raw = JSON.stringify(payload);
      return t.app.inject({
        method: "POST", url: "/api/v1/github/webhook", payload: raw,
        headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex") },
      });
    };
    const push = (branch: string, sha = "d".repeat(40)) => ({
      ref: `refs/heads/${branch}`, repository: { full_name: "anchorlight/site" }, installation: { id: 777 },
      head_commit: { id: sha, message: "Fix typo\n\nlonger body", author: { name: "Ben", username: "ben" } },
    });

    beforeAll(async () => {
      await saveAppConfig(t.sql, t.mk, { appId: "1", slug: "arcten-test", privateKeyPem: privateKey, webhookSecret: WEBHOOK_SECRET });
      await t.sql`INSERT INTO github_installations (id, organization_id, account_login, account_type) VALUES (777, ${orgId}, 'anchorlight', 'Organization')`;
      await t.sql`INSERT INTO github_installation_orgs (installation_id, organization_id) VALUES (777, ${orgId}) ON CONFLICT DO NOTHING`;
      const r = await owner.post(`${base()}/projects/${projectId}/services`, serviceBody({
        name: "Site", domains: [], env: [], deploy: false, source: { type: "github", installationId: 777, repoFullName: "anchorlight/site", branch: "main" },
      }));
      expect(r.status).toBe(201);
      ghService = r.body.id;
    });

    it("rejects bad signatures without needing the CSRF header", async () => {
      const r = await send("push", push("main"), undefined, "wrong-secret-0000");
      expect(r.statusCode).toBe(401);
    });

    it("queues a deployment for matching services on push, once per delivery", async () => {
      const delivery = crypto.randomUUID();
      const r = await send("push", push("main"), delivery);
      expect(r.json()).toMatchObject({ ok: true, outcome: "deployments_queued" });
      const deps = await t.sql`SELECT trigger, commit_sha, commit_message, status FROM deployments WHERE service_id = ${ghService}`;
      expect(deps).toEqual([{ trigger: "push", commit_sha: "d".repeat(40), commit_message: "Fix typo", status: "queued" }]);
      const replay = await send("push", push("main"), delivery);
      expect(replay.json()).toMatchObject({ duplicate: true });
      expect((await t.sql`SELECT count(*)::int AS n FROM deployments WHERE service_id = ${ghService}`)[0]!.n).toBe(1);
    });

    it("ignores other branches and newer pushes supersede queued ones", async () => {
      await send("push", push("feature/x"));
      expect((await t.sql`SELECT count(*)::int AS n FROM deployments WHERE service_id = ${ghService}`)[0]!.n).toBe(1);
      await send("push", push("main", "e".repeat(40)));
      const rows = await t.sql`SELECT status, commit_sha FROM deployments WHERE service_id = ${ghService} ORDER BY number`;
      expect(rows.map((r) => r.status)).toEqual(["superseded", "queued"]);
    });

    it("injects a GitHub token only at dispatch, never into stored operations", async () => {
      await deploymentOrchestrator(t.sql, async () => {}, () => {})();
      const [op] = await t.sql`SELECT params FROM operations WHERE kind = 'image.build' AND params->>'serviceId' = ${ghService}`;
      expect(op!.params.$inject.gitToken).toEqual({ installationId: 777, repoFullName: "anchorlight/site" });
      expect(op!.params.repoUrl).toBe("https://github.com/anchorlight/site.git");
      expect(op!.params.ref).toBe("e".repeat(40));
      expect(op!.params.gitToken).toBeUndefined();
    });

    it("removes the installation when the App is uninstalled", async () => {
      await send("installation", { action: "deleted", installation: { id: 777 } });
      expect((await t.sql`SELECT count(*)::int AS n FROM github_installations WHERE id = 777`)[0]!.n).toBe(0);
    });
  });
});
