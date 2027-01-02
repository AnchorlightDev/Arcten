/** Alert rules people make themselves, and the kinds of alert they can choose to hear about. Shared by the API, worker and panel. */

export const RULE_CONDITIONS = ["service_down", "service_unhealthy", "node_offline", "cpu_threshold", "memory_threshold", "error_log_rate", "deployment_failed", "database_unhealthy", "minecraft_tps_low"] as const;
export type RuleCondition = (typeof RULE_CONDITIONS)[number];
export const RULE_TARGETS = ["service", "node", "database", "minecraft_server", "all"] as const;
export type RuleTarget = (typeof RULE_TARGETS)[number];

/** What each condition can be about. "all" leaves nodes out, except for a node being offline: they belong to the platform, not to an organisation. */
export const CONDITION_TARGETS: Record<RuleCondition, readonly RuleTarget[]> = {
  service_down: ["all", "service"],
  service_unhealthy: ["all", "service"],
  node_offline: ["all", "node"],
  cpu_threshold: ["all", "service", "minecraft_server", "node"],
  memory_threshold: ["all", "service", "minecraft_server", "node"],
  error_log_rate: ["all", "service"],
  deployment_failed: ["all", "service"],
  database_unhealthy: ["all", "database"],
  minecraft_tps_low: ["all", "minecraft_server"],
};

/** Conditions with a number to compare with, kept as `threshold.value`. */
export const CONDITION_LIMITS: Partial<Record<RuleCondition, { default: number; min: number; max: number }>> = {
  cpu_threshold: { default: 90, min: 1, max: 100 },
  memory_threshold: { default: 90, min: 1, max: 100 },
  error_log_rate: { default: 20, min: 1, max: 100_000 },
  minecraft_tps_low: { default: 18, min: 1, max: 20 },
};

export const ruleNeedsNodes = (condition: RuleCondition, target: RuleTarget) => condition === "node_offline" || target === "node";

/** Kinds of alert someone can turn on or off for themselves. Migration 0130 puts every alert in one of these. */
export const NOTIFICATION_CATEGORIES = [
  "service_down", "service_unhealthy", "deployment_failed", "cpu_threshold", "memory_threshold", "error_log_rate",
  "database_unhealthy", "backup_failed", "minecraft", "uptime_down", "provider", "security_alert", "node_offline", "other",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
