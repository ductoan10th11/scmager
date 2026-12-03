import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { HttpError, serviceUnavailable } from './http-error';

/**
 * Fixed-window rate limits stored in MongoDB (AD-44). Every API instance
 * shares the same `McpRateBucket` counters: an atomic `$inc` upsert on the
 * unique `{scope, subject, windowStart}`, retried on E11000 (two instances
 * creating the same window at once).
 */
export type RateScope =
  | 'grant-read'
  | 'grant-write'
  | 'grant-confirm'
  | 'grant-notify'
  | 'oauth-register'
  | 'oauth-token'
  | 'oauth-authorize'
  | 'consent-fail'
  | 'consent-fail-user'
  | 'mcp-key-create'
  | 'ai-message'
  | 'ai-confirm'
  | 'ai-transcribe'
  | 'auth-fail';

/** What happens when the store fails: refuse (503), count in-process, or ignore. */
export type RateStoreErrorPolicy = 'fail-closed' | 'in-process' | 'observe';

export type RatePolicy = {
  limit: number;
  windowMs: number;
  onStoreError: RateStoreErrorPolicy;
};

const MINUTE = 60 * 1000;

/** AD-44 table. `oauth-register` inside `MCP_ALLOWED_CIDRS` uses `OAUTH_REGISTER_TRUSTED_LIMIT`. */
export const RATE_POLICIES: Record<RateScope, RatePolicy> = {
  'grant-read': { limit: 60, windowMs: MINUTE, onStoreError: 'in-process' },
  'grant-write': { limit: 10, windowMs: MINUTE, onStoreError: 'fail-closed' },
  'grant-confirm': { limit: 5, windowMs: MINUTE, onStoreError: 'fail-closed' },
  // Review M2: known client notifications (no id) of one grant; fails open like reads.
  'grant-notify': { limit: 120, windowMs: MINUTE, onStoreError: 'in-process' },
  'oauth-register': { limit: 20, windowMs: MINUTE, onStoreError: 'fail-closed' },
  'oauth-token': { limit: 30, windowMs: MINUTE, onStoreError: 'fail-closed' },
  // Review L2: per IP (IPv6 /64), before a McpAuthRequest is stored.
  'oauth-authorize': { limit: 60, windowMs: MINUTE, onStoreError: 'fail-closed' },
  'consent-fail': { limit: 5, windowMs: 15 * MINUTE, onStoreError: 'fail-closed' },
  // Review M1: per user, whatever the IP.
  'consent-fail-user': { limit: 20, windowMs: 60 * MINUTE, onStoreError: 'fail-closed' },
  // Story 8.17: personal MCP keys created per user (only successful creations stay counted).
  'mcp-key-create': { limit: 5, windowMs: 60 * MINUTE, onStoreError: 'fail-closed' },
  // Epic 10: eWork assistant, per user.
  'ai-message': { limit: 20, windowMs: MINUTE, onStoreError: 'in-process' },
  'ai-confirm': { limit: 10, windowMs: MINUTE, onStoreError: 'fail-closed' },
  'ai-transcribe': { limit: 10, windowMs: MINUTE, onStoreError: 'in-process' },
  'auth-fail': { limit: Number.POSITIVE_INFINITY, windowMs: MINUTE, onStoreError: 'observe' },
};

export const OAUTH_REGISTER_TRUSTED_LIMIT = 200;

export type RateResult = {
  /** True while `count <= limit`. */
  allowed: boolean;
  count: number;
  limit: number;
  windowStart: Date;
  /** Whole seconds until the window ends (at least 1). */
  retryAfterSeconds: number;
  /** True when the in-process fallback answered. */
  fallback?: boolean;
};

export const RATE_LIMIT_UNAVAILABLE_MESSAGE =
  'Không kiểm tra được giới hạn tần suất. Vui lòng thử lại sau.';

const windowOf = (now: number, windowMs: number) => Math.floor(now / windowMs) * windowMs;

const retryAfter = (windowStart: number, windowMs: number, now: number) =>
  Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

// Per-instance counters for scopes whose policy is `in-process` (grant-read).
const localCounters = new Map<string, { windowStart: number; count: number }>();

const localHit = (key: string, windowStart: number) => {
  const current = localCounters.get(key);
  if (!current || current.windowStart !== windowStart) {
    if (localCounters.size > 10_000) localCounters.clear();
    const fresh = { windowStart, count: 1 };
    localCounters.set(key, fresh);
    return fresh.count;
  }
  current.count += 1;
  return current.count;
};

