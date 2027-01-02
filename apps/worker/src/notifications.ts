import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect as connectTcp, type Socket } from "node:net";
import { request } from "node:https";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { createDecipheriv, createECDH, createHmac, createPrivateKey, sign as signJwt } from "node:crypto";
import type postgres from "postgres";
import { alertEmail, alertUrl, discordBody } from "./alert-message.js";
import { canReadAlert, type AlertReader } from "@arcten/core/access";
import { graphMailer, sendViaGraph } from "./graph-mail.js";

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
    const octets = address.split(".").map(Number);
    const value = octets.reduce((n, octet) => (n * 256 + octet) >>> 0, 0);
    const blocked: readonly [number, number][] = [
      [0x00000000, 8], // this network
      [0x0a000000, 8], // private use
      [0x64400000, 10], // shared address space
      [0x7f000000, 8], // loopback
      [0xa9fe0000, 16], // link local
      [0xac100000, 12], // private use
      [0xc0000000, 24], // IETF protocol assignments
      [0xc0000200, 24], // documentation
      [0xc0586300, 24], // deprecated 6to4 relay anycast
      [0xc0a80000, 16], // private use
      [0xc6120000, 15], // benchmarking
      [0xc6336400, 24], // documentation
      [0xcb007100, 24], // documentation
      [0xe0000000, 4], // multicast
      [0xf0000000, 4], // reserved and limited broadcast
    ];
    return !blocked.some(([network, bits]) => (value >>> (32 - bits)) === (network >>> (32 - bits)));
  }
  if (isIP(address) !== 6) return false;
  let ip = address.toLowerCase();
  const dottedTail = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dottedTail) {
    if (isIP(dottedTail[1]!) !== 4) return false;
    const octets = dottedTail[1]!.split(".").map(Number);
    ip = ip.slice(0, -dottedTail[1]!.length) + `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0]!.split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1]!.split(":").filter(Boolean) : [];
  const fill = 8 - left.length - right.length;
  if (fill < 0 || halves.length === 1 && fill !== 0) return false;
  const words = [...left, ...Array(fill).fill("0"), ...right].map((part) => Number.parseInt(part, 16));
  if (words.length !== 8 || words.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff)) return false;
  const value = words.reduce((n, word) => (n << 16n) | BigInt(word), 0n);
  const inPrefix = (network: bigint, bits: number) => value >> BigInt(128 - bits) === network >> BigInt(128 - bits);
  // Permit only global-unicast space. Exclude special-purpose, transition,
  // benchmarking, and documentation ranges within that allocation as well.
  return inPrefix(0x20000000000000000000000000000000n, 3)
    && !inPrefix(0x20010000000000000000000000000000n, 23) // IETF assignments / Teredo
    && !inPrefix(0x20010200000000000000000000000000n, 48) // benchmarking
    && !inPrefix(0x20011000000000000000000000000000n, 28) // ORCHID
    && !inPrefix(0x20012000000000000000000000000000n, 28) // ORCHIDv2
    && !inPrefix(0x20010db8000000000000000000000000n, 32) // documentation
    && !inPrefix(0x20020000000000000000000000000000n, 16) // 6to4
    && !inPrefix(0x3fff0000000000000000000000000000n, 20); // documentation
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
  const content = { id: eventId, type: event, occurredAt: new Date().toISOString(), data: payload };
  const body = Buffer.from(JSON.stringify(channelType === "discord" ? discordBody(event, payload) : content));
  const signature = createHmac("sha256", signingSecret).update(body).digest("hex");
  await new Promise<void>((resolve, reject) => {
    const address = addresses[0]!;
    const req = request({
      protocol: "https:", hostname: address.address, family: address.family, servername: hostname, port: 443,
      path: `${url.pathname}${url.search}`, method: "POST", timeout: 10_000,
      headers: { host: url.host, "content-type": "application/json", "content-length": body.length, "user-agent": "Arcten-Alerts/1", "x-arcten-event-id": eventId, "x-arcten-signature": `sha256=${signature}` },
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

/** Subject and plain-text body for an email event. */
function composeEmail(eventId: string, event: string, payload: unknown): { subject: string; message: string } {
  if (event.startsWith("alert.")) { const mail = alertEmail(event, payload); return { ...mail, subject: mail.subject.replace(/[\r\n]/g, " ") }; }
  const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : { payload };
  const resetUrl = typeof data.resetUrl === "string" ? data.resetUrl : "";
  const subject = (event === "auth.password_reset" ? "Reset your Arcten password" : event === "auth.invitation" ? `You're invited to ${String(data.organizationName ?? "Arcten")}` : event === "email.test" ? "Arcten test email" : `Arcten: ${event}`).replace(/[\r\n]/g, " ");
  const inviteUrl = typeof data.inviteUrl === "string" ? data.inviteUrl : "";
  const message = event === "auth.password_reset"
    ? `We received a request to reset your Arcten password.\n\nUse this link within one hour:\n${resetUrl}\n\nIf you did not request this, you can ignore this email. Your password will not change.\n`
    : event === "auth.invitation"
      ? `${String(data.inviterName ?? "An organisation administrator").replace(/[\r\n\u0000-\u001f]/g, " ")} invited you to join ${String(data.organizationName ?? "an Arcten organisation").replace(/[\r\n\u0000-\u001f]/g, " ")} as ${String(data.role ?? "a member").replace(/[\r\n\u0000-\u001f]/g, " ")}.\n\nAccept the invitation using this link:\n${inviteUrl}\n\nIf you were not expecting this invitation, you can ignore this email.\n`
      : JSON.stringify({ id: eventId, type: event, occurredAt: new Date().toISOString(), data }, null, 2);
  return { subject, message };
}

