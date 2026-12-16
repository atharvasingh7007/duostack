/**
 * storage/cloud/postgres-store.ts
 *
 * Production PostgreSQL + optional Redis storage backend (--storage=postgres).
 * Enforces:
 *   - Row-level locking on project status (fencing draining/read_only projects)
 *   - Strict optimistic concurrency via expectedVersion + UNIQUE (project_id, version)
 *   - Idempotent mutation dedup via UNIQUE (project_id, idempotency_key)
 *   - Index-backed keyset pagination for streaming online migrations
 */

import crypto from "node:crypto";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import type {
  ApiKeyRecord,
  ApiKeyScope,
  ClientSession,
  MigrationCheckpoint,
  MigrationStatus,
  ProjectRecord,
  ProjectStatus,
  SourceBinding,
  UserRecord,
  UserRole,
} from "../../schemas/project.schema.js";
import type {
  DLQItem,
  StepExecutionState,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepDef,
  WorkflowTrigger,
} from "../../schemas/workflow.schema.js";
import {
  ConcurrencyConflictError,
  ReadOnlyFenceError,
  type AppendResult,
  type AppendStoredEventInput,
  type IEventStore,
  type ILockProvider,
  type IMigrationStore,
  type IProjectStore,
  type IPubSubProvider,
  type ISecretsStore,
  type IStorageBundle,
  type IWorkflowStore,
  type StorageHealth,
  type StoredEvent,
} from "../interfaces.js";
import { LocalLockProvider, LocalPubSubProvider } from "../local/local-store.js";
import { decryptSecret, encryptSecret } from "../secrets.js";
import { runPostgresMigrations } from "./migrations.js";
import { RedisCoordinator } from "./redis-coordinator.js";

export interface PostgresStorageOptions {
  connectionString: string;
  redisUrl?: string;
  ssl?: boolean;
  maxConnections?: number;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function mapEventRow(row: Record<string, unknown>): StoredEvent {
  return {
    globalSeq: Number(row["global_seq"]),
    eventId: String(row["event_id"]),
    projectId: String(row["project_id"]),
    version: Number(row["version"]),
    eventType: String(row["event_type"]),
    timestamp: toIso(row["timestamp"]),
    actor: String(row["actor"]),
    taskId: row["task_id"] ? String(row["task_id"]) : null,
    runId: row["run_id"] ? String(row["run_id"]) : null,
    correlationId: String(row["correlation_id"]),
    idempotencyKey: row["idempotency_key"] ? String(row["idempotency_key"]) : null,
    schemaVersion: String(row["schema_version"]),
    payload: (row["payload_json"] as Record<string, unknown>) ?? {},
  };
}

function mapProjectRow(row: Record<string, unknown>): ProjectRecord {
  return {
    projectId: String(row["project_id"]),
    ownerUserId: String(row["owner_user_id"]),
    slug: String(row["slug"]),
    name: String(row["name"]),
    description: String(row["description"] ?? ""),
    repoPath: row["repo_path"] ? String(row["repo_path"]) : null,
    remoteUrl: row["remote_url"] ? String(row["remote_url"]) : null,
    defaultBranch: String(row["default_branch"] ?? "main"),
    status: row["status"] as ProjectStatus,
    maxConcurrentRuns: Number(row["max_concurrent_runs"] ?? 5),
    sources: (row["sources_json"] as SourceBinding[]) ?? [],
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  };
}

function mapRunRow(row: Record<string, unknown>): WorkflowRun {
  return {
    runId: String(row["run_id"]),
    workflowId: String(row["workflow_id"]),
    projectId: String(row["project_id"]),
    triggeredBy: String(row["triggered_by"]),
    triggerPayload: (row["trigger_payload"] as Record<string, unknown>) ?? {},
    correlationId: String(row["correlation_id"]),
    idempotencyKey: row["idempotency_key"] ? String(row["idempotency_key"]) : null,
    status: row["status"] as WorkflowRunStatus,
    steps: (row["steps_json"] as Record<string, StepExecutionState>) ?? {},
    createdAt: toIso(row["created_at"]),
    startedAt: row["started_at"] ? toIso(row["started_at"]) : null,
    completedAt: row["completed_at"] ? toIso(row["completed_at"]) : null,
    error: row["error"] ? String(row["error"]) : null,
  };
}

export class PostgresStorageBundle implements IStorageBundle {
  readonly backend = "postgres" as const;
  readonly locks: ILockProvider;
  readonly pubsub: IPubSubProvider;

