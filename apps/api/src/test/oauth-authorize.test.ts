import assert from 'node:assert/strict';
import test from 'node:test';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { CONSENT_BINDING_COOKIE } from '../oauth/authorize';
import { hashToken } from '../utils/token-hash';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, MCP_URL, authorizeQuery, pkcePair, seedOAuthFixture, validAuthorizeParams } from './helpers/oauth-fixtures';
import { TEST_PUBLIC_BASE_URL, parseSetCookies, setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Story 8.4: GET /api/oauth/authorize.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const callbackParams = (location: string | undefined) => {
  assert.ok(location, 'Location header expected');
  const url = new URL(location!);
  assert.equal(`${url.origin}${url.pathname}`, CLAUDE_CALLBACK);
  return url.searchParams;
};

test('8.4 AC1: missing/unknown client_id or unregistered redirect_uri → error page on eWork, no redirect', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const cases = [
    validAuthorizeParams(fixture.clientId, challenge, { client_id: undefined }),
    validAuthorizeParams(fixture.clientId, challenge, { client_id: 'ewk_client_unknown' }),
    validAuthorizeParams(fixture.clientId, challenge, { client_id: 'bad id with spaces' }),
    validAuthorizeParams(fixture.clientId, challenge, { redirect_uri: undefined }),
    validAuthorizeParams(fixture.clientId, challenge, { redirect_uri: 'https://evil.example.com/cb' }),
    validAuthorizeParams(fixture.clientId, challenge, { redirect_uri: `${CLAUDE_CALLBACK}/` }),
    validAuthorizeParams(fixture.clientId, challenge, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }),
  ];
  for (const params of cases) {
    const response = await server.send({ path: authorizeQuery(params) });
    assert.equal(response.status, 400, JSON.stringify(params));
    assert.equal(response.headers.location, undefined, 'never redirects');
    assert.match(String(response.headers['content-type']), /text\/html/);
    assert.match(response.text, /Không thể kết nối với eWork/);
    assert.doesNotMatch(response.text, /evil|<script/i);
    assert.match(String(response.headers['content-security-policy']), /frame-ancestors 'none'/);
  }
  // Repeated parameters are ambiguous: treated as invalid, not as the first value.
  const repeated = await server.send({ path: `${authorizeQuery(validAuthorizeParams(fixture.clientId, challenge))}&redirect_uri=${encodeURIComponent('https://evil.example.com/cb')}` });
  assert.equal(repeated.status, 400);
  assert.equal(repeated.headers.location, undefined);
  assert.equal(await McpAuthRequestModel.countDocuments({}), 0);
});

test('8.4 AC2: invalid PKCE/state/resource/response_type → redirect with error, state and iss', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const cases: Array<[Record<string, string | undefined>, string, boolean]> = [
    [{ code_challenge: undefined }, 'invalid_request', true],
    [{ code_challenge: 'short' }, 'invalid_request', true],
    [{ code_challenge_method: undefined }, 'invalid_request', true],
    [{ code_challenge_method: 'plain' }, 'invalid_request', true],
    [{ state: undefined }, 'invalid_request', false],
    [{ resource: undefined }, 'invalid_target', true],
    [{ resource: 'https://ework.example.vn/mcp' }, 'invalid_target', true],
    [{ resource: 'https://evil.example.com/api/mcp' }, 'invalid_target', true],
    [{ resource: 'https://ework.example.vn/api/mcp#x' }, 'invalid_target', true],
    [{ response_type: 'token' }, 'unsupported_response_type', true],
    [{ response_type: undefined }, 'invalid_request', true],
    [{ scope: 'mcp admin' }, 'invalid_scope', true],
  ];
  for (const [override, error, hasState] of cases) {
    const response = await server.send({ path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge, override)) });
    assert.equal(response.status, 302, JSON.stringify(override));
    const params = callbackParams(response.headers.location);
    assert.equal(params.get('error'), error, JSON.stringify(override));
    assert.equal(params.get('iss'), TEST_PUBLIC_BASE_URL, JSON.stringify(override));
    assert.equal(params.get('state'), hasState ? 'state-from-claude-123' : null, JSON.stringify(override));
    assert.equal(params.has('code'), false);
    assert.equal(parseSetCookies(response.headers)[CONSENT_BINDING_COOKIE], undefined, 'no binding cookie on error');
  }
  assert.equal(await McpAuthRequestModel.countDocuments({}), 0);

  // Trailing slash and uppercase host still denote the canonical resource.
  for (const resource of [`${MCP_URL}/`, 'https://EWORK.example.vn/api/mcp']) {
    const response = await server.send({ path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge, { resource })) });
    assert.equal(response.status, 302);
    assert.match(String(response.headers.location), /^https:\/\/ework\.example\.vn\/connect\/consent\//, resource);
  }
});

