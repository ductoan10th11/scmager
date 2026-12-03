import assert from 'node:assert/strict';
import test from 'node:test';
import { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { McpAuthCodeModel } from '../models/mcp-auth-code.model';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { NotificationModel } from '../models/notification.model';
import { CONSENT_BINDING_COOKIE } from '../oauth/authorize';
import { authService } from '../services/auth.service';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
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
import { TEST_PUBLIC_BASE_URL, parseSetCookies, setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Story 8.4: consent API (GET details, POST decision).
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const DAY = 24 * 60 * 60 * 1000;
const STATE = 'state-from-claude-123';

type Flow = { requestId: string; binding: string; challenge: string };

const startFlow = async (fixture: Fixture, ip = '203.0.113.10'): Promise<Flow> => {
  const { challenge } = pkcePair();
  const response = await server.send({
    path: authorizeQuery(validAuthorizeParams(fixture.clientId, challenge)),
    headers: { 'x-forwarded-for': ip },
  });
  assert.equal(response.status, 302, response.text);
  const requestId = String(response.headers.location).split('/').pop()!;
  const binding = parseSetCookies(response.headers)[CONSENT_BINDING_COOKIE].value;
  return { requestId, binding, challenge };
};

const cookies = (session: string | null, binding: string | null) =>
  [session, binding ? `${CONSENT_BINDING_COOKIE}=${binding}` : null].filter(Boolean).join('; ');

const getConsent = (flow: Flow, session: string | null, options: { binding?: string | null; ip?: string } = {}) =>
  server.send({
    path: `/api/oauth/consent/${flow.requestId}`,
    headers: { cookie: cookies(session, options.binding === undefined ? flow.binding : options.binding), 'x-forwarded-for': options.ip ?? '203.0.113.10' },
  });

const postConsent = (
  flow: Flow,
  session: string | null,
  body: Record<string, unknown>,
  options: { binding?: string | null; ip?: string; headers?: Record<string, string | undefined> } = {},
) => server.json('POST', `/api/oauth/consent/${flow.requestId}`, body, {
  cookie: cookies(session, options.binding === undefined ? flow.binding : options.binding),
  'x-requested-with': 'ework',
  'x-forwarded-for': options.ip ?? '203.0.113.10',
  ...options.headers,
});

const approve = (flow: Flow, session: string, extra: Record<string, unknown> = {}, ip?: string) =>
  postConsent(flow, session, { decision: 'approve', password: PASSWORD, durationDays: 30, ...extra }, { ip });

const redirectParams = (redirectTo: string) => {
  const url = new URL(redirectTo);
  assert.equal(`${url.origin}${url.pathname}`, CLAUDE_CALLBACK);
  return url.searchParams;
};

const seed = async (options?: { orgEnabled?: boolean }) => {
  await rs.reset();
  await McpGrantModel.syncIndexes();
  return seedOAuthFixture(options);
};

test('8.4 AC4: first authenticated GET locks the request to the session user; others get 403/410', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);

  const unauthenticated = await getConsent(flow, null);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).user, null, 'no lock without a session');

  const first = await getConsent(flow, fixture.specialist.cookie);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.data.allowed, true);
  assert.deepEqual(first.json.data.client, { name: 'Claude', redirectHost: 'claude.ai' });
  assert.equal(first.json.data.user.fullName, 'Người dùng chuyenvien');
  assert.equal(first.json.data.user.organizationName, 'UBND Xã A');
  assert.deepEqual(first.json.data.durations, [30, 60, 90]);
  assert.equal(first.json.data.existingConnection, null);
  assert.doesNotMatch(first.text, /auth_callback|state-from-claude|code_challenge|https:\/\//, 'no DCR URL or secret material');
  const locked: any = await McpAuthRequestModel.findOne({}).lean();
  assert.equal(String(locked.user), fixture.specialist.id);
  assert.ok(locked.lockedAt);

  const again = await getConsent(flow, fixture.specialist.cookie);
  assert.equal(again.status, 200, 'the same user can reload the page');

  const otherUser = await getConsent(flow, fixture.leader.cookie);
  assert.equal(otherUser.status, 403);
  assert.equal(otherUser.json.error.code, 'OAUTH_REQUEST_LOCKED');
  const otherPost = await approve(flow, fixture.leader.cookie);
  assert.equal(otherPost.status, 403);
  assert.equal(otherPost.json.error.code, 'OAUTH_REQUEST_LOCKED');

  const noCookie = await getConsent(flow, fixture.specialist.cookie, { binding: null });
  assert.equal(noCookie.status, 403);
  assert.equal(noCookie.json.error.code, 'OAUTH_BROWSER_MISMATCH');
  const wrongCookie = await getConsent(flow, fixture.specialist.cookie, { binding: 'A'.repeat(43) });
  assert.equal(wrongCookie.status, 403);
  const noCookiePost = await approve({ ...flow, binding: '' }, fixture.specialist.cookie);
  assert.equal(noCookiePost.status, 403);

  const unknown = await getConsent({ ...flow, requestId: 'B'.repeat(43) }, fixture.specialist.cookie);
  assert.equal(unknown.status, 404);
  const mongoId = await getConsent({ ...flow, requestId: String(locked._id) }, fixture.specialist.cookie);
  assert.equal(mongoId.status, 404, 'the Mongo _id is not a request id');

  for (const header of [first, otherUser, noCookie]) {
    assert.equal(header.headers['cache-control'], 'no-store');
    assert.equal(header.headers['x-frame-options'], 'DENY');
    assert.equal(header.headers['access-control-allow-origin'], undefined);
  }
});

