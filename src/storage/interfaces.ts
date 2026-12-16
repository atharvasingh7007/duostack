/**
 * storage/interfaces.ts
 *
 * Pluggable persistence, locking, pub/sub, and secrets abstractions.
 * Enables seamless execution in both:
 *   - Local OSS mode (--storage=local: partitioned JSONL/atomic files, zero external deps)
 *   - Cloud Prod mode (--storage=postgres: RDS/Container PostgreSQL + Redis/Valkey)
 */

import type {
  ApiKeyRecord,
  ClientSession,
  MigrationCheckpoint,
  ProjectRecord,
  ProjectStatus,
  SourceBinding,
  UserRecord,
} from "../schemas/project.schema.js";
import type {
  DLQItem,
  WorkflowDefinition,
  WorkflowRun,
} from "../schemas/workflow.schema.js";

// ─── Domain Errors ────────────────────────────────────────────────────────────

export class ConcurrencyConflictError extends Error {
  constructor(
    public readonly projectId: string,
    public readonly expectedVersion: number,
    public readonly actualVersion: number
  ) {
    super(
      `Concurrency conflict on project '${projectId}': expected version ${expectedVersion}, actual ${actualVersion}`
    );
    this.name = "ConcurrencyConflictError";
  }
}

export class ReadOnlyFenceError extends Error {
  constructor(
    public readonly projectId: string,
    public readonly status: ProjectStatus
  ) {
    super(`Project '${projectId}' is fenced in '${status}' mode and rejects mutations`);
    this.name = "ReadOnlyFenceError";
  }
}

// ─── Stored Event Envelope ────────────────────────────────────────────────────

export interface StoredEvent {
  globalSeq: number;
  eventId: string;
  projectId: string;
  version: number;
  eventType: string;
  timestamp: string;
  actor: string;
  taskId: string | null;
  runId: string | null;
  correlationId: string;
  idempotencyKey: string | null;
  schemaVersion: string;
  payload: Record<string, unknown>;
}

export interface AppendStoredEventInput {
  projectId: string;
  eventType: string;
  actor: string;
  taskId?: string | null;
  runId?: string | null;
  correlationId?: string;
  idempotencyKey?: string | null;
  expectedVersion?: number;
  payload: Record<string, unknown>;
  eventId?: string;
  timestamp?: string;
  schemaVersion?: string;
}

export interface AppendResult {
  event: StoredEvent;
  deduplicated: boolean;
}

// ─── Store Interfaces ─────────────────────────────────────────────────────────

export interface IEventStore {
  init(): Promise<void>;

  /**
   * Append an event to a project's partitioned event stream.
   * Enforces optimistic concurrency when expectedVersion is supplied,
   * and returns the existing event when idempotencyKey matches.
   */
  appendEvent(input: AppendStoredEventInput): Promise<AppendResult>;

  /**
   * Idempotent bulk insert used by `duostack migrate` — preserves globalSeq ordering
   * semantics while ignoring duplicates by eventId.
   */
  importEventsIdempotent(events: StoredEvent[]): Promise<{ inserted: number; skipped: number }>;

  getProjectVersion(projectId: string): Promise<number>;

  readProjectEvents(
    projectId: string,
    opts?: { afterVersion?: number; limit?: number; eventType?: string; taskId?: string; runId?: string }
  ): Promise<StoredEvent[]>;

  /**
   * Keyset-paginated stream reader (O(batch) memory) for online migration & archival.
   */
  readStreamFromSeq(
    afterGlobalSeq: number,
    limit: number,
    projectId?: string
  ): Promise<StoredEvent[]>;

  getStreamStats(projectId?: string): Promise<{
    count: number;
    maxGlobalSeq: number;
    maxProjectVersion: number;
  }>;
}

export interface IProjectStore {
  init(): Promise<void>;

  // Users
  createUser(user: UserRecord): Promise<UserRecord>;
  getUserById(userId: string): Promise<UserRecord | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;

