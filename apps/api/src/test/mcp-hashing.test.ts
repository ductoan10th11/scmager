import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { Types } from 'mongoose';
import { assertMcpConfig, getMcpConfig } from '../configs/mcp';
import { assertRuntimeConfig } from '../configs/runtime-config';
import { canonicalHash, canonicalJson } from '../utils/canonical-hash';
import { candidateTokenHashes, hashToken, hashTokenWithVersion, safeEqual, verifyTokenHash } from '../utils/token-hash';

// Story 8.2: token-hash, canonical-hash and MCP startup config.
process.env.JWT_SECRET = 'test-jwt-secret-for-mcp-hashing';
process.env.MONGO_URI = 'mongodb://127.0.0.1:1/unused';
const PEPPER_V1 = 'pepper-version-one-0123456789abcdef';
const PEPPER_V2 = 'pepper-version-two-0123456789abcdef';
const MCP_KEYS = ['MCP_ENABLED', 'MCP_TOKEN_PEPPER', 'MCP_TOKEN_PEPPER_VERSION', 'MCP_TOKEN_PEPPER_PREVIOUS', 'PUBLIC_BASE_URL', 'MCP_CURSOR_SECRET'] as const;
const CURSOR_SECRET = 'cursor-secret-for-config-test-0123456789';

