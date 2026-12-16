/**
 * storage/cloud/migrations.ts
 *
 * Idempotent PostgreSQL DDL migrations for production multi-tenant deployment.
 * Key invariants enforced at the database layer:
 *   - UNIQUE (project_id, version): guarantees optimistic concurrency (no split-brain)
 *   - UNIQUE (project_id, idempotency_key): guarantees zero duplicate mutations on retry
 *   - BIGSERIAL global_seq + covering index for O(batch) keyset streaming migrations
 */

import type { Pool } from "pg";

export interface SqlMigration {
  version: string;
  description: string;
  sql: string;
}

export const POSTGRES_MIGRATIONS: SqlMigration[] = [
  {
    version: "001_duostack_v2_schema",
    description: "Initial multi-user, multi-project, event-sourced & workflow schema",
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS projects (
  project_id          TEXT PRIMARY KEY,
  owner_user_id       TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  slug                TEXT NOT NULL,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  repo_path           TEXT,
  remote_url          TEXT,
  default_branch      TEXT NOT NULL DEFAULT 'main',
  status              TEXT NOT NULL DEFAULT 'active',
  max_concurrent_runs INTEGER NOT NULL DEFAULT 5,
  sources_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, slug)
);

CREATE TABLE IF NOT EXISTS api_keys (
  key_id      TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  prefix      TEXT NOT NULL,
  key_hash    TEXT NOT NULL UNIQUE,
  scopes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS client_sessions (
  session_id     TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  source_id      TEXT NOT NULL,
  workspace_path TEXT,
  bound_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS events (
  global_seq      BIGSERIAL PRIMARY KEY,
  event_id        TEXT NOT NULL UNIQUE,
  project_id      TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  version         INTEGER NOT NULL,
  event_type      TEXT NOT NULL,
  timestamp       TIMESTAMPTZ NOT NULL,
  actor           TEXT NOT NULL,
  task_id         TEXT,
  run_id          TEXT,
  correlation_id  TEXT NOT NULL,
  idempotency_key TEXT,
  schema_version  TEXT NOT NULL DEFAULT '2.0',
  payload_json    JSONB NOT NULL,
  UNIQUE (project_id, version),
  UNIQUE (project_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_events_proj_seq
  ON events (project_id, global_seq);

CREATE INDEX IF NOT EXISTS idx_events_proj_task
  ON events (project_id, task_id) WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_proj_run
  ON events (project_id, run_id) WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_definitions (
  project_id        TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  workflow_id       TEXT NOT NULL,
  name              TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  version           INTEGER NOT NULL DEFAULT 1,
  enabled           BOOLEAN NOT NULL DEFAULT TRUE,
  concurrency_limit INTEGER NOT NULL DEFAULT 5,
  triggers_json     JSONB NOT NULL,
  steps_json        JSONB NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, workflow_id)
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  run_id          TEXT PRIMARY KEY,
  workflow_id     TEXT NOT NULL,
  project_id      TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  triggered_by    TEXT NOT NULL,
  trigger_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_id  TEXT NOT NULL,
  idempotency_key TEXT,
  status          TEXT NOT NULL,
  steps_json      JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  error           TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_proj_status
  ON workflow_runs (project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS dlq_items (
  dlq_id           TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  run_id           TEXT NOT NULL,
  workflow_id      TEXT NOT NULL,
  step_id          TEXT NOT NULL,
  error            TEXT NOT NULL,
  attempts         INTEGER NOT NULL,
  payload_snapshot JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replayed_at      TIMESTAMPTZ,
  replayed_run_id  TEXT
);

CREATE INDEX IF NOT EXISTS idx_dlq_proj_pending
  ON dlq_items (project_id, replayed_at) WHERE replayed_at IS NULL;

CREATE TABLE IF NOT EXISTS project_secrets (
  project_id  TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  ciphertext  TEXT NOT NULL,
  iv          TEXT NOT NULL,
  auth_tag    TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, name)
);

CREATE TABLE IF NOT EXISTS migration_checkpoints (
  migration_id   TEXT PRIMARY KEY,
  scope_type     TEXT NOT NULL,
  scope_id       TEXT NOT NULL,
  source_backend TEXT NOT NULL,
  target_backend TEXT NOT NULL,
  status         TEXT NOT NULL,
  last_global_seq BIGINT NOT NULL DEFAULT 0,
  events_copied  BIGINT NOT NULL DEFAULT 0,
  rolling_sha256 TEXT NOT NULL,
  batch_size     INTEGER NOT NULL,
  throttle_ms    INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at   TIMESTAMPTZ
);
`,
  },
];

export async function runPostgresMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const applied = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations"
    );
    const appliedSet = new Set(applied.rows.map((r) => r.version));

    for (const mig of POSTGRES_MIGRATIONS) {
      if (appliedSet.has(mig.version)) continue;

      await client.query("BEGIN");
      try {
        await client.query(mig.sql);
        await client.query(
          "INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING",
          [mig.version]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