/** Deliver through Microsoft Graph when email is set to Microsoft 365, otherwise through SMTP. */
async function sendEmail(sql: Sql, mk: Buffer | null, to: string, eventId: string, event: string, payload: unknown) {
  const graph = await graphMailer(sql, mk);
  if (graph) {
    const { subject, message } = composeEmail(eventId, event, payload);
    return sendViaGraph(graph, to, subject, message);
  }
  return sendSmtpEmail(to, eventId, event, payload);
}

async function sendSmtpEmail(to: string, eventId: string, event: string, payload: unknown) {
  const host = process.env.ARCTEN_SMTP_HOST;
  const user = process.env.ARCTEN_SMTP_USER;
  const password = process.env.ARCTEN_SMTP_PASSWORD;
  const from = process.env.ARCTEN_SMTP_FROM;
  const port = Number(process.env.ARCTEN_SMTP_PORT ?? "465");
  if (!host || !user || !password || !from || !/^[^<>\s@]+@[^<>\s@]+$/.test(from) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Email delivery requires ARCTEN_SMTP_HOST, PORT, USER, PASSWORD, and a valid ARCTEN_SMTP_FROM address on the worker.");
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
    await command("EHLO arcten", [250]);
    if (!isTls) {
      await command("STARTTLS", [220]);
      const secured = connectTls({ socket: socket as Socket, servername: host, timeout: 10_000 });
      socket = secured;
      socket.setEncoding("utf8");
      iterator = socket[Symbol.asyncIterator]();
      await new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
      isTls = true;
      await command("EHLO arcten", [250]);
    }
    await command("AUTH LOGIN", [334]);
    await command(Buffer.from(user).toString("base64"), [334]);
    await command(Buffer.from(password).toString("base64"), [235]);
    await command(`MAIL FROM:<${from}>`, [250]);
    await command(`RCPT TO:<${to}>`, [250, 251]);
    await command("DATA", [354]);
    const { subject, message } = composeEmail(eventId, event, payload);
    const body = message.replace(/^\./gm, "..");
    socket.write(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${eventId.replace(/[^a-zA-Z0-9.-]/g, "-")}@arcten>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.\r\n`);
    const accepted = await response();
    if (!accepted.startsWith("250")) throw new Error(`SMTP message rejected: ${accepted.slice(0, 300)}`);
    await command("QUIT", [221]);
  } finally { clearTimeout(deadline); socket.destroy(); }
}

/** What a lag report or malware check found, to go with its alert. Players and places in a lag report stay in the panel. */
async function alertDetails(tx: postgres.TransactionSql, alertId: string): Promise<Record<string, unknown>> {
  const [a] = await tx<{ kind: string; status: string; target_id: string; organization_id: string; last_seen_at: Date }[]>`
    SELECT kind, status, target_id, organization_id, last_seen_at FROM alerts WHERE id = ${alertId}`;
  if (a?.kind === "server_lag") {
    const [lag] = await tx`
      SELECT kind, worst_ms AS "worstMs", players_online AS online, headline, diagnosis->'detail' AS detail, diagnosis->'causes' AS causes
      FROM external_lag_reports WHERE binding_id = ${a.target_id} AND kind <> 'asked' AND happened_at <= ${a.last_seen_at}
      ORDER BY happened_at DESC LIMIT 1`;
    return lag ? { lag } : {};
  }
  if ((a?.kind !== "plugin_malware" && a?.kind !== "file_malware") || a.status === "resolved") return {};
  // The same files as in evaluateAlerts. A datapack is only in the alert about plugins.
  const from = a.kind === "plugin_malware"
    ? tx`SELECT file_name AS file, scan_result, scan_signs, sha512 FROM external_server_plugins WHERE binding_id = ${a.target_id}`
    : tx`SELECT path AS file, scan_result, scan_signs, sha512 FROM external_server_files f WHERE binding_id = ${a.target_id}
           AND NOT EXISTS (SELECT 1 FROM external_server_plugins p WHERE p.binding_id = f.binding_id AND p.kind = 'datapack' AND p.sha512 = f.sha512 AND right(f.path, length(p.file_name) + 11) = '/datapacks/' || p.file_name)`;
  const found = await tx<{ file: string; result: string; signs: string[] }[]>`
    SELECT file, scan_result AS result, scan_signs AS signs FROM (${from}) x
    WHERE scan_result IN ('malware', 'suspicious') AND NOT EXISTS (SELECT 1 FROM trusted_plugin_files t WHERE t.organization_id = ${a.organization_id} AND t.sha512 = x.sha512)
    ORDER BY scan_result = 'malware' DESC, file`;
  // Worst first.
  return found.length ? { foundCount: found.length, found: found.slice(0, 3) } : {};
}

/**
 * What a person (u) chose for the kind of an alert (a). Alerts about nodes belong to no organisation, so for
 * those the last choice they saved counts, whichever organisation it was in. No row when they never chose.
 */
const preference = (sql: Sql) => sql`
  SELECT email_enabled, email_from, push_enabled, push_from FROM notification_preferences x
  WHERE x.user_id = u.id AND x.category = a.category AND (x.organization_id = a.organization_id OR a.organization_id IS NULL)
  ORDER BY x.updated_at DESC LIMIT 1`;

const smtpReady = () => ["HOST", "USER", "PASSWORD", "FROM"].every((name) => process.env[`ARCTEN_SMTP_${name}`]);

/** Emails alerts to the people who asked for that kind under Account, as far as they may see what they are about. */
export function personalEmailDelivery(sql: Sql, masterKey: Buffer | null, publicUrl = "", send: typeof sendEmail = sendEmail) {
  return async function tick(): Promise<Record<string, number>> {
    // Nothing is queued without email, so that setting it up later doesn't send everything since.
    if (send === sendEmail && !smtpReady() && !(await graphMailer(sql, masterKey))) return { skipped: 1 };
    const found = await sql<{ user_id: string; platform_role: AlertReader["platformRole"]; org_role: AlertReader["orgRole"]; alert_id: string; event: string; organization_id: string | null; target_type: string; target_id: string }[]>`
      SELECT u.id AS user_id, u.platform_role, m.role AS org_role, a.id AS alert_id, e.event, a.organization_id, a.target_type, a.target_id
      FROM alerts a
      CROSS JOIN LATERAL (VALUES (CASE WHEN a.status = 'resolved' THEN 'alert.resolved' ELSE 'alert.firing' END)) e(event)
      JOIN users u ON u.disabled_at IS NULL
      LEFT JOIN organization_memberships m ON m.organization_id = a.organization_id AND m.user_id = u.id
      JOIN LATERAL (${preference(sql)}) p ON p.email_enabled AND a.first_seen_at >= p.email_from
      WHERE a.last_seen_at > now() - interval '1 hour' AND (m.role IS NOT NULL OR u.platform_role <> 'none')
        AND NOT EXISTS (SELECT 1 FROM email_notification_deliveries d WHERE d.user_id = u.id AND d.alert_id = a.id AND d.event = e.event)
        -- That something is over only matters to those who were told of it.
        AND (e.event = 'alert.firing' OR EXISTS (SELECT 1 FROM email_notification_deliveries d WHERE d.user_id = u.id AND d.alert_id = a.id AND d.event = 'alert.firing' AND d.status <> 'skipped'))
      LIMIT 500`;
    for (const f of found) {
      const visible = f.organization_id === null ? f.platform_role !== "none"
        : await canReadAlert(sql, { userId: f.user_id, platformRole: f.platform_role, orgRole: f.org_role }, f.organization_id, f);
      await sql`INSERT INTO email_notification_deliveries (user_id, alert_id, event, status) VALUES (${f.user_id}, ${f.alert_id}, ${f.event}, ${visible ? "pending" : "skipped"}) ON CONFLICT DO NOTHING`;
    }

    const due = await sql.begin(async (tx) => tx<{ user_id: string; alert_id: string; event: string; email: string }[]>`
      WITH claimed AS (
        SELECT d.user_id, d.alert_id, d.event, u.email FROM email_notification_deliveries d JOIN users u ON u.id = d.user_id AND u.disabled_at IS NULL
        WHERE d.status = 'pending' AND d.next_attempt_at <= now()
          -- "It is over" waits for the message that it began.
          AND NOT (d.event = 'alert.resolved' AND EXISTS (SELECT 1 FROM email_notification_deliveries f WHERE f.user_id = d.user_id AND f.alert_id = d.alert_id AND f.event = 'alert.firing' AND f.status = 'pending'))
        ORDER BY d.next_attempt_at, d.created_at FOR UPDATE OF d SKIP LOCKED LIMIT 10
      )
      UPDATE email_notification_deliveries d SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
      FROM claimed c WHERE (d.user_id, d.alert_id, d.event) = (c.user_id, c.alert_id, c.event)
      RETURNING d.user_id, d.alert_id, d.event, c.email`);
    let delivered = 0, retried = 0;
    for (const d of due) {
      const row = sql`user_id = ${d.user_id} AND alert_id = ${d.alert_id} AND event = ${d.event}`;
      try {
        const payload = await sql.begin(async (tx) => {
          const [alert] = await tx`SELECT id AS "alertId", kind, severity, status, target_type AS "targetType", target_id AS "targetId", target_label AS "targetLabel", message,
              first_seen_at AS "firstSeenAt", resolved_at AS "resolvedAt" FROM alerts WHERE id = ${d.alert_id}`;
          return { ...JSON.parse(JSON.stringify(alert)) as Record<string, unknown>, ...await alertDetails(tx, d.alert_id), personal: true };
        });
        await send(sql, masterKey, d.email, `${d.alert_id}:${d.user_id}:${d.event}`, d.event, { ...payload, url: alertUrl(publicUrl, payload) });
        await sql`UPDATE email_notification_deliveries SET status = 'delivered', delivered_at = now(), last_error = NULL WHERE ${row}`;
        delivered++;
      } catch (err) {
        await sql`UPDATE email_notification_deliveries SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END,
          next_attempt_at = now() + least(interval '6 hours', interval '15 seconds' * power(2, least(attempts, 10))), last_error = ${(err as Error).message.slice(0, 500)} WHERE ${row}`;
        retried++;
      }
    }
    return { enqueued: found.length, delivered, retried };
  };
}

export function alertNotificationDelivery(sql: Sql, masterKey: Buffer | null, publicUrl = "") {
  return async function tick(): Promise<Record<string, number>> {
    if (!masterKey) return { skipped: 1, reason: 1 };
    // Create one durable event per alert/channel. Repeated evaluation is safe because
    // event_id is unique per endpoint and lifecycle transition.
    const enqueued = await sql.begin(async (tx) => {
      const added = await tx<{ id: string; alert_id: string; event: string }[]>`
      INSERT INTO alert_deliveries (id, webhook_id, alert_id, event_id, event, payload)
      SELECT gen_random_uuid(), w.id, a.id, a.id::text || ':' || e.event, e.event,
             jsonb_build_object('alertId', a.id, 'kind', a.kind, 'severity', a.severity,
               'status', a.status, 'targetType', a.target_type, 'targetId', a.target_id,
               'targetLabel', a.target_label, 'message', a.message, 'organizationId', a.organization_id,
               'firstSeenAt', a.first_seen_at, 'resolvedAt', a.resolved_at)
      FROM alerts a CROSS JOIN alert_webhooks w
      CROSS JOIN LATERAL (VALUES (CASE WHEN a.status = 'resolved' THEN 'alert.resolved' ELSE 'alert.firing' END)) e(event)
      WHERE w.enabled AND greatest(w.created_at, w.alerts_from) <= a.first_seen_at
        AND (w.organization_id IS NULL OR w.organization_id = a.organization_id)
        AND (a.notify_channels = '{}' OR w.id = ANY(a.notify_channels))
        AND NOT EXISTS (SELECT 1 FROM alert_deliveries d WHERE d.webhook_id = w.id AND d.event_id = a.id::text || ':' || e.event)
      ON CONFLICT (webhook_id, event_id) DO NOTHING RETURNING id, alert_id, event`;
      // Looked up apart, for new events only: in one query this takes seconds, and it runs all the time.
      const details = new Map<string, Record<string, unknown>>();
      for (const d of added) {
        const key = `${d.alert_id}:${d.event}`;
        if (!details.has(key)) details.set(key, await alertDetails(tx, d.alert_id));
        const more = details.get(key)!;
        if (Object.keys(more).length) await tx`UPDATE alert_deliveries SET payload = payload || ${tx.json(more as never)} WHERE id = ${d.id}`;
      }
      return added;
    });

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
    const byChannel = new Map<string, Array<(typeof due)[number]>>();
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
          const data = d.payload && typeof d.payload === "object" ? d.payload as Record<string, unknown> : {};
          const payload = { ...data, url: alertUrl(publicUrl, data) };
          if (d.channel_type === "email") await sendEmail(sql, masterKey, url, d.event_id, d.event, payload);
          else await postWebhook(url, signingSecret, d.event_id, d.event, payload, d.channel_type);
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
    return { enqueued: enqueued.length, delivered, retried };
  };
}

function vapidToken(endpoint: URL, publicKey: Buffer, privateKey: Buffer, subject: string) {
  if (publicKey.length !== 65 || publicKey[0] !== 4 || privateKey.length !== 32) throw new Error("VAPID keys must be a P-256 public key and 32-byte private scalar encoded as base64url.");
  const encode = (value: Buffer) => value.toString("base64url");
  const header = encode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = encode(Buffer.from(JSON.stringify({ aud: endpoint.origin, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: subject })));
  const key = createPrivateKey({ key: {
    kty: "EC", crv: "P-256", d: encode(privateKey), x: encode(publicKey.subarray(1, 33)), y: encode(publicKey.subarray(33, 65)),
  }, format: "jwk" });
  const unsigned = `${header}.${payload}`;
  const signature = signJwt("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return `${unsigned}.${encode(signature)}`;
}

async function sendEmptyPush(raw: string, publicKey: Buffer, privateKey: Buffer, subject: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" || isIP(url.hostname) !== 0) throw new Error("Push endpoint is not an allowed HTTPS hostname.");
  let lookupTimer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    lookup(url.hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => { lookupTimer = setTimeout(() => reject(new Error("Push endpoint DNS lookup timed out.")), 5_000); }),
  ]).finally(() => { if (lookupTimer) clearTimeout(lookupTimer); });
  if (!addresses.length || addresses.some((address) => !publicAddress(address.address))) throw new Error("Push endpoint resolves to a private or reserved address.");
  const authorization = `vapid t=${vapidToken(url, publicKey, privateKey, subject)}, k=${publicKey.toString("base64url")}`;
  await new Promise<void>((resolve, reject) => {
    const address = addresses[0]!;
    const req = request({
      protocol: "https:", hostname: address.address, family: address.family, servername: url.hostname, port: 443,
      path: `${url.pathname}${url.search}`, method: "POST", timeout: 10_000,
      headers: { host: url.host, authorization, ttl: "60", urgency: "normal", "content-length": "0", "user-agent": "Arcten-Push/1" },
    }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Push service returned HTTP ${res.statusCode ?? "unknown"}.`));
    });
    req.on("timeout", () => req.destroy(new Error("Push request timed out.")));
    req.on("error", reject);
    req.end();
  });
}

