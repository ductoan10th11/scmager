import assert from 'node:assert/strict';
import test from 'node:test';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import {
  RATE_POLICIES,
  hitRateLimit,
  peekRateLimit,
  resetLocalRateCounters,
} from '../utils/rate-limit';
import { rateLimitIpKey } from '../oauth/http';
import { HttpError } from '../utils/http-error';
import { useMongoReplSet } from './helpers/mongo-rs';

// Stories 8.3/8.4: shared Mongo fixed-window rate limiter (AD-44).
const rs = useMongoReplSet();

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 3, 2, 0, 0); // window-aligned

const stubStore = async (methods: Array<'findOneAndUpdate' | 'findOne'>, run: () => Promise<void>) => {
  const originals = methods.map((name) => [name, (McpRateBucketModel as any)[name]] as const);
  for (const name of methods) (McpRateBucketModel as any)[name] = () => { throw new Error('store down'); };
  try {
    await run();
  } finally {
    for (const [name, original] of originals) (McpRateBucketModel as any)[name] = original;
  }
};

test('AD-44 table: limits, windows and store-error policies', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(RATE_POLICIES).map(([scope, policy]) => [scope, [policy.limit, policy.windowMs, policy.onStoreError]])),
    {
      'grant-read': [60, MINUTE, 'in-process'],
      'grant-write': [10, MINUTE, 'fail-closed'],
      'grant-confirm': [5, MINUTE, 'fail-closed'],
      'grant-notify': [120, MINUTE, 'in-process'],
      'oauth-register': [20, MINUTE, 'fail-closed'],
      'oauth-token': [30, MINUTE, 'fail-closed'],
      'oauth-authorize': [60, MINUTE, 'fail-closed'],
      'consent-fail': [5, 15 * MINUTE, 'fail-closed'],
      'consent-fail-user': [20, 60 * MINUTE, 'fail-closed'],
      'mcp-key-create': [5, 60 * MINUTE, 'fail-closed'],
      'ai-message': [20, MINUTE, 'in-process'],
      'ai-confirm': [10, MINUTE, 'fail-closed'],
      'ai-transcribe': [10, MINUTE, 'in-process'],
      'auth-fail': [Number.POSITIVE_INFINITY, MINUTE, 'observe'],
    },
  );
});

test('fixed window: counts within a window, resets in the next, reports Retry-After', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const results = [];
  for (let index = 0; index < 21; index += 1) results.push(await hitRateLimit('oauth-register', '1.2.3.4', { now: T0 + 15_000 }));
  assert.deepEqual(results.map((result) => result.count), Array.from({ length: 21 }, (_, index) => index + 1));
  assert.equal(results[19].allowed, true);
  assert.equal(results[20].allowed, false);
  assert.equal(results[20].retryAfterSeconds, 45);
  assert.equal(results[20].windowStart.getTime(), T0);

  const next = await hitRateLimit('oauth-register', '1.2.3.4', { now: T0 + MINUTE });
  assert.equal(next.count, 1);
  assert.equal(next.allowed, true);
  const other = await hitRateLimit('oauth-register', '5.6.7.8', { now: T0 + 15_000 });
  assert.equal(other.count, 1, 'subjects are independent');

  const bucket: any = await McpRateBucketModel.findOne({ scope: 'oauth-register', subject: '1.2.3.4', windowStart: new Date(T0) }).lean();
  assert.equal(bucket.count, 21);
  assert.equal(bucket.expiresAt.getTime(), T0 + 2 * MINUTE, 'TTL after the window ends');
});

test('consent-fail uses a 15-minute window; peek reads without counting', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const subject = 'user-1|10.0.0.1';
  assert.equal((await peekRateLimit('consent-fail', subject, { now: T0 })).allowed, true);
  for (let index = 0; index < 5; index += 1) await hitRateLimit('consent-fail', subject, { now: T0 + index * MINUTE });
  const peek = await peekRateLimit('consent-fail', subject, { now: T0 + 14 * MINUTE });
  assert.equal(peek.count, 5);
  assert.equal(peek.allowed, false);
  assert.equal(peek.retryAfterSeconds, 60);
  assert.equal((await peekRateLimit('consent-fail', subject, { now: T0 + 15 * MINUTE })).allowed, true);
  assert.equal(await McpRateBucketModel.countDocuments({ scope: 'consent-fail' }), 1, 'peek never creates a bucket');
});

test('concurrent hits on a fresh window (E11000 race) are all counted exactly once', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  await McpRateBucketModel.syncIndexes();
  const results = await Promise.all(Array.from({ length: 30 }, () => hitRateLimit('oauth-token', 'client-x', { now: T0 })));
  assert.deepEqual(results.map((result) => result.count).sort((a, b) => a - b), Array.from({ length: 30 }, (_, index) => index + 1));
  assert.equal(results.filter((result) => !result.allowed).length, 0);
  assert.equal(await McpRateBucketModel.countDocuments({ scope: 'oauth-token' }), 1);
});

test('store failure: fail-closed scopes throw 503, grant-read falls back in-process, auth-fail never blocks', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  resetLocalRateCounters();
  await stubStore(['findOneAndUpdate', 'findOne'], async () => {
    for (const scope of ['oauth-register', 'consent-fail', 'oauth-token', 'grant-write', 'grant-confirm'] as const) {
      await assert.rejects(() => hitRateLimit(scope, 's'), (error: unknown) =>
        error instanceof HttpError && error.statusCode === 503 && error.code === 'RATE_LIMIT_UNAVAILABLE', scope);
    }
    await assert.rejects(() => peekRateLimit('consent-fail', 's'), (error: unknown) =>
      error instanceof HttpError && error.statusCode === 503);

    const reads = [];
    for (let index = 0; index < 61; index += 1) reads.push(await hitRateLimit('grant-read', 'grant-1', { now: T0 }));
    assert.equal(reads[59].allowed, true);
    assert.equal(reads[60].allowed, false, 'the in-process fallback still enforces 60/min');
    assert.equal(reads[60].fallback, true);

    const authFail = await hitRateLimit('auth-fail', '10.0.0.9');
    assert.equal(authFail.allowed, true);
  });
});

test('a duplicate-key race is retried, then treated as a store failure', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const original = McpRateBucketModel.findOneAndUpdate;
  let calls = 0;
  (McpRateBucketModel as any).findOneAndUpdate = function (...args: unknown[]) {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    return (original as any).apply(this, args);
  };
  try {
    const result = await hitRateLimit('oauth-register', '9.9.9.9', { now: T0 });
    assert.equal(result.count, 1);
    assert.equal(calls, 2);
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = original;
  }

  (McpRateBucketModel as any).findOneAndUpdate = () => { throw Object.assign(new Error('E11000'), { code: 11000 }); };
  try {
    await assert.rejects(() => hitRateLimit('oauth-register', '9.9.9.9', { now: T0 }), { statusCode: 503 });
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = original;
  }
});

test('review M1: rate-limit IP keys keep IPv4 and reduce IPv6 to its /64', () => {
  assert.equal(rateLimitIpKey('203.0.113.7'), '203.0.113.7');
  assert.equal(rateLimitIpKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(rateLimitIpKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
  assert.equal(rateLimitIpKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(rateLimitIpKey('::1'), '0:0:0:0::/64');
  assert.equal(rateLimitIpKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(rateLimitIpKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
  assert.equal(rateLimitIpKey('unknown'), 'unknown');
});