test('8.4 AC4: an expired request is 410 even before the TTL monitor removes it', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  await McpAuthRequestModel.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const response = await getConsent(flow, fixture.specialist.cookie);
  assert.equal(response.status, 410);
  assert.equal(response.json.error.code, 'OAUTH_REQUEST_EXPIRED');
  const post = await approve(flow, fixture.specialist.cookie);
  assert.equal(post.status, 410);
  assert.equal(await McpGrantModel.countDocuments({}), 0);
});

test('8.4 AC5: ADMIN, no organization and org MCP off always end in access_denied with state and iss', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const cases: Array<[string, string, 'get' | 'post']> = [
    [fixture.admin.cookie, 'ROLE_NOT_ALLOWED', 'get'],
    [fixture.admin.cookie, 'ROLE_NOT_ALLOWED', 'post'],
    [fixture.orphan.cookie, 'NO_ORGANIZATION', 'get'],
    [fixture.orphan.cookie, 'NO_ORGANIZATION', 'post'],
    [fixture.otherOrgUser.cookie, 'ORG_MCP_DISABLED', 'get'],
    [fixture.otherOrgUser.cookie, 'ORG_MCP_DISABLED', 'post'],
  ];
  for (const [cookie, reason, method] of cases) {
    const flow = await startFlow(fixture);
    const response = method === 'get' ? await getConsent(flow, cookie) : await approve(flow, cookie);
    assert.equal(response.status, 200, `${reason} ${method}: ${response.text}`);
    if (method === 'get') {
      assert.equal(response.json.data.allowed, false);
      assert.equal(response.json.data.reason, reason);
    }
    const redirectTo = method === 'get' ? response.json.data.redirectTo : response.json.redirectTo;
    const params = redirectParams(redirectTo);
    assert.equal(params.get('error'), 'access_denied', `${reason} ${method}`);
    assert.equal(params.get('state'), STATE);
    assert.equal(params.get('iss'), TEST_PUBLIC_BASE_URL);
    assert.equal(params.has('code'), false);
    const stored: any = await McpAuthRequestModel.findOne({ requestIdHash: hashToken(flow.requestId).hash }).lean();
    assert.equal(stored.status, 'DENIED');
  }
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal(await McpAuthCodeModel.countDocuments({}), 0);
});

test('8.4 AD-48: a missing setting, or one that fails to read, counts as MCP off', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  await McpOrgSettingModel.deleteMany({ organization: fixture.organizationId });
  clearMcpOrgSettingCache();
  const missing = await getConsent(await startFlow(fixture), fixture.specialist.cookie);
  assert.equal(missing.json.data.reason, 'ORG_MCP_DISABLED');

  await McpOrgSettingModel.create({ organization: fixture.organizationId, enabled: true });
  clearMcpOrgSettingCache();
  const original = McpOrgSettingModel.findOne;
  (McpOrgSettingModel as any).findOne = () => { throw new Error('read failure'); };
  try {
    const failing = await getConsent(await startFlow(fixture), fixture.specialist.cookie);
    assert.equal(failing.json.data.reason, 'ORG_MCP_DISABLED');
  } finally {
    (McpOrgSettingModel as any).findOne = original;
  }
  const enabled = await getConsent(await startFlow(fixture), fixture.specialist.cookie);
  assert.equal(enabled.json.data.allowed, true);
});

