/**
 * workflow/parser.ts
 *
 * Parses and validates YAML or JSON Workflow Definitions.
 * Guarantees:
 *   - Strict Zod schema validation
 *   - Unique step IDs
 *   - All dependsOn & onFailureStepId targets exist
 *   - Acyclic DAG verified via Kahn's topological sort
 *   - Valid cron expressions if cron triggers exist
 */

import crypto from "node:crypto";
import { parse as parseYaml } from "yaml";
import {
  WorkflowDefinitionInputSchema,
  type WorkflowDefinition,
  type WorkflowStepDef,
} from "../schemas/workflow.schema.js";
import { parseCronExpression } from "./cron.js";

export function parseWorkflowSpec(
  rawInput: string | Record<string, unknown>,
  projectId: string
): WorkflowDefinition {
  const rawObj =
    typeof rawInput === "string" ? (parseYaml(rawInput) as unknown) : rawInput;

  const validated = WorkflowDefinitionInputSchema.parse(rawObj);
  validateDag(validated.steps);

  for (const trigger of validated.triggers) {
    if (trigger.type === "cron") {
      parseCronExpression(trigger.expression);
    }
  }

  const now = new Date().toISOString();
  const slugBase = validated.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "workflow";

  return {
    workflowId: validated.id ?? `wf_${slugBase}_${crypto.randomBytes(3).toString("hex")}`,
    projectId,
    name: validated.name,
    description: validated.description,
    version: validated.version,
    enabled: validated.enabled,
    concurrencyLimit: validated.concurrencyLimit,
    triggers: validated.triggers,
    steps: validated.steps,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Validate DAG structure using Kahn's algorithm.
 * Throws descriptive errors on duplicate IDs, dangling edges, or cycles.
 */
export function validateDag(steps: WorkflowStepDef[]): string[] {
  const stepMap = new Map<string, WorkflowStepDef>();
  for (const step of steps) {
    if (stepMap.has(step.id)) {
      throw new Error(`Duplicate workflow step id: '${step.id}'`);
    }
    stepMap.set(step.id, step);
  }

  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const step of steps) {
    inDegree.set(step.id, 0);
    adjacency.set(step.id, []);
  }

  for (const step of steps) {
    if (step.onFailureStepId && !stepMap.has(step.onFailureStepId)) {
      throw new Error(
        `Step '${step.id}' references missing onFailureStepId '${step.onFailureStepId}'`
      );
    }

    for (const dep of step.dependsOn) {
      if (dep === step.id) {
        throw new Error(`Step '${step.id}' cannot depend on itself`);
      }
      if (!stepMap.has(dep)) {
        throw new Error(`Step '${step.id}' depends on unknown step '${dep}'`);
      }
      adjacency.get(dep)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const neighbor of adjacency.get(current) ?? []) {
      const nextDeg = (inDegree.get(neighbor) ?? 0) - 1;
      inDegree.set(neighbor, nextDeg);
      if (nextDeg === 0) queue.push(neighbor);
    }
  }

  if (order.length !== steps.length) {
    throw new Error("Workflow DAG contains a dependency cycle");
  }

  return order;
}
