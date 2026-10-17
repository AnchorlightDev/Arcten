import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, noContent, requireAuth } from "../http.js";
import { authorizeUrl, discover, exchangeCode, fetchJwks, getOidcConfig, pkce, saveOidcConfig, verifyIdToken } from "../oidc.js";
import { hashPassword, newId } from "../security.js";
import { entraTenant, sendGraphMail } from "../graph-mail.js";
import { openValue, sealValue } from "../secrets.js";
import { startSession } from "../sessions.js";

const FLOW_COOKIE = "arcten_oidc";
const safeNext = (n: string | undefined) => (n && n.startsWith("/") && !n.startsWith("//") ? n : "/overview");

export const oidcRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk, config } = app.deps;

  // ── Email delivery: SMTP (worker environment) or Microsoft 365 through the Entra SSO app ──
  type EmailSetting = { provider: "smtp" | "microsoft_graph"; sender: string | null };
  const emailSetting = async (): Promise<EmailSetting> => {
    const [row] = await sql<{ value: EmailSetting }[]>`SELECT value FROM platform_settings WHERE key = 'email'`;
    return { provider: row?.value.provider === "microsoft_graph" ? "microsoft_graph" : "smtp", sender: row?.value.sender ?? null };
  };
  const EmailOut = z.object({ provider: z.enum(["smtp", "microsoft_graph"]), sender: z.string().nullable(), entraAvailable: z.boolean(), entraReason: z.string().nullable() });
  async function entraStatus() {
    const cfg = await getOidcConfig(sql, mk);
    if (!cfg) return { cfg: null, tenant: null, reason: "Set up Microsoft Entra single sign-on first." };
    const tenant = entraTenant(cfg.issuer);
    if (!tenant) return { cfg, tenant: null, reason: "The SSO issuer must name your tenant (a tenant ID or domain), not 'common' or 'organizations'." };
    return { cfg, tenant, reason: null };
  }
  app.get("/settings/email", { schema: { tags: ["Settings"], summary: "How Arcten sends email", response: { 200: EmailOut, 403: ErrorBody } } }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    const st = await entraStatus();
    return { ...(await emailSetting()), entraAvailable: !!st.tenant, entraReason: st.reason };
  });
  app.put("/settings/email", {
    schema: { tags: ["Settings"], summary: "Choose SMTP or Microsoft 365 (Graph, via the Entra SSO app) for email",
      body: z.object({ provider: z.enum(["smtp", "microsoft_graph"]), sender: z.string().email().max(254).nullable() }), response: { 200: EmailOut, 400: ErrorBody, 403: ErrorBody } },
  }, async (req) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    const st = await entraStatus();
    if (req.body.provider === "microsoft_graph") {
      if (!st.tenant) throw new ApiError(400, "entra_unavailable", st.reason ?? "Microsoft Entra SSO isn't configured.");
      if (!req.body.sender) throw new ApiError(400, "sender_required", "Enter the mailbox to send from, e.g. noreply@yourdomain.com.");
    }
    const value = { provider: req.body.provider, sender: req.body.sender };
    await sql`INSERT INTO platform_settings (key, value) VALUES ('email', ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await audit(sql, req, { action: "settings.email.update", targetType: "platform", outcome: "success", metadata: value });
    return { ...value, entraAvailable: !!st.tenant, entraReason: st.reason };
  });
  app.post("/settings/email/test", {
    schema: { tags: ["Settings"], summary: "Send a test email through Microsoft 365", body: z.object({ to: z.string().email().max(254) }), response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 502: ErrorBody } },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    const setting = await emailSetting();
    if (setting.provider !== "microsoft_graph" || !setting.sender) throw new ApiError(400, "graph_not_selected", "Save Microsoft 365 as the email method first. SMTP is configured in the worker environment.");
    const st = await entraStatus();
    if (!st.cfg || !st.tenant) throw new ApiError(400, "entra_unavailable", st.reason ?? "Microsoft Entra SSO isn't configured.");
    await sendGraphMail({ tenant: st.tenant, clientId: st.cfg.clientId, clientSecret: st.cfg.clientSecret, sender: setting.sender }, req.body.to,
      "Arcten test email", `This is a test email from Arcten, sent through Microsoft 365 as ${setting.sender}.\n\nIf you received it, email delivery is working.\n`);
    await audit(sql, req, { action: "settings.email.test", targetType: "platform", outcome: "success", metadata: { to: req.body.to } });
    return noContent(reply);
  });
  const redirectUri = `${config.publicUrl}/api/v1/auth/oidc/callback`;

  // Public: does the login page show an SSO button?
  app.get(
    "/auth/oidc",
    { schema: { tags: ["Authentication"], summary: "OIDC availability for the login page", security: [], response: { 200: z.object({ enabled: z.boolean(), label: z.string() }) } } },
    async () => {
      const cfg = await getOidcConfig(sql, mk);
      return { enabled: !!cfg, label: cfg?.label ?? "Single sign-on" };
    },
  );

  // Platform admins: configure the provider.
  app.get(
    "/settings/oidc",
    { schema: { tags: ["Authentication"], summary: "OIDC configuration status", response: { 200: z.object({ configured: z.boolean(), issuer: z.string().nullable(), clientId: z.string().nullable(), label: z.string().nullable(), autoProvision: z.boolean(), redirectUri: z.string() }), 403: ErrorBody } } },
    async (req) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      const cfg = await getOidcConfig(sql, mk);
      return { configured: !!cfg, issuer: cfg?.issuer ?? null, clientId: cfg?.clientId ?? null, label: cfg?.label ?? null, autoProvision: cfg?.autoProvision ?? false, redirectUri };
    },
  );

  app.put(
    "/settings/oidc",
    {
      schema: {
        tags: ["Authentication"], summary: "Save OIDC provider settings (validated against discovery)",
        body: z.object({
          issuer: z.string().url(),
          clientId: z.string().min(1).max(200),
          clientSecret: z.string().min(1).max(400),
          label: z.string().trim().min(1).max(40).default("Single sign-on"),
          autoProvision: z.boolean().default(false),
        }),
        response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
      try {
        await discover(req.body.issuer);
      } catch (err) {
        throw new ApiError(400, "discovery_failed", (err as Error).message);
      }
      await saveOidcConfig(sql, mk, req.body);
      await audit(sql, req, { action: "oidc.configure", targetType: "platform", outcome: "success", metadata: { issuer: req.body.issuer, clientId: req.body.clientId } });
      return noContent(reply);
    },
  );

  // Public: begin the login redirect.
  app.get(
    "/auth/oidc/start",
    { schema: { tags: ["Authentication"], summary: "Redirect to the OIDC provider", security: [], querystring: z.object({ next: z.string().max(512).optional() }) } },
    async (req, reply) => {
      const cfg = await getOidcConfig(sql, mk);
      if (!cfg) throw new ApiError(404, "oidc_disabled", "Single sign-on isn't configured.");
      const d = await discover(cfg.issuer);
      const state = randomBytes(16).toString("base64url");
      const nonce = randomBytes(16).toString("base64url");
      const pk = pkce();
      const sealed = sealValue(mk, JSON.stringify({ state, nonce, verifier: pk.verifier, next: safeNext(req.query.next) }), "oidc-flow");
      reply.setCookie(FLOW_COOKIE, sealed.cipher.toString("base64url"), { path: "/", httpOnly: true, sameSite: "lax", secure: config.cookieSecure, maxAge: 600 });
      return reply.redirect(authorizeUrl(d, cfg, { redirectUri, state, nonce, challenge: pk.challenge }));
    },
  );

  // Public: provider redirects back here.
  app.get(
    "/auth/oidc/callback",
    { schema: { tags: ["Authentication"], summary: "OIDC redirect target", security: [], querystring: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }) } },
    async (req, reply) => {
      const fail = (reason: string) => reply.redirect(`${config.publicUrl}/login?oidc_error=${encodeURIComponent(reason)}`);
      const raw = req.cookies[FLOW_COOKIE];
      reply.clearCookie(FLOW_COOKIE, { path: "/" });
      if (req.query.error) return fail(req.query.error);
      if (!raw || !req.query.code || !req.query.state) return fail("missing_parameters");

      let flow: { state: string; nonce: string; verifier: string; next: string };
      try {
        flow = JSON.parse(openValue(mk, Buffer.from(raw, "base64url"), mk.version, "oidc-flow"));
      } catch {
        return fail("expired");
      }
      if (flow.state !== req.query.state) return fail("state_mismatch");

      const cfg = await getOidcConfig(sql, mk);
      if (!cfg) return fail("oidc_disabled");
      try {
        const d = await discover(cfg.issuer);
        const { id_token } = await exchangeCode(d, cfg, { code: req.query.code, redirectUri, verifier: flow.verifier });
        const jwks = await fetchJwks(d.jwks_uri);
        // Verify against the discovery issuer (Entra's multi-tenant issuer carries a {tenantid} template).
        const claims = verifyIdToken(id_token, { jwks, issuer: d.issuer, clientId: cfg.clientId, nonce: flow.nonce });

        const [existing] = await sql<{ id: string; disabled: boolean }[]>`SELECT id, disabled_at IS NOT NULL AS disabled FROM users WHERE email = ${claims.email}`;
        let userId: string;
        if (existing) {
          if (existing.disabled) return fail("account_disabled");
          userId = existing.id;
        } else if (cfg.autoProvision) {
          userId = newId();
          const pw = await hashPassword(randomBytes(24).toString("base64url")); // unusable; SSO only
          await sql`INSERT INTO users (id, email, display_name, password_hash) VALUES (${userId}, ${claims.email}, ${claims.name ?? claims.email}, ${pw})`;
        } else {
          await audit(sql, req, { action: "auth.login", targetType: "user", outcome: "denied", actorLabel: claims.email, metadata: { via: "oidc", reason: "no_account" } });
          return fail("no_account");
        }
        await startSession(sql, config, req, reply, userId);
        req.auth = { userId, sessionId: "", email: claims.email, displayName: claims.name ?? "", platformRole: "none" };
        await audit(sql, req, { action: "auth.login", targetType: "user", targetId: userId, outcome: "success", metadata: { via: "oidc" } });
        return reply.redirect(`${config.publicUrl}${flow.next}`);
      } catch (err) {
        return fail((err as Error).message.slice(0, 80) || "sign_in_failed");
      }
    },
  );
};