test('8.4 AC6: approve creates grant, hashed code and audit in one transaction and returns {redirectTo} with code, state, iss', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  assert.equal((await getConsent(flow, fixture.specialist.cookie)).status, 200);
  const before = Date.now();
  const response = await approve(flow, fixture.specialist.cookie, { durationDays: 60 });
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(Object.keys(response.json), ['redirectTo']);
  const params = redirectParams(response.json.redirectTo);
  const code = params.get('code')!;
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(params.get('state'), STATE);
  assert.equal(params.get('iss'), TEST_PUBLIC_BASE_URL);

  const grant: any = await McpGrantModel.findOne({ user: fixture.specialist.id }).lean();
  assert.equal(grant.status, 'ACTIVE');
  assert.equal(grant.clientName, 'Claude');
  assert.equal(grant.clientId, fixture.clientId);
  assert.equal(String(grant.organization), fixture.organizationId);
  assert.equal(grant.durationDays, 60);
  const lifetime = grant.expiresAt.getTime() - before;
  assert.ok(Math.abs(lifetime - 60 * DAY) < 10_000, `expiresAt ${lifetime}`);

  const stored: any = await McpAuthCodeModel.findOne({}).lean();
  assert.equal(stored.codeHash, hashToken(code).hash);
  assert.equal(stored.pepperVersion, 1);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(code));
  assert.equal(stored.clientId, fixture.clientId);
  assert.equal(stored.redirectUri, CLAUDE_CALLBACK);
  assert.equal(stored.codeChallenge, flow.challenge);
  assert.equal(stored.codeChallengeMethod, 'S256');
  assert.equal(stored.resource, MCP_URL);
  assert.equal(String(stored.grant), String(grant._id));
  assert.equal(stored.usedAt, null);
  const codeTtl = stored.expiresAt.getTime() - stored.createdAt.getTime();
  assert.ok(codeTtl >= 59_000 && codeTtl <= 61_000, `code TTL ${codeTtl}`);

  const request: any = await McpAuthRequestModel.findOne({}).lean();
  assert.equal(request.status, 'APPROVED');
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_CREATED' }).lean();
  assert.equal(String(audit.entityId), String(grant._id));
  assert.equal(audit.entityModel, 'McpGrant');
  assert.equal(String(audit.actor), fixture.specialist.id);
  assert.equal(audit.metadata.via, 'web');
  assert.equal(audit.metadata.durationDays, 60);
  const notification: any = await NotificationModel.findOne({ recipient: fixture.specialist.id, type: 'MCP_GRANT_CREATED' }).lean();
  assert.ok(notification, 'connection-created notification');
  assert.equal(String(notification.relatedId), String(grant._id));

  // Exactly once: a replay of the decision is refused and changes nothing.
  const replay = await approve(flow, fixture.specialist.cookie);
  assert.equal(replay.status, 410);
  assert.equal(replay.json.error.code, 'OAUTH_REQUEST_USED');
  assert.equal(await McpGrantModel.countDocuments({}), 1);
  assert.equal(await McpAuthCodeModel.countDocuments({}), 1);
});

test('8.4 AC6: a new consent replaces the ACTIVE grant (REPLACED) and audits both', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const first = await approve(await startFlow(fixture), fixture.specialist.cookie, { durationDays: 30 });
  assert.equal(first.status, 200);
  const old: any = await McpGrantModel.findOne({ status: 'ACTIVE' }).lean();

  const flow = await startFlow(fixture);
  const details = await getConsent(flow, fixture.specialist.cookie);
  assert.equal(details.json.data.existingConnection.clientName, 'Claude', 'the page warns about the replacement');
  const second = await approve(flow, fixture.specialist.cookie, { durationDays: 90 });
  assert.equal(second.status, 200, second.text);

  const replaced: any = await McpGrantModel.findById(old._id).lean();
  assert.equal(replaced.status, 'REVOKED');
  assert.equal(replaced.revokeReason, 'REPLACED');
  assert.ok(replaced.revokedAt);
  const active: any[] = await McpGrantModel.find({ user: fixture.specialist.id, status: 'ACTIVE' }).lean();
  assert.equal(active.length, 1);
  assert.equal(String(replaced.replacedBy), String(active[0]._id));
  assert.equal(active[0].durationDays, 90);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_REPLACED', entityId: old._id }), 1);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_CREATED' }), 2);
});

