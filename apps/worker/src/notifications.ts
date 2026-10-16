import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect as connectTcp, type Socket } from "node:net";
import { request } from "node:https";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { createDecipheriv, createHmac } from "node:crypto";
import type postgres from "postgres";

type Sql = postgres.Sql;

function openSecret(mk: Buffer, cipher: Buffer, version: number, aad: string) {
  if (version !== 1) throw new Error(`Webhook uses unsupported master-key version ${version}.`);
  const d = createDecipheriv("aes-256-gcm", mk, cipher.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(cipher.subarray(12, 28));
  return Buffer.concat([d.update(cipher.subarray(28)), d.final()]).toString("utf8");
}

function publicAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    const c = Number(address.split(".")[2]);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && (b === 168 || b === 0 && c === 0 || b === 0 && c === 2 || b === 88 && c === 99) || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113 || a === 100 && b! >= 64 && b! <= 127);
  }
  const ip = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return publicAddress(mapped[1]!);
  return (/^[23]/.test(ip) && !ip.startsWith("2001:db8:") && !ip.startsWith("2001:10:") && !ip.startsWith("2001:20:") );
}

async function postWebhook(raw: string, signingSecret: string, eventId: string, event: string, payload: unknown, channelType: "webhook" | "discord") {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") throw new Error("Webhook destination is not an allowed HTTPS endpoint.");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) throw new Error("Webhook URL must use a public DNS hostname.");
  let lookupTimer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    lookup(hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => { lookupTimer = setTimeout(() => reject(new Error("Webhook DNS lookup timed out.")), 5_000); }),
  ]).finally(() => { if (lookupTimer) clearTimeout(lookupTimer); });
  if (!addresses.length || addresses.some((x) => !publicAddress(x.address))) throw new Error("Webhook hostname resolves to a private or reserved address.");
  const payloadData = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const content = { id: eventId, type: event, occurredAt: new Date().toISOString(), data: payload };
  const discord = {
    content: `**${event}** · ${String(payloadData.message ?? payloadData.targetLabel ?? "Lodestar alert").slice(0, 1500)}`,
    allowed_mentions: { parse: [] },
    embeds: [{
      title: event,
      description: String(payloadData.message ?? "Lodestar alert event").slice(0, 4000),
      color: payloadData.status === "resolved" ? 0x2ecc71 : payloadData.severity === "critical" ? 0xe74c3c : 0xf39c12,
      fields: [
        ...(payloadData.severity ? [{ name: "Severity", value: String(payloadData.severity), inline: true }] : []),
        ...(payloadData.status ? [{ name: "Status", value: String(payloadData.status), inline: true }] : []),
        ...(payloadData.targetLabel ? [{ name: "Target", value: String(payloadData.targetLabel).slice(0, 1000), inline: true }] : []),
      ],
      footer: { text: `Lodestar event ${eventId}` },
      timestamp: new Date().toISOString(),
    }],
  };
  const body = Buffer.from(JSON.stringify(channelType === "discord" ? discord : content));
  const signature = createHmac("sha256", signingSecret).update(body).digest("hex");
  await new Promise<void>((resolve, reject) => {
    const address = addresses[0]!;
    const req = request({
      protocol: "https:", hostname: address.address, family: address.family, servername: hostname, port: 443,
      path: `${url.pathname}${url.search}`, method: "POST", timeout: 10_000,
      headers: { host: url.host, "content-type": "application/json", "content-length": body.length, "user-agent": "Lodestar-Alerts/1", "x-lodestar-event-id": eventId, "x-lodestar-signature": `sha256=${signature}` },
    }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Webhook returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Webhook request timed out.")));
    req.on("error", reject);
    req.end(body);
  });
}

