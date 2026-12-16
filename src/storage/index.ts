/**
 * storage/index.ts
 *
 * Factory for creating the configured IStorageBundle (--storage=local vs --storage=postgres).
 */

import path from "node:path";
import os from "node:os";
import type { IStorageBundle } from "./interfaces.js";
import { LocalStorageBundle } from "./local/local-store.js";
import { PostgresStorageBundle } from "./cloud/postgres-store.js";

export * from "./interfaces.js";
export * from "./secrets.js";
export { LocalStorageBundle, LocalLockProvider, LocalPubSubProvider } from "./local/local-store.js";
export { PostgresStorageBundle, type PostgresStorageOptions } from "./cloud/postgres-store.js";
export { RedisCoordinator } from "./cloud/redis-coordinator.js";
export { POSTGRES_MIGRATIONS, runPostgresMigrations } from "./cloud/migrations.js";
export {
  runResumableMigration,
  type MigrationOptions,
  type MigrationReport,
} from "./migrator/migration-engine.js";
export { exportProjectArchive, type ArchiveManifest } from "./migrator/archiver.js";

export interface StorageFactoryConfig {
  mode?: "local" | "postgres";
  dataDir?: string;
  postgresUrl?: string;
  redisUrl?: string;
  postgresSsl?: boolean;
}

export function createStorageBundle(cfg: StorageFactoryConfig = {}): IStorageBundle {
  const mode =
    cfg.mode ??
    (process.env["DUOSTACK_STORAGE"] === "postgres" ? "postgres" : "local");

  if (mode === "postgres") {
    const postgresUrl = cfg.postgresUrl ?? process.env["DATABASE_URL"];
    if (!postgresUrl) {
      throw new Error(
        "Storage mode 'postgres' requires DATABASE_URL or postgresUrl to be configured"
      );
    }
    const redisUrl = cfg.redisUrl ?? process.env["REDIS_URL"];
    const ssl = cfg.postgresSsl ?? process.env["PG_SSL"] === "true";
    return new PostgresStorageBundle({
      connectionString: postgresUrl,
      ...(redisUrl ? { redisUrl } : {}),
      ssl,
    });
  }

  const dataDir =
    cfg.dataDir ??
    process.env["DUOSTACK_DATA_DIR"] ??
    path.join(os.homedir(), ".duostack", "control-plane");

  return new LocalStorageBundle(dataDir);
}