test('8.4 AC6: deny moves the request to DENIED and returns access_denied with state and iss', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  const response = await postConsent(flow, fixture.specialist.cookie, { decision: 'deny' });
  assert.equal(response.status, 200, response.text);
  const params = redirectParams(response.json.redirectTo);
  assert.equal(params.get('error'), 'access_denied');
  assert.equal(params.get('state'), STATE);
  assert.equal(params.get('iss'), TEST_PUBLIC_BASE_URL);
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).status, 'DENIED');
  assert.equal((await approve(flow, fixture.specialist.cookie)).status, 410);
  assert.equal(await McpGrantModel.countDocuments({}), 0);
});

test('8.4: decision POST needs JSON, X-Requested-With: ework and a session; validates body', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  const noHeader = await postConsent(flow, fixture.specialist.cookie, { decision: 'approve', password: PASSWORD, durationDays: 30 }, { headers: { 'x-requested-with': undefined } });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.json.error.code, 'CSRF_REJECTED');
  const wrongHeader = await postConsent(flow, fixture.specialist.cookie, { decision: 'approve' }, { headers: { 'x-requested-with': 'XMLHttpRequest' } });
  assert.equal(wrongHeader.status, 403);

  const form = await server.send({
    method: 'POST',
    path: `/api/oauth/consent/${flow.requestId}`,
    body: `decision=approve&password=${PASSWORD}&durationDays=30`,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-requested-with': 'ework',
      cookie: cookies(fixture.specialist.cookie, flow.binding),
    },
  });
  assert.equal(form.status, 415);
  const textPlain = await server.send({
    method: 'POST',
    path: `/api/oauth/consent/${flow.requestId}`,
    body: JSON.stringify({ decision: 'approve', password: PASSWORD, durationDays: 30 }),
    headers: { 'content-type': 'text/plain', 'x-requested-with': 'ework', cookie: cookies(fixture.specialist.cookie, flow.binding) },
  });
  assert.equal(textPlain.status, 415);

  const noSession = await postConsent(flow, null, { decision: 'approve', password: PASSWORD, durationDays: 30 });
  assert.equal(noSession.status, 401);

  for (const body of [
    { decision: 'maybe' },
    { decision: 'approve', password: PASSWORD, durationDays: 45 },
    { decision: 'approve', password: PASSWORD, durationDays: '30' },
    { decision: 'approve', durationDays: 30 },
    { decision: 'approve', password: '', durationDays: 30 },
  ]) {
    const response = await postConsent(flow, fixture.specialist.cookie, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  // There is no username field: a body naming another account still checks the session user.
  const otherAccount = await postConsent(flow, fixture.specialist.cookie, { decision: 'approve', username: 'truongphong', login: 'truongphong', password: 'wrong', durationDays: 30 });
  assert.equal(otherAccount.status, 400);
  assert.equal(otherAccount.json.error.code, 'INVALID_PASSWORD');
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).status, 'PENDING');
});

test('8.4 AC7: 5 wrong passwords in 15 min (user + ip) invalidate the request, audit it, notify; then even the right password is refused', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const ip = '198.51.100.77';
  const flow = await startFlow(fixture, ip);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await approve(flow, fixture.specialist.cookie, { password: `wrong-${attempt}` }, ip);
    assert.equal(response.status, 400, response.text);
    assert.equal(response.json.error.code, 'INVALID_PASSWORD');
    assert.equal(response.json.error.details.remainingAttempts, 5 - attempt);
  }
  const fifth = await approve(flow, fixture.specialist.cookie, { password: 'wrong-5' }, ip);
  assert.equal(fifth.status, 429, fifth.text);
  assert.equal(fifth.json.error.code, 'CONSENT_LOCKED');
  assert.ok(Number(fifth.headers['retry-after']) > 0);

  const request: any = await McpAuthRequestModel.findOne({}).lean();
  assert.equal(request.status, 'INVALIDATED');
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_CONSENT_PASSWORD_LOCKED' }).lean();
  assert.ok(audit);
  assert.equal(String(audit.actor), fixture.specialist.id);
  assert.equal(audit.ipAddress, ip);
  const notification: any = await NotificationModel.findOne({ recipient: fixture.specialist.id, type: 'MCP_CONSENT_LOCKED' }).lean();
  assert.ok(notification);

  const rightPassword = await approve(flow, fixture.specialist.cookie, {}, ip);
  assert.equal(rightPassword.status, 429, 'review H1: the right password on a locked request is the same 429');
  assert.deepEqual(
    { code: rightPassword.json.error.code, message: rightPassword.json.error.message },
    { code: fifth.json.error.code, message: fifth.json.error.message },
  );
  const freshFlow = await startFlow(fixture, ip);
  const freshRight = await approve(freshFlow, fixture.specialist.cookie, {}, ip);
  assert.equal(freshRight.status, 429, 'the user+ip stays blocked for the window, on any request');
  assert.equal(await McpGrantModel.countDocuments({}), 0);

  // Another IP of the same user is a different subject.
  const otherIp = await approve(await startFlow(fixture, '198.51.100.78'), fixture.specialist.cookie, {}, '198.51.100.78');
  assert.equal(otherIp.status, 200, otherIp.text);
});

