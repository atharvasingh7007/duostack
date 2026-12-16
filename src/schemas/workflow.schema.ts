/**
 * schemas/workflow.schema.ts
 *
 * Declarative DAG workflow automation schemas.
 * Supports cron & webhook triggers, multi-step dependencies,
 * retries with exponential backoff + jitter, Saga rollback,
 * Human-in-the-Loop (HITL) approval gates, and Dead-Letter Queues (DLQ).
 */

import { z } from "zod";
import { SourceCapabilitySchema } from "./project.schema.js";

// ─── Triggers ─────────────────────────────────────────────────────────────────

export const WorkflowTriggerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("manual"),
  }),
  z.object({
    type: z.literal("cron"),
    expression: z.string().min(9).max(100), // 5-field cron e.g. "*/5 * * * *"
    timezone: z.string().default("UTC"),
  }),
  z.object({
    type: z.literal("webhook"),
    path: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
    hmacHeader: z.string().optional(),
    secretName: z.string().optional(),
  }),
  z.object({
    type: z.literal("event"),
    eventType: z.string().min(1),
  }),
]);

export type WorkflowTrigger = z.infer<typeof WorkflowTriggerSchema>;

// ─── Retry Policy ─────────────────────────────────────────────────────────────

export const RetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(20).default(3),
  initialDelayMs: z.number().int().min(10).max(300_000).default(1000),
  maxDelayMs: z.number().int().min(100).max(3_600_000).default(60_000),
  backoffMultiplier: z.number().min(1).max(10).default(2),
  jitter: z.boolean().default(true),
});

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

// ─── Step Node Definitions ────────────────────────────────────────────────────

export const StepKindSchema = z.enum([
  "http_request",
  "shell_exec",
  "ai_agent",
  "human_approval",
  "noop",
]);

export type StepKind = z.infer<typeof StepKindSchema>;

export const WorkflowStepDefSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1).max(120),
  kind: StepKindSchema,
  dependsOn: z.array(z.string()).default([]),
  timeoutMs: z.number().int().min(100).max(3_600_000).default(60_000),
  retryPolicy: RetryPolicySchema.optional(),
  condition: z.string().max(500).optional(), // e.g. "steps.build.status == 'completed'"
  onFailureStepId: z.string().optional(),     // Saga compensation step
  config: z.record(z.unknown()).default({}),
  requiredCapability: SourceCapabilitySchema.optional(),
  targetSourceId: z.string().optional(),
});

export type WorkflowStepDef = z.infer<typeof WorkflowStepDefSchema>;

// ─── Workflow Definition ──────────────────────────────────────────────────────

export const WorkflowDefinitionInputSchema = z.object({
  id: z.string().min(2).max(64).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(""),
  version: z.number().int().min(1).default(1),
  enabled: z.boolean().default(true),
  concurrencyLimit: z.number().int().min(1).max(50).default(5),
  triggers: z.array(WorkflowTriggerSchema).min(1).default([{ type: "manual" }]),
  steps: z.array(WorkflowStepDefSchema).min(1).max(200),
});

export type WorkflowDefinitionInput = z.infer<typeof WorkflowDefinitionInputSchema>;

export interface WorkflowDefinition {
  workflowId: string;
  projectId: string;
  name: string;
  description: string;
  version: number;
  enabled: boolean;
  concurrencyLimit: number;
  triggers: WorkflowTrigger[];
  steps: WorkflowStepDef[];
  createdAt: string;
  updatedAt: string;
}

// ─── Workflow Run State Machine ───────────────────────────────────────────────

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type StepExecutionStatus =
  | "pending"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "retrying"
  | "completed"
  | "failed"
  | "skipped"
  | "dlq";

export interface StepExecutionState {
  stepId: string;
  status: StepExecutionStatus;
  attempts: number;
  maxAttempts: number;
  assignedSourceId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  nextRetryAt: string | null;
  output: Record<string, unknown> | null;
  error: string | null;
  approvalToken: string | null;
  approvedBy: string | null;
}

export interface WorkflowRun {
  runId: string;
  workflowId: string;
  projectId: string;
  triggeredBy: string;                  // userId, "cron", "webhook:<name>", sourceId
  triggerPayload: Record<string, unknown>;
  correlationId: string;
  idempotencyKey: string | null;
  status: WorkflowRunStatus;
  steps: Record<string, StepExecutionState>;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

// ─── Dead-Letter Queue ────────────────────────────────────────────────────────

export interface DLQItem {
  dlqId: string;
  projectId: string;
  runId: string;
  workflowId: string;
  stepId: string;
  error: string;
  attempts: number;
  payloadSnapshot: Record<string, unknown>;
  createdAt: string;
  replayedAt: string | null;
  replayedRunId: string | null;
}
