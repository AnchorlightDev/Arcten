/**
 * Event types for SSE / internal pub-sub. The API server emits these and
 * the web frontend uses them to invalidate the right React Query caches.
 */

export const EVENT_TYPES = [
  "deployment.created",
  "deployment.updated",
  "deployment.log",
  "service.updated",
  "service.observed_state",
  "service.metrics",
  "service.console",
  "node.connected",
  "node.disconnected",
  "node.metrics",
  "minecraft.state",
  "minecraft.console",
  "database.updated",
  "database.metrics",
  "backup.created",
  "backup.completed",
  "backup.failed",
  "domain.dns_checked",
  "notification.created",
  "member.updated",
  "provider.connected",
  "provider.disconnected",
  "provider.sync",
  "provider.error",
  "external_server.imported",
  "external_server.updated",
  "external_server.removed",
  "migration.updated",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface PlatformEvent {
  type: EventType;
  organizationId: string;
  resourceId?: string;
  data?: Record<string, unknown>;
}

const EVENT_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

export function isEventType(value: string): value is EventType {
  return EVENT_SET.has(value);
}
