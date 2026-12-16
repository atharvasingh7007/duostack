/**
 * storage/cloud/redis-coordinator.ts
 *
 * Production Redis / Valkey coordination primitives:
 *   - Atomic distributed locks (SET NX PX + Lua compare-and-delete)
 *   - Multi-replica SSE Pub/Sub fanout
 *   - Sliding-window / fixed-window rate limiter via atomic Lua script
 */

import crypto from "node:crypto";
import { Redis } from "ioredis";
import type { ILockProvider, IPubSubProvider, LockHandle } from "../interfaces.js";

// Atomic compare-and-delete: only release lock if we still own the token
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

// Atomic sliding counter rate limit
const RATE_LIMIT_LUA = `
local current = redis.call("incr", KEYS[1])
if current == 1 then
  redis.call("pexpire", KEYS[1], ARGV[1])
end
return current
`;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
}

export class RedisCoordinator implements ILockProvider, IPubSubProvider {
  private readonly cmdClient: Redis;
  private readonly pubClient: Redis;
  private readonly subClient: Redis;
  private readonly handlers = new Map<string, Set<(payload: Record<string, unknown>) => void>>();
  private initialized = false;

  constructor(redisUrl: string) {
    const opts = { maxRetriesPerRequest: 3, lazyConnect: true };
    this.cmdClient = new Redis(redisUrl, opts);
    this.pubClient = new Redis(redisUrl, opts);
    this.subClient = new Redis(redisUrl, opts);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await Promise.all([
      this.cmdClient.connect(),
      this.pubClient.connect(),
      this.subClient.connect(),
    ]);

    this.subClient.on("message", (channel: string, raw: string) => {
      const set = this.handlers.get(channel);
      if (!set || set.size === 0) return;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const fn of set) {
          fn(parsed);
        }
      } catch {
        // Ignore malformed pubsub messages
      }
    });

    this.initialized = true;
  }

  async acquireLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    await this.init();
    const token = crypto.randomUUID();
    const lockKey = `duostack:lock:${key}`;
    const ok = await this.cmdClient.set(lockKey, token, "PX", ttlMs, "NX");
    if (ok !== "OK") return null;
    return { key: lockKey, token, expiresAt: Date.now() + ttlMs };
  }

  async releaseLock(handle: LockHandle): Promise<boolean> {
    await this.init();
    const res = await this.cmdClient.eval(RELEASE_LOCK_LUA, 1, handle.key, handle.token);
    return Number(res) === 1;
  }

  async withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + Math.min(ttlMs, 10_000);
    let handle = await this.acquireLock(key, ttlMs);
    while (!handle && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      handle = await this.acquireLock(key, ttlMs);
    }
    if (!handle) {
      throw new Error(`Failed to acquire Redis lock '${key}' within timeout`);
    }
    try {
      return await fn();
    } finally {
      await this.releaseLock(handle);
    }
  }

  async publish(channel: string, payload: Record<string, unknown>): Promise<void> {
    await this.init();
    await this.pubClient.publish(`duostack:pubsub:${channel}`, JSON.stringify(payload));
  }

  async subscribe(
    channel: string,
    handler: (payload: Record<string, unknown>) => void
  ): Promise<() => Promise<void>> {
    await this.init();
    const fullChannel = `duostack:pubsub:${channel}`;
    let set = this.handlers.get(fullChannel);
    if (!set) {
      set = new Set();
      this.handlers.set(fullChannel, set);
      await this.subClient.subscribe(fullChannel);
    }
    set.add(handler);

    return async () => {
      const current = this.handlers.get(fullChannel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(fullChannel);
        await this.subClient.unsubscribe(fullChannel);
      }
    };
  }

  async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    await this.init();
    const bucket = `duostack:rl:${key}`;
    const count = Number(await this.cmdClient.eval(RATE_LIMIT_LUA, 1, bucket, windowMs));
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      limit,
    };
  }

  async ping(): Promise<boolean> {
    try {
      await this.init();
      const res = await this.cmdClient.ping();
      return res === "PONG";
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.handlers.clear();
    await Promise.all([
      this.cmdClient.quit().catch(() => {}),
      this.pubClient.quit().catch(() => {}),
      this.subClient.quit().catch(() => {}),
    ]);
  }
}
