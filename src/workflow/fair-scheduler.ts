/**
 * workflow/fair-scheduler.ts
 *
 * Multi-project Fair-Share Dispatcher (Deficit Round-Robin).
 * Prevents noisy-neighbor starvation when one project queues hundreds of runs
 * while other simultaneous projects have urgent tasks waiting.
 */

import type { ProjectRecord } from "../schemas/project.schema.js";
import type { WorkflowRun } from "../schemas/workflow.schema.js";

export interface FairScheduleResult {
  selected: WorkflowRun[];
  skippedForQuota: number;
}

/**
 * Select runnable WorkflowRuns across multiple active projects using
 * round-robin interleaving bounded by each project's maxConcurrentRuns
 * and the worker's global slot budget.
 */
export function selectFairRuns(
  activeRuns: WorkflowRun[],
  projectsById: Map<string, ProjectRecord>,
  globalLimit: number
): FairScheduleResult {
  if (globalLimit <= 0 || activeRuns.length === 0) {
    return { selected: [], skippedForQuota: 0 };
  }

  // Track currently running counts per project
  const runningCount = new Map<string, number>();
  const buckets = new Map<string, WorkflowRun[]>();

  for (const run of activeRuns) {
    if (run.status === "running") {
      runningCount.set(run.projectId, (runningCount.get(run.projectId) ?? 0) + 1);
    }
    if (run.status === "queued" || run.status === "running") {
      const list = buckets.get(run.projectId) ?? [];
      list.push(run);
      buckets.set(run.projectId, list);
    }
  }

  // Sort each project's bucket FIFO by creation time
  for (const list of buckets.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  const projectIds = [...buckets.keys()].sort();
  const selected: WorkflowRun[] = [];
  let skippedForQuota = 0;
  let madeProgress = true;

  // Round-robin across projects one slot at a time
  while (selected.length < globalLimit && madeProgress) {
    madeProgress = false;

    for (const pid of projectIds) {
      if (selected.length >= globalLimit) break;

      const queue = buckets.get(pid);
      if (!queue || queue.length === 0) continue;

      const project = projectsById.get(pid);
      if (project && project.status !== "active") {
        // Project fenced (draining/read_only/archived)
        queue.shift();
        continue;
      }

      const maxProj = project?.maxConcurrentRuns ?? 5;
      const candidate = queue[0]!;

      // Already-running runs can advance their next step without consuming a new run slot,
      // while queued runs require available capacity under maxConcurrentRuns.
      if (candidate.status === "queued") {
        const currentRunning = runningCount.get(pid) ?? 0;
        if (currentRunning >= maxProj) {
          skippedForQuota++;
          continue;
        }
        runningCount.set(pid, currentRunning + 1);
      }

      queue.shift();
      selected.push(candidate);
      madeProgress = true;
    }
  }

  return { selected, skippedForQuota };
}
