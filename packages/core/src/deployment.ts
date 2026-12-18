/**
 * Deployment state machine.
 *
 * Defines every valid deployment status and the transitions between them.
 * Both the API server and the agent use these to validate state changes,
 * preventing silent corruption.
 */

// ── Deployment statuses ────────────────────────────────────────────────────

export const DEPLOYMENT_STATUSES = [
  "queued",
  "building",
  "deploying",
  "succeeded",
  "failed",
  "cancelled",
  "superseded",
] as const;

export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export function isDeploymentStatus(value: string): value is DeploymentStatus {
  return (DEPLOYMENT_STATUSES as readonly string[]).includes(value);
}

// ── Deployment pipeline stages ─────────────────────────────────────────────

export const DEPLOYMENT_STAGES = [
  "source",
  "build",
  "scan",
  "push",
  "deploy",
  "health",
  "live",
] as const;

export type DeploymentStage = (typeof DEPLOYMENT_STAGES)[number];

// ── Status transition table ────────────────────────────────────────────────

const VALID_TRANSITIONS: Record<DeploymentStatus, readonly DeploymentStatus[]> = {
  queued: ["building", "cancelled", "superseded", "failed"],
  building: ["deploying", "failed", "cancelled", "superseded"],
  deploying: ["succeeded", "failed", "cancelled", "superseded"],
  succeeded: [],
  failed: [],
  cancelled: [],
  superseded: [],
};

export function canTransition(from: DeploymentStatus, to: DeploymentStatus): boolean {
  return VALID_TRANSITIONS[from].includes(to);
}

export function validTransitionsFrom(status: DeploymentStatus): readonly DeploymentStatus[] {
  return VALID_TRANSITIONS[status];
}

// ── Terminal state detection ───────────────────────────────────────────────

const TERMINAL: ReadonlySet<DeploymentStatus> = new Set(["succeeded", "failed", "cancelled", "superseded"]);
const ACTIVE: ReadonlySet<DeploymentStatus> = new Set(["queued", "building", "deploying"]);

export function isTerminal(status: DeploymentStatus): boolean {
  return TERMINAL.has(status);
}

export function isActive(status: DeploymentStatus): boolean {
  return ACTIVE.has(status);
}

// ── Pipeline progress ──────────────────────────────────────────────────────

export interface PipelineStep {
  stage: DeploymentStage;
  label: string;
}

export const PIPELINE_STEPS: readonly PipelineStep[] = [
  { stage: "source", label: "Fetch source" },
  { stage: "build", label: "Build image" },
  { stage: "scan", label: "Security scan" },
  { stage: "push", label: "Push image" },
  { stage: "deploy", label: "Deploy container" },
  { stage: "health", label: "Health check" },
  { stage: "live", label: "Live" },
];

export type PipelineStepState = "pending" | "running" | "done" | "failed" | "skipped";

export interface PipelineView {
  steps: Array<{ stage: DeploymentStage; label: string; state: PipelineStepState }>;
}

export function pipelineView(
  deploymentStatus: DeploymentStatus,
  currentStage: DeploymentStage | null,
): PipelineView {
  const stageIndex = currentStage ? DEPLOYMENT_STAGES.indexOf(currentStage) : -1;

  return {
    steps: PIPELINE_STEPS.map((step, i) => {
      const stepIndex = DEPLOYMENT_STAGES.indexOf(step.stage);
      let state: PipelineStepState;

      if (deploymentStatus === "failed" && stepIndex === stageIndex) {
        state = "failed";
      } else if (deploymentStatus === "cancelled" || deploymentStatus === "superseded") {
        state = stepIndex <= stageIndex ? "done" : "skipped";
        if (stepIndex === stageIndex && deploymentStatus === "cancelled") state = "skipped";
      } else if (isTerminal(deploymentStatus)) {
        state = "done";
      } else if (stepIndex < stageIndex) {
        state = "done";
      } else if (stepIndex === stageIndex) {
        state = "running";
      } else {
        state = "pending";
      }

      return { ...step, state };
    }),
  };
}

// ── Failure classification ─────────────────────────────────────────────────

export const FAILURE_CODES = [
  "source_unavailable",
  "build_failed",
  "scan_blocked",
  "image_push_failed",
  "container_start_failed",
  "health_check_failed",
  "rollback_failed",
  "deadline_exceeded",
  "cancelled_by_user",
  "superseded_by_deployment",
  "node_offline",
  "unknown",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

export function failureCodeForStage(stage: DeploymentStage): FailureCode {
  const map: Record<DeploymentStage, FailureCode> = {
    source: "source_unavailable",
    build: "build_failed",
    scan: "scan_blocked",
    push: "image_push_failed",
    deploy: "container_start_failed",
    health: "health_check_failed",
    live: "unknown",
  };
  return map[stage];
}

// ── Deploy triggers ────────────────────────────────────────────────────────

export const DEPLOY_TRIGGERS = [
  "manual",
  "auto_deploy",
  "auto_update",
  "api",
  "rollback",
  "redeploy",
  "failover",
] as const;

export type DeployTrigger = (typeof DEPLOY_TRIGGERS)[number];
