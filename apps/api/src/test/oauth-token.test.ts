import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLogModel } from '../models/audit-log.model';
import { McpAuthCodeModel } from '../models/mcp-auth-code.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { CONSENT_BINDING_COOKIE } from '../oauth/authorize';
import { setOAuthClock } from '../oauth/clock';
import { openPair, sealPair } from '../oauth/replay';
import { generateOAuthToken, parseOAuthToken } from '../oauth/token-format';
import { findValidAccessToken } from '../oauth/token-store';
import { hashToken } from '../utils/token-hash';
import { useMongoReplSet } from './helpers/mongo-rs';
import {
  CLAUDE_CALLBACK,
  MCP_URL,
  PASSWORD,
  authorizeQuery,
  pkcePair,
  seedOAuthFixture,
  validAuthorizeParams,
  type Fixture,
} from './helpers/oauth-fixtures';
import { parseSetCookies, setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Story 8.6: token issuance, refresh rotation and revoke.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const IP = '203.0.113.20';
const HOUR_S = 3600;
const OTHER_CLIENT = 'ewk_client_test_other_0002';

const seed = async () => {
  setOAuthClock();
  await rs.reset();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  const fixture = await seedOAuthFixture();
  await McpOAuthClientModel.create({ clientId: OTHER_CLIENT, clientName: 'Khác', redirectUris: [CLAUDE_CALLBACK] });
  return fixture;
};

/** Real authorize → consent approve flow; returns the code and its PKCE verifier. */
const obtainCode = async (fixture: Fixture) => {
  const { verifier, challenge } = pkcePair();
  const authorize = await server.send({
    path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)),
    headers: { 'x-forwarded-for': IP },
  });
  assert.equal(authorize.status, 302, authorize.text);
  const requestId = String(authorize.headers.location).split('/').pop()!;
  const binding = parseSetCookies(authorize.headers)[CONSENT_BINDING_COOKIE].value;
  const approved = await server.json('POST', `/api/oauth/consent/${requestId}`, {
    decision: 'approve', password: PASSWORD, durationDays: 30,
  }, {
    cookie: `${fixture.specialist.cookie}; ${CONSENT_BINDING_COOKIE}=${binding}`,
    'x-requested-with': 'ework',
    'x-forwarded-for': IP,
  });
  assert.equal(approved.status, 200, approved.text);
  const code = new URL(approved.json.redirectTo).searchParams.get('code')!;
  return { code, verifier };
};

const form = (path: string, params: Record<string, string | string[] | undefined>, headers: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) body.append(key, item);
  }
  return server.send({
    method: 'POST',
    path,
    body: body.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': IP, ...headers },
  });
};

const exchange = (fixture: Fixture, code: string, verifier: string, overrides: Record<string, string | string[] | undefined> = {}) =>
  form('/api/oauth/token', {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: CLAUDE_CALLBACK,
    client_id: fixture.clientId,
    resource: MCP_URL,
    ...overrides,
  });

const refresh = (clientId: string, refreshToken: string, overrides: Record<string, string | undefined> = {}) =>
  form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...overrides });

/** Code → first token pair. */
const connect = async (fixture: Fixture) => {
  const { code, verifier } = await obtainCode(fixture);
  const response = await exchange(fixture, code, verifier);
  assert.equal(response.status, 200, response.text);
  return response.json as { access_token: string; refresh_token: string; expires_in: number; scope: string };
};

const assertOAuthError = (response: { status: number; json: any; text: string }, status: number, error: string) => {
  assert.equal(response.status, status, response.text);
  assert.equal(response.json?.error, error, response.text);
  assert.equal(typeof response.json.error_description, 'string');
};

const onlyGrant = async () => McpGrantModel.findOne({}).sort({ createdAt: -1 }).lean() as Promise<any>;

