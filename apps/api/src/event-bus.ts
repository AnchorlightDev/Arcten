/**
 * Client-facing event bus. Publishes typed PlatformEvents over Redis pub/sub
 * so every API replica can deliver them to connected SSE clients. Falls back
 * to a process-local EventEmitter when Redis is unavailable.
 */
import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";
import type { PlatformEvent, EventType } from "@arcten/core/events";

export type EventHandler = (event: PlatformEvent) => void;

export interface EventBus {
  emit(event: PlatformEvent): void;
  subscribe(organizationId: string, handler: EventHandler): () => void;
  close(): Promise<void>;
}

const PREFIX = "arcten:events:";
const channel = (orgId: string) => `${PREFIX}${orgId}`;

export function localEventBus(): EventBus {
  const ee = new EventEmitter();
  ee.setMaxListeners(0);
  return {
    emit(event) {
      ee.emit(channel(event.organizationId), event);
    },
    subscribe(orgId, handler) {
      const ch = channel(orgId);
      ee.on(ch, handler);
      return () => { ee.off(ch, handler); };
    },
    async close() {
      ee.removeAllListeners();
    },
  };
}

export function redisEventBus(pub: Redis): EventBus {
  const sub = pub.duplicate({ lazyConnect: false, enableOfflineQueue: true, maxRetriesPerRequest: null });
  sub.on("error", () => {});
  const local = new EventEmitter();
  local.setMaxListeners(0);
  const counts = new Map<string, number>();

  sub.on("message", (ch: string, raw: string) => {
    try {
      local.emit(ch, JSON.parse(raw));
    } catch { /* ignore malformed */ }
  });

  return {
    emit(event) {
      const ch = channel(event.organizationId);
      const payload = JSON.stringify(event);
      pub.publish(ch, payload).catch(() => {
        local.emit(ch, event);
      });
    },
    subscribe(orgId, handler) {
      const ch = channel(orgId);
      local.on(ch, handler);
      const n = (counts.get(ch) ?? 0) + 1;
      counts.set(ch, n);
      if (n === 1) void sub.subscribe(ch).catch(() => {});
      return () => {
        local.off(ch, handler);
        const m = (counts.get(ch) ?? 1) - 1;
        counts.set(ch, m);
        if (m === 0) void sub.unsubscribe(ch).catch(() => {});
      };
    },
    async close() {
      sub.disconnect();
      local.removeAllListeners();
    },
  };
}

export function emitServiceUpdate(bus: EventBus, organizationId: string, serviceId: string, data?: Record<string, unknown>) {
  bus.emit({ type: "service.updated", organizationId, resourceId: serviceId, data });
}

export function emitDeploymentUpdate(bus: EventBus, organizationId: string, deploymentId: string, data?: Record<string, unknown>) {
  bus.emit({ type: "deployment.updated", organizationId, resourceId: deploymentId, data });
}

export function emitNodeEvent(bus: EventBus, organizationId: string, type: "node.connected" | "node.disconnected", nodeId: string) {
  bus.emit({ type, organizationId, resourceId: nodeId });
}

export function emitDatabaseUpdate(bus: EventBus, organizationId: string, databaseId: string, data?: Record<string, unknown>) {
  bus.emit({ type: "database.updated", organizationId, resourceId: databaseId, data });
}

export function emitBackupEvent(bus: EventBus, organizationId: string, type: "backup.created" | "backup.completed" | "backup.failed", resourceId: string, data?: Record<string, unknown>) {
  bus.emit({ type, organizationId, resourceId, data });
}

export function emitNotification(bus: EventBus, organizationId: string, notificationId: string) {
  bus.emit({ type: "notification.created", organizationId, resourceId: notificationId });
}