test('8.4 AC7: consent-fail store failure → 503 (fail closed), nothing granted', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  // The attempt is reserved (counted) before the password check; a store that cannot count refuses both.
  const originalHit = McpRateBucketModel.findOneAndUpdate;
  (McpRateBucketModel as any).findOneAndUpdate = () => { throw new Error('store down'); };
  try {
    const response = await approve(flow, fixture.specialist.cookie);
    assert.equal(response.status, 503);
    assert.equal(response.json.error.code, 'RATE_LIMIT_UNAVAILABLE');
    const wrong = await approve(flow, fixture.specialist.cookie, { password: 'wrong' });
    assert.equal(wrong.status, 503, 'a failure that cannot be counted is refused');
  } finally {
    (McpRateBucketModel as any).findOneAndUpdate = originalHit;
  }
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).status, 'PENDING');
});

test('8.4 AC8: two concurrent approve POSTs → exactly one APPROVED decision, one grant, one code', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  assert.equal((await getConsent(flow, fixture.specialist.cookie)).status, 200);
  const responses = await Promise.all([
    approve(flow, fixture.specialist.cookie),
    approve(flow, fixture.specialist.cookie),
  ]);
  const statuses = responses.map((response) => response.status).sort();
  assert.deepEqual(statuses, [200, 410], responses.map((response) => response.text).join(' | '));
  assert.equal(await McpGrantModel.countDocuments({}), 1);
  assert.equal(await McpAuthCodeModel.countDocuments({}), 1);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_CREATED' }), 1);
});

test('8.4 AC8: concurrent consents on two requests of one user leave exactly one ACTIVE grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flows = await Promise.all([startFlow(fixture), startFlow(fixture), startFlow(fixture)]);
  // Each flow has its own binding cookie; one browser keeps only the last, but separate browsers are possible.
  const responses = await Promise.all(flows.map((flow) => approve(flow, fixture.specialist.cookie)));
  assert.ok(responses.every((response) => response.status === 200), responses.map((r) => r.text).join(' | '));
  assert.equal(await McpGrantModel.countDocuments({ user: fixture.specialist.id, status: 'ACTIVE' }), 1);
  assert.equal(await McpGrantModel.countDocuments({ user: fixture.specialist.id, revokeReason: 'REPLACED' }), 2);

  // The partial unique index itself refuses a second ACTIVE grant.
  await assert.rejects(() => McpGrantModel.create({
    user: fixture.specialist.id,
    organization: fixture.organizationId,
    clientId: fixture.clientId,
    durationDays: 30,
    status: 'ACTIVE',
    expiresAt: new Date(Date.now() + DAY),
  }), { code: 11000 });
  await McpGrantModel.create({
    user: fixture.specialist.id,
    organization: fixture.organizationId,
    clientId: fixture.clientId,
    durationDays: 30,
    status: 'REVOKED',
    revokeReason: 'USER_REVOKED',
    expiresAt: new Date(Date.now() + DAY),
  });
});