  private readonly pool: Pool;
  private readonly redis: RedisCoordinator | null;
  private initialized = false;

  readonly events: IEventStore;
  readonly projects: IProjectStore;
  readonly workflows: IWorkflowStore;
  readonly secrets: ISecretsStore;
  readonly migrations: IMigrationStore;

  constructor(opts: PostgresStorageOptions) {
    const poolConfig: PoolConfig = {
      connectionString: opts.connectionString,
      max: opts.maxConnections ?? 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    };
    if (opts.ssl) {
      poolConfig.ssl = { rejectUnauthorized: false };
    }

    this.pool = new Pool(poolConfig);

    if (opts.redisUrl) {
      this.redis = new RedisCoordinator(opts.redisUrl);
      this.locks = this.redis;
      this.pubsub = this.redis;
    } else {
      this.redis = null;
      this.locks = new LocalLockProvider();
      this.pubsub = new LocalPubSubProvider();
    }

    this.events = this.createEventStoreAdapter();
    this.projects = this.createProjectStoreAdapter();
    this.workflows = this.createWorkflowStoreAdapter();
    this.secrets = this.createSecretsStoreAdapter();
    this.migrations = this.createMigrationStoreAdapter();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await runPostgresMigrations(this.pool);
    if (this.redis) {
      await this.redis.init();
    }
    this.initialized = true;
  }

