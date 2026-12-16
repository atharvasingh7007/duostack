/**
 * storage/local/local-store.ts
 *
 * Zero-dependency, multi-tenant local persistence engine (--storage=local).
 * Designed for instant OSS developer onboarding and weak/low-RAM hardware:
 *   - Append-only streaming JSONL with monotonic globalSeq + per-project version
 *   - Per-project optimistic concurrency (expectedVersion) & Idempotency-Key dedup
 *   - Atomic registry persistence (tmp -> fsync -> rename with Windows NTFS retry)
 *   - Streaming keyset reads (O(batch) memory regardless of log size)
 *   - AES-256-GCM encrypted secrets per project
 */

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type {
  ApiKeyRecord,
  ClientSession,
  MigrationCheckpoint,
  ProjectRecord,
  ProjectStatus,
  SourceBinding,
  UserRecord,
} from "../../schemas/project.schema.js";
import type {
  DLQItem,
  WorkflowDefinition,
  WorkflowRun,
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
  type LockHandle,
  type StorageHealth,
  type StoredEvent,
} from "../interfaces.js";
import { decryptSecret, encryptSecret, type EncryptedPayload } from "../secrets.js";

// ─── Local Registry Shape ─────────────────────────────────────────────────────

interface RegistryState {
  users: Record<string, UserRecord>;
  projects: Record<string, ProjectRecord>;
  apiKeysByHash: Record<string, ApiKeyRecord>;
  sessions: Record<string, ClientSession>;
  workflows: Record<string, WorkflowDefinition>; // key: `${projectId}:${workflowId}`
  runs: Record<string, WorkflowRun>;             // key: runId
  dlq: Record<string, DLQItem>;                  // key: dlqId
  secrets: Record<string, Record<string, EncryptedPayload>>; // projectId -> name -> enc
  migrations: Record<string, MigrationCheckpoint>;
}

function emptyRegistry(): RegistryState {
  return {
    users: {},
    projects: {},
    apiKeysByHash: {},
    sessions: {},
    workflows: {},
    runs: {},
    dlq: {},
    secrets: {},
    migrations: {},
  };
}

// ─── Atomic File Write (Windows + POSIX safe) ─────────────────────────────────

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fsPromises.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;

  const fd = await fsPromises.open(tmpPath, "w");
  try {
    await fd.writeFile(content, "utf-8");
    await fd.sync();
  } finally {
    await fd.close();
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsPromises.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      await fsPromises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}

// ─── Local Lock & PubSub Providers ────────────────────────────────────────────

export class LocalLockProvider implements ILockProvider {
  private locks = new Map<string, { token: string; expiresAt: number }>();

  async acquireLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = crypto.randomUUID();
    const expiresAt = now + ttlMs;
    this.locks.set(key, { token, expiresAt });
    return { key, token, expiresAt };
  }

  async releaseLock(handle: LockHandle): Promise<boolean> {
    const existing = this.locks.get(handle.key);
    if (!existing || existing.token !== handle.token) {
      return false;
    }
    this.locks.delete(handle.key);
    return true;
  }

  async withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + Math.min(ttlMs, 10_000);
    let handle = await this.acquireLock(key, ttlMs);
    while (!handle && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
      handle = await this.acquireLock(key, ttlMs);
    }
    if (!handle) {
      throw new Error(`Failed to acquire local lock '${key}' within timeout`);
    }
    try {
      return await fn();
    } finally {
      await this.releaseLock(handle);
    }
  }
}

export class LocalPubSubProvider implements IPubSubProvider {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  async publish(channel: string, payload: Record<string, unknown>): Promise<void> {
    this.emitter.emit(channel, payload);
  }