test('8.4 AC6: a failure inside the consent transaction leaves nothing behind and the old grant ACTIVE', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  assert.equal((await approve(await startFlow(fixture), fixture.specialist.cookie)).status, 200);
  const old: any = await McpGrantModel.findOne({ status: 'ACTIVE' }).lean();
  const codesBefore = await McpAuthCodeModel.countDocuments({});

  const flow = await startFlow(fixture);
  const original = McpAuthCodeModel.create;
  (McpAuthCodeModel as any).create = async () => { throw new Error('injected code failure'); };
  try {
    const response = await approve(flow, fixture.specialist.cookie);
    assert.equal(response.status, 500);
  } finally {
    (McpAuthCodeModel as any).create = original;
  }
  const still: any = await McpGrantModel.findById(old._id).lean();
  assert.equal(still.status, 'ACTIVE');
  assert.equal(await McpGrantModel.countDocuments({}), 1);
  assert.equal(await McpAuthCodeModel.countDocuments({}), codesBefore);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_REPLACED' }), 0);
  const request: any = await McpAuthRequestModel.findOne({ requestIdHash: hashToken(flow.requestId).hash }).lean();
  assert.equal(request.status, 'PENDING', 'the decision claim rolled back too');
});

test('8.4 AC7: password check uses async pbkdf2 — concurrent wrong passwords do not block the event loop', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flows = await Promise.all(Array.from({ length: 4 }, (_, index) => startFlow(fixture, `192.0.2.${index + 1}`)));
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 5);
  const started = Date.now();
  const responses = await Promise.all(flows.map((flow, index) =>
    approve(flow, fixture.specialist.cookie, { password: 'wrong' }, `192.0.2.${index + 1}`)));
  const elapsed = Date.now() - started;
  clearInterval(timer);
  assert.ok(responses.every((response) => response.status === 400));
  // With pbkdf2Sync the timer could not fire while hashes run; async lets it tick throughout.
  assert.ok(ticks >= Math.floor(elapsed / 5 / 4), `ticks ${ticks} over ${elapsed} ms`);
});

test('8.4: user id in the AuditLog references the session user; foreign ids are never trusted', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture);
  const response = await approve(flow, fixture.specialist.cookie, { user: new Types.ObjectId().toString(), organization: fixture.otherOrganizationId });
  assert.equal(response.status, 200);
  const grant: any = await McpGrantModel.findOne({}).lean();
  assert.equal(String(grant.user), fixture.specialist.id);
  assert.equal(String(grant.organization), fixture.organizationId);
});

/** Counts (and records) every password check the consent API runs. */
const spyPasswordChecks = () => {
  const checked: string[] = [];
  const original = authService.verifyUserPassword;
  authService.verifyUserPassword = async (userId: string, password: unknown) => {
    checked.push(String(password));
    return original.call(authService, userId, password);
  };
  return { checked, restore: () => { authService.verifyUserPassword = original; } };
};

const errorKey = (response: { status: number; json: any }) => `${response.status} ${response.json?.error?.code} ${response.json?.error?.message}`;

test('review H1: 20 concurrent wrong passwords (one user + IP) → at most 5 checks, request locked once, then the right password gets the same 429', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const ip = '198.51.100.90';
  const flow = await startFlow(fixture, ip);
  const spy = spyPasswordChecks();
  try {
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      approve(flow, fixture.specialist.cookie, { password: `wrong-${index}` }, ip)));
    assert.ok(spy.checked.length <= 5, `${spy.checked.length} password checks ran`);
    const statuses = responses.map((response) => response.status);
    assert.ok(statuses.every((status) => status === 400 || status === 429), statuses.join(','));
    assert.ok(statuses.filter((status) => status === 400).length <= 4);
    const locked = responses.filter((response) => response.status === 429);
    assert.equal(new Set(locked.map(errorKey)).size, 1, 'every refusal looks the same');
    assert.equal(locked[0].json.error.code, 'CONSENT_LOCKED');

    const request: any = await McpAuthRequestModel.findOne({}).lean();
    assert.equal(request.status, 'INVALIDATED');
    assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_CONSENT_PASSWORD_LOCKED' }), 1);
    assert.equal(await NotificationModel.countDocuments({ type: 'MCP_CONSENT_LOCKED' }), 1);

    const checksBefore = spy.checked.length;
    const right = await approve(flow, fixture.specialist.cookie, {}, ip);
    const wrong = await approve(flow, fixture.specialist.cookie, { password: 'wrong-again' }, ip);
    assert.equal(errorKey(right), errorKey(wrong), 'no oracle: right and wrong passwords are indistinguishable after the lock');
    assert.equal(errorKey(right), errorKey(locked[0]));
    assert.equal(spy.checked.length, checksBefore, 'no password is checked once locked');
  } finally {
    spy.restore();
  }
  assert.equal(await McpGrantModel.countDocuments({}), 0);
});