/** Sends privacy-preserving empty Web Push messages; alert text and customer data stay out of push services. */
export function browserPushDelivery(sql: Sql, masterKey: Buffer | null, publicKeyText: string | undefined, privateKeyText: string | undefined, subject: string | undefined) {
  return async function tick(): Promise<Record<string, number>> {
    if (!masterKey || !publicKeyText || !privateKeyText || !subject) return { skipped: 1 };
    const publicKey = Buffer.from(publicKeyText, "base64url");
    const privateKey = Buffer.from(privateKeyText, "base64url");
    if (publicKey.length !== 65 || publicKey[0] !== 4 || privateKey.length !== 32 || !/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) return { skipped: 1, invalidConfig: 1 };
    try {
      const curve = createECDH("prime256v1");
      curve.setPrivateKey(privateKey);
      if (!curve.getPublicKey().equals(publicKey)) return { skipped: 1, invalidConfig: 1 };
    } catch { return { skipped: 1, invalidConfig: 1 }; }

    const enqueued = await sql`
      INSERT INTO push_notification_deliveries(user_id, alert_id, event)
      SELECT DISTINCT s.user_id, a.id, CASE WHEN a.status = 'resolved' THEN 'alert.resolved' ELSE 'alert.firing' END
      FROM alerts a JOIN push_subscriptions s ON s.created_at <= a.first_seen_at
      JOIN users u ON u.id = s.user_id AND u.disabled_at IS NULL
      LEFT JOIN LATERAL (${preference(sql)}) p ON true
      WHERE (a.organization_id IS NOT NULL AND (a.target_type <> 'node' OR u.platform_role <> 'none') AND EXISTS (
          SELECT 1 FROM organization_memberships m WHERE m.organization_id = a.organization_id AND m.user_id = s.user_id
        ) OR a.organization_id IS NULL AND u.platform_role <> 'none')
        AND coalesce(p.push_enabled AND (p.push_from IS NULL OR a.first_seen_at >= p.push_from), true)
      ON CONFLICT DO NOTHING`;
    const due = await sql.begin(async (tx) => tx<{ user_id: string; alert_id: string; event: string }[]>`
      WITH claimed AS (
        SELECT user_id, alert_id, event FROM push_notification_deliveries
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT 10
      )
      UPDATE push_notification_deliveries d SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
      FROM claimed c WHERE (d.user_id, d.alert_id, d.event) = (c.user_id, c.alert_id, c.event)
      RETURNING d.user_id, d.alert_id, d.event`);
    let delivered = 0;
    let retried = 0;
    for (const item of due) {
      const subscriptions = await sql<{ id: string; endpoint_cipher: Buffer; key_version: number }[]>`
        SELECT id, endpoint_cipher, key_version FROM push_subscriptions WHERE user_id = ${item.user_id}`;
      if (!subscriptions.length) {
        await sql`UPDATE push_notification_deliveries SET status = 'delivered', delivered_at = now() WHERE user_id = ${item.user_id} AND alert_id = ${item.alert_id} AND event = ${item.event}`;
        delivered++;
        continue;
      }
      const outcomes = await Promise.all(subscriptions.map(async (subscription) => {
        try {
          const endpoint = openSecret(masterKey, subscription.endpoint_cipher, subscription.key_version, `push-subscription:${subscription.id}`);
          await sendEmptyPush(endpoint, publicKey, privateKey, subject);
          return { delivered: true, error: null };
        } catch (error) {
          const message = (error as Error).message;
          if (/HTTP (?:404|410)\./.test(message)) await sql`DELETE FROM push_subscriptions WHERE id = ${subscription.id}`;
          return { delivered: false, error: /HTTP (?:404|410)\./.test(message) ? null : message.slice(0, 300) };
        }
      }));
      const successes = outcomes.filter((outcome) => outcome.delivered).length;
      const errors = outcomes.flatMap((outcome) => outcome.error ? [outcome.error] : []);
      if (successes || errors.length === 0) {
        await sql`UPDATE push_notification_deliveries SET status = 'delivered', delivered_at = now(), last_error = NULL WHERE user_id = ${item.user_id} AND alert_id = ${item.alert_id} AND event = ${item.event}`;
        delivered++;
      } else {
        await sql`UPDATE push_notification_deliveries SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END,
          next_attempt_at = now() + least(interval '6 hours', interval '15 seconds' * power(2, least(attempts, 10))),
          last_error = ${errors.join("; ").slice(0, 500)}
          WHERE user_id = ${item.user_id} AND alert_id = ${item.alert_id} AND event = ${item.event}`;
        retried++;
      }
    }
    return { enqueued: enqueued.count, delivered, retried };
  };
}

