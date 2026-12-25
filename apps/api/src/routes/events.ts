import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isEventType, type EventType } from "@arcten/core/events";
import { orgSubject, requireAuth } from "../http.js";
import { Id } from "../schemas.js";

/**
 * Real-time SSE event stream. Clients connect per organization and receive
 * typed PlatformEvents they can use to invalidate caches or update live UI.
 *
 * Usage:
 *   GET /api/v1/organizations/:orgId/events
 *   GET /api/v1/organizations/:orgId/events?types=service.updated,deployment.updated
 *   GET /api/v1/organizations/:orgId/events?resourceId=svc_abc123
 */
export const eventRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql } = app.deps;

  app.get(
    "/organizations/:orgId/events",
    {
      schema: {
        tags: ["Events"],
        summary: "Real-time platform events (text/event-stream)",
        params: z.object({ orgId: Id }),
        querystring: z.object({
          types: z.string().max(500).optional(),
          resourceId: z.string().max(64).optional(),
        }),
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      await orgSubject(sql, auth, req.params.orgId);

      let typeFilter: Set<EventType> | null = null;
      if (req.query.types) {
        const requested = req.query.types.split(",").map((t) => t.trim());
        const valid = requested.filter(isEventType);
        if (valid.length) typeFilter = new Set(valid);
      }
      const resourceFilter = req.query.resourceId ?? null;

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 3000\n\n");

      let closed = false;
      const heartbeat = setInterval(() => {
        if (!closed) res.write(": ping\n\n");
      }, 15_000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      };

      const unsubscribe = app.deps.eventBus.subscribe(req.params.orgId, (event) => {
        if (closed) return;
        if (typeFilter && !typeFilter.has(event.type)) return;
        if (resourceFilter && event.resourceId !== resourceFilter) return;
        const payload = JSON.stringify({ type: event.type, resourceId: event.resourceId, data: event.data });
        res.write(`event: ${event.type}\ndata: ${payload}\n\n`);
      });

      req.raw.on("close", cleanup);
      res.on("close", cleanup);
    },
  );
};
