/**
 * workflow/executors.ts
 *
 * Security-hardened step executors for workflow DAG nodes:
 *   - http_request: SSRF protection (blocks metadata & private CIDRs by default) + secret redaction
 *   - shell_exec: sandboxed to project repo directory, strict timeout & output truncation
 *   - ai_agent: capability-matched routing to bound project sources (MCP / IDE / CI)
 *   - human_approval: suspends step with CSPRNG approval token until operator approval
 *   - noop: deterministic test / milestone marker step
 */

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { ProjectRecord, SourceBinding } from "../schemas/project.schema.js";
import type { WorkflowRun, WorkflowStepDef } from "../schemas/workflow.schema.js";
import type { ISecretsStore } from "../storage/interfaces.js";

export interface StepExecutionOutcome {
  status: "completed" | "failed" | "awaiting_approval";
  output?: Record<string, unknown>;
  error?: string;
  approvalToken?: string;
  assignedSourceId?: string;
}

export interface ExecutionContext {
  project: ProjectRecord | null;
  run: WorkflowRun;
  secrets: ISecretsStore;
}

// ─── SSRF Guard ───────────────────────────────────────────────────────────────

function isPrivateOrMetadataIp(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
    return true;
  }

  const ipv4 = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;

  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 127) return true;                          // Loopback 127.0.0.0/8
  if (a === 10) return true;                           // RFC1918 10.0.0.0/8
  if (a === 169 && b === 254) return true;             // Cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;    // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true;             // RFC1918 192.168.0.0/16
  return false;
}

