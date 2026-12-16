/**
 * schemas/project.schema.ts
 *
 * Multi-user, multi-project, and universal source binding models.
 * Allows one DuoStack Control Plane to run simultaneous isolated projects,
 * each binding its own AI agents, IDEs, webhooks, CI runners, and workers.
 */

import { z } from "zod";

// ─── Universal Source / Client Model ──────────────────────────────────────────

export const SourceKindSchema = z.enum([
  "mcp_client",   // Claude Desktop, Claude Code, Antigravity, Cursor, Windsurf
  "ide_plugin",   // VS Code, JetBrains, etc.
  "cli_worker",   // Shell / container / CI worker
  "webhook",      // GitHub, Alertmanager, Stripe, custom HTTP trigger
  "cron",         // Scheduled workflow trigger
  "llm_api",      // Direct model API executor (Anthropic, Gemini, OpenAI, Ollama)
  "human",        // Human operator approval gate
]);

export type SourceKind = z.infer<typeof SourceKindSchema>;

export const SourceCapabilitySchema = z.enum([
  "plan",
  "design",
  "architecture",
  "review",
  "integrate",
  "build",
  "test",
  "verify",
  "browser",
  "refactor",
  "debug",
  "http",
  "shell",
  "approve",
]);

export type SourceCapability = z.infer<typeof SourceCapabilitySchema>;

export interface SourceBinding {
  sourceId: string;                     // e.g. "claude", "antigravity", "cursor", "vscode-1"
  displayName: string;                  // e.g. "Claude Desktop (Architect)"
  kind: SourceKind;
  capabilities: SourceCapability[];
  priority: number;                     // lower = higher priority when routing capability
  fallbackSourceId: string | null;
  maxConcurrentLeases: number;
  enabled: boolean;
  metadata?: Record<string, string>;
}

export const SourceBindingSchema = z.object({
  sourceId: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  displayName: z.string().min(1).max(120),
  kind: SourceKindSchema,
  capabilities: z.array(SourceCapabilitySchema).min(1),
  priority: z.number().int().min(1).max(1000).default(10),
  fallbackSourceId: z.string().min(1).max(64).nullable().default(null),
  maxConcurrentLeases: z.number().int().min(1).max(100).default(3),
  enabled: z.boolean().default(true),
  metadata: z.record(z.string()).optional(),
});

// ─── User & Tenant Auth Model ─────────────────────────────────────────────────

export const UserRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export interface UserRecord {
  userId: string;
  email: string;
  displayName: string;
  passwordHash: string;                 // scrypt/pbkdf2 formatted hash
  role: UserRole;
  createdAt: string;                    // ISO 8601
  updatedAt: string;                    // ISO 8601
}

export const ApiKeyScopeSchema = z.enum([
  "projects:read",
  "projects:write",
  "events:read",
  "events:write",
  "workflows:read",
  "workflows:trigger",
  "workflows:approve",
  "admin",
]);

export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;

export interface ApiKeyRecord {
  keyId: string;
  userId: string;
  projectId: string | null;             // null = user-wide key, non-null = single-project key
  name: string;
  prefix: string;                       // first chars for UI display, e.g. "ds_live_9f2a"
  keyHash: string;                      // SHA-256 hex digest — never store raw key
  scopes: ApiKeyScope[];
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

// ─── Project Workspace Model ──────────────────────────────────────────────────

export const ProjectStatusSchema = z.enum([
  "active",
  "draining",                           // migration or maintenance read-only fence
  "read_only",
  "archived",
]);

export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export interface ProjectRecord {
  projectId: string;
  ownerUserId: string;
  slug: string;                         // URL-safe unique identifier per user
  name: string;
  description: string;
  repoPath: string | null;              // optional local filesystem repo path
  remoteUrl: string | null;             // optional git remote URL
  defaultBranch: string;
  status: ProjectStatus;
  maxConcurrentRuns: number;            // Fair-share scheduler quota
  sources: SourceBinding[];
  createdAt: string;
  updatedAt: string;
}

export const CreateProjectInputSchema = z.object({
  slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(""),
  repoPath: z.string().min(1).max(512).nullable().default(null),
  remoteUrl: z.string().url().nullable().default(null),
  defaultBranch: z.string().min(1).max(100).default("main"),
  maxConcurrentRuns: z.number().int().min(1).max(100).default(5),
  sources: z.array(SourceBindingSchema).optional(),
});

export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

// ─── Session Context (Multi-Chat Isolation) ───────────────────────────────────

export interface ClientSession {
  sessionId: string;
  userId: string;
  projectId: string;
  sourceId: string;                     // e.g. "claude-chat-1", "cursor-proj2"
  workspacePath: string | null;
  boundAt: string;
  lastSeenAt: string;
}

// ─── Migration Checkpoints ────────────────────────────────────────────────────

export const MigrationStatusSchema = z.enum([
  "pending",
  "backfilling",
  "draining",
  "delta_sync",
  "verifying",
  "completed",
  "failed_paused",
  "rolled_back",
]);

export type MigrationStatus = z.infer<typeof MigrationStatusSchema>;

export interface MigrationCheckpoint {
  migrationId: string;
  scopeType: "cluster" | "project";
  scopeId: string;                      // "*" for cluster, or projectId
  sourceBackend: string;
  targetBackend: string;
  status: MigrationStatus;
  lastGlobalSeq: number;
  eventsCopied: number;
  rollingSha256: string;
  batchSize: number;
  throttleMs: number;
  error: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ─── Default Sources Helper ───────────────────────────────────────────────────

export function defaultProjectSources(): SourceBinding[] {
  return [
    {
      sourceId: "claude",
      displayName: "Claude Desktop / Architect",
      kind: "mcp_client",
      capabilities: ["plan", "design", "architecture", "review", "integrate", "debug"],
      priority: 1,
      fallbackSourceId: "antigravity",
      maxConcurrentLeases: 3,
      enabled: true,
    },
    {
      sourceId: "antigravity",
      displayName: "Google Antigravity / Executor",
      kind: "mcp_client",
      capabilities: ["build", "test", "verify", "browser", "refactor", "shell"],
      priority: 1,
      fallbackSourceId: "claude",
      maxConcurrentLeases: 5,
      enabled: true,
    },
  ];
}