test('token format: prefix + 32 random bytes + checksum; malformed values rejected without DB', () => {
  const access = generateOAuthToken('access');
  const refreshToken = generateOAuthToken('refresh');
  assert.match(access, /^ewk_at_[A-Za-z0-9_-]{49}$/);
  assert.match(refreshToken, /^ewk_rt_[A-Za-z0-9_-]{49}$/);
  assert.deepEqual(parseOAuthToken(access), { kind: 'access' });
  assert.deepEqual(parseOAuthToken(refreshToken), { kind: 'refresh' });
  const flipped = access.slice(0, 20) + (access[20] === 'A' ? 'B' : 'A') + access.slice(21);
  assert.equal(parseOAuthToken(flipped), null, 'checksum catches a changed character');
  assert.equal(parseOAuthToken(`ewk_rt_${access.slice(7)}`), null, 'checksum binds the prefix');
  for (const bad of ['', 'abc', access + 'x', access.slice(0, -1), 42, null, `Bearer ${access}`]) {
    assert.equal(parseOAuthToken(bad), null, String(bad));
  }
  assert.notEqual(generateOAuthToken('access'), generateOAuthToken('access'));
});

test('replay seal: opens only with the presented refresh token and the same row', () => {
  const presented = generateOAuthToken('refresh');
  const pair = { accessToken: 'a', refreshToken: 'r', accessExpiresAt: 1, scope: 'mcp' };
  const sealed = sealPair(presented, 'row-1', pair);
  assert.doesNotMatch(JSON.stringify(sealed), /"a"|"r"/);
  assert.deepEqual(openPair(presented, 'row-1', sealed), pair);
  assert.equal(openPair(generateOAuthToken('refresh'), 'row-1', sealed), null);
  assert.equal(openPair(presented, 'row-2', sealed), null);
  assert.equal(openPair(presented, 'row-1', null), null);
});

test('8.6 AC1: code exchange issues a 1 h access token and a refresh token, stored only as HMAC', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  const before = Date.now();
  const response = await exchange(fixture, code, verifier);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers.pragma, 'no-cache');
  assert.match(String(response.headers['content-type']), /application\/json/);

  const body = response.json;
  assert.equal(body.token_type, 'Bearer');
  assert.equal(body.expires_in, HOUR_S);
  assert.equal(body.scope, 'mcp offline_access');
  assert.deepEqual(parseOAuthToken(body.access_token), { kind: 'access' });
  assert.deepEqual(parseOAuthToken(body.refresh_token), { kind: 'refresh' }, 'allowlisted client always gets a refresh token');

  const grant = await onlyGrant();
  const tokens: any[] = await McpTokenModel.find({}).select('+replay').lean();
  assert.equal(tokens.length, 2);
  const raw = JSON.stringify(tokens);
  assert.ok(!raw.includes(body.access_token) && !raw.includes(body.refresh_token), 'no plaintext token stored');
  const access = tokens.find((item) => item.kind === 'access');
  const refreshRow = tokens.find((item) => item.kind === 'refresh');
  assert.equal(access.tokenHash, hashToken(body.access_token).hash);
  assert.equal(access.pepperVersion, 1);
  assert.equal(refreshRow.tokenHash, hashToken(body.refresh_token).hash);
  for (const row of tokens) {
    assert.equal(row.resource, MCP_URL, 'audience = canonical MCP URL');
    assert.equal(row.clientId, fixture.clientId);
    assert.equal(String(row.grant), String(grant._id));
    assert.equal(String(row.user), fixture.specialist.id);
    assert.equal(row.status, 'ACTIVE');
  }
  const accessExpiry = new Date(access.expiresAt).getTime();
  assert.ok(accessExpiry >= before + HOUR_S * 1000 - 1000 && accessExpiry <= Date.now() + HOUR_S * 1000);
  assert.equal(new Date(refreshRow.expiresAt).getTime(), new Date(grant.expiresAt).getTime(), 'refresh lives as long as the grant');
  assert.ok((await McpAuthCodeModel.findOne({}).lean() as any).usedAt, 'code claimed');

  const found = await findValidAccessToken(body.access_token);
  assert.ok(found);
  assert.equal(String(found!.grant._id), String(grant._id));
  assert.equal(await findValidAccessToken(body.refresh_token), null, 'a refresh token is not an access token');
});

