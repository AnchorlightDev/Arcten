/**
 * Service status: the single source of truth for observed states, desired
 * states, and the computed UI-facing status.
 */
import type { DeploymentStatus } from "./deployment.js";

// ── Desired state ──────────────────────────────────────────────────────────

export const DESIRED_STATES = ["running", "stopped"] as const;
export type DesiredState = (typeof DESIRED_STATES)[number];

// ── Observed state (reported by the agent from container inspection) ──────

export const OBSERVED_STATES = [
  "unknown",
  "starting",
  "running",
  "stopping",
  "stopped",
  "unhealthy",
  "failed",
] as const;
export type ObservedState = (typeof OBSERVED_STATES)[number];

export function isObservedState(value: string): value is ObservedState {
  return (OBSERVED_STATES as readonly string[]).includes(value);
}

// ── Computed service status (what the UI shows) ────────────────────────────

export const SERVICE_STATUSES = [
  "deploying",
  "running",
  "stopped",
  "failed",
  "unknown",
  "never_deployed",
  "node_offline",
] as const;
export type ServiceStatus = (typeof SERVICE_STATUSES)[number];

export interface StatusInput {
  observedState: ObservedState;
  lastDeploymentStatus: DeploymentStatus | null;
  hasCurrentRevision: boolean;
  nodeConnected: boolean | null;
}

export function computeServiceStatus(input: StatusInput): ServiceStatus {
  const { observedState, lastDeploymentStatus, hasCurrentRevision, nodeConnected } = input;

  if (lastDeploymentStatus && ["queued", "building", "deploying"].includes(lastDeploymentStatus)) {
    return "deploying";
  }
  if (!hasCurrentRevision) {
    return lastDeploymentStatus === "failed" ? "failed" : "never_deployed";
  }
  if (nodeConnected === false) {
    return "node_offline";
  }
  if (observedState === "running") return "running";
  if (observedState === "stopped") return "stopped";
  if (observedState === "failed" || observedState === "unhealthy") return "failed";
  return "unknown";
}

// ── Status labels for the UI ───────────────────────────────────────────────

export const SERVICE_STATUS_LABELS: Record<ServiceStatus, string> = {
  deploying: "Deploying",
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  unknown: "Unknown",
  never_deployed: "Never deployed",
  node_offline: "Node offline",
};

// ── DNS status ─────────────────────────────────────────────────────────────

export const DNS_STATUSES = ["pending", "verified", "mismatch"] as const;
export type DnsStatus = (typeof DNS_STATUSES)[number];
