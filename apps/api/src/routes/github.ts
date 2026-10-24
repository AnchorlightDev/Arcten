import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { createHash } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit.js";
import { exchangeManifest, getAppConfig, getInstallation, githubManifest, listInstallationRepos, listRepoBranches, saveAppConfig, signState, verifyState, verifyWebhookSignature } from "../github.js";
import { ApiError, demand, ErrorBody, orgSubject, requireAuth } from "../http.js";
import { Id, isoReq } from "../schemas.js";
import { newId } from "../security.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
  interface FastifyContextConfig {
    csrfExempt?: boolean;
  }
}

export const githubRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk, config } = app.deps;
  const stateKey = () => createHash("sha256").update(Buffer.concat([mk.key, Buffer.from("github-state")])).digest();

  // ── App configuration (platform administrators) ─────────────────────────────

  app.get(
    "/settings/github",
    {
      schema: {
        tags: ["GitHub"], summary: "GitHub App configuration status (secrets are never returned)",
        response: { 200: z.object({ configured: z.boolean(), appId: z.string().nullable(), slug: z.string().nullable(), webhookUrl: z.string(), installUrl: z.string().nullable() }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const cfg = await getAppConfig(sql, mk);
      return {
        configured: !!cfg, appId: cfg?.appId ?? null, slug: cfg?.slug ?? null,
        webhookUrl: `${config.publicUrl}/api/v1/github/webhook`,
        installUrl: cfg ? `https://github.com/apps/${cfg.slug}/installations/new` : null,
      };
    },
  );

  app.put(
    "/settings/github",
    {
      schema: {
        tags: ["GitHub"], summary: "Save GitHub App credentials (encrypted at rest)",
        body: z.object({
          appId: z.string().regex(/^\d+$/),
          slug: z.string().regex(/^[a-z0-9-]+$/),
          privateKeyPem: z.string().includes("PRIVATE KEY").max(10_000),
          webhookSecret: z.string().min(16).max(200),
        }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      try {
        // Proves the key is a usable RSA private key before saving it.
        const { appJwt } = await import("../github.js");
        appJwt(req.body);
      } catch {
        throw new ApiError(400, "bad_private_key", "That private key couldn't be used to sign. Paste the full .pem file GitHub gave you.");
      }
      await saveAppConfig(sql, mk, req.body);
      await audit(sql, req, { action: "github.app.configure", targetType: "platform", outcome: "success", metadata: { appId: req.body.appId, slug: req.body.slug } });
      return reply.code(204).send(null);
    },
  );

  // ── Automatic setup via a GitHub App manifest ───────────────────────────────

  app.post(
    "/settings/github/manifest",
    {
      schema: {
        tags: ["GitHub"],
        summary: "Begin automatic GitHub App setup; returns a manifest to POST to GitHub",
        body: z.object({
          name: z.string().trim().min(1).max(34).optional(),
          organization: z.string().regex(/^[a-zA-Z0-9-]+$/, "A GitHub org login").optional(),
        }),
        response: { 200: z.object({ manifest: z.string(), postUrl: z.string() }), 403: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const state = signState(stateKey(), { orgId: "platform", userId: auth.userId });
      const manifest = JSON.stringify(githubManifest(config.publicUrl, req.body.name ?? "Arcten"));
      const base = req.body.organization ? `https://github.com/organizations/${req.body.organization}/settings/apps/new` : "https://github.com/settings/apps/new";
      return { manifest, postUrl: `${base}?state=${encodeURIComponent(state)}` };
    },
  );

  app.post(
    "/settings/github/manifest/exchange",
    {
      schema: {
        tags: ["GitHub"],
        summary: "Finish automatic setup: exchange GitHub's code for the app credentials and save them",
        body: z.object({ code: z.string().min(1).max(200), state: z.string().min(10).max(2000) }),
        response: { 200: z.object({ appId: z.string(), slug: z.string() }), 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      if (!verifyState(stateKey(), req.body.state)) throw new ApiError(400, "bad_state", "This setup link has expired. Start again from Settings → Integrations.");
      let cfg;
      try {
        cfg = await exchangeManifest(req.body.code);
      } catch (err) {
        throw new ApiError(400, "manifest_failed", (err as Error).message);
      }
      await saveAppConfig(sql, mk, cfg);
      await audit(sql, req, { action: "github.app.configure", targetType: "platform", outcome: "success", metadata: { appId: cfg.appId, slug: cfg.slug, via: "manifest" } });
      return { appId: cfg.appId, slug: cfg.slug };
    },
  );

  // ── Connecting an organisation ──────────────────────────────────────────────

  app.get(
    "/organizations/:orgId/github/install-url",
    {
      schema: {
        tags: ["GitHub"], summary: "URL that installs the GitHub App and links it back to this organisation",
        params: z.object({ orgId: Id }), response: { 200: z.object({ url: z.string() }), 409: ErrorBody },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      const subj = await orgSubject(sql, auth, req.params.orgId);
      demand(subj, "org.members.manage");
      const cfg = await getAppConfig(sql, mk);
      if (!cfg) throw new ApiError(409, "github_not_configured", "A platform administrator needs to add the GitHub App first (Settings → Integrations).");
      const state = signState(stateKey(), { orgId: req.params.orgId, userId: auth.userId });
      return { url: `https://github.com/apps/${cfg.slug}/installations/new?state=${encodeURIComponent(state)}` };
    },
  );

  app.get(
    "/github/callback",
    {
      schema: {
        tags: ["GitHub"], summary: "GitHub redirects here after installation",
        querystring: z.object({ installation_id: z.coerce.number().int().positive(), setup_action: z.string().optional(), state: z.string().min(10).max(2000) }),
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const st = verifyState(stateKey(), req.query.state);
      if (!st || st.userId !== auth.userId) throw new ApiError(400, "bad_state", "This GitHub link expired or wasn't started by you. Start again from Arcten.");
      const subj = await orgSubject(sql, auth, st.orgId);
      demand(subj, "org.members.manage");
      const cfg = await getAppConfig(sql, mk);
      if (!cfg) throw new ApiError(409, "github_not_configured", "GitHub App isn't configured.");
      // Ask GitHub directly: never trust the installation id from the URL alone.
      const inst = await getInstallation(cfg, req.query.installation_id);
      // Linking adds this organisation; organisations already using the installation keep it.
      await sql.begin(async (tx) => {
        await tx`INSERT INTO github_installations (id, organization_id, account_login, account_type, repository_selection, suspended_at)
                  VALUES (${inst.id}, ${st.orgId}, ${inst.account.login}, ${inst.account.type}, ${inst.repository_selection}, ${inst.suspended_at})
                  ON CONFLICT (id) DO UPDATE SET organization_id = coalesce(github_installations.organization_id, EXCLUDED.organization_id), account_login = EXCLUDED.account_login,
                    repository_selection = EXCLUDED.repository_selection, suspended_at = EXCLUDED.suspended_at, updated_at = now()`;
        await tx`INSERT INTO github_installation_orgs (installation_id, organization_id, linked_by) VALUES (${inst.id}, ${st.orgId}, ${auth.userId}) ON CONFLICT DO NOTHING`;
      });
      await audit(sql, req, { organizationId: st.orgId, action: "github.installation.link", targetType: "github_installation", targetId: String(inst.id), outcome: "success", metadata: { account: inst.account.login } });
      return reply.redirect(`${config.publicUrl}/settings/integrations?connected=${encodeURIComponent(inst.account.login)}`);
    },
  );

  app.get(
    "/organizations/:orgId/github/installations",
    {
      schema: {
        tags: ["GitHub"], summary: "GitHub accounts connected to this organisation",
        params: z.object({ orgId: Id }),
        response: { 200: z.object({ items: z.array(z.object({ id: z.number(), account: z.string(), accountType: z.string(), suspended: z.boolean(), createdAt: z.string() })) }) },
      },
    },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.read");
      const rows = await sql<{ id: string; account_login: string; account_type: string; suspended_at: Date | null; created_at: Date }[]>`
        SELECT i.* FROM github_installations i JOIN github_installation_orgs l ON l.installation_id = i.id AND l.organization_id = ${req.params.orgId} ORDER BY i.account_login`;
      return { items: rows.map((r) => ({ id: Number(r.id), account: r.account_login, accountType: r.account_type, suspended: !!r.suspended_at, createdAt: isoReq(r.created_at) })) };
    },
  );

  // GitHub only lets an app be installed once per account, so a second Arcten organisation can't go
  // through the install flow again: it links the existing installation instead. Allowed for platform
  // administrators, or for someone who administers an organisation that already uses it.
  async function linkableInstallations(auth: ReturnType<typeof requireAuth>, orgId: string) {
    return sql<{ id: string; account_login: string; account_type: string; orgs: string[] }[]>`
      SELECT i.id, i.account_login, i.account_type,
        coalesce((SELECT array_agg(o.name ORDER BY o.name) FROM github_installation_orgs l2 JOIN organizations o ON o.id = l2.organization_id WHERE l2.installation_id = i.id), '{}') AS orgs
      FROM github_installations i
      WHERE i.suspended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM github_installation_orgs l WHERE l.installation_id = i.id AND l.organization_id = ${orgId})
        AND (${auth.platformRole !== "none"} OR EXISTS (
          SELECT 1 FROM github_installation_orgs l JOIN organization_memberships m ON m.organization_id = l.organization_id
          WHERE l.installation_id = i.id AND m.user_id = ${auth.userId} AND m.role = 'org_admin'))
      ORDER BY i.account_login`;
  }

  app.get(
    "/organizations/:orgId/github/linkable-installations",
    {
      schema: {
        tags: ["GitHub"], summary: "GitHub accounts already connected to your other organisations that this one can use too",
        params: z.object({ orgId: Id }),
        response: { 200: z.object({ items: z.array(z.object({ id: z.number(), account: z.string(), accountType: z.string(), organizations: z.array(z.string()) })) }) },
      },
    },
    async (req) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "org.members.manage");
      const rows = await linkableInstallations(auth, req.params.orgId);
      return { items: rows.map((r) => ({ id: Number(r.id), account: r.account_login, accountType: r.account_type, organizations: r.orgs })) };
    },
  );

  app.post(
    "/organizations/:orgId/github/installations/:installationId/link",
    {
      schema: {
        tags: ["GitHub"], summary: "Use a GitHub account that's already connected to another of your organisations",
        params: z.object({ orgId: Id, installationId: z.coerce.number().int().positive() }),
        response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "org.members.manage");
      const allowed = (await linkableInstallations(auth, req.params.orgId)).find((i) => Number(i.id) === req.params.installationId);
      if (!allowed) throw new ApiError(404, "not_found", "That GitHub account isn't connected to an organisation you administer.");
      await sql`INSERT INTO github_installation_orgs (installation_id, organization_id, linked_by) VALUES (${req.params.installationId}, ${req.params.orgId}, ${auth.userId}) ON CONFLICT DO NOTHING`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "github.installation.link", targetType: "github_installation", targetId: String(req.params.installationId), outcome: "success", metadata: { account: allowed.account_login, via: "existing" } });
      return reply.code(204).send(null);
    },
  );

  app.delete(
    "/organizations/:orgId/github/installations/:installationId",
    {
      schema: {
        tags: ["GitHub"], summary: "Stop using a GitHub account in this organisation (the installation stays for other organisations)",
        params: z.object({ orgId: Id, installationId: z.coerce.number().int().positive() }),
        response: { 204: z.null(), 403: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      demand(await orgSubject(sql, auth, req.params.orgId), "org.members.manage");
      const [inUse] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM services WHERE organization_id = ${req.params.orgId} AND github_installation_id = ${req.params.installationId} AND deleted_at IS NULL`;
      if (inUse && inUse.n > 0) throw new ApiError(409, "installation_in_use", `${inUse.n} service${inUse.n === 1 ? "" : "s"} in this organisation deploy from this GitHub account. Change or delete them first.`);
      await sql`DELETE FROM github_installation_orgs WHERE installation_id = ${req.params.installationId} AND organization_id = ${req.params.orgId}`;
      await audit(sql, req, { organizationId: req.params.orgId, action: "github.installation.unlink", targetType: "github_installation", targetId: String(req.params.installationId), outcome: "success" });
      return reply.code(204).send(null);
    },
  );

  app.get(
    "/organizations/:orgId/github/installations/:installationId/repositories",
    {
      schema: {
        tags: ["GitHub"], summary: "Repositories this organisation can deploy from",
        params: z.object({ orgId: Id, installationId: z.coerce.number().int().positive() }),
        response: { 200: z.object({ items: z.array(z.object({ fullName: z.string(), private: z.boolean(), defaultBranch: z.string(), updatedAt: z.string() })) }), 404: ErrorBody },
      },
    },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.update");
      const [inst] = await sql`SELECT 1 FROM github_installation_orgs WHERE installation_id = ${req.params.installationId} AND organization_id = ${req.params.orgId}`;
      if (!inst) throw new ApiError(404, "not_found", "Installation not found");
      const cfg = await getAppConfig(sql, mk);
      if (!cfg) throw new ApiError(409, "github_not_configured", "GitHub App isn't configured.");
      const repos = await listInstallationRepos(cfg, req.params.installationId);
      return { items: repos.map(({ cloneUrl: _c, ...r }) => r) };
    },
  );

  app.get(
    "/organizations/:orgId/github/installations/:installationId/branches",
    {
      schema: {
        tags: ["GitHub"], summary: "Branches of a repository in this installation",
        params: z.object({ orgId: Id, installationId: z.coerce.number().int().positive() }),
        querystring: z.object({ repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) }),
        response: { 200: z.object({ items: z.array(z.object({ name: z.string(), isDefault: z.boolean() })) }), 404: ErrorBody },
      },
    },
    async (req) => {
      const subj = await orgSubject(sql, requireAuth(req), req.params.orgId);
      demand(subj, "project.update");
      const [inst] = await sql`SELECT 1 FROM github_installation_orgs WHERE installation_id = ${req.params.installationId} AND organization_id = ${req.params.orgId}`;
      if (!inst) throw new ApiError(404, "not_found", "Installation not found");
      const cfg = await getAppConfig(sql, mk);
      if (!cfg) throw new ApiError(409, "github_not_configured", "GitHub App isn't configured.");
      return { items: await listRepoBranches(cfg, req.params.installationId, req.query.repo) };
    },
  );

  // ── Webhook ─────────────────────────────────────────────────────────────────

  app.post(
    "/github/webhook",
    {
      config: { csrfExempt: true }, // authenticated by HMAC signature instead
      bodyLimit: 5 * 1024 * 1024,
      schema: { tags: ["GitHub"], summary: "GitHub webhook receiver (signature-verified)", security: [], hide: true },
    },
    async (req, reply) => {
      const cfg = await getAppConfig(sql, mk);
      const delivery = String(req.headers["x-github-delivery"] ?? "");
      const event = String(req.headers["x-github-event"] ?? "");
      if (!cfg) return reply.code(503).send({ error: { code: "github_not_configured", message: "GitHub App isn't configured", correlationId: String(req.id) } });
      if (!verifyWebhookSignature(cfg.webhookSecret, req.rawBody ?? "", req.headers["x-hub-signature-256"] as string | undefined)) {
        await audit(sql, req, { action: "github.webhook", targetType: "github", outcome: "denied", actorLabel: "github", metadata: { delivery, event, reason: "bad signature" } });
        return reply.code(401).send({ error: { code: "bad_signature", message: "Invalid signature", correlationId: String(req.id) } });
      }
      if (!/^[0-9a-f-]{10,64}$/i.test(delivery)) return reply.code(400).send({ error: { code: "bad_delivery", message: "Missing delivery id", correlationId: String(req.id) } });
      // Replay protection: each delivery is processed once.
      const fresh = await sql`INSERT INTO github_webhook_deliveries (delivery_id, event, outcome) VALUES (${delivery}, ${event}, 'processing')
                              ON CONFLICT DO NOTHING RETURNING delivery_id`;
      if (!fresh.length) return reply.code(200).send({ ok: true, duplicate: true });

      const body = req.body as Record<string, any>;
      let outcome = "ignored";
      let detail = "";
      if (event === "installation" || event === "installation_repositories") {
        const inst = body.installation;
        if (body.action === "deleted") {
          await sql`DELETE FROM github_installations WHERE id = ${inst.id}`;
          outcome = "installation_removed";
        } else if (body.action === "suspend" || body.action === "unsuspend") {
          await sql`UPDATE github_installations SET suspended_at = ${body.action === "suspend" ? new Date() : null}, updated_at = now() WHERE id = ${inst.id}`;
          outcome = `installation_${body.action}`;
        }
      } else if (event === "push") {
        const ref = String(body.ref ?? "");
        const repo = String(body.repository?.full_name ?? "");
        const head = body.head_commit;
        if (ref.startsWith("refs/heads/") && head && !body.deleted) {
          const branch = ref.slice("refs/heads/".length);
          const services = await sql<{ id: string; organization_id: string; name: string }[]>`
            SELECT s.id, s.organization_id, s.name FROM services s JOIN github_installations i ON i.id = s.github_installation_id
            WHERE s.repo_full_name = ${repo} AND s.branch = ${branch} AND s.auto_deploy AND s.deleted_at IS NULL
              AND i.id = ${body.installation?.id ?? 0} AND i.suspended_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM service_failovers f WHERE f.service_id = s.id AND f.status IN ('queued', 'deploying'))`;
          let queued = 0;
          for (const s of services) {
            const id = newId();
            try {
              await sql`INSERT INTO deployments (id, service_id, number, trigger, commit_sha, commit_message, commit_author, stage)
                        VALUES (${id}, ${s.id}, (SELECT coalesce(max(number), 0) + 1 FROM deployments WHERE service_id = ${s.id}), 'push',
                                ${head.id}, ${String(head.message ?? "").split("\n")[0]!.slice(0, 300)}, ${head.author?.name ?? null}, 'Queued')`;
            } catch (error) {
              if ((error as { code?: string }).code === "23514") continue;
              throw error;
            }
            await sql`UPDATE deployments SET status = 'superseded', finished_at = now(), stage = 'Superseded by a newer push'
                      WHERE service_id = ${s.id} AND status = 'queued' AND id <> ${id}`;
            await audit(sql, req, { organizationId: s.organization_id, action: "deployment.push", targetType: "service", targetId: s.id, outcome: "success", actorLabel: `github:${head.author?.username ?? "push"}`, metadata: { name: s.name, commit: head.id, branch } });
            queued++;
          }
          if (queued) await app.deps.redis?.publish("arcten:deployments", "push").catch(() => {});
          outcome = queued ? "deployments_queued" : services.length ? "failover_in_progress" : "no_matching_services";
          detail = `${repo}@${branch} → ${queued} service(s)`;
        }
      } else if (event === "ping") {
        outcome = "pong";
      }
      await sql`UPDATE github_webhook_deliveries SET outcome = ${outcome}, detail = ${detail} WHERE delivery_id = ${delivery}`;
      return reply.code(200).send({ ok: true, outcome });
    },
  );
};