test('8.6 verifier lookup: malformed tokens never reach the database; expired or revoked ones are null', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const original = McpTokenModel.findOne;
  let reads = 0;
  (McpTokenModel as any).findOne = function (...args: unknown[]) {
    reads += 1;
    return (original as any).apply(this, args);
  };
  try {
    const bad = pair.access_token.slice(0, -1) + (pair.access_token.endsWith('A') ? 'B' : 'A');
    assert.equal(await findValidAccessToken(bad), null);
    assert.equal(await findValidAccessToken('rác'), null);
    assert.equal(reads, 0, 'checksum failure answered without a DB read');
    assert.equal(await findValidAccessToken(generateOAuthToken('access')), null, 'well-formed but unknown');
    assert.equal(reads, 1);
  } finally {
    (McpTokenModel as any).findOne = original;
  }
  assert.ok(await findValidAccessToken(pair.access_token));
  assert.equal(await findValidAccessToken(pair.access_token, new Date(Date.now() + HOUR_S * 1000 + 1000)), null, 'expired after 1 h');
});

test('8.6 AC2: wrong PKCE, resource, client, redirect, content type or an expired code → RFC 6749 error, no token', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);

  assertOAuthError(await exchange(fixture, code, pkcePair().verifier), 400, 'invalid_grant');
  assertOAuthError(await exchange(fixture, code, 'short'), 400, 'invalid_grant');
  assertOAuthError(await exchange(fixture, code, verifier, { resource: 'https://ework.example.vn/api/other' }), 400, 'invalid_target');
  assertOAuthError(await exchange(fixture, code, verifier, { resource: 'https://evil.example/api/mcp' }), 400, 'invalid_target');
  assertOAuthError(await exchange(fixture, code, verifier, { client_id: OTHER_CLIENT }), 400, 'invalid_grant');
  assertOAuthError(await exchange(fixture, code, verifier, { client_id: 'ewk_client_unknown' }), 401, 'invalid_client');
  assertOAuthError(await exchange(fixture, code, verifier, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }), 400, 'invalid_grant');
  assertOAuthError(await exchange(fixture, code, verifier, { code_verifier: undefined }), 400, 'invalid_request');
  assertOAuthError(await exchange(fixture, code, verifier, { client_id: undefined }), 400, 'invalid_request');
  assertOAuthError(await exchange(fixture, code, verifier, { code: [code, code] }), 400, 'invalid_request');
  assertOAuthError(await exchange(fixture, code, verifier, { grant_type: 'password' }), 400, 'unsupported_grant_type');
  assertOAuthError(await exchange(fixture, 'A'.repeat(43), verifier), 400, 'invalid_grant');

  const json = await server.json('POST', '/api/oauth/token', {
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK, client_id: fixture.clientId, resource: MCP_URL,
  }, { 'x-forwarded-for': IP });
  assertOAuthError(json, 400, 'invalid_request');
  assert.equal(json.headers['cache-control'], 'no-store');

  assert.equal(await McpTokenModel.countDocuments(), 0, 'no token issued');
  assert.equal((await McpAuthCodeModel.findOne({}).lean() as any).usedAt, null, 'failed attempts do not burn the code');
  assert.equal((await onlyGrant()).status, 'ACTIVE');

  setOAuthClock(() => Date.now() + 61_000);
  assertOAuthError(await exchange(fixture, code, verifier), 400, 'invalid_grant');
  setOAuthClock();
  assert.equal(await McpTokenModel.countDocuments(), 0);

  // Missing resource defaults to the canonical URL; the code still works.
  const ok = await exchange(fixture, code, verifier, { resource: undefined });
  assert.equal(ok.status, 200, ok.text);
});

test('8.6 AC2: a grant revoked before redemption yields invalid_grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  await McpGrantModel.updateOne({}, { $set: { status: 'REVOKED', revokeReason: 'USER_REVOKED' } });
  assertOAuthError(await exchange(fixture, code, verifier), 400, 'invalid_grant');
  assert.equal(await McpTokenModel.countDocuments(), 0);
});

test('8.6 AC3: a reused code revokes the grant (CODE_REUSE) and every token of it', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  const first = await exchange(fixture, code, verifier);
  assert.equal(first.status, 200, first.text);
  assert.ok(await findValidAccessToken(first.json.access_token));

  const second = await exchange(fixture, code, verifier);
  assertOAuthError(second, 400, 'invalid_grant');
  const grant = await onlyGrant();
  assert.equal(grant.status, 'REVOKED');
  assert.equal(grant.revokeReason, 'CODE_REUSE');
  assert.equal(await McpTokenModel.countDocuments({ status: 'ACTIVE' }), 0);
  assert.equal(await findValidAccessToken(first.json.access_token), null);
  assertOAuthError(await refresh(fixture.clientId, first.json.refresh_token), 400, 'invalid_grant');
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_REVOKED' }).lean();
  assert.equal(audit.metadata.reason, 'CODE_REUSE');
  assert.equal(String(audit.entityId), String(grant._id));
});