  async healthCheck(): Promise<StorageHealth> {
    try {
      await this.pool.query("SELECT 1");
      const redisOk = this.redis ? await this.redis.ping() : true;
      return {
        ok: redisOk,
        backend: "postgres",
        details: {
          postgres: "ok",
          redis: this.redis ? (redisOk ? "ok" : "error") : "not_configured",
        },
      };
    } catch (err) {
      return {
        ok: false,
        backend: "postgres",
        details: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async close(): Promise<void> {
    if (this.redis) {
      await this.redis.close();
    } else {
      await this.pubsub.close();
    }
    await this.pool.end();
  }

  // ─── Event Store ───────────────────────────────────────────────────────────

  private createEventStoreAdapter(): IEventStore {
    return {
      init: async () => this.init(),

      appendEvent: async (input: AppendStoredEventInput): Promise<AppendResult> => {
        await this.init();
        const client: PoolClient = await this.pool.connect();
        try {
          await client.query("BEGIN");

          // Lock parent project row to serialize per-project version numbers & check fencing
          const projRes = await client.query<{ status: ProjectStatus }>(
            "SELECT status FROM projects WHERE project_id = $1 FOR UPDATE",
            [input.projectId]
          );
          const projStatus = projRes.rows[0]?.status;
          if (projStatus === "draining" || projStatus === "read_only") {
            throw new ReadOnlyFenceError(input.projectId, projStatus);
          }

          if (input.idempotencyKey) {
            const existing = await client.query<Record<string, unknown>>(
              "SELECT * FROM events WHERE project_id = $1 AND idempotency_key = $2 LIMIT 1",
              [input.projectId, input.idempotencyKey]
            );
            if (existing.rows[0]) {
              await client.query("COMMIT");
              return { event: mapEventRow(existing.rows[0]), deduplicated: true };
            }
          }

          const verRes = await client.query<{ max_ver: number }>(
            "SELECT COALESCE(MAX(version), 0) AS max_ver FROM events WHERE project_id = $1",
            [input.projectId]
          );
          const currentVersion = Number(verRes.rows[0]?.max_ver ?? 0);

          if (
            input.expectedVersion !== undefined &&
            input.expectedVersion !== currentVersion
          ) {
            throw new ConcurrencyConflictError(
              input.projectId,
              input.expectedVersion,
              currentVersion
            );
          }

          const nextVersion = currentVersion + 1;
          const eventId = input.eventId ?? crypto.randomUUID();
          const timestamp = input.timestamp ?? new Date().toISOString();
          const correlationId = input.correlationId ?? crypto.randomUUID();
          const schemaVersion = input.schemaVersion ?? "2.0";

          const insertRes = await client.query<Record<string, unknown>>(
            `INSERT INTO events (
               event_id, project_id, version, event_type, timestamp,
               actor, task_id, run_id, correlation_id, idempotency_key,
               schema_version, payload_json
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             RETURNING *`,
            [
              eventId,
              input.projectId,
              nextVersion,
              input.eventType,
              timestamp,
              input.actor,
              input.taskId ?? null,
              input.runId ?? null,
              correlationId,
              input.idempotencyKey ?? null,
              schemaVersion,
              JSON.stringify(input.payload),
            ]
          );

          await client.query("COMMIT");
          return { event: mapEventRow(insertRes.rows[0]!), deduplicated: false };
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      },

      importEventsIdempotent: async (events: StoredEvent[]) => {
        await this.init();
        if (events.length === 0) return { inserted: 0, skipped: 0 };

        const client = await this.pool.connect();
        let inserted = 0;
        let skipped = 0;
        try {
          await client.query("BEGIN");
          for (const ev of events) {
            const res = await client.query(
              `INSERT INTO events (
                 global_seq, event_id, project_id, version, event_type, timestamp,
                 actor, task_id, run_id, correlation_id, idempotency_key,
                 schema_version, payload_json
               )
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
               ON CONFLICT (event_id) DO NOTHING`,
              [
                ev.globalSeq,
                ev.eventId,
                ev.projectId,
                ev.version,
                ev.eventType,
                ev.timestamp,
                ev.actor,
                ev.taskId,
                ev.runId,
                ev.correlationId,
                ev.idempotencyKey,
                ev.schemaVersion,
                JSON.stringify(ev.payload),
              ]
            );
            if ((res.rowCount ?? 0) > 0) inserted++;
            else skipped++;
          }
          // Keep BIGSERIAL sequence ahead of imported global_seq values
          await client.query(
            `SELECT setval(pg_get_serial_sequence('events', 'global_seq'),
              COALESCE((SELECT MAX(global_seq) FROM events), 1), true)`
          );
          await client.query("COMMIT");
          return { inserted, skipped };
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      },

      getProjectVersion: async (projectId) => {
        await this.init();
        const res = await this.pool.query<{ max_ver: number }>(
          "SELECT COALESCE(MAX(version), 0) AS max_ver FROM events WHERE project_id = $1",
          [projectId]
        );
        return Number(res.rows[0]?.max_ver ?? 0);
      },

      readProjectEvents: async (projectId, opts = {}) => {
        await this.init();
        const clauses: string[] = ["project_id = $1"];
        const params: unknown[] = [projectId];

        if (opts.afterVersion !== undefined) {
          params.push(opts.afterVersion);
          clauses.push(`version > $${params.length}`);
        }
        if (opts.eventType) {
          params.push(opts.eventType);
          clauses.push(`event_type = $${params.length}`);
        }
        if (opts.taskId) {
          params.push(opts.taskId);
          clauses.push(`task_id = $${params.length}`);
        }
        if (opts.runId) {
          params.push(opts.runId);
          clauses.push(`run_id = $${params.length}`);
        }

        let sql = `SELECT * FROM events WHERE ${clauses.join(" AND ")} ORDER BY version ASC`;
        if (opts.limit !== undefined && opts.limit > 0) {
          params.push(opts.limit);
          sql += ` LIMIT $${params.length}`;
        }

        const res = await this.pool.query<Record<string, unknown>>(sql, params);
        return res.rows.map(mapEventRow);
      },

      readStreamFromSeq: async (afterGlobalSeq, limit, projectId) => {
        await this.init();
        const params: unknown[] = [afterGlobalSeq, limit];
        const sql = projectId
          ? `SELECT * FROM events WHERE global_seq > $1 AND project_id = $3 ORDER BY global_seq ASC LIMIT $2`
          : `SELECT * FROM events WHERE global_seq > $1 ORDER BY global_seq ASC LIMIT $2`;
        if (projectId) params.push(projectId);

        const res = await this.pool.query<Record<string, unknown>>(sql, params);
        return res.rows.map(mapEventRow);
      },

      getStreamStats: async (projectId) => {
        await this.init();
        const sql = projectId
          ? `SELECT COUNT(*)::int AS cnt, COALESCE(MAX(global_seq),0)::bigint AS max_seq,
             COALESCE(MAX(version),0)::int AS max_ver FROM events WHERE project_id = $1`
          : `SELECT COUNT(*)::int AS cnt, COALESCE(MAX(global_seq),0)::bigint AS max_seq,
             COALESCE(MAX(version),0)::int AS max_ver FROM events`;
        const res = await this.pool.query<{ cnt: number; max_seq: string; max_ver: number }>(
          sql,
          projectId ? [projectId] : []
        );
        const row = res.rows[0];
        return {
          count: Number(row?.cnt ?? 0),
          maxGlobalSeq: Number(row?.max_seq ?? 0),
          maxProjectVersion: Number(row?.max_ver ?? 0),
        };
      },
    };
  }

  // ─── Project Store ─────────────────────────────────────────────────────────

  private createProjectStoreAdapter(): IProjectStore {
    return {
      init: async () => this.init(),

      createUser: async (user: UserRecord) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO users (user_id, email, display_name, password_hash, role, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            user.userId,
            user.email.toLowerCase(),
            user.displayName,
            user.passwordHash,
            user.role,
            user.createdAt,
            user.updatedAt,
          ]
        );
        return user;
      },

      getUserById: async (userId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM users WHERE user_id = $1",
          [userId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          userId: String(r["user_id"]),
          email: String(r["email"]),
          displayName: String(r["display_name"]),
          passwordHash: String(r["password_hash"]),
          role: r["role"] as UserRole,
          createdAt: toIso(r["created_at"]),
          updatedAt: toIso(r["updated_at"]),
        };
      },

      getUserByEmail: async (email) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM users WHERE email = $1",
          [email.toLowerCase()]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          userId: String(r["user_id"]),
          email: String(r["email"]),
          displayName: String(r["display_name"]),
          passwordHash: String(r["password_hash"]),
          role: r["role"] as UserRole,
          createdAt: toIso(r["created_at"]),
          updatedAt: toIso(r["updated_at"]),
        };
      },

      createProject: async (p: ProjectRecord) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          `INSERT INTO projects (
             project_id, owner_user_id, slug, name, description,
             repo_path, remote_url, default_branch, status,
             max_concurrent_runs, sources_json, created_at, updated_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           RETURNING *`,
          [
            p.projectId,
            p.ownerUserId,
            p.slug,
            p.name,
            p.description,
            p.repoPath,
            p.remoteUrl,
            p.defaultBranch,
            p.status,
            p.maxConcurrentRuns,
            JSON.stringify(p.sources),
            p.createdAt,
            p.updatedAt,
          ]
        );
        return mapProjectRow(res.rows[0]!);
      },

      getProject: async (projectId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM projects WHERE project_id = $1",
          [projectId]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      getProjectBySlug: async (ownerUserId, slug) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM projects WHERE owner_user_id = $1 AND slug = $2",
          [ownerUserId, slug]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      getProjectByRepoPath: async (ownerUserId, repoPath) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM projects WHERE owner_user_id = $1 AND LOWER(repo_path) = LOWER($2)",
          [ownerUserId, repoPath]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      listProjectsByUser: async (userId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM projects WHERE owner_user_id = $1 ORDER BY created_at DESC",
          [userId]
        );
        return res.rows.map(mapProjectRow);
      },

      listAllProjects: async () => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM projects ORDER BY created_at DESC"
        );
        return res.rows.map(mapProjectRow);
      },

