import assert from 'node:assert/strict';
import test from 'node:test';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { setOAuthClock } from '../oauth/clock';
import { useMongoReplSet } from './helpers/mongo-rs';
import { setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Story 8.3: dynamic client registration (RFC 7591) with exact allowlist and rate limit.
setOAuthTestEnv({ OAUTH_REDIRECT_ALLOWLIST: undefined, MCP_ALLOWED_CIDRS: undefined });
const rs = useMongoReplSet();
const server = useOAuthServer();

const CLAUDE_AI = 'https://claude.ai/api/mcp/auth_callback';
const CLAUDE_COM = 'https://claude.com/api/mcp/auth_callback';

let ipCounter = 0;
/** Unique client IP per call so the per-IP limit does not leak between tests. */
const freshIp = () => `198.51.100.${(ipCounter += 1)}`;

const register = (body: unknown, ip = freshIp(), headers: Record<string, string> = {}) =>
  server.json('POST', '/api/oauth/register', body, { 'x-forwarded-for': ip, ...headers });

test('8.3 AC3: allowlisted redirect_uris register a public client; other URL fields are ignored', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const response = await register({
    client_name: 'Claude',
    redirect_uris: [CLAUDE_AI, CLAUDE_COM],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    logo_uri: 'https://evil.example.com/logo.png',
    client_uri: 'https://evil.example.com',
    tos_uri: 'https://evil.example.com/tos',
    policy_uri: 'https://evil.example.com/policy',
    jwks_uri: 'https://evil.example.com/jwks',
    software_statement: 'x.y.z',
  });
  assert.equal(response.status, 201, response.text);
  assert.match(response.json.client_id, /^ewk_client_[A-Za-z0-9_-]{24}$/);
  assert.equal(response.json.token_endpoint_auth_method, 'none');
  assert.deepEqual(response.json.redirect_uris, [CLAUDE_AI, CLAUDE_COM]);
  assert.equal(response.json.client_name, 'Claude');
  assert.equal(typeof response.json.client_id_issued_at, 'number');
  assert.equal('client_secret' in response.json, false);
  assert.doesNotMatch(response.text, /evil/);

  const stored: any = await McpOAuthClientModel.findOne({ clientId: response.json.client_id }).lean();
  assert.ok(stored);
  assert.doesNotMatch(JSON.stringify(stored), /evil|logo|tos_uri|jwks|software/);
  assert.deepEqual(stored.redirectUris, [CLAUDE_AI, CLAUDE_COM]);
  assert.equal(stored.tokenEndpointAuthMethod, 'none');
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('8.3 AC4: redirect_uris outside the allowlist, with a fragment or not HTTPS → 400 invalid_redirect_uri, nothing stored', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const rejected = [
    'https://claude.ai/api/mcp/auth_callback/',
    'https://claude.ai/api/mcp/auth_callback#frag',
    'https://claude.ai/api/mcp/auth_callback?x=1',
    'https://claude.ai/api/mcp/auth_callback/extra',
    'https://claude.ai/api/mcp/auth_callbac',
    'https://CLAUDE.AI/api/mcp/auth_callback',
    'https://claude.ai/API/mcp/auth_callback',
    'http://claude.ai/api/mcp/auth_callback',
    'https://claude.ai.evil.com/api/mcp/auth_callback',
    'https://claude.ai:443/api/mcp/auth_callback',
    'https://evil.example.com/callback',
    'claude.ai/api/mcp/auth_callback',
    '',
  ];
  for (const uri of rejected) {
    const response = await register({ redirect_uris: [uri] });
    assert.equal(response.status, 400, uri);
    assert.equal(response.json.error, 'invalid_redirect_uri', uri);
  }
  for (const body of [
    { redirect_uris: [CLAUDE_AI, 'https://evil.example.com/cb'] },
    { redirect_uris: [] },
    { redirect_uris: CLAUDE_AI },
    { redirect_uris: [CLAUDE_AI, CLAUDE_COM, CLAUDE_AI] },
    { redirect_uris: [42] },
    {},
  ]) {
    const response = await register(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.json.error, 'invalid_redirect_uri', JSON.stringify(body));
  }
  assert.equal(await McpOAuthClientModel.countDocuments({}), 0);
});

test('8.3: client metadata limits (confidential client, grant types, client_name ≤ 64, JSON only)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const cases: Array<[unknown, string]> = [
    [{ redirect_uris: [CLAUDE_AI], token_endpoint_auth_method: 'client_secret_basic' }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_AI], grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_AI], response_types: ['token'] }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_AI], client_name: 'x'.repeat(65) }, 'invalid_client_metadata'],
    [{ redirect_uris: [CLAUDE_AI], client_name: 7 }, 'invalid_client_metadata'],
    [[CLAUDE_AI], 'invalid_client_metadata'],
  ];
  for (const [body, error] of cases) {
    const response = await register(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.json.error, error, JSON.stringify(body));
  }
  const form = await server.send({
    method: 'POST',
    path: '/api/oauth/register',
    body: `redirect_uris=${encodeURIComponent(CLAUDE_AI)}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': freshIp() },
  });
  assert.equal(form.status, 400);
  assert.equal(form.json.error, 'invalid_client_metadata');

  const big = await register({ redirect_uris: [CLAUDE_AI], client_name: 'x', padding: 'y'.repeat(17 * 1024) });
  assert.equal(big.status, 413, 'own parser limit is 16 KB, not the global 50 MB');
  assert.equal(big.json.error, 'invalid_request');

  const exact = await register({ redirect_uris: [CLAUDE_COM], client_name: 'x'.repeat(64) });
  assert.equal(exact.status, 201);
  assert.equal(await McpOAuthClientModel.countDocuments({}), 1);
});

test('8.3 AC5: 21st registration from one IP within a minute → 429 with Retry-After', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  // The rate window follows the OAuth clock: pin it 15 s into a minute so the
  // loop never crosses a window boundary, whatever the wall time.
  const pinned = Math.floor(Date.now() / 60_000) * 60_000 + 15_000;
  setOAuthClock(() => pinned);
  try {
    const ip = freshIp();
    const statuses: number[] = [];
    let last: any = null;
    for (let index = 0; index < 21; index += 1) {
      last = await register({ redirect_uris: [CLAUDE_AI] }, ip);
      statuses.push(last.status);
    }
    assert.deepEqual(statuses, [...Array(20).fill(201), 429]);
    assert.equal(last.json.error, 'too_many_requests');
    assert.equal(Number(last.headers['retry-after']), 45);

    // Another IP is unaffected; invalid requests still count against their own IP.
    assert.equal((await register({ redirect_uris: [CLAUDE_AI] })).status, 201);
    const bucket: any = await McpRateBucketModel.findOne({ scope: 'oauth-register', subject: ip }).lean();
    assert.equal(bucket.count, 21);
    assert.equal(bucket.windowStart.getTime(), pinned - 15_000);
    assert.ok(bucket.expiresAt > bucket.windowStart);
  } finally {
    setOAuthClock();
  }
});

test('8.3 AC5: rate-limit store failure → 503 (fail closed), no client created', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const original = McpRateBucketModel.findOneAndUpdate;
  (McpRateBucketModel as any).findOneAndUpdate = () => { throw new Error('store down'); };
  try {
    const response = await register({ redirect_uris: [CLAUDE_AI] });
    assert.equal(response.status, 503);
    assert.equal(response.json.error, 'temporarily_unavailable');
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = original;
  }
  assert.equal(await McpOAuthClientModel.countDocuments({}), 0);
});

test('8.3: MCP_ALLOWED_CIDRS restricts registration and raises the limit to 200/min inside the range', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  process.env.MCP_ALLOWED_CIDRS = '160.79.104.0/21';
  try {
    const outside = await register({ redirect_uris: [CLAUDE_AI] }, '203.0.113.9');
    assert.equal(outside.status, 403);
    assert.equal(outside.json.error, 'access_denied');

    const anthropicIp = '160.79.105.7';
    await McpRateBucketModel.create({
      scope: 'oauth-register',
      subject: anthropicIp,
      windowStart: new Date(Math.floor(Date.now() / 60_000) * 60_000),
      count: 150,
      expiresAt: new Date(Date.now() + 120_000),
    });
    const inside = await register({ redirect_uris: [CLAUDE_AI] }, anthropicIp);
    assert.equal(inside.status, 201, 'count 151 is within the 200/min trusted limit');
  } finally {
    delete process.env.MCP_ALLOWED_CIDRS;
  }
});