test('8.6 AC3: two concurrent redemptions of one code → one pair, then the grant is revoked', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  const results = await Promise.all([exchange(fixture, code, verifier), exchange(fixture, code, verifier)]);
  const statuses = results.map((item) => item.status).sort();
  assert.deepEqual(statuses, [200, 400], results.map((item) => item.text).join(' | '));
  assert.equal(results.find((item) => item.status === 400)!.json.error, 'invalid_grant');
  assert.equal(await McpTokenModel.countDocuments({ kind: 'access' }), 1, 'only one pair issued');
  const grant = await onlyGrant();
  assert.equal(grant.revokeReason, 'CODE_REUSE');
  assert.equal(await McpTokenModel.countDocuments({ status: 'ACTIVE' }), 0);
});

test('8.6 AC4: refresh rotates atomically, binds client and resource, never extends the grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const grantBefore = await onlyGrant();

  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token, { resource: 'https://ework.example.vn/khac' }), 400, 'invalid_target');
  assertOAuthError(await refresh(OTHER_CLIENT, pair.refresh_token), 400, 'invalid_grant');
  const untouched: any = await McpTokenModel.findOne({ tokenHash: hashToken(pair.refresh_token).hash }).lean();
  assert.equal(untouched.status, 'ACTIVE', 'a refused refresh does not consume the token');
  assert.equal((await onlyGrant()).status, 'ACTIVE', 'an ACTIVE token from another client does not revoke');

  setOAuthClock(() => Date.now() + 10 * 60 * 1000);
  const rotated = await refresh(fixture.clientId, pair.refresh_token);
  assert.equal(rotated.status, 200, rotated.text);
  assert.equal(rotated.headers['cache-control'], 'no-store');
  assert.equal(rotated.json.token_type, 'Bearer');
  assert.equal(rotated.json.expires_in, HOUR_S);
  assert.notEqual(rotated.json.access_token, pair.access_token);
  assert.notEqual(rotated.json.refresh_token, pair.refresh_token);

  const old: any = await McpTokenModel.findOne({ tokenHash: hashToken(pair.refresh_token).hash }).lean();
  const next: any = await McpTokenModel.findOne({ tokenHash: hashToken(rotated.json.refresh_token).hash }).lean();
  assert.equal(old.status, 'USED');
  assert.ok(old.usedAt);
  assert.equal(String(old.successor), String(next._id));
  assert.equal(next.status, 'ACTIVE');
  assert.equal(next.clientId, fixture.clientId);
  assert.equal(next.resource, MCP_URL);

  const grantAfter = await onlyGrant();
  assert.equal(new Date(grantAfter.expiresAt).getTime(), new Date(grantBefore.expiresAt).getTime(), 'grant.expiresAt unchanged');
  assert.equal(new Date(next.expiresAt).getTime(), new Date(grantBefore.expiresAt).getTime());
  assert.ok(await findValidAccessToken(rotated.json.access_token, new Date(Date.now() + 10 * 60 * 1000)));

  // Explicit canonical resource (trailing slash tolerated) also works.
  setOAuthClock();
  const again = await refresh(fixture.clientId, rotated.json.refresh_token, { resource: `${MCP_URL}/` });
  assert.equal(again.status, 200, again.text);
});

test('8.6 AC4: an access token never outlives its grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const grant = await onlyGrant();
  const nearEnd = new Date(grant.expiresAt).getTime() - 10 * 60 * 1000;
  setOAuthClock(() => nearEnd);
  const rotated = await refresh(fixture.clientId, pair.refresh_token);
  setOAuthClock();
  assert.equal(rotated.status, 200, rotated.text);
  assert.equal(rotated.json.expires_in, 600);
  const access: any = await McpTokenModel.findOne({ tokenHash: hashToken(rotated.json.access_token).hash }).lean();
  assert.equal(new Date(access.expiresAt).getTime(), new Date(grant.expiresAt).getTime());
});