test('8.4 AC3: valid request stores a hashed McpAuthRequest, sets the __Host- cookie and redirects to the consent page', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const before = Date.now();
  const response = await server.send({
    path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)),
    host: 'ework.example.vn',
  });
  assert.equal(response.status, 302);
  const location = String(response.headers.location);
  const match = location.match(/^https:\/\/ework\.example\.vn\/connect\/consent\/([A-Za-z0-9_-]{43})$/);
  assert.ok(match, location);
  const requestId = match![1];
  assert.equal(Buffer.from(requestId, 'base64url').length, 32);

  const cookie = parseSetCookies(response.headers)[CONSENT_BINDING_COOKIE];
  assert.ok(cookie, 'binding cookie set');
  const attributes = cookie.attributes.map((item) => item.toLowerCase());
  assert.ok(attributes.includes('httponly'));
  assert.ok(attributes.includes('secure'));
  assert.ok(attributes.includes('path=/'));
  assert.ok(attributes.includes('samesite=lax'));
  assert.ok(attributes.includes('max-age=600'));
  assert.equal(attributes.some((item) => item.startsWith('domain=')), false, '__Host- cookies carry no Domain');
  assert.notEqual(cookie.value, requestId);

  const stored: any = await McpAuthRequestModel.findOne({}).lean();
  assert.equal(stored.requestIdHash, hashToken(requestId).hash);
  assert.equal(stored.requestIdPepperVersion, 1);
  assert.equal(stored.bindingHash, hashToken(decodeURIComponent(cookie.value)).hash);
  assert.notEqual(String(stored._id), requestId);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(requestId));
  assert.equal(stored.status, 'PENDING');
  assert.equal(stored.user, null);
  assert.equal(stored.redirectUri, CLAUDE_CALLBACK);
  assert.equal(stored.state, 'state-from-claude-123');
  assert.equal(stored.codeChallenge, challenge);
  assert.equal(stored.codeChallengeMethod, 'S256');
  assert.equal(stored.resource, MCP_URL);
  assert.deepEqual(stored.scopes, ['mcp', 'offline_access']);
  const ttl = stored.expiresAt.getTime() - before;
  assert.ok(ttl > 9 * 60_000 && ttl <= 10 * 60_000 + 5_000, `TTL ${ttl}`);
});

test('8.4: the consent redirect uses PUBLIC_BASE_URL even when proxies forward another host', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const response = await server.send({
    path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)),
    headers: { 'x-forwarded-host': 'evil.example.com' },
  });
  assert.equal(response.status, 302);
  assert.match(String(response.headers.location), /^https:\/\/ework\.example\.vn\/connect\/consent\//);
  const spoofed = await server.send({ path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)), host: 'other-host.example' });
  assert.equal(spoofed.status, 403, 'Host other than PUBLIC_BASE_URL is refused');
});

test('review L2: /authorize is limited per IP (oauth-authorize 60/min, IPv6 per /64), fail closed, before any insert', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const path = authorizeQuery(validAuthorizeParams(fixture.clientId, challenge));
  for (let index = 1; index <= 60; index += 1) {
    const response = await server.send({ path, headers: { 'x-forwarded-for': `2001:db8:a:b::${index.toString(16)}` } });
    assert.equal(response.status, 302, `request ${index}`);
  }
  const limited = await server.send({ path, headers: { 'x-forwarded-for': '2001:db8:a:b:ffff:ffff:ffff:1' } });
  assert.equal(limited.status, 429, 'another address of the same /64 shares the bucket');
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(limited.headers.location, undefined);
  assert.match(String(limited.headers['content-type']), /text\/html/);
  assert.equal(await McpAuthRequestModel.countDocuments({}), 60, 'nothing stored once limited');

  const otherPrefix = await server.send({ path, headers: { 'x-forwarded-for': '2001:db8:a:c::1' } });
  assert.equal(otherPrefix.status, 302, 'another /64 is another subject');

  const original = McpRateBucketModel.findOneAndUpdate;
  (McpRateBucketModel as any).findOneAndUpdate = () => { throw new Error('store down'); };
  try {
    const down = await server.send({ path, headers: { 'x-forwarded-for': '198.51.100.5' } });
    assert.equal(down.status, 503, 'fail closed');
    assert.equal(down.headers.location, undefined);
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = original;
  }
  assert.equal(await McpAuthRequestModel.countDocuments({}), 61);
});

test('review L3: /authorize re-checks redirect_uri against the current OAUTH_REDIRECT_ALLOWLIST', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const { challenge } = pkcePair();
  const saved = process.env.OAUTH_REDIRECT_ALLOWLIST;
  process.env.OAUTH_REDIRECT_ALLOWLIST = 'https://claude.com/api/mcp/auth_callback';
  try {
    const response = await server.send({ path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)) });
    assert.equal(response.status, 400, 'a callback removed from the allowlist is refused even for a registered client');
    assert.equal(response.headers.location, undefined, 'never redirected');
    assert.match(response.text, /Không thể kết nối với eWork/);
  } finally {
    if (saved === undefined) delete process.env.OAUTH_REDIRECT_ALLOWLIST;
    else process.env.OAUTH_REDIRECT_ALLOWLIST = saved;
  }
  assert.equal(await McpAuthRequestModel.countDocuments({}), 0);
  const restored = await server.send({ path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)) });
  assert.equal(restored.status, 302);
});
