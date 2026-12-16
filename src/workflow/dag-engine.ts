/**
 * workflow/dag-engine.ts
 *
 * Pure DAG progression evaluator.
 * Determines which steps are ready to execute, handles safe non-eval condition
 * matching, detects Saga failure compensations, and computes final run status.
 */

import type {
  StepExecutionState,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepDef,
} from "../schemas/workflow.schema.js";

/**
 * Safe expression evaluator (NO eval / new Function).
 * Supports simple equality checks like:
 *   "steps.build.status == 'completed'"
 *   "trigger.env == 'production'"
 */
export function evaluateStepCondition(
  condition: string | undefined,
  run: WorkflowRun
): boolean {
  if (!condition || condition.trim().length === 0) return true;

  const match = condition
    .trim()
    .match(/^([a-zA-Z0-9_.]+)\s*(==|!=)\s*['"]?([^'"]+)['"]?$/);
  if (!match) {
    return false;
  }

  const [, pathExpr, op, expected] = match;
  if (!pathExpr || !op || expected === undefined) return false;

  const parts = pathExpr.split(".");
  let actual: unknown = undefined;

  if (parts[0] === "steps" && parts.length >= 3) {
    const step = run.steps[parts[1]!];
    if (parts[2] === "status") {
      actual = step?.status;
    } else if (parts[2] === "output" && step?.output && parts[3]) {
      actual = step.output[parts[3]];
    }
  } else if (parts[0] === "trigger" && parts[1]) {
    actual = run.triggerPayload[parts[1]];
  }

  const actualStr = actual === undefined || actual === null ? "" : String(actual);
  return op === "==" ? actualStr === expected : actualStr !== expected;
}

/**
 * Find all steps ready to run right now (dependencies satisfied) and any
 * steps that should be skipped due to unmet conditions or upstream failure.
 */
export function evaluateReadySteps(
  def: WorkflowDefinition,
  run: WorkflowRun,
  nowMs: number = Date.now()
): {
  readyToExecute: WorkflowStepDef[];
  stepsToSkip: string[];
  computedRunStatus: WorkflowRunStatus;
} {
  const readyToExecute: WorkflowStepDef[] = [];
  const stepsToSkip: string[] = [];

  for (const stepDef of def.steps) {
    const state = run.steps[stepDef.id];
    if (!state) continue;

    // Retrying step whose backoff window has elapsed
    if (state.status === "retrying") {
      const retryTime = state.nextRetryAt ? Date.parse(state.nextRetryAt) : 0;
      if (nowMs >= retryTime) {
        readyToExecute.push(stepDef);
      }
      continue;
    }

    if (state.status !== "pending") continue;

    const depStates = stepDef.dependsOn.map((id) => run.steps[id]);
    const anyDepFailed = depStates.some(
      (d) => d && (d.status === "failed" || d.status === "dlq")
    );
    if (anyDepFailed) {
      stepsToSkip.push(stepDef.id);
      continue;
    }

    const allDepsTerminalOk = depStates.every(
      (d) => d && (d.status === "completed" || d.status === "skipped")
    );
    if (!allDepsTerminalOk) continue;

    if (!evaluateStepCondition(stepDef.condition, run)) {
      stepsToSkip.push(stepDef.id);
      continue;
    }

    readyToExecute.push(stepDef);
  }

  // Compute overall run status after factoring in proposed skips
  const allStates = Object.values(run.steps).map((s) =>
    stepsToSkip.includes(s.stepId)
      ? { ...s, status: "skipped" as const }
      : s
  );

  const hasAwaiting = allStates.some((s) => s.status === "awaiting_approval");
  const hasActiveOrReady =
    readyToExecute.length > 0 ||
    allStates.some((s) =>
      s.status === "running" ||
      s.status === "queued" ||
      s.status === "retrying" ||
      s.status === "pending"
    );
  const hasFailed = allStates.some((s) => s.status === "failed" || s.status === "dlq");

  let computedRunStatus: WorkflowRunStatus = "running";
  if (hasAwaiting && readyToExecute.length === 0 && !allStates.some((s) => s.status === "running")) {
    computedRunStatus = "awaiting_approval";
  } else if (!hasActiveOrReady) {
    computedRunStatus = hasFailed ? "failed" : "completed";
  }

  return { readyToExecute, stepsToSkip, computedRunStatus };
}

export function createInitialStepStates(
  def: WorkflowDefinition
): Record<string, StepExecutionState> {
  const steps: Record<string, StepExecutionState> = {};
  for (const s of def.steps) {
    steps[s.id] = {
      stepId: s.id,
      status: "pending",
      attempts: 0,
      maxAttempts: s.retryPolicy?.maxAttempts ?? 3,
      assignedSourceId: s.targetSourceId ?? null,
      startedAt: null,
      completedAt: null,
      nextRetryAt: null,
      output: null,
      error: null,
      approvalToken: null,
      approvedBy: null,
    };
  }
  return steps;
}