test('8.6 AC5: same client within 30 s gets the same pair; after 31 s the grant is revoked (REFRESH_REUSE)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const t0 = Date.now();
  setOAuthClock(() => t0);
  const rotated = await refresh(fixture.clientId, pair.refresh_token);
  assert.equal(rotated.status, 200, rotated.text);

  setOAuthClock(() => t0 + 29_000);
  const replay = await refresh(fixture.clientId, pair.refresh_token);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.access_token, rotated.json.access_token, 'same access token');
  assert.equal(replay.json.refresh_token, rotated.json.refresh_token, 'same refresh token');
  assert.equal(replay.json.expires_in, HOUR_S - 29);
  assert.equal(await McpTokenModel.countDocuments(), 4, 'no extra tokens for a replay');
  assert.equal((await onlyGrant()).status, 'ACTIVE');

  setOAuthClock(() => t0 + 31_000);
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
  const grant = await onlyGrant();
  assert.equal(grant.status, 'REVOKED');
  assert.equal(grant.revokeReason, 'REFRESH_REUSE');
  assert.equal(await McpTokenModel.countDocuments({ status: 'ACTIVE' }), 0, 'every token of the grant dies');
  assert.equal(await McpTokenModel.countDocuments({ replay: { $ne: null } }), 0, 'sealed copies erased');
  assert.equal(await McpTokenModel.countDocuments({ status: 'USED' }), 1, 'USED token kept for reuse detection');
  setOAuthClock();
  assertOAuthError(await refresh(fixture.clientId, rotated.json.refresh_token), 400, 'invalid_grant');
  assert.equal(await findValidAccessToken(rotated.json.access_token), null);
});

test('8.6 AC5: a used refresh token from another client within 30 s revokes the grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const rotated = await refresh(fixture.clientId, pair.refresh_token);
  assert.equal(rotated.status, 200, rotated.text);
  assertOAuthError(await refresh(OTHER_CLIENT, pair.refresh_token), 400, 'invalid_grant');
  const grant = await onlyGrant();
  assert.equal(grant.revokeReason, 'REFRESH_REUSE');
  assertOAuthError(await refresh(fixture.clientId, rotated.json.refresh_token), 400, 'invalid_grant');
});

test('8.6 AC5: a replay after the successor rotated is refused without revoking', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const first = await refresh(fixture.clientId, pair.refresh_token);
  const second = await refresh(fixture.clientId, first.json.refresh_token);
  assert.equal(second.status, 200, second.text);
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
  assert.equal((await onlyGrant()).status, 'ACTIVE');
  const old: any = await McpTokenModel.findOne({ tokenHash: hashToken(pair.refresh_token).hash }).select('+replay').lean();
  assert.equal(old.replay, null, 'the predecessor copy is erased when its successor rotates');
});

test('8.6 AC5: concurrent refreshes of one token → the same pair, no branch, no revocation', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  for (let round = 0; round < 3; round += 1) {
    const pair = await connect(fixture);
    const results = await Promise.all([
      refresh(fixture.clientId, pair.refresh_token),
      refresh(fixture.clientId, pair.refresh_token),
      refresh(fixture.clientId, pair.refresh_token),
    ]);
    for (const result of results) assert.equal(result.status, 200, result.text);
    assert.equal(new Set(results.map((item) => item.json.access_token)).size, 1, 'one access token');
    assert.equal(new Set(results.map((item) => item.json.refresh_token)).size, 1, 'one refresh token');
    const grant = await onlyGrant();
    assert.equal(grant.status, 'ACTIVE');
    assert.equal(await McpTokenModel.countDocuments({ grant: grant._id }), 4, 'exactly one rotation');
    assert.equal(await McpTokenModel.countDocuments({ grant: grant._id, status: 'USED' }), 1);
  }
});

