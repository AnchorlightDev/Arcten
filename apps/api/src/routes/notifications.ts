import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { NOTIFICATION_CATEGORIES } from "@arcten/core/alert-rules";
import { audit } from "../audit.js";
import { ApiError, ErrorBody, notFound, orgSubject, requireAuth, demand } from "../http.js";
import { Id } from "../schemas.js";
import { openValue, sealValue } from "../secrets.js";
import { newId } from "../security.js";

function safeWebhookUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.port && u.port !== "443") return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  return true;
}

export const notificationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, mk } = app.deps;
  const admin = (req: Parameters<typeof requireAuth>[0]) => {
    const auth = requireAuth(req);
    if (auth.platformRole === "none") throw new ApiError(403, "forbidden", "Platform administrators only.");
    return auth;
  };
  const requireOrganization = async (id: string | null) => {
    if (id && !(await sql`SELECT 1 FROM organizations WHERE id = ${id}`).length) throw notFound("Organisation");
  };

  app.get("/settings/notifications/push", {
    schema: {
      tags: ["Monitoring"], summary: "Get browser push notification configuration",
      response: { 200: z.object({ available: z.boolean(), publicKey: z.string().nullable(), subscriptions: z.number() }) },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const rows = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM push_subscriptions WHERE user_id = ${auth.userId}`;
    return { available: !!app.deps.config.vapidPublicKey, publicKey: app.deps.config.vapidPublicKey, subscriptions: rows[0]?.count ?? 0 };
  });

  app.post("/settings/notifications/push-subscriptions", {
    schema: {
      tags: ["Monitoring"], summary: "Register this browser for background alert notifications",
      body: z.object({ endpoint: z.string().url().max(2048) }),
      response: { 201: z.object({ id: z.string() }), 400: ErrorBody, 403: ErrorBody, 409: ErrorBody, 503: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    if (!app.deps.config.vapidPublicKey) throw new ApiError(503, "push_unavailable", "Background notifications are not configured on this Arcten installation.");
    if (!safeWebhookUrl(req.body.endpoint)) throw new ApiError(400, "invalid_push_endpoint", "Use the HTTPS endpoint supplied by your browser's push service.");
    const id = newId();
    const endpointHash = createHash("sha256").update(req.body.endpoint).digest();
    const sealed = sealValue(mk, req.body.endpoint, `push-subscription:${id}`);
    const rows = await sql.begin(async (tx) => {
      await tx`SELECT id FROM users WHERE id = ${auth.userId} FOR UPDATE`;
      const existing = await tx`SELECT id FROM push_subscriptions WHERE endpoint_hash = ${endpointHash}`;
      const count = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM push_subscriptions WHERE user_id = ${auth.userId}`;
      if (!existing.length && (count[0]?.count ?? 0) >= 20) throw new ApiError(409, "push_subscription_limit", "This account already has 20 browser subscriptions. Remove an unused browser before adding another.");
      return tx<{ id: string }[]>`
        INSERT INTO push_subscriptions(id, user_id, endpoint_hash, endpoint_cipher, key_version)
        VALUES (${id}, ${auth.userId}, ${endpointHash}, ${sealed.cipher}, ${sealed.version})
        ON CONFLICT (endpoint_hash) DO UPDATE SET id = EXCLUDED.id, user_id = EXCLUDED.user_id,
          endpoint_cipher = EXCLUDED.endpoint_cipher, key_version = EXCLUDED.key_version, updated_at = now()
        RETURNING id`;
    });
    return reply.code(201).send({ id: rows[0]!.id });
  });

  app.delete("/settings/notifications/push-subscriptions", {
    schema: {
      tags: ["Monitoring"], summary: "Remove this browser's background alert subscription",
      body: z.object({ endpoint: z.string().url().max(2048) }),
      response: { 204: z.null(), 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const endpointHash = createHash("sha256").update(req.body.endpoint).digest();
    await sql`DELETE FROM push_subscriptions WHERE user_id = ${auth.userId} AND endpoint_hash = ${endpointHash}`;
    return reply.code(204).send(null);
  });

  app.get("/settings/notifications/webhooks", {
    schema: {
      tags: ["Monitoring"], summary: "List configured alert notification channels",
      response: { 200: z.object({ items: z.array(z.object({ id: z.string(), name: z.string(), channelType: z.enum(["webhook", "discord", "email"]), hostname: z.string(), organizationId: z.string().nullable(), organizationName: z.string().nullable(), enabled: z.boolean(), createdAt: z.string(), failedDeliveries: z.number(), lastDelivery: z.object({ status: z.enum(["pending", "delivered", "failed"]), attempts: z.number(), lastError: z.string().nullable(), deliveredAt: z.string().nullable(), createdAt: z.string() }).nullable() })) }), 403: ErrorBody },
    },
  }, async (req) => {
    admin(req);
    const rows = await sql<{ id: string; name: string; channel_type: "webhook" | "discord" | "email"; url_cipher: Buffer; key_version: number; organization_id: string | null; organization_name: string | null; enabled: boolean; created_at: Date; failed_deliveries: number; delivery_status: "pending" | "delivered" | "failed" | null; attempts: number | null; last_error: string | null; delivered_at: Date | null; delivery_created_at: Date | null }[]>`
      SELECT w.id, w.name, w.channel_type, w.url_cipher, w.key_version, w.organization_id, o.name AS organization_name, w.enabled, w.created_at,
             (SELECT count(*)::int FROM alert_deliveries f WHERE f.webhook_id = w.id AND f.status = 'failed') AS failed_deliveries,
             d.status AS delivery_status, d.attempts, d.last_error, d.delivered_at, d.created_at AS delivery_created_at
      FROM alert_webhooks w LEFT JOIN organizations o ON o.id = w.organization_id LEFT JOIN LATERAL (
        SELECT status, attempts, last_error, delivered_at, created_at FROM alert_deliveries WHERE webhook_id = w.id ORDER BY created_at DESC LIMIT 1
      ) d ON true ORDER BY w.created_at`;
    return { items: rows.map((r) => {
      let hostname: string;
      try {
        const decrypted = openValue(mk, r.url_cipher, r.key_version, `alert-webhook:${r.id}`);
        hostname = r.channel_type === "email" ? decrypted : new URL(decrypted).hostname;
      } catch { hostname = "unknown"; }
      return {
      id: r.id, name: r.name, channelType: r.channel_type, hostname, organizationId: r.organization_id, organizationName: r.organization_name, enabled: r.enabled, createdAt: r.created_at.toISOString(), failedDeliveries: r.failed_deliveries,
      lastDelivery: r.delivery_status ? { status: r.delivery_status, attempts: r.attempts!, lastError: r.last_error, deliveredAt: r.delivered_at?.toISOString() ?? null, createdAt: r.delivery_created_at!.toISOString() } : null,
    }; }) };
  });

  app.post("/settings/notifications/webhooks", {
    schema: {
      tags: ["Monitoring"], summary: "Create an encrypted alert notification channel",
      body: z.object({ name: z.string().trim().min(1).max(80), channelType: z.enum(["webhook", "discord", "email"]).default("webhook"), url: z.string().max(2048),
        /** Only send this organisation's alerts. Without one, every alert is sent, those about nodes included. */
        organizationId: Id.nullable().default(null) }),
      response: { 201: z.object({ id: z.string(), signingSecret: z.string().nullable() }), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = admin(req);
    if (req.body.channelType === "email") {
      if (!z.string().email().safeParse(req.body.url).success) throw new ApiError(400, "invalid_email_address", "Enter a valid notification email address.");
    } else if (!safeWebhookUrl(req.body.url)) throw new ApiError(400, "unsafe_webhook_url", "Use a public HTTPS URL on port 443. Local and private network destinations are not allowed.");
    if (req.body.channelType === "discord") {
      const u = new URL(req.body.url);
      if (!/^(?:discord\.com|discordapp\.com)$/i.test(u.hostname) || !/^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/.test(u.pathname)) throw new ApiError(400, "invalid_discord_webhook", "Use a Discord webhook URL from discord.com or discordapp.com.");
    }
    await requireOrganization(req.body.organizationId);
    const id = newId();
    const sealed = sealValue(mk, req.body.url, `alert-webhook:${id}`);
    const signingSecret = req.body.channelType === "email" ? null : randomBytes(32).toString("base64url");
    const signing = sealValue(mk, signingSecret ?? "email-channel", `alert-webhook-signature:${id}`);
    await sql`INSERT INTO alert_webhooks(id, name, channel_type, url_cipher, signing_cipher, key_version, organization_id) VALUES (${id}, ${req.body.name}, ${req.body.channelType}, ${sealed.cipher}, ${signing.cipher}, ${sealed.version}, ${req.body.organizationId})`;
    await audit(sql, req, { action: "alert.webhook.create", targetType: "alert_webhook", targetId: id, outcome: "success", metadata: { name: req.body.name, channelType: req.body.channelType, organizationId: req.body.organizationId } });
    return reply.code(201).send({ id, signingSecret });
  });

  app.patch("/settings/notifications/webhooks/:webhookId", {
    schema: {
      tags: ["Monitoring"], summary: "Update an alert webhook channel",
      params: z.object({ webhookId: z.string().uuid() }), body: z.object({ name: z.string().trim().min(1).max(80).optional(), url: z.string().min(1).max(2048).optional(), enabled: z.boolean().optional(), organizationId: Id.nullable().optional() }).refine((b) => Object.keys(b).length > 0),
      response: { 204: z.null(), 400: ErrorBody, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    admin(req);
    const rows = await sql<{ url_cipher: Buffer; key_version: number; channel_type: "webhook" | "discord" | "email" }[]>`SELECT url_cipher, key_version, channel_type FROM alert_webhooks WHERE id = ${req.params.webhookId}`;
    const row = rows[0];
    if (!row) throw notFound("Webhook channel");
    if (req.body.url && (row.channel_type === "email" ? !z.string().email().safeParse(req.body.url).success : !safeWebhookUrl(req.body.url))) throw new ApiError(400, "invalid_destination", row.channel_type === "email" ? "Enter a valid email address." : "Use a public HTTPS URL on port 443.");
    if (req.body.url && row.channel_type === "discord") {
      const u = new URL(req.body.url);
      if (!/^(?:discord\.com|discordapp\.com)$/i.test(u.hostname) || !/^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/.test(u.pathname)) throw new ApiError(400, "invalid_discord_webhook", "Use a Discord webhook URL from discord.com or discordapp.com.");
    }
    const sealed = req.body.url ? sealValue(mk, req.body.url, `alert-webhook:${req.params.webhookId}`) : null;
    const { organizationId } = req.body;
    if (organizationId) await requireOrganization(organizationId);
    await sql.begin(async (tx) => {
      await tx`UPDATE alert_webhooks SET name = coalesce(${req.body.name ?? null}, name),
        url_cipher = coalesce(${sealed?.cipher ?? null}, url_cipher), key_version = coalesce(${sealed?.version ?? null}, key_version),
        enabled = coalesce(${req.body.enabled ?? null}, enabled), updated_at = now() WHERE id = ${req.params.webhookId}`;
      if (organizationId === undefined) return;
      // From every alert to one organisation's leaves nothing new to send. Any other change does, and only counts from now.
      await tx`UPDATE alert_webhooks SET organization_id = ${organizationId}, alerts_from = CASE WHEN organization_id IS NULL THEN alerts_from ELSE now() END
        WHERE id = ${req.params.webhookId} AND organization_id IS DISTINCT FROM ${organizationId}::uuid`;
      if (organizationId) await tx`DELETE FROM alert_deliveries d USING alerts a
        WHERE a.id = d.alert_id AND d.webhook_id = ${req.params.webhookId} AND d.status <> 'delivered' AND a.organization_id IS DISTINCT FROM ${organizationId}::uuid`;
    });
    await audit(sql, req, { action: "alert.webhook.update", targetType: "alert_webhook", targetId: req.params.webhookId, outcome: "success", metadata: { name: req.body.name, enabled: req.body.enabled, urlChanged: !!req.body.url, organizationId } });
    return reply.code(204).send(null);
  });

  app.post("/settings/notifications/webhooks/:webhookId/test", {
    schema: {
      tags: ["Monitoring"], summary: "Queue a signed test event for an alert webhook",
      params: z.object({ webhookId: z.string().uuid() }), response: { 202: z.object({ deliveryId: z.string() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = admin(req);
    const [channel] = await sql<{ enabled: boolean }[]>`SELECT enabled FROM alert_webhooks WHERE id = ${req.params.webhookId}`;
    if (!channel) throw notFound("Webhook channel");
    if (!channel.enabled) throw new ApiError(409, "webhook_paused", "Enable this webhook before sending a test event.");
    const deliveryId = newId();
    const eventId = `test:${newId()}`;
    await sql`INSERT INTO alert_deliveries(id, webhook_id, event_id, event, payload)
      VALUES (${deliveryId}, ${req.params.webhookId}, ${eventId}, 'alert.test', ${sql.json({ message: "Arcten webhook test event", sentBy: auth.email } as never)})`;
    await audit(sql, req, { action: "alert.webhook.test", targetType: "alert_webhook", targetId: req.params.webhookId, outcome: "success" });
    return reply.code(202).send({ deliveryId });
  });

  app.post("/settings/notifications/webhooks/:webhookId/retry", {
    schema: {
      tags: ["Monitoring"], summary: "Retry failed deliveries for an alert webhook",
      params: z.object({ webhookId: z.string().uuid() }), response: { 202: z.object({ queued: z.number() }), 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    admin(req);
    const [channel] = await sql<{ id: string }[]>`SELECT id FROM alert_webhooks WHERE id = ${req.params.webhookId}`;
    if (!channel) throw notFound("Webhook channel");
    const result = await sql`UPDATE alert_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
      WHERE webhook_id = ${req.params.webhookId} AND status = 'failed'`;
    await audit(sql, req, { action: "alert.webhook.retry", targetType: "alert_webhook", targetId: req.params.webhookId, outcome: "success", metadata: { queued: result.count } });
    return reply.code(202).send({ queued: result.count });
  });

  app.delete("/settings/notifications/webhooks/:webhookId", {
    schema: { tags: ["Monitoring"], summary: "Delete an alert webhook channel", params: z.object({ webhookId: z.string().uuid() }), response: { 204: z.null(), 403: ErrorBody, 404: ErrorBody } },
  }, async (req, reply) => {
    admin(req);
    const rows = await sql`DELETE FROM alert_webhooks WHERE id = ${req.params.webhookId} RETURNING id`;
    if (!rows.length) throw notFound("Webhook channel");
    await audit(sql, req, { action: "alert.webhook.delete", targetType: "alert_webhook", targetId: req.params.webhookId, outcome: "success" });
    return reply.code(204).send(null);
  });

  const Preference = z.object({
    category: z.enum(NOTIFICATION_CATEGORIES),
    emailEnabled: z.boolean(),
    pushEnabled: z.boolean(),
    inAppEnabled: z.boolean(),
  });

  app.get("/organizations/:orgId/notification-preferences", {
    schema: {
      tags: ["Notifications"], summary: "Get your notification preferences",
      params: z.object({ orgId: Id }),
      response: { 200: z.object({ items: z.array(Preference) }), 403: ErrorBody },
    },
  }, async (req) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    type Row = { category: string; email_enabled: boolean; push_enabled: boolean; in_app_enabled: boolean };
    const rows = await sql<Row[]>`SELECT category, email_enabled, push_enabled, in_app_enabled
      FROM notification_preferences WHERE user_id = ${auth.userId} AND organization_id = ${req.params.orgId}`;
    const saved = new Map(rows.map((r) => [r.category, r]));
    // Until someone chooses, they get browser notifications but no email.
    return {
      items: NOTIFICATION_CATEGORIES.map((cat) => {
        const r = saved.get(cat);
        return { category: cat, emailEnabled: r?.email_enabled ?? false, pushEnabled: r?.push_enabled ?? true, inAppEnabled: r?.in_app_enabled ?? true };
      }),
    };
  });

  app.put("/organizations/:orgId/notification-preferences", {
    schema: {
      tags: ["Notifications"], summary: "Update your notification preferences",
      params: z.object({ orgId: Id }),
      body: z.object({
        preferences: z.array(z.object({
          category: z.enum(NOTIFICATION_CATEGORIES),
          emailEnabled: z.boolean(),
          pushEnabled: z.boolean(),
          inAppEnabled: z.boolean(),
        })),
      }),
      response: { 204: z.null(), 403: ErrorBody },
    },
  }, async (req, reply) => {
    const auth = requireAuth(req);
    const s = await orgSubject(sql, auth, req.params.orgId);
    demand(s, "org.read");
    await sql.begin(async (tx) => {
      for (const p of req.body.preferences) {
        await tx`INSERT INTO notification_preferences (user_id, organization_id, category, email_enabled, push_enabled, in_app_enabled)
          VALUES (${auth.userId}, ${req.params.orgId}, ${p.category}, ${p.emailEnabled}, ${p.pushEnabled}, ${p.inAppEnabled})
          ON CONFLICT (user_id, organization_id, category) DO UPDATE SET
            email_enabled = EXCLUDED.email_enabled, push_enabled = EXCLUDED.push_enabled,
            in_app_enabled = EXCLUDED.in_app_enabled, updated_at = now(),
            email_from = CASE WHEN EXCLUDED.email_enabled AND NOT notification_preferences.email_enabled THEN now() ELSE notification_preferences.email_from END,
            push_from = CASE WHEN EXCLUDED.push_enabled AND NOT notification_preferences.push_enabled THEN now() ELSE notification_preferences.push_from END`;
      }
    });
    return reply.code(204).send(null);
  });
};
