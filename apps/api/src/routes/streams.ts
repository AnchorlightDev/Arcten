import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasAccess } from "../access.js";
import { forbidden, notFound, orgSubject, requireAuth, type AuthContext } from "../http.js";
import { Id } from "../schemas.js";
import { newId } from "../security.js";

/**
 * Server-sent event streams. Runtime logs are not stored in the control plane, so the
 * stream polls the node (service.logs operation) every ~2s server-side and forwards only
 * lines newer than the last one sent. Scheduled jobs read operation_logs directly.
 */
export const streamRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  async function requireServiceAccess(auth: AuthContext, orgId: string, serviceId: string, permission: string) {
    const subject = await orgSubject(sql, auth, orgId);
    if ((subject.platformRole !== "none" || subject.orgRole === "org_admin") && (!subject.tokenScopes?.length || subject.tokenScopes.includes(permission))) return;
    if (await hasAccess(sql, { userId: auth.userId, platformRole: auth.platformRole, tokenScopes: auth.tokenScopes, tokenOrganizationId: auth.tokenOrganizationId,
      orgId, target: { type: "service", id: serviceId }, permission })) return;
    throw forbidden(permission);
  }

  app.get(
    "/organizations/:orgId/services/:serviceId/logs/stream",
    { schema: { tags: ["Services"], summary: "Live tail of runtime logs (text/event-stream)", params: z.object({ orgId: Id, serviceId: Id }),
      querystring: z.object({ tail: z.coerce.number().int().min(1).max(2000).default(200), since: z.string().max(64).optional() }) } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const [s] = await sql<{ id: string; kind: string; node_id: string | null; current_revision_id: string | null }[]>`
        SELECT id, kind, node_id, current_revision_id FROM services WHERE id = ${req.params.serviceId} AND organization_id = ${req.params.orgId} AND deleted_at IS NULL`;
      if (!s) throw notFound("Service");
      await requireServiceAccess(auth, req.params.orgId, s.id, "service.logs.view");

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 3000\n\n");
      let closed = false;
      const send = (event: string, data: unknown) => { if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
      const heartbeat = setInterval(() => { if (!closed) res.write(": ping\n\n"); }, 15_000);
      const cleanup = () => { closed = true; clearInterval(heartbeat); };
      req.raw.on("close", cleanup);
      res.on("close", cleanup);
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      let lastAt = req.query.since ?? "";
      let seenAtLast = new Set<string>();
      const forward = (lines: { at: string; stream: string; text: string }[]) => {
        const fresh: typeof lines = [];
        for (const l of lines) {
          if (l.at < lastAt) continue;
          const key = `${l.stream}\u0000${l.text}`;
          if (l.at === lastAt) { if (seenAtLast.has(key)) continue; seenAtLast.add(key); }
          else { lastAt = l.at; seenAtLast = new Set([key]); }
          fresh.push(l);
        }
        if (fresh.length) {
          send("lines", fresh);
          persistLines(s, fresh).catch((err) => req.log.warn({ err }, "failed to persist log lines"));
        }
      };
      const persistLines = async (svc: { id: string; node_id: string | null }, lines: { at: string; stream: string; text: string }[]) => {
        const [orgRow] = await sql<{ organization_id: string }[]>`SELECT organization_id FROM services WHERE id = ${svc.id}`;
        if (!orgRow) return;
        await sql`
          INSERT INTO service_logs (organization_id, service_id, node_id, occurred_at, stream, level, message)
          SELECT ${orgRow.organization_id}, ${svc.id}, ${svc.node_id},
            l.at::timestamptz, l.stream,
            CASE WHEN l.stream = 'stderr' THEN 'error' ELSE 'info' END,
            left(l.text, 4000)
          FROM unnest(${lines.map((l) => l.at)}::text[], ${lines.map((l) => l.stream)}::text[], ${lines.map((l) => l.text)}::text[])
            AS l(at, stream, text)`;
      };

      let tail = req.query.tail;
      let failures = 0;
      try {
        while (!closed) {
          try {
            if (s.kind === "scheduled_job") {
              const rows = await sql<{ at: Date; stream: string; text: string }[]>`
                SELECT l.at, l.stream, left(l.line, 1500) AS text FROM service_schedule_runs r JOIN operation_logs l ON l.operation_id = r.operation_id
                WHERE r.service_id = ${s.id} ORDER BY l.at DESC, l.seq DESC LIMIT ${tail}`;
              forward(rows.reverse().map((r) => ({ at: r.at.toISOString(), stream: r.stream, text: r.text })));
            } else {
              const [n] = await sql<{ connected: boolean }[]>`SELECT (connection_state = 'connected') AS connected FROM nodes WHERE id = ${s.node_id}`;
              if (!s.node_id || !s.current_revision_id) { send("status", { state: "not_deployed", message: "This service hasn't been deployed." }); await sleep(10_000); continue; }
              if (!n?.connected) { send("status", { state: "node_offline", message: "The node is offline; waiting for it to reconnect." }); await sleep(5_000); continue; }
              const opId = newId();
              await sql`INSERT INTO operations (id, node_id, kind, params, requested_by, deadline_at)
                        VALUES (${opId}, ${s.node_id}, 'service.logs', ${sql.json({ serviceId: s.id, tail } as never)}, ${auth.userId}, now() + interval '30 seconds')`;
              await app.agent.bus.publish(s.node_id, { type: "dispatch" });
              let done = false;
              for (let i = 0; i < 50 && !closed; i++) {
                const [o] = await sql<{ status: string; result: { lines?: { at: string; stream: string; text: string }[] } | null; error: string | null }[]>`
                  SELECT status, result, error FROM operations WHERE id = ${opId}`;
                if (o?.status === "succeeded") { forward(o.result?.lines ?? []); done = true; break; }
                if (o?.status === "failed") { send("status", { state: "error", message: o.error ?? "Couldn't read logs" }); done = true; break; }
                await sleep(200);
              }
              if (!done && !closed) send("status", { state: "timeout", message: "The node didn't return logs in time; retrying." });
            }
            send("status", { state: "live" });
            failures = 0;
            tail = 200; // later polls only need enough overlap to bridge the 2s gap
          } catch (err) {
            failures++;
            req.log.warn({ err }, "log stream poll failed");
            send("status", { state: "error", message: "Temporary error reading logs; retrying." });
          }
          await sleep(Math.min(2000 * (1 + failures), 15_000));
        }
      } finally {
        cleanup();
        if (!res.writableEnded) res.end();
      }
    },
  );
};