      updateProjectStatus: async (projectId, status) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          `UPDATE projects SET status = $2, updated_at = NOW()
           WHERE project_id = $1 RETURNING *`,
          [projectId, status]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      upsertProjectSource: async (projectId, source) => {
        await this.init();
        const current = await this.projects.getProject(projectId);
        if (!current) return null;
        const sources = current.sources.filter((s) => s.sourceId !== source.sourceId);
        sources.push(source);
        const res = await this.pool.query<Record<string, unknown>>(
          `UPDATE projects SET sources_json = $2, updated_at = NOW()
           WHERE project_id = $1 RETURNING *`,
          [projectId, JSON.stringify(sources)]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      removeProjectSource: async (projectId, sourceId) => {
        await this.init();
        const current = await this.projects.getProject(projectId);
        if (!current) return null;
        const sources = current.sources.filter((s) => s.sourceId !== sourceId);
        const res = await this.pool.query<Record<string, unknown>>(
          `UPDATE projects SET sources_json = $2, updated_at = NOW()
           WHERE project_id = $1 RETURNING *`,
          [projectId, JSON.stringify(sources)]
        );
        return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
      },

      createApiKey: async (k: ApiKeyRecord) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO api_keys (
             key_id, user_id, project_id, name, prefix, key_hash,
             scopes_json, created_at, expires_at, revoked_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            k.keyId,
            k.userId,
            k.projectId,
            k.name,
            k.prefix,
            k.keyHash,
            JSON.stringify(k.scopes),
            k.createdAt,
            k.expiresAt,
            k.revokedAt,
          ]
        );
        return k;
      },

