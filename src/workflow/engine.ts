/**
 * workflow/engine.ts
 *
 * The Durable Workflow Execution Engine:
 *   - Registers validated YAML/JSON DAG workflows per project
 *   - Supports idempotent manual, cron, and webhook triggers
 *   - Schedules across simultaneous projects via Fair-Share Dispatcher
 *   - Executes steps under distributed locks (safe across multi-replica pods)
 *   - Implements exponential backoff + jitter retries, Saga rollbacks, HITL approvals,
 *     and Dead-Letter Queue (DLQ) capture + replay
 */

import crypto from "node:crypto";
import type {
  DLQItem,
  WorkflowDefinition,
  WorkflowRun,
} from "../schemas/workflow.schema.js";
import type { IStorageBundle } from "../storage/interfaces.js";
import { matchesCron } from "./cron.js";
import { createInitialStepStates, evaluateReadySteps } from "./dag-engine.js";
import { executeWorkflowStep } from "./executors.js";
import { selectFairRuns } from "./fair-scheduler.js";
import { parseWorkflowSpec } from "./parser.js";
import { computeRetryDelayMs } from "./retry.js";

export interface TriggerWorkflowOptions {
  triggeredBy: string;
  triggerPayload?: Record<string, unknown>;
  idempotencyKey?: string;
}

export class WorkflowEngine {
  private readonly storage: IStorageBundle;
  private readonly maxGlobalConcurrency: number;
  private lastCronMinuteKey = "";

  constructor(storage: IStorageBundle, maxGlobalConcurrency = 10) {
    this.storage = storage;
    this.maxGlobalConcurrency = maxGlobalConcurrency;
  }