  async subscribe(
    channel: string,
    handler: (payload: Record<string, unknown>) => void
  ): Promise<() => Promise<void>> {
    this.emitter.on(channel, handler);
    return async () => {
      this.emitter.off(channel, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

// ─── Local Storage Bundle ─────────────────────────────────────────────────────

export class LocalStorageBundle implements IStorageBundle {
  readonly backend = "local" as const;
  readonly locks = new LocalLockProvider();
  readonly pubsub = new LocalPubSubProvider();

  private readonly dataDir: string;
  private readonly eventsPath: string;
  private readonly registryPath: string;

  private registry: RegistryState = emptyRegistry();
  private globalSeq = 0;
  private projectVersions = new Map<string, number>();
  private eventIds = new Set<string>();
  private idempotencyIndex = new Map<string, StoredEvent>(); // `${projectId}:${key}` -> event

  private writeQueue: Promise<unknown> = Promise.resolve();
  private initialized = false;

  readonly events: IEventStore;
  readonly projects: IProjectStore;
  readonly workflows: IWorkflowStore;
  readonly secrets: ISecretsStore;
  readonly migrations: IMigrationStore;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.eventsPath = path.join(dataDir, "events.stream.jsonl");
    this.registryPath = path.join(dataDir, "registry.json");

    this.events = this.createEventStoreAdapter();
    this.projects = this.createProjectStoreAdapter();
    this.workflows = this.createWorkflowStoreAdapter();
    this.secrets = this.createSecretsStoreAdapter();
    this.migrations = this.createMigrationStoreAdapter();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await fsPromises.mkdir(this.dataDir, { recursive: true });

    if (fs.existsSync(this.registryPath)) {
      const raw = await fsPromises.readFile(this.registryPath, "utf-8");
      this.registry = { ...emptyRegistry(), ...(JSON.parse(raw) as Partial<RegistryState>) };
    } else {
      await writeFileAtomic(this.registryPath, JSON.stringify(this.registry, null, 2));
    }

    if (!fs.existsSync(this.eventsPath)) {
      await fsPromises.writeFile(this.eventsPath, "", "utf-8");
    } else {
      await this.indexExistingEvents();
    }

    this.initialized = true;
  }

  private async indexExistingEvents(): Promise<void> {
    await this.streamFile(async (ev) => {
      this.recordInMemoryIndexes(ev);
    });
  }

  private recordInMemoryIndexes(ev: StoredEvent): void {
    if (ev.globalSeq > this.globalSeq) this.globalSeq = ev.globalSeq;
    const prevVer = this.projectVersions.get(ev.projectId) ?? 0;
    if (ev.version > prevVer) this.projectVersions.set(ev.projectId, ev.version);
    this.eventIds.add(ev.eventId);
    if (ev.idempotencyKey) {
      this.idempotencyIndex.set(`${ev.projectId}:${ev.idempotencyKey}`, ev);
    }
  }

  private async streamFile(onEvent: (ev: StoredEvent) => Promise<void> | void): Promise<void> {
    const stream = fs.createReadStream(this.eventsPath, { encoding: "utf-8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as StoredEvent;
        await onEvent(parsed);
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private async persistRegistry(): Promise<void> {
    await writeFileAtomic(this.registryPath, JSON.stringify(this.registry, null, 2));
  }

  async healthCheck(): Promise<StorageHealth> {
    try {
      await fsPromises.access(this.dataDir, fs.constants.R_OK | fs.constants.W_OK);
      return {
        ok: true,
        backend: "local",
        details: {
          dataDir: this.dataDir,
          globalSeq: this.globalSeq,
          projects: Object.keys(this.registry.projects).length,
        },
      };
    } catch (err) {
      return {
        ok: false,
        backend: "local",
        details: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async close(): Promise<void> {
    await this.writeQueue;
    await this.pubsub.close();
  }

  // ─── Event Store Adapter ───────────────────────────────────────────────────

  private createEventStoreAdapter(): IEventStore {
    return {
      init: async () => this.init(),

      appendEvent: async (input: AppendStoredEventInput): Promise<AppendResult> => {
        await this.init();
        return this.enqueue(async () => {
          const project = this.registry.projects[input.projectId];
          if (project && (project.status === "draining" || project.status === "read_only")) {
            throw new ReadOnlyFenceError(input.projectId, project.status);
          }

          if (input.idempotencyKey) {
            const existing = this.idempotencyIndex.get(
              `${input.projectId}:${input.idempotencyKey}`
            );
            if (existing) {
              return { event: existing, deduplicated: true };
            }
          }

          const currentVersion = this.projectVersions.get(input.projectId) ?? 0;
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

          const nextSeq = this.globalSeq + 1;
          const nextVer = currentVersion + 1;
          const event: StoredEvent = {
            globalSeq: nextSeq,
            eventId: input.eventId ?? crypto.randomUUID(),
            projectId: input.projectId,
            version: nextVer,
            eventType: input.eventType,
            timestamp: input.timestamp ?? new Date().toISOString(),
            actor: input.actor,
            taskId: input.taskId ?? null,
            runId: input.runId ?? null,
            correlationId: input.correlationId ?? crypto.randomUUID(),
            idempotencyKey: input.idempotencyKey ?? null,
            schemaVersion: input.schemaVersion ?? "2.0",
            payload: input.payload,
          };

          const line = JSON.stringify(event) + "\n";
          const fd = await fsPromises.open(this.eventsPath, "a");
          try {
            await fd.writeFile(line, "utf-8");
            await fd.sync();
          } finally {
            await fd.close();
          }

          this.recordInMemoryIndexes(event);
          return { event, deduplicated: false };
        });
      },

      importEventsIdempotent: async (
        events: StoredEvent[]
      ): Promise<{ inserted: number; skipped: number }> => {
        await this.init();
        return this.enqueue(async () => {
          let inserted = 0;
          let skipped = 0;
          const lines: string[] = [];

          for (const ev of events) {
            if (this.eventIds.has(ev.eventId)) {
              skipped++;
              continue;
            }
            const assignedSeq = ev.globalSeq > this.globalSeq ? ev.globalSeq : this.globalSeq + 1;
            const currentProjVer = this.projectVersions.get(ev.projectId) ?? 0;
            const assignedVer = ev.version > currentProjVer ? ev.version : currentProjVer + 1;
            const normalized: StoredEvent = {
              ...ev,
              globalSeq: assignedSeq,
              version: assignedVer,
            };
            lines.push(JSON.stringify(normalized) + "\n");
            this.recordInMemoryIndexes(normalized);
            inserted++;
          }

          if (lines.length > 0) {
            const fd = await fsPromises.open(this.eventsPath, "a");
            try {
              await fd.writeFile(lines.join(""), "utf-8");
              await fd.sync();
            } finally {
              await fd.close();
            }
          }

          return { inserted, skipped };
        });
      },

      getProjectVersion: async (projectId: string): Promise<number> => {
        await this.init();
        return this.projectVersions.get(projectId) ?? 0;
      },

      readProjectEvents: async (projectId, opts = {}): Promise<StoredEvent[]> => {
        await this.init();
        const out: StoredEvent[] = [];
        await this.streamFile((ev) => {
          if (ev.projectId !== projectId) return;
          if (opts.afterVersion !== undefined && ev.version <= opts.afterVersion) return;
          if (opts.eventType && ev.eventType !== opts.eventType) return;
          if (opts.taskId && ev.taskId !== opts.taskId) return;
          if (opts.runId && ev.runId !== opts.runId) return;
          out.push(ev);
        });
        if (opts.limit !== undefined && opts.limit > 0) {
          return out.slice(0, opts.limit);
        }
        return out;
      },

      readStreamFromSeq: async (
        afterGlobalSeq: number,
        limit: number,
        projectId?: string
      ): Promise<StoredEvent[]> => {
        await this.init();
        const out: StoredEvent[] = [];
        const stream = fs.createReadStream(this.eventsPath, { encoding: "utf-8" });
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of rl) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const ev = JSON.parse(trimmed) as StoredEvent;
            if (ev.globalSeq <= afterGlobalSeq) continue;
            if (projectId && ev.projectId !== projectId) continue;
            out.push(ev);
            if (out.length >= limit) break;
          }
        } finally {
          rl.close();
          stream.destroy();
        }
        return out;
      },

      getStreamStats: async (projectId?: string) => {
        await this.init();
        let count = 0;
        let maxGlobalSeq = 0;
        let maxProjectVersion = 0;
        await this.streamFile((ev) => {
          if (projectId && ev.projectId !== projectId) return;
          count++;
          if (ev.globalSeq > maxGlobalSeq) maxGlobalSeq = ev.globalSeq;
          if (ev.version > maxProjectVersion) maxProjectVersion = ev.version;
        });
        return { count, maxGlobalSeq, maxProjectVersion };
      },
    };
  }

  // ─── Project Store Adapter ─────────────────────────────────────────────────

  private createProjectStoreAdapter(): IProjectStore {
    return {
      init: async () => this.init(),

      createUser: async (user) =>
        this.enqueue(async () => {
          const emailKey = user.email.toLowerCase();
          const exists = Object.values(this.registry.users).some(
            (u) => u.email.toLowerCase() === emailKey
          );
          if (exists) {
            throw new Error(`User with email '${user.email}' already exists`);
          }
          this.registry.users[user.userId] = user;
          await this.persistRegistry();
          return user;
        }),

      getUserById: async (userId) => {
        await this.init();
        return this.registry.users[userId] ?? null;
      },

      getUserByEmail: async (email) => {
        await this.init();
        const lower = email.toLowerCase();
        return (
          Object.values(this.registry.users).find(
            (u) => u.email.toLowerCase() === lower
          ) ?? null
        );
      },

      createProject: async (project) =>
        this.enqueue(async () => {
          const dupSlug = Object.values(this.registry.projects).some(
            (p) => p.ownerUserId === project.ownerUserId && p.slug === project.slug
          );
          if (dupSlug) {
            throw new Error(`Project slug '${project.slug}' already exists for user`);
          }
          this.registry.projects[project.projectId] = project;
          await this.persistRegistry();
          return project;
        }),

      getProject: async (projectId) => {
        await this.init();
        return this.registry.projects[projectId] ?? null;
      },

      getProjectBySlug: async (ownerUserId, slug) => {
        await this.init();
        return (
          Object.values(this.registry.projects).find(
            (p) => p.ownerUserId === ownerUserId && p.slug === slug
          ) ?? null
        );
      },

      getProjectByRepoPath: async (ownerUserId, repoPath) => {
        await this.init();
        const resolved = path.resolve(repoPath).toLowerCase();
        return (
          Object.values(this.registry.projects).find(
            (p) =>
              p.ownerUserId === ownerUserId &&
              p.repoPath !== null &&
              path.resolve(p.repoPath).toLowerCase() === resolved
          ) ?? null
        );
      },

      listProjectsByUser: async (userId) => {
        await this.init();
        return Object.values(this.registry.projects).filter(
          (p) => p.ownerUserId === userId
        );
      },

      listAllProjects: async () => {
        await this.init();
        return Object.values(this.registry.projects);
      },

      updateProjectStatus: async (projectId, status: ProjectStatus) =>
        this.enqueue(async () => {
          const p = this.registry.projects[projectId];
          if (!p) return null;
          const updated: ProjectRecord = {
            ...p,
            status,
            updatedAt: new Date().toISOString(),
          };
          this.registry.projects[projectId] = updated;
          await this.persistRegistry();
          return updated;
        }),

      upsertProjectSource: async (projectId, source: SourceBinding) =>
        this.enqueue(async () => {
          const p = this.registry.projects[projectId];
          if (!p) return null;
          const filtered = p.sources.filter((s) => s.sourceId !== source.sourceId);
          filtered.push(source);
          const updated: ProjectRecord = {
            ...p,
            sources: filtered,
            updatedAt: new Date().toISOString(),
          };
          this.registry.projects[projectId] = updated;
          await this.persistRegistry();
          return updated;
        }),

      removeProjectSource: async (projectId, sourceId) =>
        this.enqueue(async () => {
          const p = this.registry.projects[projectId];
          if (!p) return null;
          const updated: ProjectRecord = {
            ...p,
            sources: p.sources.filter((s) => s.sourceId !== sourceId),
            updatedAt: new Date().toISOString(),
          };
          this.registry.projects[projectId] = updated;
          await this.persistRegistry();
          return updated;
        }),

      createApiKey: async (key) =>
        this.enqueue(async () => {
          this.registry.apiKeysByHash[key.keyHash] = key;
          await this.persistRegistry();
          return key;
        }),

      getApiKeyByHash: async (keyHash) => {
        await this.init();
        return this.registry.apiKeysByHash[keyHash] ?? null;
      },

      listApiKeys: async (userId, projectId) => {
        await this.init();
        return Object.values(this.registry.apiKeysByHash).filter(
          (k) =>
            k.userId === userId &&
            (projectId === undefined || k.projectId === projectId)
        );
      },

      revokeApiKey: async (keyId, userId) =>
        this.enqueue(async () => {
          const entry = Object.entries(this.registry.apiKeysByHash).find(
            ([, k]) => k.keyId === keyId && k.userId === userId
          );
          if (!entry) return false;
          const [hash, key] = entry;
          this.registry.apiKeysByHash[hash] = {
            ...key,
            revokedAt: new Date().toISOString(),
          };
          await this.persistRegistry();
          return true;
        }),

      upsertSession: async (session) =>
        this.enqueue(async () => {
          this.registry.sessions[session.sessionId] = session;
          await this.persistRegistry();
          return session;
        }),

      getSession: async (sessionId) => {
        await this.init();
        return this.registry.sessions[sessionId] ?? null;
      },

      listSessions: async (userId, projectId) => {
        await this.init();
        return Object.values(this.registry.sessions).filter(
          (s) =>
            s.userId === userId &&
            (projectId === undefined || s.projectId === projectId)
        );
      },
    };
  }

  // ─── Workflow Store Adapter ────────────────────────────────────────────────

  private createWorkflowStoreAdapter(): IWorkflowStore {
    return {
      init: async () => this.init(),

      saveWorkflow: async (wf) =>
        this.enqueue(async () => {
          this.registry.workflows[`${wf.projectId}:${wf.workflowId}`] = wf;
          await this.persistRegistry();
          return wf;
        }),

      getWorkflow: async (projectId, workflowId) => {
        await this.init();
        return this.registry.workflows[`${projectId}:${workflowId}`] ?? null;
      },

      listWorkflows: async (projectId) => {
        await this.init();
        return Object.values(this.registry.workflows).filter(
          (w) => w.projectId === projectId
        );
      },

      listAllEnabledCronWorkflows: async () => {
        await this.init();
        return Object.values(this.registry.workflows).filter(
          (w) => w.enabled && w.triggers.some((t) => t.type === "cron")
        );
      },

      createRun: async (run) =>
        this.enqueue(async () => {
          this.registry.runs[run.runId] = run;
          await this.persistRegistry();
          return run;
        }),

      getRun: async (projectId, runId) => {
        await this.init();
        const r = this.registry.runs[runId];
        return r && r.projectId === projectId ? r : null;
      },

      getRunById: async (runId) => {
        await this.init();
        return this.registry.runs[runId] ?? null;
      },

      updateRun: async (run) =>
        this.enqueue(async () => {
          this.registry.runs[run.runId] = run;
          await this.persistRegistry();
          return run;
        }),

      listRuns: async (projectId, opts = {}) => {
        await this.init();
        let list = Object.values(this.registry.runs)
          .filter((r) => r.projectId === projectId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        if (opts.status) {
          list = list.filter((r) => r.status === opts.status);
        }
        return opts.limit ? list.slice(0, opts.limit) : list;
      },

      listActiveRuns: async () => {
        await this.init();
        return Object.values(this.registry.runs).filter((r) =>
          ["queued", "running", "awaiting_approval"].includes(r.status)
        );
      },

      enqueueDLQ: async (item) =>
        this.enqueue(async () => {
          this.registry.dlq[item.dlqId] = item;
          await this.persistRegistry();
          return item;
        }),

      getDLQItem: async (projectId, dlqId) => {
        await this.init();
        const item = this.registry.dlq[dlqId];
        return item && item.projectId === projectId ? item : null;
      },

      listDLQ: async (projectId, includeReplayed = false) => {
        await this.init();
        return Object.values(this.registry.dlq).filter(
          (d) => d.projectId === projectId && (includeReplayed || d.replayedAt === null)
        );
      },

      markDLQReplayed: async (projectId, dlqId, replayedRunId) =>
        this.enqueue(async () => {
          const item = this.registry.dlq[dlqId];
          if (!item || item.projectId !== projectId) return false;
          this.registry.dlq[dlqId] = {
            ...item,
            replayedAt: new Date().toISOString(),
            replayedRunId,
          };
          await this.persistRegistry();
          return true;
        }),
    };
  }

  // ─── Secrets Store Adapter ─────────────────────────────────────────────────

  private createSecretsStoreAdapter(): ISecretsStore {
    return {
      setSecret: async (projectId, name, plaintext) =>
        this.enqueue(async () => {
          const encrypted = encryptSecret(plaintext, projectId, name);
          const bucket = this.registry.secrets[projectId] ?? {};
          bucket[name] = encrypted;
          this.registry.secrets[projectId] = bucket;
          await this.persistRegistry();
        }),

      getSecret: async (projectId, name) => {
        await this.init();
        const bucket = this.registry.secrets[projectId];
        const encrypted = bucket?.[name];
        if (!encrypted) return null;
        return decryptSecret(encrypted, projectId, name);
      },

      listSecretNames: async (projectId) => {
        await this.init();
        return Object.keys(this.registry.secrets[projectId] ?? {});
      },

      deleteSecret: async (projectId, name) =>
        this.enqueue(async () => {
          const bucket = this.registry.secrets[projectId];
          if (!bucket || !(name in bucket)) return false;
          delete bucket[name];
          await this.persistRegistry();
          return true;
        }),
    };
  }

  // ─── Migration Store Adapter ───────────────────────────────────────────────

  private createMigrationStoreAdapter(): IMigrationStore {
    return {
      saveCheckpoint: async (cp) =>
        this.enqueue(async () => {
          this.registry.migrations[cp.migrationId] = cp;
          await this.persistRegistry();
        }),

      getCheckpoint: async (migrationId) => {
        await this.init();
        return this.registry.migrations[migrationId] ?? null;
      },

      listCheckpoints: async () => {
        await this.init();
        return Object.values(this.registry.migrations).sort((a, b) =>
          b.startedAt.localeCompare(a.startedAt)
        );
      },
    };
  }
}