      getApiKeyByHash: async (keyHash) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM api_keys WHERE key_hash = $1",
          [keyHash]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          keyId: String(r["key_id"]),
          userId: String(r["user_id"]),
          projectId: r["project_id"] ? String(r["project_id"]) : null,
          name: String(r["name"]),
          prefix: String(r["prefix"]),
          keyHash: String(r["key_hash"]),
          scopes: (r["scopes_json"] as ApiKeyScope[]) ?? [],
          createdAt: toIso(r["created_at"]),
          expiresAt: r["expires_at"] ? toIso(r["expires_at"]) : null,
          revokedAt: r["revoked_at"] ? toIso(r["revoked_at"]) : null,
        };
      },

      listApiKeys: async (userId, projectId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          projectId
            ? "SELECT * FROM api_keys WHERE user_id = $1 AND project_id = $2 ORDER BY created_at DESC"
            : "SELECT * FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC",
          projectId ? [userId, projectId] : [userId]
        );
        return res.rows.map((r) => ({
          keyId: String(r["key_id"]),
          userId: String(r["user_id"]),
          projectId: r["project_id"] ? String(r["project_id"]) : null,
          name: String(r["name"]),
          prefix: String(r["prefix"]),
          keyHash: String(r["key_hash"]),
          scopes: (r["scopes_json"] as ApiKeyScope[]) ?? [],
          createdAt: toIso(r["created_at"]),
          expiresAt: r["expires_at"] ? toIso(r["expires_at"]) : null,
          revokedAt: r["revoked_at"] ? toIso(r["revoked_at"]) : null,
        }));
      },

      revokeApiKey: async (keyId, userId) => {
        await this.init();
        const res = await this.pool.query(
          "UPDATE api_keys SET revoked_at = NOW() WHERE key_id = $1 AND user_id = $2",
          [keyId, userId]
        );
        return (res.rowCount ?? 0) > 0;
      },

      upsertSession: async (s: ClientSession) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO client_sessions (session_id, user_id, project_id, source_id, workspace_path, bound_at, last_seen_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (session_id) DO UPDATE SET
             project_id = EXCLUDED.project_id,
             source_id = EXCLUDED.source_id,
             workspace_path = EXCLUDED.workspace_path,
             last_seen_at = EXCLUDED.last_seen_at`,
          [s.sessionId, s.userId, s.projectId, s.sourceId, s.workspacePath, s.boundAt, s.lastSeenAt]
        );
        return s;
      },

      getSession: async (sessionId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM client_sessions WHERE session_id = $1",
          [sessionId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          sessionId: String(r["session_id"]),
          userId: String(r["user_id"]),
          projectId: String(r["project_id"]),
          sourceId: String(r["source_id"]),
          workspacePath: r["workspace_path"] ? String(r["workspace_path"]) : null,
          boundAt: toIso(r["bound_at"]),
          lastSeenAt: toIso(r["last_seen_at"]),
        };
      },

      listSessions: async (userId, projectId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          projectId
            ? "SELECT * FROM client_sessions WHERE user_id = $1 AND project_id = $2 ORDER BY last_seen_at DESC"
            : "SELECT * FROM client_sessions WHERE user_id = $1 ORDER BY last_seen_at DESC",
          projectId ? [userId, projectId] : [userId]
        );
        return res.rows.map((r) => ({
          sessionId: String(r["session_id"]),
          userId: String(r["user_id"]),
          projectId: String(r["project_id"]),
          sourceId: String(r["source_id"]),
          workspacePath: r["workspace_path"] ? String(r["workspace_path"]) : null,
          boundAt: toIso(r["bound_at"]),
          lastSeenAt: toIso(r["last_seen_at"]),
        }));
      },
    };
  }

  // ─── Workflow Store ────────────────────────────────────────────────────────

  private createWorkflowStoreAdapter(): IWorkflowStore {
    return {
      init: async () => this.init(),

      saveWorkflow: async (wf: WorkflowDefinition) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO workflow_definitions (
             project_id, workflow_id, name, description, version,
             enabled, concurrency_limit, triggers_json, steps_json, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (project_id, workflow_id) DO UPDATE SET
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             version = EXCLUDED.version,
             enabled = EXCLUDED.enabled,
             concurrency_limit = EXCLUDED.concurrency_limit,
             triggers_json = EXCLUDED.triggers_json,
             steps_json = EXCLUDED.steps_json,
             updated_at = EXCLUDED.updated_at`,
          [
            wf.projectId,
            wf.workflowId,
            wf.name,
            wf.description,
            wf.version,
            wf.enabled,
            wf.concurrencyLimit,
            JSON.stringify(wf.triggers),
            JSON.stringify(wf.steps),
            wf.createdAt,
            wf.updatedAt,
          ]
        );
        return wf;
      },

      getWorkflow: async (projectId, workflowId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM workflow_definitions WHERE project_id = $1 AND workflow_id = $2",
          [projectId, workflowId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          projectId: String(r["project_id"]),
          workflowId: String(r["workflow_id"]),
          name: String(r["name"]),
          description: String(r["description"]),
          version: Number(r["version"]),
          enabled: Boolean(r["enabled"]),
          concurrencyLimit: Number(r["concurrency_limit"]),
          triggers: (r["triggers_json"] as WorkflowTrigger[]) ?? [],
          steps: (r["steps_json"] as WorkflowStepDef[]) ?? [],
          createdAt: toIso(r["created_at"]),
          updatedAt: toIso(r["updated_at"]),
        };
      },

      listWorkflows: async (projectId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM workflow_definitions WHERE project_id = $1 ORDER BY updated_at DESC",
          [projectId]
        );
        return res.rows.map((r) => ({
          projectId: String(r["project_id"]),
          workflowId: String(r["workflow_id"]),
          name: String(r["name"]),
          description: String(r["description"]),
          version: Number(r["version"]),
          enabled: Boolean(r["enabled"]),
          concurrencyLimit: Number(r["concurrency_limit"]),
          triggers: (r["triggers_json"] as WorkflowTrigger[]) ?? [],
          steps: (r["steps_json"] as WorkflowStepDef[]) ?? [],
          createdAt: toIso(r["created_at"]),
          updatedAt: toIso(r["updated_at"]),
        }));
      },

      listAllEnabledCronWorkflows: async () => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          `SELECT * FROM workflow_definitions
           WHERE enabled = TRUE AND triggers_json::text LIKE '%"type":"cron"%'`
        );
        return res.rows.map((r) => ({
          projectId: String(r["project_id"]),
          workflowId: String(r["workflow_id"]),
          name: String(r["name"]),
          description: String(r["description"]),
          version: Number(r["version"]),
          enabled: Boolean(r["enabled"]),
          concurrencyLimit: Number(r["concurrency_limit"]),
          triggers: (r["triggers_json"] as WorkflowTrigger[]) ?? [],
          steps: (r["steps_json"] as WorkflowStepDef[]) ?? [],
          createdAt: toIso(r["created_at"]),
          updatedAt: toIso(r["updated_at"]),
        }));
      },

      createRun: async (run: WorkflowRun) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO workflow_runs (
             run_id, workflow_id, project_id, triggered_by, trigger_payload,
             correlation_id, idempotency_key, status, steps_json, created_at,
             started_at, completed_at, error
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            run.runId,
            run.workflowId,
            run.projectId,
            run.triggeredBy,
            JSON.stringify(run.triggerPayload),
            run.correlationId,
            run.idempotencyKey,
            run.status,
            JSON.stringify(run.steps),
            run.createdAt,
            run.startedAt,
            run.completedAt,
            run.error,
          ]
        );
        return run;
      },

      getRun: async (projectId, runId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM workflow_runs WHERE project_id = $1 AND run_id = $2",
          [projectId, runId]
        );
        return res.rows[0] ? mapRunRow(res.rows[0]) : null;
      },

      getRunById: async (runId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM workflow_runs WHERE run_id = $1",
          [runId]
        );
        return res.rows[0] ? mapRunRow(res.rows[0]) : null;
      },

      updateRun: async (run: WorkflowRun) => {
        await this.init();
        await this.pool.query(
          `UPDATE workflow_runs SET
             status = $2, steps_json = $3, started_at = $4,
             completed_at = $5, error = $6
           WHERE run_id = $1`,
          [
            run.runId,
            run.status,
            JSON.stringify(run.steps),
            run.startedAt,
            run.completedAt,
            run.error,
          ]
        );
        return run;
      },

      listRuns: async (projectId, opts = {}) => {
        await this.init();
        const params: unknown[] = [projectId];
        let sql = "SELECT * FROM workflow_runs WHERE project_id = $1";
        if (opts.status) {
          params.push(opts.status);
          sql += ` AND status = $${params.length}`;
        }
        sql += " ORDER BY created_at DESC";
        if (opts.limit) {
          params.push(opts.limit);
          sql += ` LIMIT $${params.length}`;
        }
        const res = await this.pool.query<Record<string, unknown>>(sql, params);
        return res.rows.map(mapRunRow);
      },

      listActiveRuns: async () => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM workflow_runs WHERE status IN ('queued','running','awaiting_approval') ORDER BY created_at ASC"
        );
        return res.rows.map(mapRunRow);
      },

      enqueueDLQ: async (item: DLQItem) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO dlq_items (
             dlq_id, project_id, run_id, workflow_id, step_id,
             error, attempts, payload_snapshot, created_at, replayed_at, replayed_run_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            item.dlqId,
            item.projectId,
            item.runId,
            item.workflowId,
            item.stepId,
            item.error,
            item.attempts,
            JSON.stringify(item.payloadSnapshot),
            item.createdAt,
            item.replayedAt,
            item.replayedRunId,
          ]
        );
        return item;
      },

      getDLQItem: async (projectId, dlqId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM dlq_items WHERE project_id = $1 AND dlq_id = $2",
          [projectId, dlqId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          dlqId: String(r["dlq_id"]),
          projectId: String(r["project_id"]),
          runId: String(r["run_id"]),
          workflowId: String(r["workflow_id"]),
          stepId: String(r["step_id"]),
          error: String(r["error"]),
          attempts: Number(r["attempts"]),
          payloadSnapshot: (r["payload_snapshot"] as Record<string, unknown>) ?? {},
          createdAt: toIso(r["created_at"]),
          replayedAt: r["replayed_at"] ? toIso(r["replayed_at"]) : null,
          replayedRunId: r["replayed_run_id"] ? String(r["replayed_run_id"]) : null,
        };
      },

      listDLQ: async (projectId, includeReplayed = false) => {
        await this.init();
        const sql = includeReplayed
          ? "SELECT * FROM dlq_items WHERE project_id = $1 ORDER BY created_at DESC"
          : "SELECT * FROM dlq_items WHERE project_id = $1 AND replayed_at IS NULL ORDER BY created_at DESC";
        const res = await this.pool.query<Record<string, unknown>>(sql, [projectId]);
        return res.rows.map((r) => ({
          dlqId: String(r["dlq_id"]),
          projectId: String(r["project_id"]),
          runId: String(r["run_id"]),
          workflowId: String(r["workflow_id"]),
          stepId: String(r["step_id"]),
          error: String(r["error"]),
          attempts: Number(r["attempts"]),
          payloadSnapshot: (r["payload_snapshot"] as Record<string, unknown>) ?? {},
          createdAt: toIso(r["created_at"]),
          replayedAt: r["replayed_at"] ? toIso(r["replayed_at"]) : null,
          replayedRunId: r["replayed_run_id"] ? String(r["replayed_run_id"]) : null,
        }));
      },

      markDLQReplayed: async (projectId, dlqId, replayedRunId) => {
        await this.init();
        const res = await this.pool.query(
          `UPDATE dlq_items SET replayed_at = NOW(), replayed_run_id = $3
           WHERE project_id = $1 AND dlq_id = $2`,
          [projectId, dlqId, replayedRunId]
        );
        return (res.rowCount ?? 0) > 0;
      },
    };
  }

  // ─── Secrets Store ─────────────────────────────────────────────────────────

  private createSecretsStoreAdapter(): ISecretsStore {
    return {
      setSecret: async (projectId, name, plaintext) => {
        await this.init();
        const enc = encryptSecret(plaintext, projectId, name);
        await this.pool.query(
          `INSERT INTO project_secrets (project_id, name, ciphertext, iv, auth_tag, updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (project_id, name) DO UPDATE SET
             ciphertext = EXCLUDED.ciphertext,
             iv = EXCLUDED.iv,
             auth_tag = EXCLUDED.auth_tag,
             updated_at = NOW()`,
          [projectId, name, enc.ciphertext, enc.iv, enc.authTag]
        );
      },

      getSecret: async (projectId, name) => {
        await this.init();
        const res = await this.pool.query<{ ciphertext: string; iv: string; auth_tag: string }>(
          "SELECT ciphertext, iv, auth_tag FROM project_secrets WHERE project_id = $1 AND name = $2",
          [projectId, name]
        );
        const r = res.rows[0];
        if (!r) return null;
        return decryptSecret(
          { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag },
          projectId,
          name
        );
      },

      listSecretNames: async (projectId) => {
        await this.init();
        const res = await this.pool.query<{ name: string }>(
          "SELECT name FROM project_secrets WHERE project_id = $1 ORDER BY name ASC",
          [projectId]
        );
        return res.rows.map((r) => r.name);
      },

      deleteSecret: async (projectId, name) => {
        await this.init();
        const res = await this.pool.query(
          "DELETE FROM project_secrets WHERE project_id = $1 AND name = $2",
          [projectId, name]
        );
        return (res.rowCount ?? 0) > 0;
      },
    };
  }

  // ─── Migration Store ───────────────────────────────────────────────────────

  private createMigrationStoreAdapter(): IMigrationStore {
    return {
      saveCheckpoint: async (cp: MigrationCheckpoint) => {
        await this.init();
        await this.pool.query(
          `INSERT INTO migration_checkpoints (
             migration_id, scope_type, scope_id, source_backend, target_backend,
             status, last_global_seq, events_copied, rolling_sha256,
             batch_size, throttle_ms, error, started_at, updated_at, completed_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (migration_id) DO UPDATE SET
             status = EXCLUDED.status,
             last_global_seq = EXCLUDED.last_global_seq,
             events_copied = EXCLUDED.events_copied,
             rolling_sha256 = EXCLUDED.rolling_sha256,
             error = EXCLUDED.error,
             updated_at = EXCLUDED.updated_at,
             completed_at = EXCLUDED.completed_at`,
          [
            cp.migrationId,
            cp.scopeType,
            cp.scopeId,
            cp.sourceBackend,
            cp.targetBackend,
            cp.status,
            cp.lastGlobalSeq,
            cp.eventsCopied,
            cp.rollingSha256,
            cp.batchSize,
            cp.throttleMs,
            cp.error,
            cp.startedAt,
            cp.updatedAt,
            cp.completedAt,
          ]
        );
      },

      getCheckpoint: async (migrationId) => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM migration_checkpoints WHERE migration_id = $1",
          [migrationId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          migrationId: String(r["migration_id"]),
          scopeType: r["scope_type"] as "cluster" | "project",
          scopeId: String(r["scope_id"]),
          sourceBackend: String(r["source_backend"]),
          targetBackend: String(r["target_backend"]),
          status: r["status"] as MigrationStatus,
          lastGlobalSeq: Number(r["last_global_seq"]),
          eventsCopied: Number(r["events_copied"]),
          rollingSha256: String(r["rolling_sha256"]),
          batchSize: Number(r["batch_size"]),
          throttleMs: Number(r["throttle_ms"]),
          error: r["error"] ? String(r["error"]) : null,
          startedAt: toIso(r["started_at"]),
          updatedAt: toIso(r["updated_at"]),
          completedAt: r["completed_at"] ? toIso(r["completed_at"]) : null,
        };
      },

      listCheckpoints: async () => {
        await this.init();
        const res = await this.pool.query<Record<string, unknown>>(
          "SELECT * FROM migration_checkpoints ORDER BY started_at DESC"
        );
        return res.rows.map((r) => ({
          migrationId: String(r["migration_id"]),
          scopeType: r["scope_type"] as "cluster" | "project",
          scopeId: String(r["scope_id"]),
          sourceBackend: String(r["source_backend"]),
          targetBackend: String(r["target_backend"]),
          status: r["status"] as MigrationStatus,
          lastGlobalSeq: Number(r["last_global_seq"]),
          eventsCopied: Number(r["events_copied"]),
          rollingSha256: String(r["rolling_sha256"]),
          batchSize: Number(r["batch_size"]),
          throttleMs: Number(r["throttle_ms"]),
          error: r["error"] ? String(r["error"]) : null,
          startedAt: toIso(r["started_at"]),
          updatedAt: toIso(r["updated_at"]),
          completedAt: r["completed_at"] ? toIso(r["completed_at"]) : null,
        }));
      },
    };
  }
}