/** Delivers one-time password-reset links from a durable, encrypted outbox. */
export function passwordResetDelivery(sql: Sql, masterKey: Buffer | null, publicUrl: string) {
  return async function tick(): Promise<Record<string, number>> {
    if (!masterKey) return { skipped: 1, reason: 1 };
    const expired = await sql`UPDATE password_reset_requests SET status = 'expired', token_cipher = NULL
      WHERE status IN ('pending', 'delivered') AND expires_at <= now()`;
    await sql`UPDATE password_reset_requests r SET status = 'cancelled', token_cipher = NULL
      FROM users u WHERE u.id = r.user_id AND r.status = 'pending' AND u.disabled_at IS NOT NULL`;
    const due = await sql.begin(async (tx) => tx<{
      id: string; email: string; token_cipher: Buffer; key_version: number;
    }[]>`
      WITH claimed AS (
        SELECT r.id FROM password_reset_requests r JOIN users u ON u.id = r.user_id
        WHERE r.status = 'pending' AND r.next_attempt_at <= now() AND r.expires_at > now() AND u.disabled_at IS NULL
        ORDER BY r.next_attempt_at, r.created_at FOR UPDATE OF r SKIP LOCKED LIMIT 25
      )
      UPDATE password_reset_requests r SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
      FROM claimed c, users u WHERE r.id = c.id AND u.id = r.user_id
      RETURNING r.id, u.email::text AS email, r.token_cipher, r.key_version`);
    let delivered = 0;
    let retried = 0;
    const base = new URL(publicUrl);
    base.pathname = `${base.pathname.replace(/\/$/, "")}/reset-password`;
    base.search = "";
    base.hash = "";
    for (const request of due) {
      try {
        const token = openSecret(masterKey, request.token_cipher, request.key_version, `password-reset:${request.id}`);
        const url = new URL(base);
        url.searchParams.set("token", token);
        await sendEmail(sql, masterKey, request.email, request.id, "auth.password_reset", { resetUrl: url.toString() });
        await sql`UPDATE password_reset_requests SET status = 'delivered', token_cipher = NULL, delivered_at = now(), last_error = NULL
          WHERE id = ${request.id} AND status = 'pending'`;
        delivered++;
      } catch (err) {
        const message = (err as Error).message.slice(0, 500);
        await sql`UPDATE password_reset_requests SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END,
          token_cipher = CASE WHEN attempts >= 10 THEN NULL ELSE token_cipher END,
          next_attempt_at = now() + least(interval '6 hours', interval '15 seconds' * power(2, least(attempts, 10))),
          last_error = ${message} WHERE id = ${request.id} AND status = 'pending'`;
        retried++;
      }
    }
    return { expired: expired.count, queued: due.length, delivered, retried };
  };
}

