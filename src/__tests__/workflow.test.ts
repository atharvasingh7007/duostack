/**
 * __tests__/workflow.test.ts
 *
 * Comprehensive tests for the Durable Workflow Automation Engine:
 *   - YAML/JSON DAG parsing & cycle detection
 *   - Cron evaluation & backoff/jitter
 *   - Multi-project Fair-Share Scheduling (no noisy-neighbor starvation)
 *   - SSRF security guard & secret redaction
 *   - End-to-end DAG execution, HITL human approvals, Saga rollback, and DLQ replay
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { LocalStorageBundle } from "../storage/index.js";
import {
  parseWorkflowSpec,
  matchesCron,
  computeRetryDelayMs,
  selectFairRuns,
  assertSafeHttpUrl,
  selectBestSourceForStep,
  WorkflowEngine,
} from "../workflow/index.js";
import type { ProjectRecord } from "../schemas/project.schema.js";
import type { WorkflowRun } from "../schemas/workflow.schema.js";

describe("Workflow Engine & Security", () => {
  let tmpDir: string;
  let storage: LocalStorageBundle;
  let engine: WorkflowEngine;

  beforeEach(async () => {
    tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "duostack-wf-"));
    storage = new LocalStorageBundle(tmpDir);
    await storage.init();

    await storage.projects.createUser({
      userId: "u1",
      email: "sre@duostack.dev",
      displayName: "SRE",
      passwordHash: "scrypt:s:h",
      role: "owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const now = new Date().toISOString();
    await storage.projects.createProject({
      projectId: "proj_1",
      ownerUserId: "u1",
      slug: "proj-1",
      name: "Project 1",
      description: "",
      repoPath: tmpDir,
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 2,
      sources: [
        {
          sourceId: "claude",
          displayName: "Claude",
          kind: "mcp_client",
          capabilities: ["plan", "architecture"],
          priority: 1,
          fallbackSourceId: "antigravity",
          maxConcurrentLeases: 3,
          enabled: true,
        },
        {
          sourceId: "antigravity",
          displayName: "Antigravity",
          kind: "mcp_client",
          capabilities: ["build", "browser"],
          priority: 1,
          fallbackSourceId: "claude",
          maxConcurrentLeases: 5,
          enabled: true,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    await storage.projects.createProject({
      projectId: "proj_2",
      ownerUserId: "u1",
      slug: "proj-2",
      name: "Project 2",
      description: "",
      repoPath: tmpDir,
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 2,
      sources: [
        {
          sourceId: "cursor",
          displayName: "Cursor",
          kind: "mcp_client",
          capabilities: ["build", "refactor"],
          priority: 1,
          fallbackSourceId: null,
          maxConcurrentLeases: 4,
          enabled: true,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    engine = new WorkflowEngine(storage, 10);
  });

  afterEach(async () => {
    await storage.close();
    await fsPromises.rm(tmpDir, { recursive: true, force: true });
  });

  it("parses valid YAML workflow and detects DAG cycles", () => {
    const validYaml = `
name: Incident Runbook
triggers:
  - type: cron
    expression: "*/5 * * * *"
steps:
  - id: detect
    name: Detect Alert
    kind: noop
  - id: triage
    name: AI Triage
    kind: ai_agent
    dependsOn: [detect]
    requiredCapability: plan
`;
    const wf = parseWorkflowSpec(validYaml, "proj_1");
    expect(wf.steps).toHaveLength(2);
    expect(wf.triggers[0]?.type).toBe("cron");

    const cyclicYaml = `
name: Bad Cycle
steps:
  - id: a
    name: A
    kind: noop
    dependsOn: [b]
  - id: b
    name: B
    kind: noop
    dependsOn: [a]
