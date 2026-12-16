/**
 * __tests__/migration.test.ts
 *
 * Proves crash-resumable migration and cold archival safety:
 *   - Multi-project & secret migration across storage bundles
 *   - Mid-flight interruption recovery via --resume checkpoint
 *   - Single-project selective migration
 *   - Gzip cold archive export + SHA-256 integrity manifest
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import {
  LocalStorageBundle,
  runResumableMigration,
  exportProjectArchive,
} from "../storage/index.js";
import { defaultProjectSources } from "../schemas/project.schema.js";

const gunzip = promisify(zlib.gunzip);

describe("Resumable Migration & Cold Archiver", () => {
  let srcDir: string;
  let dstDir: string;
  let arcDir: string;
  let source: LocalStorageBundle;
  let target: LocalStorageBundle;

  beforeEach(async () => {
    srcDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "duostack-mig-src-"));
    dstDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "duostack-mig-dst-"));
    arcDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "duostack-mig-arc-"));

    source = new LocalStorageBundle(srcDir);
    target = new LocalStorageBundle(dstDir);
    await source.init();
    await target.init();

    const now = new Date().toISOString();
    await source.projects.createUser({
      userId: "u1",
      email: "owner@duostack.dev",
      displayName: "Owner",
      passwordHash: "scrypt:s:h",
      role: "owner",
      createdAt: now,
      updatedAt: now,
    });

    await source.projects.createProject({
      projectId: "proj_a",
      ownerUserId: "u1",
      slug: "alpha",
      name: "Alpha",
      description: "",
      repoPath: "/alpha",
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 5,
      sources: defaultProjectSources(),
      createdAt: now,
      updatedAt: now,
    });

    await source.projects.createProject({
      projectId: "proj_b",
      ownerUserId: "u1",
      slug: "beta",
      name: "Beta",
      description: "",
      repoPath: "/beta",
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 5,
      sources: defaultProjectSources(),
      createdAt: now,
      updatedAt: now,
    });

    await source.secrets.setSecret("proj_a", "AWS_TOKEN", "secret-alpha-123");

    // Seed 25 events interleaved across both projects
    for (let i = 1; i <= 25; i++) {
      await source.events.appendEvent({
        projectId: i % 2 === 0 ? "proj_b" : "proj_a",
        eventType: "StepDone",
        actor: "worker",
        payload: { idx: i },
      });
    }
  });

  afterEach(async () => {
    await source.close();
    await target.close();
    await fsPromises.rm(srcDir, { recursive: true, force: true });
    await fsPromises.rm(dstDir, { recursive: true, force: true });
    await fsPromises.rm(arcDir, { recursive: true, force: true });
  });

  it("recovers cleanly from mid-migration crash and achieves 100% parity", async () => {
    // Simulate crash after 2 batches of 5 events (10 events copied)
    await expect(
      runResumableMigration(source, target, {
        migrationId: "mig_crash_test",
        batchSize: 5,
        abortAfterBatches: 2,
      })
    ).rejects.toThrow("Aborted after 2 batches");

    const pausedCp = await target.migrations.getCheckpoint("mig_crash_test");
    expect(pausedCp?.status).toBe("failed_paused");
    expect(pausedCp?.lastGlobalSeq).toBe(10);
    expect(pausedCp?.eventsCopied).toBe(10);

    // Resume from checkpoint
    const report = await runResumableMigration(source, target, {
      migrationId: "mig_crash_test",
      batchSize: 5,
      resume: true,
      throttleMs: 1,
    });

    expect(report.verifiedParity).toBe(true);
    expect(report.checkpoint.status).toBe("completed");
    expect(report.targetStats.count).toBe(25);
    expect(report.targetStats.maxGlobalSeq).toBe(25);

    // Verify encrypted secret migrated intact
    expect(await target.secrets.getSecret("proj_a", "AWS_TOKEN")).toBe("secret-alpha-123");
    // Verify source project was fenced to draining on cutover
    expect((await source.projects.getProject("proj_a"))?.status).toBe("draining");
  });

  it("supports migrating only a single project without touching other projects", async () => {
    const report = await runResumableMigration(source, target, {
      projectId: "proj_a",
      batchSize: 4,
    });

    expect(report.verifiedParity).toBe(true);
    expect(await target.projects.getProject("proj_a")).not.toBeNull();
    expect(await target.projects.getProject("proj_b")).toBeNull();
    expect(report.targetStats.count).toBe(13); // odd indices 1..25 = 13 events
  });

  it("exports compressed cold archive with valid SHA-256 manifest", async () => {
    const manifest = await exportProjectArchive(source.events, "proj_a", arcDir);
    expect(manifest.eventCount).toBe(13);
    expect(manifest.sha256).toHaveLength(64);

    const gzBytes = await fsPromises.readFile(manifest.archivePath);
    const plain = (await gunzip(gzBytes)).toString("utf-8");
    const lines = plain.trim().split("\n");
    expect(lines).toHaveLength(13);
  });
});