test('review H1: the right password racing 19 wrong ones never shows up as a distinct answer and only wins within the first 5 checks', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const ip = '198.51.100.91';
  const flow = await startFlow(fixture, ip);
  const spy = spyPasswordChecks();
  let responses: Array<{ status: number; json: any; text: string }>;
  try {
    responses = await Promise.all([
      ...Array.from({ length: 19 }, (_, index) => approve(flow, fixture.specialist.cookie, { password: `wrong-${index}` }, ip)),
      approve(flow, fixture.specialist.cookie, {}, ip),
    ]);
  } finally {
    spy.restore();
  }
  assert.ok(spy.checked.length <= 5, `${spy.checked.length} password checks ran`);
  const right = responses[19];
  const rightChecked = spy.checked.includes(PASSWORD);
  assert.notEqual(right.status, 410, 'never OAUTH_REQUEST_USED (that would reveal the password)');
  if (right.status === 200) {
    assert.ok(rightChecked, 'success only when the right password was among the checked attempts');
    assert.equal(await McpGrantModel.countDocuments({}), 1);
  } else {
    assert.equal(right.status, 429, right.text);
    const wrongLocked = responses.slice(0, 19).filter((response) => response.status === 429);
    assert.ok(wrongLocked.length > 0);
    assert.equal(errorKey(right), errorKey(wrongLocked[0]));
    assert.equal(await McpGrantModel.countDocuments({}), 0);
  }
  for (const response of responses.slice(0, 19)) {
    assert.ok([400, 429].includes(response.status), response.text);
  }
});

test('review M1: 20 wrong passwords per user per hour across rotating IPs invalidate the request, audit and notify', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture, '198.51.100.1');
  for (let attempt = 1; attempt <= 19; attempt += 1) {
    const ip = `198.51.100.${Math.ceil(attempt / 4)}`; // 4 per IP: the per-IP bucket never fills
    const response = await approve(flow, fixture.specialist.cookie, { password: `wrong-${attempt}` }, ip);
    assert.equal(response.status, 400, `attempt ${attempt}: ${response.text}`);
  }
  const twentieth = await approve(flow, fixture.specialist.cookie, { password: 'wrong-20' }, '198.51.100.20');
  assert.equal(twentieth.status, 429, twentieth.text);
  assert.equal(twentieth.json.error.code, 'CONSENT_LOCKED');
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).status, 'INVALIDATED');
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_CONSENT_PASSWORD_LOCKED' }).lean();
  assert.ok(audit);
  assert.equal(String(audit.actor), fixture.specialist.id);
  assert.equal(await NotificationModel.countDocuments({ recipient: fixture.specialist.id, type: 'MCP_CONSENT_LOCKED' }), 1);

  const spy = spyPasswordChecks();
  try {
    const fresh = await approve(await startFlow(fixture, '203.0.113.200'), fixture.specialist.cookie, {}, '203.0.113.200');
    assert.equal(fresh.status, 429, 'the user stays blocked for the hour from any IP');
    assert.equal(fresh.json.error.code, 'CONSENT_LOCKED');
    assert.equal(spy.checked.length, 0);
  } finally {
    spy.restore();
  }
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  // Another user is unaffected.
  const leader = await approve(await startFlow(fixture, '203.0.113.201'), fixture.leader.cookie, {}, '203.0.113.201');
  assert.equal(leader.status, 200, leader.text);
});

test('review M1: the per-IP consent-fail bucket groups IPv6 addresses by /64', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const flow = await startFlow(fixture, '2001:db8:1:2::1');
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await approve(flow, fixture.specialist.cookie, { password: `wrong-${attempt}` }, `2001:db8:1:2::${attempt}`);
    assert.equal(response.status, 400, response.text);
    assert.equal(response.json.error.details.remainingAttempts, 5 - attempt);
  }
  const fifth = await approve(flow, fixture.specialist.cookie, { password: 'wrong-5' }, '2001:db8:1:2:ffff:ffff:ffff:5');
  assert.equal(fifth.status, 429, fifth.text);
  assert.equal(fifth.json.error.code, 'CONSENT_LOCKED');
  assert.equal((await McpAuthRequestModel.findOne({}).lean() as any).status, 'INVALIDATED');
});
