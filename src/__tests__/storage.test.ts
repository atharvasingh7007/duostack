/**
 * __tests__/storage.test.ts
 *
 * Tests for pluggable multi-tenant storage, cryptographic secrets isolation,
 * optimistic concurrency control, idempotency deduplication, fencing, and locks.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  LocalStorageBundle,
  ConcurrencyConflictError,
  ReadOnlyFenceError,
  encryptSecret,
  decryptSecret,
  resolveMasterKey,
  hashPassword,
  verifyPassword,
  generateApiKey,
  hashApiKey,
} from "../storage/index.js";
import { defaultProjectSources } from "../schemas/project.schema.js";

describe("Cryptographic Security & Secrets", () => {
  const savedNodeEnv = process.env["NODE_ENV"];
  const savedMasterKey = process.env["DUOSTACK_MASTER_KEY"];

  afterEach(() => {
    process.env["NODE_ENV"] = savedNodeEnv;
    if (savedMasterKey !== undefined) {
      process.env["DUOSTACK_MASTER_KEY"] = savedMasterKey;
    } else {
      delete process.env["DUOSTACK_MASTER_KEY"];
    }
  });

  it("encrypts and decrypts secrets with AES-256-GCM", () => {
    const key = crypto.randomBytes(32);
    const enc = encryptSecret("sk-secret-value-123", "proj_a", "OPENAI_KEY", key);
    const dec = decryptSecret(enc, "proj_a", "OPENAI_KEY", key);
    expect(dec).toBe("sk-secret-value-123");
  });

  it("prevents cross-tenant ciphertext replay via GCM AAD binding", () => {
    const key = crypto.randomBytes(32);
    const enc = encryptSecret("super-secret", "proj_a", "API_TOKEN", key);
    expect(() => decryptSecret(enc, "proj_b", "API_TOKEN", key)).toThrow();
    expect(() => decryptSecret(enc, "proj_a", "OTHER_KEY", key)).toThrow();
  });

  it("rejects tampered ciphertext or auth tag", () => {
    const key = crypto.randomBytes(32);
    const enc = encryptSecret("super-secret", "proj_a", "API_TOKEN", key);
    const tampered = { ...enc, ciphertext: Buffer.from("tampered").toString("base64") };
    expect(() => decryptSecret(tampered, "proj_a", "API_TOKEN", key)).toThrow();
  });

  it("refuses to boot secrets in production without DUOSTACK_MASTER_KEY", () => {
    process.env["NODE_ENV"] = "production";
    delete process.env["DUOSTACK_MASTER_KEY"];
    expect(() => resolveMasterKey()).toThrow("DUOSTACK_MASTER_KEY must be set");
  });

  it("hashes and verifies passwords with per-user salt via scrypt", async () => {
    const h1 = await hashPassword("correct-horse-battery");
    const h2 = await hashPassword("correct-horse-battery");
    expect(h1).not.toBe(h2); // distinct salts
    expect(await verifyPassword("correct-horse-battery", h1)).toBe(true);
    expect(await verifyPassword("wrong-password", h1)).toBe(false);
  });

  it("generates hashed API keys cleanly", () => {
    const { rawKey, keyPrefix, keyHash } = generateApiKey("ds_proj");
    expect(rawKey.startsWith("ds_proj_")).toBe(true);
    expect(rawKey.startsWith(keyPrefix)).toBe(true);
    expect(hashApiKey(rawKey)).toBe(keyHash);
  });
});

describe("LocalStorageBundle (Multi-Tenant & Concurrency)", () => {
  let tmpDir: string;
  let store: LocalStorageBundle;

  beforeEach(async () => {
    tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "duostack-storage-"));
    store = new LocalStorageBundle(tmpDir);
    await store.init();

    await store.projects.createUser({
      userId: "user_1",
      email: "dev@duostack.dev",
      displayName: "Dev One",
      passwordHash: "scrypt:salt:hash",
      role: "owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await store.projects.createProject({
      projectId: "proj_a",
      ownerUserId: "user_1",
      slug: "alpha",
      name: "Project Alpha",
      description: "",
      repoPath: "/repos/alpha",
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 5,
      sources: defaultProjectSources(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await store.projects.createProject({
      projectId: "proj_b",
      ownerUserId: "user_1",
      slug: "beta",
      name: "Project Beta",
      description: "",
      repoPath: "/repos/beta",
      remoteUrl: null,
      defaultBranch: "main",
      status: "active",
      maxConcurrentRuns: 5,
      sources: defaultProjectSources(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await store.close();
    await fsPromises.rm(tmpDir, { recursive: true, force: true });
  });

  it("partitions event versions independently across simultaneous projects", async () => {
    const a1 = await store.events.appendEvent({
      projectId: "proj_a",
      eventType: "TaskCreated",
      actor: "claude",
      payload: { n: 1 },
    });
    const b1 = await store.events.appendEvent({
      projectId: "proj_b",
      eventType: "TaskCreated",
      actor: "cursor",
      payload: { n: 1 },
    });
    const a2 = await store.events.appendEvent({
      projectId: "proj_a",
      eventType: "TaskClaimed",
      actor: "antigravity",
      payload: { n: 2 },
    });

    expect(a1.event.version).toBe(1);
    expect(a2.event.version).toBe(2);
    expect(b1.event.version).toBe(1);
    expect(b1.event.globalSeq).toBe(2);
    expect(a2.event.globalSeq).toBe(3);

    expect((await store.events.readProjectEvents("proj_a")).length).toBe(2);
    expect((await store.events.readProjectEvents("proj_b")).length).toBe(1);
  });

  it("enforces optimistic concurrency control when expectedVersion is stale", async () => {
    await store.events.appendEvent({
      projectId: "proj_a",
      eventType: "TaskCreated",
      actor: "claude",
      expectedVersion: 0,
      payload: {},
    });

    await expect(
      store.events.appendEvent({
        projectId: "proj_a",
        eventType: "TaskClaimed",
        actor: "antigravity",
        expectedVersion: 0, // stale!
        payload: {},
      })
    ).rejects.toThrow(ConcurrencyConflictError);
  });

  it("deduplicates mutations cleanly using idempotencyKey", async () => {
    const r1 = await store.events.appendEvent({
      projectId: "proj_a",
      eventType: "TaskClaimed",
      actor: "antigravity",
      idempotencyKey: "claim-task-1-attempt-1",
      payload: { taskId: "t1" },
    });
    const r2 = await store.events.appendEvent({
      projectId: "proj_a",
      eventType: "TaskClaimed",
      actor: "antigravity",
      idempotencyKey: "claim-task-1-attempt-1",
      payload: { taskId: "t1" },
    });

    expect(r1.deduplicated).toBe(false);
    expect(r2.deduplicated).toBe(true);
    expect(r2.event.eventId).toBe(r1.event.eventId);
    expect(await store.events.getProjectVersion("proj_a")).toBe(1);
  });

  it("fences mutations when project is draining or read_only", async () => {
    await store.projects.updateProjectStatus("proj_a", "draining");

    await expect(
      store.events.appendEvent({
        projectId: "proj_a",
        eventType: "TaskCreated",
        actor: "claude",
        payload: {},
      })
    ).rejects.toThrow(ReadOnlyFenceError);

    // Other simultaneous project remains unaffected
    const res = await store.events.appendEvent({
      projectId: "proj_b",
      eventType: "TaskCreated",
      actor: "claude",
      payload: {},
    });
    expect(res.event.version).toBe(1);
  });

  it("supports keyset streaming and idempotent bulk import across restarts", async () => {
    for (let i = 0; i < 5; i++) {
      await store.events.appendEvent({
        projectId: i % 2 === 0 ? "proj_a" : "proj_b",
        eventType: "StepTick",
        actor: "worker",
        payload: { i },
      });
    }

    const batch1 = await store.events.readStreamFromSeq(0, 3);
    expect(batch1.map((e) => e.globalSeq)).toEqual([1, 2, 3]);

    const batch2 = await store.events.readStreamFromSeq(3, 3);
    expect(batch2.map((e) => e.globalSeq)).toEqual([4, 5]);

    // Idempotent import skips already existing events
    const imp = await store.events.importEventsIdempotent([...batch1, ...batch2]);
    expect(imp.inserted).toBe(0);
    expect(imp.skipped).toBe(5);
  });

  it("enforces token-safe lock ownership", async () => {
    const h1 = await store.locks.acquireLock("proj_a:task_1", 5000);
    expect(h1).not.toBeNull();

    // Second acquire fails while held
    const h2 = await store.locks.acquireLock("proj_a:task_1", 5000);
    expect(h2).toBeNull();

    // Forged handle cannot release someone else's lock
    const forgedRelease = await store.locks.releaseLock({
      key: "proj_a:task_1",
      token: "wrong-token",
      expiresAt: Date.now() + 5000,
    });
    expect(forgedRelease).toBe(false);

    expect(await store.locks.releaseLock(h1!)).toBe(true);
  });

  it("stores and retrieves encrypted secrets per project cleanly", async () => {
    await store.secrets.setSecret("proj_a", "STRIPE_KEY", "sk_live_abc");
    await store.secrets.setSecret("proj_b", "STRIPE_KEY", "sk_live_xyz");

    expect(await store.secrets.getSecret("proj_a", "STRIPE_KEY")).toBe("sk_live_abc");
    expect(await store.secrets.getSecret("proj_b", "STRIPE_KEY")).toBe("sk_live_xyz");
    expect(await store.secrets.listSecretNames("proj_a")).toEqual(["STRIPE_KEY"]);
    expect(await store.secrets.deleteSecret("proj_a", "STRIPE_KEY")).toBe(true);
    expect(await store.secrets.getSecret("proj_a", "STRIPE_KEY")).toBeNull();
  });

  it("manages API keys, user emails, sessions, pubsub, and source bindings", async () => {
    expect((await store.projects.getUserByEmail("DEV@duostack.dev"))?.userId).toBe("user_1");
    expect((await store.projects.getProjectBySlug("user_1", "alpha"))?.projectId).toBe("proj_a");
    expect((await store.projects.getProjectByRepoPath("user_1", "/repos/alpha"))?.projectId).toBe("proj_a");

    const { rawKey, keyPrefix, keyHash } = generateApiKey("ds_proj");
    await store.projects.createApiKey({
      keyId: "key_1",
      userId: "user_1",
      projectId: "proj_a",
      name: "CI Key",
      prefix: keyPrefix,
      keyHash,
      scopes: ["workflows:trigger"],
      createdAt: new Date().toISOString(),
      expiresAt: null,
      revokedAt: null,
    });

    const fetched = await store.projects.getApiKeyByHash(hashApiKey(rawKey));
    expect(fetched?.keyId).toBe("key_1");
    expect(await store.projects.listApiKeys("user_1", "proj_a")).toHaveLength(1);
    expect(await store.projects.revokeApiKey("key_1", "user_1")).toBe(true);
    expect((await store.projects.getApiKeyByHash(keyHash))?.revokedAt).not.toBeNull();

    await store.projects.upsertSession({
      sessionId: "sess_1",
      userId: "user_1",
      projectId: "proj_a",
      sourceId: "claude-chat-1",
      workspacePath: "/repos/alpha",
      boundAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });
    expect((await store.projects.getSession("sess_1"))?.projectId).toBe("proj_a");
    expect(await store.projects.listSessions("user_1", "proj_a")).toHaveLength(1);

    await store.projects.upsertProjectSource("proj_a", {
      sourceId: "cursor",
      displayName: "Cursor",
      kind: "mcp_client",
      capabilities: ["build"],
      priority: 2,
      fallbackSourceId: null,
      maxConcurrentLeases: 2,
      enabled: true,
    });
    expect((await store.projects.getProject("proj_a"))?.sources.some((s) => s.sourceId === "cursor")).toBe(true);
    await store.projects.removeProjectSource("proj_a", "cursor");
    expect((await store.projects.getProject("proj_a"))?.sources.some((s) => s.sourceId === "cursor")).toBe(false);

    const received: unknown[] = [];
    const unsub = await store.pubsub.subscribe("chan", (p) => received.push(p));
    await store.pubsub.publish("chan", { hello: "world" });
    await unsub();
    expect(received).toEqual([{ hello: "world" }]);
  });
});