  async registerWorkflow(
    projectId: string,
    spec: string | Record<string, unknown>
  ): Promise<WorkflowDefinition> {
    const project = await this.storage.projects.getProject(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const def = parseWorkflowSpec(spec, projectId);
    await this.storage.workflows.saveWorkflow(def);

    await this.storage.events.appendEvent({
      projectId,
      eventType: "WorkflowRegistered",
      actor: "developer",
      payload: {
        workflowId: def.workflowId,
        name: def.name,
        version: def.version,
        stepCount: def.steps.length,
      },
    });

    return def;
  }

  async triggerWorkflow(
    projectId: string,
    workflowId: string,
    opts: TriggerWorkflowOptions
  ): Promise<{ run: WorkflowRun; deduplicated: boolean }> {
    const wf = await this.storage.workflows.getWorkflow(projectId, workflowId);
    if (!wf) {
      throw new Error(`Workflow '${workflowId}' not found in project '${projectId}'`);
    }
    if (!wf.enabled) {
      throw new Error(`Workflow '${workflowId}' is disabled`);
    }

    if (opts.idempotencyKey) {
      const existingRuns = await this.storage.workflows.listRuns(projectId);
      const dup = existingRuns.find((r) => r.idempotencyKey === opts.idempotencyKey);
      if (dup) {
        return { run: dup, deduplicated: true };
      }
    }

    const runId = `run_${crypto.randomUUID().slice(0, 12)}`;
    const correlationId = crypto.randomUUID();
    const run: WorkflowRun = {
      runId,
      workflowId,
      projectId,
      triggeredBy: opts.triggeredBy,
      triggerPayload: opts.triggerPayload ?? {},
      correlationId,
      idempotencyKey: opts.idempotencyKey ?? null,
      status: "queued",
      steps: createInitialStepStates(wf),
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
      error: null,
    };

    await this.storage.workflows.createRun(run);
    await this.storage.events.appendEvent({
      projectId,
      eventType: "WorkflowRunStarted",
      actor: opts.triggeredBy,
      runId,
      correlationId,
      ...(opts.idempotencyKey ? { idempotencyKey: `wf_trigger:${opts.idempotencyKey}` } : {}),
      payload: { workflowId, runId, triggeredBy: opts.triggeredBy },
    });

    await this.storage.pubsub.publish(`project:${projectId}:workflows`, {
      type: "WorkflowRunStarted",
      projectId,
      runId,
      workflowId,
    });

    return { run, deduplicated: false };
  }

  /**
   * Scan enabled cron workflows once per UTC minute and trigger matching workflows.
   */
  async evaluateCronTriggers(now: Date = new Date()): Promise<WorkflowRun[]> {
    const minuteKey = now.toISOString().slice(0, 16); // YYYY-MM-DDTHH:mm
    if (minuteKey === this.lastCronMinuteKey) return [];
    this.lastCronMinuteKey = minuteKey;

    const cronWorkflows = await this.storage.workflows.listAllEnabledCronWorkflows();
    const triggered: WorkflowRun[] = [];

    for (const wf of cronWorkflows) {
      const matched = wf.triggers.some(
        (t) => t.type === "cron" && matchesCron(t.expression, now)
      );
      if (!matched) continue;

      const res = await this.triggerWorkflow(wf.projectId, wf.workflowId, {
        triggeredBy: "cron",
        triggerPayload: { scheduledAt: now.toISOString() },
        idempotencyKey: `cron:${wf.workflowId}:${minuteKey}`,
      });
      if (!res.deduplicated) {
        triggered.push(res.run);
      }
    }

    return triggered;
  }

  /**
   * Advance all eligible workflow runs by one fair-share scheduling cycle.
   */
  async tickOnce(nowMs: number = Date.now()): Promise<{ processedRuns: number }> {
    const [activeRuns, allProjects] = await Promise.all([
      this.storage.workflows.listActiveRuns(),
      this.storage.projects.listAllProjects(),
    ]);

    const projectMap = new Map(allProjects.map((p) => [p.projectId, p]));
    const { selected } = selectFairRuns(
      activeRuns,
      projectMap,
      this.maxGlobalConcurrency
    );

    let processedRuns = 0;

    for (const candidate of selected) {
      const lockKey = `workflow-run:${candidate.projectId}:${candidate.runId}`;
      const handle = await this.storage.locks.acquireLock(lockKey, 30_000);
      if (!handle) continue;

      try {
        await this.advanceRun(candidate.projectId, candidate.runId, nowMs);
        processedRuns++;
      } finally {
        await this.storage.locks.releaseLock(handle);
      }
    }

    return { processedRuns };
  }

  private async advanceRun(
    projectId: string,
    runId: string,
    nowMs: number
  ): Promise<void> {
    const run = await this.storage.workflows.getRun(projectId, runId);
    if (!run || !["queued", "running", "awaiting_approval"].includes(run.status)) {
      return;
    }

    const wf = await this.storage.workflows.getWorkflow(projectId, run.workflowId);
    if (!wf) {
      run.status = "failed";
      run.error = `Workflow definition '${run.workflowId}' missing`;
      run.completedAt = new Date().toISOString();
      await this.storage.workflows.updateRun(run);
      return;
    }

    if (run.status === "queued") {
      run.status = "running";
      run.startedAt = run.startedAt ?? new Date().toISOString();
    }

    const project = await this.storage.projects.getProject(projectId);
    const maxLoopIterations = Math.max(1, wf.steps.length * 2);

    for (let iter = 0; iter < maxLoopIterations; iter++) {
      const { readyToExecute, stepsToSkip } = evaluateReadySteps(wf, run, nowMs);

      for (const skipId of stepsToSkip) {
        const s = run.steps[skipId];
        if (s) s.status = "skipped";
      }

      if (readyToExecute.length === 0) break;

      for (const stepDef of readyToExecute) {
        const state = run.steps[stepDef.id]!;
        state.attempts += 1;
        state.status = "running";
        state.startedAt = new Date().toISOString();
        state.nextRetryAt = null;
        await this.storage.workflows.updateRun(run);

        const outcome = await executeWorkflowStep(stepDef, {
          project,
          run,
          secrets: this.storage.secrets,
        });

        if (outcome.assignedSourceId) {
          state.assignedSourceId = outcome.assignedSourceId;
        }

        if (outcome.status === "completed") {
          state.status = "completed";
          state.completedAt = new Date().toISOString();
          state.output = outcome.output ?? null;
          state.error = null;

          await this.storage.events.appendEvent({
            projectId,
            eventType: "WorkflowStepCompleted",
            actor: state.assignedSourceId ?? "orchestrator",
            runId,
            correlationId: run.correlationId,
            payload: { stepId: stepDef.id, attempt: state.attempts, output: state.output },
          });
        } else if (outcome.status === "awaiting_approval") {
          state.status = "awaiting_approval";
          state.approvalToken = outcome.approvalToken ?? null;
          state.output = outcome.output ?? null;

          await this.storage.events.appendEvent({
            projectId,
            eventType: "WorkflowApprovalRequested",
            actor: "orchestrator",
            runId,
            correlationId: run.correlationId,
            payload: { stepId: stepDef.id, prompt: outcome.output?.["prompt"] ?? stepDef.name },
          });
        } else {
          // Failed attempt — decide retry vs DLQ
          state.error = outcome.error ?? "Step failed";

          if (state.attempts < state.maxAttempts) {
            const delayMs = computeRetryDelayMs(stepDef.retryPolicy, state.attempts);
            state.status = "retrying";
            state.nextRetryAt = new Date(nowMs + delayMs).toISOString();

            await this.storage.events.appendEvent({
              projectId,
              eventType: "WorkflowStepRetrying",
              actor: "orchestrator",
              runId,
              correlationId: run.correlationId,
              payload: {
                stepId: stepDef.id,
                attempt: state.attempts,
                nextRetryAt: state.nextRetryAt,
                error: state.error,
              },
            });
          } else {
            // Retries exhausted -> send to DLQ and invoke Saga compensation if configured
            state.status = "dlq";
            state.completedAt = new Date().toISOString();

            const dlqItem: DLQItem = {
              dlqId: `dlq_${crypto.randomUUID().slice(0, 12)}`,
              projectId,
              runId,
              workflowId: run.workflowId,
              stepId: stepDef.id,
              error: state.error,
              attempts: state.attempts,
              payloadSnapshot: {
                triggerPayload: run.triggerPayload,
                stepConfig: stepDef.config,
              },
              createdAt: new Date().toISOString(),
              replayedAt: null,
              replayedRunId: null,
            };
            await this.storage.workflows.enqueueDLQ(dlqItem);

            await this.storage.events.appendEvent({
              projectId,
              eventType: "WorkflowStepDLQ",
              actor: "orchestrator",
              runId,
              correlationId: run.correlationId,
              payload: { stepId: stepDef.id, dlqId: dlqItem.dlqId, error: state.error },
            });

            if (stepDef.onFailureStepId) {
              const compDef = wf.steps.find((s) => s.id === stepDef.onFailureStepId);
              if (compDef) {
                await executeWorkflowStep(compDef, {
                  project,
                  run,
                  secrets: this.storage.secrets,
                });
                const compState = run.steps[compDef.id];
                if (compState) {
                  compState.status = "completed";
                  compState.completedAt = new Date().toISOString();
                }
              }
            }
          }
        }
      }
    }

    // Recompute final run status after executing ready batch
    const finalEval = evaluateReadySteps(wf, run, nowMs);
    for (const skipId of finalEval.stepsToSkip) {
      const s = run.steps[skipId];
      if (s) s.status = "skipped";
    }
    run.status = finalEval.computedRunStatus;

    if (run.status === "completed" || run.status === "failed") {
      run.completedAt = new Date().toISOString();
      if (run.status === "failed") {
        const failedStep = Object.values(run.steps).find(
          (s) => s.status === "failed" || s.status === "dlq"
        );
        run.error = failedStep?.error ?? "Workflow failed";
      }

      await this.storage.events.appendEvent({
        projectId,
        eventType: run.status === "completed" ? "WorkflowRunCompleted" : "WorkflowRunFailed",
        actor: "orchestrator",
        runId,
        correlationId: run.correlationId,
        payload: { workflowId: run.workflowId, runId, status: run.status, error: run.error },
      });
    }

    await this.storage.workflows.updateRun(run);
    await this.storage.pubsub.publish(`project:${projectId}:workflows`, {
      type: "WorkflowRunUpdated",
      projectId,
      runId,
      status: run.status,
    });
  }

  /**
   * Resolve a paused Human-in-the-Loop (HITL) approval gate.
   */
  async approveStep(
    projectId: string,
    runId: string,
    stepId: string,
    approvedBy: string,
    approved: boolean,
    comment?: string
  ): Promise<WorkflowRun> {
    const run = await this.storage.workflows.getRun(projectId, runId);
    if (!run) throw new Error(`Workflow run '${runId}' not found`);

    const step = run.steps[stepId];
    if (!step || step.status !== "awaiting_approval") {
      throw new Error(`Step '${stepId}' is not awaiting approval`);
    }

    step.approvedBy = approvedBy;
    step.completedAt = new Date().toISOString();

    if (approved) {
      step.status = "completed";
      step.output = { ...(step.output ?? {}), approved: true, approvedBy, comment: comment ?? null };
      run.status = "running";
    } else {
      step.status = "failed";
      step.error = comment ? `Rejected by ${approvedBy}: ${comment}` : `Rejected by ${approvedBy}`;
      run.status = "failed";
      run.completedAt = new Date().toISOString();
      run.error = step.error;
    }

    await this.storage.workflows.updateRun(run);
    await this.storage.events.appendEvent({
      projectId,
      eventType: approved ? "WorkflowApprovalGranted" : "WorkflowApprovalRejected",
      actor: approvedBy,
      runId,
      correlationId: run.correlationId,
      payload: { stepId, approvedBy, approved, comment: comment ?? null },
    });

    return run;
  }

  /**
   * Replay a failed step from the Dead-Letter Queue as a fresh run.
   */
  async replayDLQItem(
    projectId: string,
    dlqId: string,
    actor: string
  ): Promise<{ replayRun: WorkflowRun }> {
    const item = await this.storage.workflows.getDLQItem(projectId, dlqId);
    if (!item) throw new Error(`DLQ item '${dlqId}' not found`);
    if (item.replayedAt) {
      throw new Error(`DLQ item '${dlqId}' was already replayed in run '${item.replayedRunId}'`);
    }

    const triggerPayload =
      (item.payloadSnapshot["triggerPayload"] as Record<string, unknown> | undefined) ?? {};

    const { run } = await this.triggerWorkflow(projectId, item.workflowId, {
      triggeredBy: `dlq_replay:${actor}`,
      triggerPayload: { ...triggerPayload, replayedFromDlqId: dlqId },
      idempotencyKey: `dlq_replay:${dlqId}`,
    });

    await this.storage.workflows.markDLQReplayed(projectId, dlqId, run.runId);
    return { replayRun: run };
  }
}