test('8.6 AC6: every refresh failure is invalid_grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);

  assertOAuthError(await refresh(fixture.clientId, 'rác'), 400, 'invalid_grant');
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token.slice(0, -1) + 'x'), 400, 'invalid_grant');
  assertOAuthError(await refresh(fixture.clientId, pair.access_token), 400, 'invalid_grant');
  assertOAuthError(await refresh(fixture.clientId, generateOAuthToken('refresh')), 400, 'invalid_grant');
  assertOAuthError(await refresh('ewk_client_unknown', pair.refresh_token), 400, 'invalid_grant');

  const grant = await onlyGrant();
  setOAuthClock(() => new Date(grant.expiresAt).getTime() + 1000);
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
  setOAuthClock();

  await McpGrantModel.updateOne({ _id: grant._id }, { $set: { status: 'REVOKED', revokeReason: 'USER_REVOKED' } });
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
  await McpGrantModel.updateOne({ _id: grant._id }, { $set: { status: 'ACTIVE', revokeReason: null } });

  await McpTokenModel.updateOne({ tokenHash: hashToken(pair.refresh_token).hash }, { $set: { status: 'REVOKED' } });
  assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
  assertOAuthError(await refresh(fixture.clientId, ''), 400, 'invalid_request');
  assert.equal(await McpTokenModel.countDocuments(), 2, 'nothing issued');
});

test('8.6 AC7: /revoke with an access or refresh token revokes the whole grant (CLIENT_REVOKED); unknown → 200', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  for (const pick of ['access_token', 'refresh_token'] as const) {
    const pair = await connect(fixture);
    const foreign = await form('/api/oauth/revoke', { token: pair[pick], client_id: OTHER_CLIENT });
    assert.equal(foreign.status, 200);
    assert.equal((await onlyGrant()).status, 'ACTIVE', 'a client that does not own the token revokes nothing');

    const response = await form('/api/oauth/revoke', { token: pair[pick], token_type_hint: pick, client_id: fixture.clientId });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers['cache-control'], 'no-store');
    const grant = await onlyGrant();
    assert.equal(grant.status, 'REVOKED', pick);
    assert.equal(grant.revokeReason, 'CLIENT_REVOKED');
    assert.equal(await findValidAccessToken(pair.access_token), null);
    assertOAuthError(await refresh(fixture.clientId, pair.refresh_token), 400, 'invalid_grant');
    const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_REVOKED', entityId: grant._id }).lean();
    assert.equal(audit.metadata.reason, 'CLIENT_REVOKED');
    assert.equal(String(audit.actor), fixture.specialist.id);
  }

  assert.equal((await form('/api/oauth/revoke', { token: generateOAuthToken('access') })).status, 200);
  assert.equal((await form('/api/oauth/revoke', { token: 'không-phải-token' })).status, 200);
  const again = await form('/api/oauth/revoke', { token: generateOAuthToken('refresh'), client_id: fixture.clientId });
  assert.equal(again.status, 200);
  assertOAuthError(await form('/api/oauth/revoke', {}), 400, 'invalid_request');
  const json = await server.json('POST', '/api/oauth/revoke', { token: generateOAuthToken('access') }, { 'x-forwarded-for': IP });
  assertOAuthError(json, 400, 'invalid_request');
});

test('8.6 AC8: oauth-token is limited to 30/min per client (429 + Retry-After)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const junk = () => refresh(fixture.clientId, generateOAuthToken('refresh'));
  const results = await Promise.all(Array.from({ length: 30 }, junk));
  assert.ok(results.every((item) => item.status === 400), 'first 30 are processed');
  const limited = await junk();
  assertOAuthError(limited, 429, 'too_many_requests');
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  const bucket: any = await McpRateBucketModel.findOne({ scope: 'oauth-token', subject: fixture.clientId }).lean();
  assert.equal(bucket.count, 31);
  const other = await refresh(OTHER_CLIENT, generateOAuthToken('refresh'));
  assertOAuthError(other, 400, 'invalid_grant');
});

test('8.6 AC8: rate-limit store or token store failure → 503, nothing issued, code not burned', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);

  const originalBucket = McpRateBucketModel.findOneAndUpdate;
  (McpRateBucketModel as any).findOneAndUpdate = () => { throw new Error('store down'); };
  try {
    assertOAuthError(await exchange(fixture, code, verifier), 503, 'temporarily_unavailable');
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = originalBucket;
  }

  const originalCreate = McpTokenModel.create;
  (McpTokenModel as any).create = async () => { throw new Error('token store down'); };
  try {
    const response = await exchange(fixture, code, verifier);
    assertOAuthError(response, 503, 'temporarily_unavailable');
    assert.doesNotMatch(response.text, /token store down/);
  } finally {
    (McpTokenModel as any).create = originalCreate;
  }
  assert.equal(await McpTokenModel.countDocuments(), 0);
  assert.equal((await McpAuthCodeModel.findOne({}).lean() as any).usedAt, null, 'the claim rolled back with the transaction');
  const ok = await exchange(fixture, code, verifier);
  assert.equal(ok.status, 200, ok.text);
});