async function sendEmail(to: string, eventId: string, event: string, payload: unknown) {
  const host = process.env.LODESTAR_SMTP_HOST;
  const user = process.env.LODESTAR_SMTP_USER;
  const password = process.env.LODESTAR_SMTP_PASSWORD;
  const from = process.env.LODESTAR_SMTP_FROM;
  const port = Number(process.env.LODESTAR_SMTP_PORT ?? "465");
  if (!host || !user || !password || !from || !/^[^<>\s@]+@[^<>\s@]+$/.test(from) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Email delivery requires LODESTAR_SMTP_HOST, PORT, USER, PASSWORD, and a valid LODESTAR_SMTP_FROM address on the worker.");
  let socket: Socket | TLSSocket = port === 465
    ? connectTls({ host, port, servername: host, timeout: 10_000 })
    : connectTcp({ host, port, timeout: 10_000 });
  let isTls = port === 465;
  const deadline = setTimeout(() => socket.destroy(new Error("SMTP delivery exceeded its 20 second deadline.")), 20_000);
  socket.setEncoding("utf8");
  let iterator = socket[Symbol.asyncIterator]();
  let buffered = "";
  const response = async () => {
    let lines: string[] = [];
    for (;;) {
      while (!buffered.includes("\n")) {
        const next = await iterator.next();
        if (next.done) throw new Error("SMTP server closed the connection.");
        buffered += next.value;
      }
      const i = buffered.indexOf("\n");
      const line = buffered.slice(0, i).replace(/\r$/, "");
      buffered = buffered.slice(i + 1);
      lines.push(line);
      if (/^\d{3} /.test(line)) return lines.join("\n");
      if (!/^\d{3}-/.test(line)) throw new Error(`Unexpected SMTP response: ${line.slice(0, 300)}`);
    }
  };
  const command = async (value: string, codes: number[]) => {
    socket.write(`${value}\r\n`);
    const reply = await response();
    const code = Number(reply.slice(0, 3));
    if (!codes.includes(code)) throw new Error(`SMTP command failed (${code}): ${reply.slice(0, 300)}`);
    return reply;
  };
  try {
    if (isTls) await new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
    else await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const greeting = await response();
    if (!greeting.startsWith("220")) throw new Error(`SMTP greeting failed: ${greeting.slice(0, 300)}`);
    await command("EHLO lodestar", [250]);
    if (!isTls) {
      await command("STARTTLS", [220]);
      const secured = connectTls({ socket: socket as Socket, servername: host, timeout: 10_000 });
      socket = secured;
      socket.setEncoding("utf8");
      iterator = socket[Symbol.asyncIterator]();
      await new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
      isTls = true;
      await command("EHLO lodestar", [250]);
    }
    await command("AUTH LOGIN", [334]);
    await command(Buffer.from(user).toString("base64"), [334]);
    await command(Buffer.from(password).toString("base64"), [235]);
    await command(`MAIL FROM:<${from}>`, [250]);
    await command(`RCPT TO:<${to}>`, [250, 251]);
    await command("DATA", [354]);
    const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : { payload };
    const subject = `Lodestar: ${event}`.replace(/[\r\n]/g, " ");
    const body = JSON.stringify({ id: eventId, type: event, occurredAt: new Date().toISOString(), data }, null, 2)
      .replace(/^\./gm, "..");
    socket.write(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${eventId.replace(/[^a-zA-Z0-9.-]/g, "-")}@lodestar>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.\r\n`);
    const accepted = await response();
    if (!accepted.startsWith("250")) throw new Error(`SMTP message rejected: ${accepted.slice(0, 300)}`);
    await command("QUIT", [221]);
  } finally { clearTimeout(deadline); socket.destroy(); }
}

export function alertNotificationDelivery(sql: Sql, masterKey: Buffer | null) {
  return async function tick(): Promise<Record<string, number>> {
    if (!masterKey) return { skipped: 1, reason: 1 };
    // Create one durable event per alert/channel. Repeated evaluation is safe because
    // event_id is unique per endpoint and lifecycle transition.
    const enqueued = await sql`
      INSERT INTO alert_deliveries (id, webhook_id, alert_id, event_id, event, payload)
      SELECT gen_random_uuid(), w.id, a.id, a.id::text || ':' || e.event, e.event,
             jsonb_build_object('alertId', a.id, 'kind', a.kind, 'severity', a.severity,
               'status', a.status, 'targetType', a.target_type, 'targetId', a.target_id,
               'targetLabel', a.target_label, 'message', a.message, 'organizationId', a.organization_id,
               'firstSeenAt', a.first_seen_at, 'resolvedAt', a.resolved_at)
      FROM alerts a CROSS JOIN alert_webhooks w
      CROSS JOIN LATERAL (VALUES (CASE WHEN a.status = 'resolved' THEN 'alert.resolved' ELSE 'alert.firing' END)) e(event)
      WHERE w.enabled AND w.created_at <= a.first_seen_at
      ON CONFLICT (webhook_id, event_id) DO NOTHING`;

    const due = await sql.begin(async (tx) => tx<{ id: string; webhook_id: string; event_id: string; event: string; payload: unknown; channel_type: "webhook" | "discord" | "email"; url_cipher: Buffer; signing_cipher: Buffer; key_version: number }[]>`
      WITH claimed AS (
        SELECT d.id FROM alert_deliveries d JOIN alert_webhooks w ON w.id = d.webhook_id
        WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND w.enabled
          AND NOT EXISTS (
            SELECT 1 FROM alert_deliveries earlier
            WHERE earlier.webhook_id = d.webhook_id AND earlier.status = 'pending' AND earlier.next_attempt_at <= now()
              AND (earlier.next_attempt_at, earlier.created_at, earlier.id) < (d.next_attempt_at, d.created_at, d.id)
          )
        ORDER BY d.next_attempt_at, d.created_at FOR UPDATE OF d SKIP LOCKED LIMIT 25
      )
      UPDATE alert_deliveries d SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
      FROM claimed c, alert_webhooks w
      WHERE d.id = c.id AND w.id = d.webhook_id
      RETURNING d.id, d.webhook_id, d.event_id, d.event, d.payload, w.channel_type, w.url_cipher, w.signing_cipher, w.key_version
    `);
    let delivered = 0;
    let retried = 0;
    const byChannel = new Map<string, typeof due>();
    for (const delivery of due) {
      const channel = byChannel.get(delivery.webhook_id) ?? [];
      channel.push(delivery);
      byChannel.set(delivery.webhook_id, channel);
    }
    await Promise.all([...byChannel.values()].map(async (channel) => {
      // Keep each destination sequential (Discord rate limits and mail server
      // connection limits), but don't let a slow channel hold every other one.
      for (const d of channel) {
        try {
          const url = openSecret(masterKey, d.url_cipher, d.key_version, `alert-webhook:${d.webhook_id}`);
          const signingSecret = openSecret(masterKey, d.signing_cipher, d.key_version, `alert-webhook-signature:${d.webhook_id}`);
          if (d.channel_type === "email") await sendEmail(url, d.event_id, d.event, d.payload);
          else await postWebhook(url, signingSecret, d.event_id, d.event, d.payload, d.channel_type);
          await sql`UPDATE alert_deliveries SET status = 'delivered', delivered_at = now(), last_error = NULL WHERE id = ${d.id}`;
          delivered++;
        } catch (err) {
          const message = (err as Error).message.slice(0, 500);
          await sql`UPDATE alert_deliveries SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END,
                    next_attempt_at = now() + least(interval '6 hours', interval '15 seconds' * power(2, least(attempts, 10))),
                    last_error = ${message} WHERE id = ${d.id}`;
          retried++;
        }
      }
    }));
    return { enqueued: enqueued.count, delivered, retried };
  };
}

export function notificationMasterKey(encoded: string | undefined): Buffer | null {
  if (!encoded) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("LODESTAR_MASTER_KEY must be 32 bytes, base64-encoded.");
  return key;
}