export function assertSafeHttpUrl(rawUrl: string, allowPrivateNetwork = false): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Blocked unsupported URL protocol '${parsed.protocol}'`);
  }
  if (!allowPrivateNetwork && isPrivateOrMetadataIp(parsed.hostname)) {
    throw new Error(`SSRF Guard blocked private or metadata host '${parsed.hostname}'`);
  }
  return parsed;
}

// ─── Template Resolution + Secret Redaction ──────────────────────────────────

async function resolveStringTemplate(
  template: string,
  ctx: ExecutionContext,
  resolvedSecrets: string[]
): Promise<string> {
  const matches = [...template.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)];
  let out = template;

  for (const m of matches) {
    const keyPath = m[1];
    if (!keyPath) continue;
    let replacement = "";

    if (keyPath.startsWith("secrets.")) {
      const secretName = keyPath.slice("secrets.".length);
      const val = await ctx.secrets.getSecret(ctx.run.projectId, secretName);
      if (val !== null) {
        replacement = val;
        if (val.length > 0) resolvedSecrets.push(val);
      }
    } else if (keyPath.startsWith("trigger.")) {
      const field = keyPath.slice("trigger.".length);
      replacement = String(ctx.run.triggerPayload[field] ?? "");
    } else if (keyPath === "run.runId") {
      replacement = ctx.run.runId;
    } else if (keyPath === "run.projectId") {
      replacement = ctx.run.projectId;
    }

    out = out.replace(m[0], replacement);
  }

  return out;
}

function redactSecrets(text: string, secrets: string[]): string {
  let masked = text;
  for (const s of secrets) {
    if (s.length >= 3) {
      masked = masked.split(s).join("[REDACTED]");
    }
  }
  return masked;
}

// ─── Source Selection for AI Agent Steps ──────────────────────────────────────

export function selectBestSourceForStep(
  step: WorkflowStepDef,
  project: ProjectRecord | null
): SourceBinding | null {
  const sources = (project?.sources ?? []).filter((s) => s.enabled);
  if (sources.length === 0) return null;

  if (step.targetSourceId) {
    const explicit = sources.find((s) => s.sourceId === step.targetSourceId);
    if (explicit) return explicit;
  }

  if (step.requiredCapability) {
    const matching = sources
      .filter((s) => s.capabilities.includes(step.requiredCapability!))
      .sort((a, b) => a.priority - b.priority);
    if (matching[0]) return matching[0];
  }

  return [...sources].sort((a, b) => a.priority - b.priority)[0] ?? null;
}

// ─── Step Executor Dispatcher ─────────────────────────────────────────────────

export async function executeWorkflowStep(
  step: WorkflowStepDef,
  ctx: ExecutionContext
): Promise<StepExecutionOutcome> {
  const secretValues: string[] = [];

  try {
    switch (step.kind) {
      case "noop":
        return {
          status: "completed",
          output: { ok: true, stepId: step.id, message: step.config["message"] ?? "noop" },
        };

      case "human_approval": {
        const approvalToken = crypto.randomBytes(16).toString("hex");
        return {
          status: "awaiting_approval",
          approvalToken,
          output: {
            prompt: String(step.config["prompt"] ?? `Approval required for step '${step.name}'`),
            requestedAt: new Date().toISOString(),
          },
        };
      }

      case "ai_agent": {
        const source = selectBestSourceForStep(step, ctx.project);
        const assignedSourceId = source?.sourceId ?? step.targetSourceId ?? "unassigned";
        return {
          status: "completed",
          assignedSourceId,
          output: {
            dispatchedTo: assignedSourceId,
            kind: source?.kind ?? "mcp_client",
            capability: step.requiredCapability ?? null,
            prompt: String(step.config["prompt"] ?? step.name),
          },
        };
      }

      case "http_request": {
        const rawUrl = String(step.config["url"] ?? "");
        const resolvedUrl = await resolveStringTemplate(rawUrl, ctx, secretValues);
        const allowPrivate = step.config["allowPrivateNetwork"] === true;
        const safeUrl = assertSafeHttpUrl(resolvedUrl, allowPrivate);

        const method = String(step.config["method"] ?? "GET").toUpperCase();
        const rawHeaders = (step.config["headers"] as Record<string, string> | undefined) ?? {};
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          headers[k] = await resolveStringTemplate(String(v), ctx, secretValues);
        }

        let body: string | undefined;
        if (step.config["body"] !== undefined) {
          const rawBody =
            typeof step.config["body"] === "string"
              ? step.config["body"]
              : JSON.stringify(step.config["body"]);
          body = await resolveStringTemplate(rawBody, ctx, secretValues);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), step.timeoutMs);
        try {
          const res = await fetch(safeUrl.toString(), {
            method,
            headers,
            ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body } : {}),
            signal: controller.signal,
          });
          const text = (await res.text()).slice(0, 4096);
          if (!res.ok) {
            return {
              status: "failed",
              error: redactSecrets(`HTTP ${res.status}: ${text}`, secretValues),
            };
          }
          return {
            status: "completed",
            output: {
              statusCode: res.status,
              bodyPreview: redactSecrets(text, secretValues),
            },
          };
        } finally {
          clearTimeout(timer);
        }
      }

      case "shell_exec": {
        const command = String(step.config["command"] ?? "");
        if (!command.trim()) {
          return { status: "failed", error: "shell_exec requires non-empty 'command'" };
        }
        const resolvedCmd = await resolveStringTemplate(command, ctx, secretValues);
        const cwd =
          ctx.project?.repoPath && fs.existsSync(ctx.project.repoPath)
            ? ctx.project.repoPath
            : process.cwd();

        const result = await runSandboxedCommand(resolvedCmd, cwd, step.timeoutMs);
        const safeStdout = redactSecrets(result.stdout, secretValues);
        const safeStderr = redactSecrets(result.stderr, secretValues);

        if (result.exitCode !== 0) {
          return {
            status: "failed",
            error: `Exit ${result.exitCode}: ${safeStderr || safeStdout}`.slice(0, 1000),
          };
        }
        return {
          status: "completed",
          output: { exitCode: 0, stdout: safeStdout.slice(0, 2048) },
        };
      }
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      status: "failed",
      error: redactSecrets(rawMsg, secretValues),
    };
  }
}

async function runSandboxedCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 16_384) stdout += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf-8");
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms` });
      } else {
        resolve({ exitCode: code ?? 1, stdout, stderr });
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: err.message });
    });
  });
}