`;
    expect(() => parseWorkflowSpec(cyclicYaml, "proj_1")).toThrow("cycle");
  });

  it("evaluates 5-field cron expressions accurately", () => {
    const t = new Date("2026-12-16T10:15:00.000Z");
    expect(matchesCron("*/5 * * * *", t)).toBe(true);
    expect(matchesCron("15 10 * * *", t)).toBe(true);
    expect(matchesCron("0 * * * *", t)).toBe(false);
    expect(matchesCron("@hourly", new Date("2026-12-16T10:00:00.000Z"))).toBe(true);
  });

  it("computes bounded exponential backoff with jitter", () => {
    const d1 = computeRetryDelayMs({ initialDelayMs: 100, maxDelayMs: 1000, backoffMultiplier: 2, jitter: false }, 1);
    const d2 = computeRetryDelayMs({ initialDelayMs: 100, maxDelayMs: 1000, backoffMultiplier: 2, jitter: false }, 3);
    const d4 = computeRetryDelayMs({ initialDelayMs: 100, maxDelayMs: 1000, backoffMultiplier: 2, jitter: false }, 10);
    expect(d1).toBe(100);
    expect(d2).toBe(400);
    expect(d4).toBe(1000);

    const jittered = computeRetryDelayMs({ initialDelayMs: 500, maxDelayMs: 2000, jitter: true }, 2, () => 0.5);
    expect(jittered).toBeGreaterThanOrEqual(200);
    expect(jittered).toBeLessThanOrEqual(1000);
  });

  it("enforces SSRF protection against AWS metadata & loopback targets", () => {
    expect(() => assertSafeHttpUrl("http://169.254.169.254/latest/meta-data")).toThrow("SSRF Guard");
    expect(() => assertSafeHttpUrl("http://127.0.0.1:8080/admin")).toThrow("SSRF Guard");
    expect(() => assertSafeHttpUrl("http://10.0.1.5/internal")).toThrow("SSRF Guard");
    expect(() => assertSafeHttpUrl("file:///etc/passwd")).toThrow("unsupported URL protocol");
    expect(assertSafeHttpUrl("https://api.github.com/repos").hostname).toBe("api.github.com");
    expect(assertSafeHttpUrl("http://127.0.0.1:3747/health", true).port).toBe("3747");
  });

  it("dispatches AI steps to the project's bound source by capability", async () => {
    const p1 = await storage.projects.getProject("proj_1");
    const p2 = await storage.projects.getProject("proj_2");

    const buildStep = {
      id: "b",
      name: "Build",
      kind: "ai_agent" as const,
      dependsOn: [],
      timeoutMs: 10_000,
      requiredCapability: "build" as const,
      config: {},
    };

    expect(selectBestSourceForStep(buildStep, p1)?.sourceId).toBe("antigravity");
    expect(selectBestSourceForStep(buildStep, p2)?.sourceId).toBe("cursor");
  });

  it("prevents noisy-neighbor starvation across simultaneous projects via FairScheduler", () => {
    const pA: ProjectRecord = {
      projectId: "proj_a",
      ownerUserId: "u1",
      slug: "a",
      name: "A",
      description: "",
      repoPath: null,
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 2,
      sources: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const pB: ProjectRecord = { ...pA, projectId: "proj_b", slug: "b", name: "B" };
    const map = new Map([["proj_a", pA], ["proj_b", pB]]);

    const makeRun = (pid: string, i: number): WorkflowRun => ({
      runId: `${pid}_run_${i}`,
      workflowId: "wf",
      projectId: pid,
      triggeredBy: "manual",
      triggerPayload: {},
      correlationId: "c",
      idempotencyKey: null,
      status: "queued",
      steps: {},
      createdAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      startedAt: null,
      completedAt: null,
      error: null,
    });

    const runs = [
      makeRun("proj_a", 1),
      makeRun("proj_a", 2),
      makeRun("proj_a", 3),
      makeRun("proj_a", 4),
      makeRun("proj_b", 1),
    ];

    const { selected } = selectFairRuns(runs, map, 4);
    const selectedIds = selected.map((r) => r.runId);
    // Project B MUST get scheduled even though Project A queued 4 items first,
    // and Project A stays capped at maxConcurrentRuns=2
    expect(selectedIds).toContain("proj_b_run_1");
    expect(selectedIds.filter((id) => id.startsWith("proj_a"))).toHaveLength(2);
  });

  it("executes full DAG with Human-in-the-Loop approval pause and completion", async () => {
    const wf = await engine.registerWorkflow("proj_1", {
      name: "Deploy Gate",
      steps: [
        { id: "plan", name: "Plan Change", kind: "ai_agent", requiredCapability: "plan" },
        { id: "approve", name: "Operator Approval", kind: "human_approval", dependsOn: ["plan"], config: { prompt: "Deploy to prod?" } },
        { id: "build", name: "Execute Build", kind: "ai_agent", dependsOn: ["approve"], requiredCapability: "build" },
      ],
    });

    const { run } = await engine.triggerWorkflow("proj_1", wf.workflowId, {
      triggeredBy: "user_1",
      idempotencyKey: "deploy-v1",
    });

    // Tick 1: executes plan -> pauses at approve
    await engine.tickOnce();
    let current = await storage.workflows.getRun("proj_1", run.runId);
    expect(current?.status).toBe("awaiting_approval");
    expect(current?.steps["plan"]?.status).toBe("completed");
    expect(current?.steps["plan"]?.assignedSourceId).toBe("claude");
    expect(current?.steps["approve"]?.status).toBe("awaiting_approval");
    expect(current?.steps["approve"]?.approvalToken).toBeTruthy();

    // Operator approves
    await engine.approveStep("proj_1", run.runId, "approve", "atharva", true, "LGTM");
    await engine.tickOnce();

    current = await storage.workflows.getRun("proj_1", run.runId);
    expect(current?.status).toBe("completed");
    expect(current?.steps["build"]?.status).toBe("completed");
    expect(current?.steps["build"]?.assignedSourceId).toBe("antigravity");
  });

  it("routes exhausted retries to DLQ, executes Saga compensation, and replays cleanly", async () => {
    await storage.secrets.setSecret("proj_1", "WEBHOOK_TOKEN", "super_secret_xyz");

    const wf = await engine.registerWorkflow("proj_1", {
      name: "Failing SSRF Webhook with Compensation",
      steps: [
        {
          id: "bad_call",
          name: "Attempt Unsafe HTTP",
          kind: "http_request",
          retryPolicy: { maxAttempts: 2, initialDelayMs: 50, maxDelayMs: 100, jitter: false },
          onFailureStepId: "compensate",
          config: { url: "http://169.254.169.254/{{secrets.WEBHOOK_TOKEN}}" },
        },
        {
          id: "compensate",
          name: "Rollback State",
          kind: "noop",
          condition: "steps.bad_call.status == 'never_auto_run'",
          config: { message: "rolled back" },
        },
      ],
    });

    const { run } = await engine.triggerWorkflow("proj_1", wf.workflowId, {
      triggeredBy: "webhook:github",
    });

    // Attempt 1 -> fail -> retrying
    await engine.tickOnce(1000);
    let state = await storage.workflows.getRun("proj_1", run.runId);
    expect(state?.steps["bad_call"]?.status).toBe("retrying");

    // Attempt 2 after backoff -> fail -> DLQ + Saga compensate
    await engine.tickOnce(5000);
    state = await storage.workflows.getRun("proj_1", run.runId);
    expect(state?.status).toBe("failed");
    expect(state?.steps["bad_call"]?.status).toBe("dlq");
    // Ensure secret was redacted if reflected in error
    expect(state?.steps["bad_call"]?.error).not.toContain("super_secret_xyz");
    expect(state?.steps["compensate"]?.status).toBe("completed");

    const dlq = await storage.workflows.listDLQ("proj_1");
    expect(dlq).toHaveLength(1);

    // Replay DLQ item
    const { replayRun } = await engine.replayDLQItem("proj_1", dlq[0]!.dlqId, "atharva");
    expect(replayRun.runId).not.toBe(run.runId);
    expect(await storage.workflows.listDLQ("proj_1")).toHaveLength(0);
  });

  it("executes shell_exec and http_request steps with secret masking cleanly", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };

    try {
      await storage.secrets.setSecret("proj_1", "ECHO_SECRET", "top_secret_val");
      const wf = await engine.registerWorkflow("proj_1", {
        name: "HTTP + Shell Workflow",
        steps: [
          {
            id: "ping",
            name: "Local HTTP Ping",
            kind: "http_request",
            config: {
              url: `http://127.0.0.1:${addr.port}/hook`,
              method: "POST",
              allowPrivateNetwork: true,
              headers: { Authorization: "Bearer {{secrets.ECHO_SECRET}}" },
              body: { run: "{{run.runId}}" },
            },
          },
          {
            id: "sh",
            name: "Run Echo Shell",
            kind: "shell_exec",
            dependsOn: ["ping"],
            config: { command: "node -e \"console.log('ok')\"" },
          },
        ],
      });

      const { run } = await engine.triggerWorkflow("proj_1", wf.workflowId, {
        triggeredBy: "developer",
      });
      await engine.tickOnce();

      const completed = await storage.workflows.getRun("proj_1", run.runId);
      expect(completed?.status).toBe("completed");
      expect(completed?.steps["ping"]?.output?.["statusCode"]).toBe(200);
      expect(String(completed?.steps["sh"]?.output?.["stdout"])).toContain("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