  // Projects
  createProject(project: ProjectRecord): Promise<ProjectRecord>;
  getProject(projectId: string): Promise<ProjectRecord | null>;
  getProjectBySlug(ownerUserId: string, slug: string): Promise<ProjectRecord | null>;
  getProjectByRepoPath(ownerUserId: string, repoPath: string): Promise<ProjectRecord | null>;
  listProjectsByUser(userId: string): Promise<ProjectRecord[]>;
  listAllProjects(): Promise<ProjectRecord[]>;
  updateProjectStatus(projectId: string, status: ProjectStatus): Promise<ProjectRecord | null>;
  upsertProjectSource(projectId: string, source: SourceBinding): Promise<ProjectRecord | null>;
  removeProjectSource(projectId: string, sourceId: string): Promise<ProjectRecord | null>;

  // API Keys
  createApiKey(key: ApiKeyRecord): Promise<ApiKeyRecord>;
  getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  listApiKeys(userId: string, projectId?: string): Promise<ApiKeyRecord[]>;
  revokeApiKey(keyId: string, userId: string): Promise<boolean>;

  // Multi-chat / IDE Sessions
  upsertSession(session: ClientSession): Promise<ClientSession>;
  getSession(sessionId: string): Promise<ClientSession | null>;
  listSessions(userId: string, projectId?: string): Promise<ClientSession[]>;
}

export interface IWorkflowStore {
  init(): Promise<void>;

  saveWorkflow(workflow: WorkflowDefinition): Promise<WorkflowDefinition>;
  getWorkflow(projectId: string, workflowId: string): Promise<WorkflowDefinition | null>;
  listWorkflows(projectId: string): Promise<WorkflowDefinition[]>;
  listAllEnabledCronWorkflows(): Promise<WorkflowDefinition[]>;

  createRun(run: WorkflowRun): Promise<WorkflowRun>;
  getRun(projectId: string, runId: string): Promise<WorkflowRun | null>;
  getRunById(runId: string): Promise<WorkflowRun | null>;
  updateRun(run: WorkflowRun): Promise<WorkflowRun>;
  listRuns(
    projectId: string,
    opts?: { status?: string; limit?: number }
  ): Promise<WorkflowRun[]>;
  listActiveRuns(): Promise<WorkflowRun[]>;

  enqueueDLQ(item: DLQItem): Promise<DLQItem>;
  getDLQItem(projectId: string, dlqId: string): Promise<DLQItem | null>;
  listDLQ(projectId: string, includeReplayed?: boolean): Promise<DLQItem[]>;
  markDLQReplayed(projectId: string, dlqId: string, replayedRunId: string): Promise<boolean>;
}

export interface LockHandle {
  key: string;
  token: string;
  expiresAt: number;
}

export interface ILockProvider {
  acquireLock(key: string, ttlMs: number): Promise<LockHandle | null>;
  releaseLock(handle: LockHandle): Promise<boolean>;
  withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T>;
}

export interface IPubSubProvider {
  publish(channel: string, payload: Record<string, unknown>): Promise<void>;
  subscribe(channel: string, handler: (payload: Record<string, unknown>) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export interface ISecretsStore {
  setSecret(projectId: string, name: string, plaintext: string): Promise<void>;
  getSecret(projectId: string, name: string): Promise<string | null>;
  listSecretNames(projectId: string): Promise<string[]>;
  deleteSecret(projectId: string, name: string): Promise<boolean>;
}

export interface IMigrationStore {
  saveCheckpoint(cp: MigrationCheckpoint): Promise<void>;
  getCheckpoint(migrationId: string): Promise<MigrationCheckpoint | null>;
  listCheckpoints(): Promise<MigrationCheckpoint[]>;
}

export interface StorageHealth {
  ok: boolean;
  backend: "local" | "postgres";
  details: Record<string, unknown>;
}

export interface IStorageBundle {
  readonly backend: "local" | "postgres";
  readonly events: IEventStore;
  readonly projects: IProjectStore;
  readonly workflows: IWorkflowStore;
  readonly locks: ILockProvider;
  readonly pubsub: IPubSubProvider;
  readonly secrets: ISecretsStore;
  readonly migrations: IMigrationStore;

  init(): Promise<void>;
  healthCheck(): Promise<StorageHealth>;
  close(): Promise<void>;
}
