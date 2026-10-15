/**
 * Notification bus between API replicas. Carries signals only ("node X has
 * work", "disconnect node X"); the authoritative data is always in PostgreSQL,
 * so a lost message is recovered by the next reconnect or worker sweep.
 */
import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";

export type BusMessage = { type: "dispatch" } | { type: "disconnect"; reason: string; reenroll: boolean };
export type Handler = (msg: BusMessage) => void;

export interface Bus {
  publish(nodeId: string, msg: BusMessage): Promise<void>;
  subscribe(nodeId: string, h: Handler): () => void;
  close(): Promise<void>;
}

const channel = (nodeId: string) => `lodestar:node:${nodeId}`;

export function localBus(): Bus {
  const ee = new EventEmitter();
  ee.setMaxListeners(0);
  return {
    async publish(id, msg) {
      ee.emit(channel(id), msg);
    },
    subscribe(id, h) {
      ee.on(channel(id), h);
      return () => ee.off(channel(id), h);
    },
    async close() {
      ee.removeAllListeners();
    },
  };
}

export function redisBus(pub: Redis): Bus {
  // Subscriber needs its own live connection (duplicate() would inherit lazyConnect/offline-queue settings).
  const sub = pub.duplicate({ lazyConnect: false, enableOfflineQueue: true, maxRetriesPerRequest: null });
  sub.on("error", () => {});
  const local = new EventEmitter();
  local.setMaxListeners(0);
  const counts = new Map<string, number>();
  sub.on("message", (ch: string, raw: string) => {
    try {
      local.emit(ch, JSON.parse(raw));
    } catch {
      /* ignore malformed */
    }
  });
  return {
    async publish(id, msg) {
      try {
        await pub.publish(channel(id), JSON.stringify(msg));
      } catch {
        // Redis down: deliver to this process at least. Other replicas catch up on reconnect/sweep.
        local.emit(channel(id), msg);
      }
    },
    subscribe(id, h) {
      const ch = channel(id);
      local.on(ch, h);
      const n = (counts.get(ch) ?? 0) + 1;
      counts.set(ch, n);
      if (n === 1) void sub.subscribe(ch).catch(() => {});
      return () => {
        local.off(ch, h);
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