const withEnv = (values: Partial<Record<(typeof MCP_KEYS)[number], string>>, run: () => void) => {
  const saved = Object.fromEntries(MCP_KEYS.map((key) => [key, process.env[key]]));
  for (const key of MCP_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    run();
  } finally {
    for (const key of MCP_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

test('8.2 token-hash: same value and pepper version give the same HMAC-SHA256 hex hash', () => {
  withEnv({ MCP_TOKEN_PEPPER: PEPPER_V1 }, () => {
    const first = hashToken('access-token-value');
    assert.deepEqual(first, hashToken('access-token-value'));
    assert.equal(first.pepperVersion, 1);
    assert.match(first.hash, /^[0-9a-f]{64}$/);
    assert.notEqual(first.hash, hashToken('access-token-valuE').hash);
    assert.ok(verifyTokenHash('access-token-value', first));
    assert.equal(verifyTokenHash('other-value', first), false);
  });
});

test('8.2 token-hash: another pepper version gives a different hash; rotation keeps old hashes verifiable', () => {
  let v1Hash = '';
  withEnv({ MCP_TOKEN_PEPPER: PEPPER_V1, MCP_TOKEN_PEPPER_VERSION: '1' }, () => { v1Hash = hashToken('refresh-token').hash; });
  withEnv({ MCP_TOKEN_PEPPER: PEPPER_V2, MCP_TOKEN_PEPPER_VERSION: '2', MCP_TOKEN_PEPPER_PREVIOUS: `1:${PEPPER_V1}` }, () => {
    const v2 = hashToken('refresh-token');
    assert.equal(v2.pepperVersion, 2);
    assert.notEqual(v2.hash, v1Hash);
    assert.equal(hashTokenWithVersion('refresh-token', 1).hash, v1Hash);
    assert.deepEqual(candidateTokenHashes('refresh-token'), [v2, { hash: v1Hash, pepperVersion: 1 }]);
    assert.ok(verifyTokenHash('refresh-token', { hash: v1Hash, pepperVersion: 1 }));
    assert.equal(verifyTokenHash('refresh-token', { hash: v1Hash, pepperVersion: 2 }), false, 'wrong version does not verify');
    assert.equal(verifyTokenHash('refresh-token', { hash: v1Hash, pepperVersion: 7 }), false, 'unknown version does not verify');
  });
  withEnv({ MCP_TOKEN_PEPPER: PEPPER_V2, MCP_TOKEN_PEPPER_VERSION: '1' }, () => {
    assert.notEqual(hashToken('refresh-token').hash, v1Hash, 'a different pepper under the same version differs');
  });
});

test('8.2 token-hash: hashing without a configured pepper fails loudly', () => {
  withEnv({}, () => {
    assert.throws(() => hashToken('x'), /pepper version 1 is not configured/);
  });
});

test('8.2 token-hash: safeEqual compares in constant time and handles length mismatch', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('é', 'e'), false);
});

test('8.2 canonical-hash: key order does not matter at any depth; values and array order do', () => {
  const left = { b: 1, a: { d: [1, { z: true, y: null }], c: 'x' }, when: new Date('2026-12-03T00:00:00.000Z') };
  const right = { when: new Date('2026-12-03T00:00:00.000Z'), a: { c: 'x', d: [1, { y: null, z: true }] }, b: 1 };
  assert.equal(canonicalHash(left), canonicalHash(right));
  assert.match(canonicalHash(left), /^[0-9a-f]{64}$/);
  assert.equal(canonicalJson(left), '{"a":{"c":"x","d":[1,{"y":null,"z":true}]},"b":1,"when":"2026-12-03T00:00:00.000Z"}');
  assert.notEqual(canonicalHash({ a: [1, 2] }), canonicalHash({ a: [2, 1] }));
  assert.notEqual(canonicalHash({ a: 1 }), canonicalHash({ a: '1' }));
  assert.equal(canonicalHash({ a: 1, skip: undefined }), canonicalHash({ a: 1 }), 'undefined members are dropped like JSON');
  const id = new Types.ObjectId();
  assert.equal(canonicalJson({ id }), `{"id":"${id.toHexString()}"}`);
  assert.throws(() => canonicalJson({ big: BigInt(1) }), /bigint/);
});

test('8.2 config: MCP_ENABLED=true without MCP_TOKEN_PEPPER fails the startup check', () => {
  withEnv({ MCP_ENABLED: 'true' }, () => {
    assert.throws(() => assertMcpConfig(), /MCP_TOKEN_PEPPER is required when MCP_ENABLED=true/);
    assert.throws(() => assertRuntimeConfig(), /MCP_TOKEN_PEPPER is required/);
  });
  withEnv({ MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: 'too-short' }, () => {
    assert.throws(() => assertMcpConfig(), /at least 32 characters/);
  });
  withEnv({ MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: PEPPER_V1, MCP_TOKEN_PEPPER_VERSION: 'two' }, () => {
    assert.throws(() => assertMcpConfig(), /positive integer/);
  });
  withEnv({ MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: PEPPER_V1, PUBLIC_BASE_URL: 'https://ework.example.vn' }, () => {
    assert.throws(() => assertMcpConfig(), /MCP_CURSOR_SECRET is required when MCP_ENABLED=true/);
  });
  withEnv({ MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: PEPPER_V1, PUBLIC_BASE_URL: 'https://ework.example.vn', MCP_CURSOR_SECRET: 'short' }, () => {
    assert.throws(() => assertMcpConfig(), /MCP_CURSOR_SECRET must be at least 32 characters/);
  });
  withEnv({ MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: PEPPER_V1, MCP_TOKEN_PEPPER_VERSION: '3', PUBLIC_BASE_URL: 'https://ework.example.vn', MCP_CURSOR_SECRET: CURSOR_SECRET }, () => {
    const config = assertMcpConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.pepperVersion, 3);
    assert.deepEqual([...config.peppers.keys()], [3]);
  });
  withEnv({}, () => {
    assert.equal(assertMcpConfig().enabled, false, 'MCP off needs no pepper');
    assert.equal(getMcpConfig().peppers.size, 0);
  });
});

test('8.2 config: the API process refuses to start when MCP is enabled without a pepper', () => {
  const apiRoot = path.resolve(__dirname, '../..');
  const result = spawnSync(process.execPath, [require.resolve('tsx/cli'), 'server.ts'], {
    cwd: apiRoot,
    timeout: 60_000,
    encoding: 'utf8',
    env: {
      ...process.env,
      APP_ROLE: 'api',
      PORT: '0',
      // Unreachable on purpose: if the check were missing, startup would fail later and differently.
      MONGO_URI: 'mongodb://127.0.0.1:1/never-used',
      JWT_SECRET: 'test-jwt-secret-for-startup-check',
      MCP_ENABLED: 'true',
      MCP_TOKEN_PEPPER: '',
      MCP_TOKEN_PEPPER_VERSION: '',
      MCP_TOKEN_PEPPER_PREVIOUS: '',
      EXTENSION_STATUS_INGEST_AUTOSTART: 'false',
    },
  });
  assert.equal(result.status, 1, `exit code 1 expected, got ${result.status} (signal ${result.signal})`);
  assert.match(result.stderr, /MCP_TOKEN_PEPPER is required when MCP_ENABLED=true/);
  assert.doesNotMatch(result.stdout, /MongoDB connected|Server is running/);
});