test('8.6 AD-47: MCP_ALLOWED_CIDRS applies to /token', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  process.env.MCP_ALLOWED_CIDRS = '160.79.104.0/21';
  try {
    assertOAuthError(await exchange(fixture, code, verifier), 403, 'access_denied');
    const inside = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK, client_id: fixture.clientId, resource: MCP_URL,
    }, { 'x-forwarded-for': '160.79.105.7' });
    assert.equal(inside.status, 200, inside.text);
  } finally {
    delete process.env.MCP_ALLOWED_CIDRS;
  }
});

test('review L4: a used code presented by another client is refused without revoking the grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  const first = await exchange(fixture, code, verifier);
  assert.equal(first.status, 200, first.text);

  const foreign = await exchange(fixture, code, 'x'.repeat(43), { client_id: OTHER_CLIENT, redirect_uri: 'https://evil.example.com/cb' });
  assertOAuthError(foreign, 400, 'invalid_grant');
  assert.equal((await onlyGrant()).status, 'ACTIVE', 'a foreign client cannot revoke the victim grant');
  assert.ok(await findValidAccessToken(first.json.access_token));
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_REVOKED' }), 0);

  const sameClient = await exchange(fixture, code, verifier);
  assertOAuthError(sameClient, 400, 'invalid_grant');
  assert.equal((await onlyGrant()).revokeReason, 'CODE_REUSE', 'the owning client still triggers the reuse revocation');
});

test('review L3: /token re-checks redirect_uri against the current OAUTH_REDIRECT_ALLOWLIST (code not burned)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { code, verifier } = await obtainCode(fixture);
  const saved = process.env.OAUTH_REDIRECT_ALLOWLIST;
  process.env.OAUTH_REDIRECT_ALLOWLIST = 'https://claude.com/api/mcp/auth_callback';
  try {
    assertOAuthError(await exchange(fixture, code, verifier), 400, 'invalid_grant');
  } finally {
    if (saved === undefined) delete process.env.OAUTH_REDIRECT_ALLOWLIST;
    else process.env.OAUTH_REDIRECT_ALLOWLIST = saved;
  }
  assert.equal(await McpTokenModel.countDocuments({}), 0);
  assert.equal((await McpAuthCodeModel.findOne({}).lean() as any).usedAt, null);
  assert.equal((await onlyGrant()).status, 'ACTIVE');
  const restored = await exchange(fixture, code, verifier);
  assert.equal(restored.status, 200, restored.text);
});

test('review M2: clearing the predecessor replay copy is scoped to the grant and uses an index (no COLLSCAN)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const pair = await connect(fixture);
  const first = await refresh(fixture.clientId, pair.refresh_token);
  assert.equal(first.status, 200, first.text);

  const filters: any[] = [];
  const original = McpTokenModel.updateOne;
  (McpTokenModel as any).updateOne = function (this: unknown, filter: any, ...rest: unknown[]) {
    if (filter && 'successor' in filter) filters.push(filter);
    return (original as any).call(this, filter, ...rest);
  };
  try {
    const second = await refresh(fixture.clientId, first.json.refresh_token);
    assert.equal(second.status, 200, second.text);
  } finally {
    (McpTokenModel as any).updateOne = original;
  }
  assert.ok(filters.length >= 1, 'the successor update ran');
  const grant = await onlyGrant();
  for (const filter of filters) {
    assert.equal(String(filter.grant), String(grant._id), 'filter carries the grant (prefix of {grant, status})');
    const explained: any = await McpTokenModel.collection.find(filter).explain('queryPlanner');
    const plan = JSON.stringify(explained.queryPlanner.winningPlan);
    assert.doesNotMatch(plan, /COLLSCAN/, plan);
    assert.match(plan, /IXSCAN/, plan);
  }
});
