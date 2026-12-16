/**
 * workflow/retry.ts
 *
 * Exponential backoff with full jitter to avoid thundering-herd retries.
 */

import type { RetryPolicy } from "../schemas/workflow.schema.js";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 1000,
  maxDelayMs: 60_000,
  backoffMultiplier: 2,
  jitter: true,
};

export function computeRetryDelayMs(
  policy: Partial<RetryPolicy> | undefined,
  attemptNumber: number,
  randomFn: () => number = Math.random
): number {
  const effective: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(policy ?? {}) };
  const exp = effective.initialDelayMs * Math.pow(effective.backoffMultiplier, Math.max(0, attemptNumber - 1));
  const capped = Math.min(effective.maxDelayMs, Math.round(exp));

  if (!effective.jitter) {
    return capped;
  }
  // Full jitter: random value in [ceil(capped * 0.2), capped] so delays stay meaningful
  const minDelay = Math.ceil(capped * 0.2);
  return minDelay + Math.floor(randomFn() * (capped - minDelay + 1));
}