/** Delivers one-time organisation invitations from an encrypted, durable outbox. */
export function invitationEmailDelivery(sql: Sql, masterKey: Buffer | null, publicUrl: string) {
  return async function tick(): Promise<Record<string, number>> {
    if (!masterKey) return { skipped: 1, reason: 1 };
    const expired = await sql`UPDATE invitation_email_outbox SET status = 'expired', token_cipher = NULL
      WHERE status = 'pending' AND expires_at <= now()`;
    await sql`UPDATE invitation_email_outbox e SET status = 'cancelled', token_cipher = NULL
      FROM invitations i WHERE i.id = e.invitation_id AND e.status = 'pending'
        AND (i.accepted_at IS NOT NULL OR i.revoked_at IS NOT NULL OR i.expires_at <= now())`;
    const due = await sql.begin(async (tx) => tx<{
      id: string; invitation_id: string; email: string; token_cipher: Buffer; key_version: number;
      organization_name: string; inviter_name: string | null; role: string;
    }[]>`
      WITH claimed AS (
        SELECT e.id, e.invitation_id FROM invitation_email_outbox e
        JOIN invitations i ON i.id = e.invitation_id JOIN organizations o ON o.id = i.organization_id
        WHERE e.status = 'pending' AND e.next_attempt_at <= now() AND e.expires_at > now()
          AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
        ORDER BY e.next_attempt_at, e.created_at FOR UPDATE OF e SKIP LOCKED LIMIT 25
      )
      UPDATE invitation_email_outbox e SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
      FROM claimed c JOIN invitations i ON i.id = c.invitation_id
      JOIN organizations o ON o.id = i.organization_id
      LEFT JOIN users u ON u.id = i.invited_by
      WHERE e.id = c.id
      RETURNING e.id, i.id AS invitation_id, i.email::text AS email, e.token_cipher, e.key_version,
        o.name AS organization_name, u.display_name AS inviter_name, i.role`);
    let delivered = 0;
    let retried = 0;
    const base = new URL(publicUrl);
    base.pathname = `${base.pathname.replace(/\/$/, "")}/invite`;
    base.search = "";
    base.hash = "";
    for (const item of due) {
      try {
        const token = openSecret(masterKey, item.token_cipher, item.key_version, `invitation-email:${item.invitation_id}`);
        const url = new URL(base);
        url.pathname = `${base.pathname}/${encodeURIComponent(token)}`;
        await sendEmail(sql, masterKey, item.email, item.id, "auth.invitation", {
          inviteUrl: url.toString(), organizationName: item.organization_name,
          inviterName: item.inviter_name, role: item.role,
        });
        await sql`UPDATE invitation_email_outbox SET status = 'delivered', token_cipher = NULL, delivered_at = now(), last_error = NULL
          WHERE id = ${item.id} AND status = 'pending'`;
        delivered++;
      } catch (err) {
        const message = (err as Error).message.slice(0, 500);
        await sql`UPDATE invitation_email_outbox SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END,
          token_cipher = CASE WHEN attempts >= 10 THEN NULL ELSE token_cipher END,
          next_attempt_at = now() + least(interval '6 hours', interval '15 seconds' * power(2, least(attempts, 10))),
          last_error = ${message} WHERE id = ${item.id} AND status = 'pending'`;
        retried++;
      }
    }
    return { expired: expired.count, queued: due.length, delivered, retried };
  };
}

export function notificationMasterKey(encoded: string | undefined): Buffer | null {
  if (!encoded) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("ARCTEN_MASTER_KEY must be 32 bytes, base64-encoded.");
  return key;
}