const storeFailure = (scope: RateScope, policy: RatePolicy, key: string, windowStart: number, limit: number, now: number): RateResult => {
  if (policy.onStoreError === 'fail-closed') {
    throw serviceUnavailable(RATE_LIMIT_UNAVAILABLE_MESSAGE, 'RATE_LIMIT_UNAVAILABLE');
  }
  const count = policy.onStoreError === 'in-process' ? localHit(`${scope}|${key}`, windowStart) : 0;
  return {
    allowed: count <= limit,
    count,
    limit,
    windowStart: new Date(windowStart),
    retryAfterSeconds: retryAfter(windowStart, policy.windowMs, now),
    fallback: true,
  };
};

type HitOptions = { limit?: number; now?: number };

/** Counts one event for `{scope, subject}` and reports whether it is within the limit. */
export const hitRateLimit = async (scope: RateScope, subject: string, options: HitOptions = {}): Promise<RateResult> => {
  const policy = RATE_POLICIES[scope];
  const limit = options.limit ?? policy.limit;
  const now = options.now ?? Date.now();
  const windowStart = windowOf(now, policy.windowMs);
  const filter = { scope, subject, windowStart: new Date(windowStart) };
  const update = {
    $inc: { count: 1 },
    $setOnInsert: { expiresAt: new Date(windowStart + policy.windowMs + MINUTE) },
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const bucket: any = await McpRateBucketModel.findOneAndUpdate(filter, update, {
        upsert: true,
        returnDocument: 'after',
        lean: true,
      });
      const count = Number(bucket?.count ?? 0);
      if (!count) throw new Error('Rate bucket upsert returned no document.');
      return {
        allowed: count <= limit,
        count,
        limit,
        windowStart: new Date(windowStart),
        retryAfterSeconds: retryAfter(windowStart, policy.windowMs, now),
      };
    } catch (error) {
      if (isDuplicateKey(error) && attempt < 2) continue;
      return storeFailure(scope, policy, subject, windowStart, limit, now);
    }
  }
  return storeFailure(scope, policy, subject, windowStart, limit, now);
};

/** Reads the current window without counting (e.g. "already locked?" before a password check). */
export const peekRateLimit = async (scope: RateScope, subject: string, options: HitOptions = {}): Promise<RateResult> => {
  const policy = RATE_POLICIES[scope];
  const limit = options.limit ?? policy.limit;
  const now = options.now ?? Date.now();
  const windowStart = windowOf(now, policy.windowMs);
  try {
    const bucket: any = await McpRateBucketModel.findOne({ scope, subject, windowStart: new Date(windowStart) }).lean();
    const count = Number(bucket?.count ?? 0);
    return {
      allowed: count < limit,
      count,
      limit,
      windowStart: new Date(windowStart),
      retryAfterSeconds: retryAfter(windowStart, policy.windowMs, now),
    };
  } catch {
    if (policy.onStoreError === 'fail-closed') {
      throw serviceUnavailable(RATE_LIMIT_UNAVAILABLE_MESSAGE, 'RATE_LIMIT_UNAVAILABLE');
    }
    return { allowed: true, count: 0, limit, windowStart: new Date(windowStart), retryAfterSeconds: 1, fallback: true };
  }
};

/**
 * Gives back one event counted by `hitRateLimit` in the same window (e.g. an
 * attempt reserved before a password check that then succeeded). Best effort.
 */
export const refundRateLimit = async (scope: RateScope, subject: string, reserved: RateResult): Promise<void> => {
  if (reserved.fallback) return;
  try {
    await McpRateBucketModel.updateOne(
      { scope, subject, windowStart: reserved.windowStart, count: { $gt: 0 } },
      { $inc: { count: -1 } },
    );
  } catch {
    // Keeping the count only makes the limit stricter.
  }
};

export const RATE_LIMITED_MESSAGE = 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.';

/** 429 error carrying the `Retry-After` seconds in `details`. */
export const rateLimitedError = (result: RateResult, message = RATE_LIMITED_MESSAGE, code = 'RATE_LIMITED') =>
  new HttpError(429, message, { retryAfterSeconds: result.retryAfterSeconds }, code);

/** Test helper: clears the in-process fallback counters. */
export const resetLocalRateCounters = () => localCounters.clear();
