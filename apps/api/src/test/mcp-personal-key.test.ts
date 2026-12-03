import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLogModel } from '../models/audit-log.model';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import {
  MCP_PERSONAL_KEY_CLIENT_ID,
  MCP_PERSONAL_KEY_CLIENT_NAME,
  McpOAuthClientModel,
} from '../models/mcp-oauth-client.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { NotificationModel } from '../models/notification.model';
import { flushCallLogs } from '../mcp/call-log';
import { runMcpHousekeeping } from '../mcp/housekeeping';
import { setOAuthClock } from '../oauth/clock';
import { ensurePersonalKeyClient } from '../oauth/personal-key';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { assertMcpChallenge, connectAccount, mcpCallTool, mcpPost, mcpRpc, MCP_TEST_IP } from './helpers/mcp-client';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, MCP_URL, PASSWORD, authorizeQuery, pkcePair, seedOAuthFixture, validAuthorizeParams, type Fixture } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

// Story 8.17: personal MCP key for Claude Code / Claude Desktop
// (`POST /api/mcp-connections/mine/key`).
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const BASE = '/api/mcp-connections';
const CSRF = { 'x-requested-with': 'ework', 'x-forwarded-for': MCP_TEST_IP };
const DAY = 24 * 60 * 60 * 1000;

type Account = { id: string; cookie: string };

const seed = async (): Promise<Fixture> => {
  setOAuthClock();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  await McpOAuthClientModel.syncIndexes();
  return seedOAuthFixture();
};

const createKey = (account: Account, body: unknown = { password: PASSWORD }, headers: Record<string, string | undefined> = CSRF) =>
  server.json('POST', `${BASE}/mine/key`, body, { cookie: account.cookie, ...headers });

const expectError = (response: RawResponse, status: number, code: string, label = '') => {
  assert.equal(response.status, status, `${label} ${response.text}`);
  assert.equal(response.json?.error?.code, code, `${label} ${response.text}`);
};

/** JSON-RPC message of a Streamable HTTP answer (JSON or SSE). */
const rpcMessage = (response: RawResponse) => {
  if (response.json) return response.json;
  const data = response.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  assert.ok(data.length, `no JSON-RPC message in: ${response.text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]);
};

const whoami = (key: string) => mcpCallTool(server, key, 'whoami');

const bucketCount = async (scope: string) => {
  const rows: any[] = await McpRateBucketModel.find({ scope }).lean();
  return rows.reduce((sum, row) => sum + row.count, 0);
};

const enableOrg = async (organizationId: string, enabled: boolean) => {
  await McpOrgSettingModel.updateOne({ organization: organizationId }, { $set: { enabled } }, { upsert: true });
  clearMcpOrgSettingCache();
};

/** Records every console call so a test can prove the key never reaches a log line. */
const captureConsole = (t: any) => {
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => {
      lines.push(args.map((arg) => {
        try {
          return typeof arg === 'string' ? arg : JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      }).join(' '));
    });
  }
  return lines;
};

test('8.17 AC1: a personal key is shown once and works for initialize, tools/list and whoami; GET /mine shows it as a personal key', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const lines = captureConsole(t);
  const before = Date.now();

  const created = await createKey(fixture.specialist);
  assert.equal(created.status, 200, created.text);
  assert.equal(created.headers['cache-control'], 'no-store');
  const { key, expiresAt, mcpUrl } = created.json.data;
  assert.deepEqual(Object.keys(created.json.data).sort(), ['expiresAt', 'key', 'mcpUrl']);
  assert.match(key, /^ewk_at_[A-Za-z0-9_-]{49}$/);
  assert.equal(mcpUrl, MCP_URL);
  const expiresMs = new Date(expiresAt).getTime();
  assert.ok(expiresMs >= before + 90 * DAY - 1000 && expiresMs <= Date.now() + 90 * DAY, 'expires with the 90-day grant');

  // Stored: built-in client, one 90-day grant, ONE access token (hashed) for the grant's lifetime, no refresh token.
  const client: any = await McpOAuthClientModel.findOne({ clientId: MCP_PERSONAL_KEY_CLIENT_ID }).lean();
  assert.equal(client.kind, 'PERSONAL_KEY');
  assert.equal(client.clientName, MCP_PERSONAL_KEY_CLIENT_NAME);
  assert.deepEqual(client.redirectUris, []);
  const grant: any = await McpGrantModel.findOne({ user: fixture.specialist.id, status: 'ACTIVE' }).lean();
  assert.equal(grant.clientId, MCP_PERSONAL_KEY_CLIENT_ID);
  assert.equal(grant.clientName, MCP_PERSONAL_KEY_CLIENT_NAME);
  assert.equal(grant.durationDays, 90);
  assert.equal(grant.kind, 'PERSONAL_KEY');
  assert.equal(grant.expiresAt.getTime(), expiresMs);
  const tokens: any[] = await McpTokenModel.find({ grant: grant._id }).lean();
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].kind, 'access');
  assert.equal(tokens[0].resource, MCP_URL);
  assert.equal(tokens[0].expiresAt.getTime(), expiresMs);
  assert.equal(tokens[0].pepperVersion, 1);
  assert.notEqual(tokens[0].tokenHash, key);

  const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_CREATED', entityId: grant._id }).lean();
  assert.equal(String(audit.actor), fixture.specialist.id);
  assert.equal(audit.metadata.kind, 'PERSONAL_KEY');
  assert.equal(audit.metadata.durationDays, 90);
  assert.equal(audit.metadata.clientId, MCP_PERSONAL_KEY_CLIENT_ID);
  assert.equal(await NotificationModel.countDocuments({ recipient: fixture.specialist.id, type: 'MCP_GRANT_CREATED' }), 1);
  // Password buckets: the right password gives its reservation back; one creation counted.
  assert.equal(await bucketCount('consent-fail'), 0);
  assert.equal(await bucketCount('consent-fail-user'), 0);
  assert.equal(await bucketCount('mcp-key-create'), 1);

  const init = await mcpPost(server, key, mcpRpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.0' },
  }));
  assert.equal(init.status, 200, init.text);
  assert.equal(rpcMessage(init).result.serverInfo.name, 'ework');
  const list = await mcpPost(server, key, mcpRpc('tools/list'));
  assert.equal(list.status, 200, list.text);
  assert.ok(rpcMessage(list).result.tools.some((tool: any) => tool.name === 'whoami'));
  const who = await whoami(key);
  assert.equal(who.status, 200, who.text);
  const content = rpcMessage(who).result.structuredContent;
  assert.equal(content.fullName, 'Người dùng chuyenvien');
  assert.equal(content.connection.untrusted.clientName, MCP_PERSONAL_KEY_CLIENT_NAME);

  // Long-lived on purpose: still accepted hours later (no 1 h access-token assumption left).
  setOAuthClock(() => Date.now() + 3 * 60 * 60 * 1000);
  assert.equal((await whoami(key)).status, 200, 'valid after 3 h');
  setOAuthClock();

  const mine = await server.send({ path: `${BASE}/mine`, headers: { cookie: fixture.specialist.cookie } });
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.json.data.connection, null, 'no OAuth connection');
  const personalKey = mine.json.data.personalKey;
  assert.equal(personalKey.kind, 'PERSONAL_KEY');
  assert.equal(personalKey.id, String(grant._id));
  assert.equal(personalKey.clientName, MCP_PERSONAL_KEY_CLIENT_NAME);
  assert.equal(personalKey.durationDays, 90);
  for (const field of ['user', 'clientId', 'organization', 'ipAddress', 'key']) assert.equal(field in personalKey, false, field);
  assert.equal(mine.text.includes(key), false, 'the key is never returned again');
  assert.equal(mine.text.includes('@example.test'), false);

  // The key is never stored or logged in clear.
  await flushCallLogs();
  assert.ok(await McpCallLogModel.countDocuments({ user: fixture.specialist.id }) >= 4);
  for (const [label, rows] of [
    ['AuditLog', await AuditLogModel.find().lean()],
    ['McpCallLog', await McpCallLogModel.find().lean()],
    ['McpToken', await McpTokenModel.find().lean()],
    ['McpGrant', await McpGrantModel.find().lean()],
    ['Notification', await NotificationModel.find().lean()],
  ] as const) {
    assert.equal(JSON.stringify(rows).includes(key), false, `${label} holds the key`);
  }
  assert.equal(lines.some((line) => line.includes(key)), false, 'console holds the key');
});

test('8.17 AC2: wrong password → INVALID_PASSWORD with remaining attempts; the consent buckets lock it (CONSENT_LOCKED) even for the right password', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  const wrong = await createKey(fixture.specialist, { password: 'sai-mat-khau' });
  expectError(wrong, 400, 'INVALID_PASSWORD');
  assert.equal(wrong.json.error.details.remainingAttempts, 4);
  assert.equal(await bucketCount('consent-fail'), 1);
  assert.equal(await bucketCount('mcp-key-create'), 0, 'a refused attempt does not use a creation slot');
  assert.equal(await McpGrantModel.countDocuments({}), 0);

  for (let attempt = 2; attempt <= 4; attempt += 1) {
    expectError(await createKey(fixture.specialist, { password: `sai-${attempt}` }), 400, 'INVALID_PASSWORD', `attempt ${attempt}`);
  }
  const fifth = await createKey(fixture.specialist, { password: 'sai-5' });
  expectError(fifth, 429, 'CONSENT_LOCKED', 'fifth wrong');
  assert.ok(Number(fifth.headers['retry-after']) > 0, 'Retry-After');
  assert.ok(fifth.json.error.details.retryAfterSeconds > 0);

  // Blocked before the password check: the right password gets the same answer.
  expectError(await createKey(fixture.specialist), 429, 'CONSENT_LOCKED', 'right password while locked');
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal(await McpTokenModel.countDocuments({}), 0);
  assert.equal(await bucketCount('mcp-key-create'), 0);

  // Missing password: validation error before any bucket.
  expectError(await createKey(fixture.leader, {}), 400, 'VALIDATION_ERROR', 'no password');
});

test('8.17 AC3: ineligible users and switched-off MCP cannot create a key (same reason codes as the tab), without a password check', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  expectError(await createKey(fixture.admin), 403, 'ROLE_NOT_ALLOWED', 'ADMIN');
  expectError(await createKey(fixture.orphan), 403, 'NO_ORGANIZATION', 'no organization');
  expectError(await createKey(fixture.otherOrgUser), 403, 'ORG_MCP_DISABLED', 'org off');

  process.env.MCP_ENABLED = 'false';
  try {
    expectError(await createKey(fixture.specialist), 403, 'MCP_DISABLED', 'server off');
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
  assert.equal(await bucketCount('consent-fail'), 0, 'no password checked');
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal(await McpOAuthClientModel.countDocuments({ clientId: MCP_PERSONAL_KEY_CLIENT_ID }), 0);
});

test('8.17 AC4: the key endpoint needs a session, JSON and X-Requested-With (CSRF)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  expectError(await server.json('POST', `${BASE}/mine/key`, { password: PASSWORD }, CSRF), 401, 'UNAUTHORIZED', 'no session');
  expectError(await createKey(fixture.specialist, { password: PASSWORD }, { 'x-forwarded-for': MCP_TEST_IP }), 403, 'CSRF_REJECTED', 'no header');
  expectError(await server.send({
    method: 'POST',
    path: `${BASE}/mine/key`,
    body: `password=${PASSWORD}`,
    headers: { cookie: fixture.specialist.cookie, ...CSRF, 'content-type': 'application/x-www-form-urlencoded' },
  }), 415, 'UNSUPPORTED_MEDIA_TYPE', 'form body');
  assert.equal(await McpGrantModel.countDocuments({}), 0);
  assert.equal(await bucketCount('consent-fail'), 0);
});

test('8.17 AC5: one OAuth grant AND one personal-key grant coexist; a new key replaces only the key, a new consent only the OAuth grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  const oauth = await connectAccount(server, fixture.specialist, fixture.clientId);
  assert.equal((await whoami(oauth.access_token)).status, 200);

  const first = (await createKey(fixture.specialist)).json.data.key;
  assert.equal((await whoami(first)).status, 200);
  assert.equal((await whoami(oauth.access_token)).status, 200, 'the key leaves the OAuth connection alone');
  const refreshed = await server.send({
    method: 'POST',
    path: '/api/oauth/token',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: oauth.refresh_token, client_id: fixture.clientId, resource: MCP_URL }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(refreshed.status, 200, `OAuth refresh still works: ${refreshed.text}`);
  const oauthAccess = refreshed.json.access_token;

  const both = await server.send({ path: `${BASE}/mine`, headers: { cookie: fixture.specialist.cookie } });
  assert.equal(both.json.data.connection.kind, 'OAUTH');
  assert.equal(both.json.data.personalKey.kind, 'PERSONAL_KEY');
  assert.notEqual(both.json.data.connection.id, both.json.data.personalKey.id);

  // A second key replaces only the first key.
  const second = (await createKey(fixture.specialist)).json.data.key;
  assertMcpChallenge(await whoami(first), 'first key after the second');
  assert.equal((await whoami(second)).status, 200);
  assert.equal((await whoami(oauthAccess)).status, 200, 'OAuth untouched by the second key');

  const keyGrants: any[] = await McpGrantModel.find({ user: fixture.specialist.id, kind: 'PERSONAL_KEY' }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(keyGrants.map((grant) => [grant.status, grant.revokeReason]), [['REVOKED', 'REPLACED'], ['ACTIVE', null]]);
  assert.equal(String(keyGrants[0].replacedBy), String(keyGrants[1]._id));
  assert.equal(String(keyGrants[0].revokedBy), fixture.specialist.id);
  // Defence in depth: the replaced key's token is invalidated in the same transaction.
  assert.equal(await McpTokenModel.countDocuments({ grant: keyGrants[0]._id, status: 'ACTIVE' }), 0);
  const replacedAudit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_REPLACED', entityId: keyGrants[0]._id }).lean();
  assert.equal(replacedAudit.metadata.kind, 'PERSONAL_KEY');

  // A new OAuth consent replaces only the OAuth grant.
  const again = await connectAccount(server, fixture.specialist, fixture.clientId);
  assertMcpChallenge(await whoami(oauthAccess), 'old OAuth token after a new consent');
  assert.equal((await whoami(again.access_token)).status, 200);
  assert.equal((await whoami(second)).status, 200, 'the key survives a new OAuth consent');
  const oauthGrants: any[] = await McpGrantModel.find({ user: fixture.specialist.id, kind: 'OAUTH' }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(oauthGrants.map((grant) => [grant.status, grant.revokeReason]), [['REVOKED', 'REPLACED'], ['ACTIVE', null]]);
  assert.equal(await McpGrantModel.countDocuments({ user: fixture.specialist.id, status: 'ACTIVE' }), 2);

  // The partial unique index is per (user, kind).
  const { _id: activeOAuthId, ...copy } = oauthGrants[1];
  assert.ok(activeOAuthId);
  await assert.rejects(McpGrantModel.collection.insertOne(copy), (error: any) => error?.code === 11000);
});

test('8.17 AC6: at most 5 keys per user per hour (mcp-key-create, RATE_LIMITED with Retry-After)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  for (let index = 1; index <= 5; index += 1) {
    assert.equal((await createKey(fixture.specialist)).status, 200, `key ${index}`);
  }
  const sixth = await createKey(fixture.specialist);
  expectError(sixth, 429, 'RATE_LIMITED', 'sixth');
  assert.ok(Number(sixth.headers['retry-after']) > 0);
  assert.equal(await McpGrantModel.countDocuments({ user: fixture.specialist.id }), 5);
  assert.equal(await bucketCount('consent-fail'), 0, 'refused before the password check');
  // Per user: another user is not affected.
  assert.equal((await createKey(fixture.leader)).status, 200);
});

test('8.17 AC7: /mine/revoke picks one connection by kind or id (default OAuth); admin and RFC 7009 revoke stop the key; the other connection stays', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const revokeMine = (body: unknown) => server.json('POST', `${BASE}/mine/revoke`, body, { cookie: fixture.specialist.cookie, ...CSRF });

  const oauth = await connectAccount(server, fixture.specialist, fixture.clientId);
  const own = (await createKey(fixture.specialist)).json.data.key;

  expectError(await revokeMine({ kind: 'OTHER' }), 400, 'VALIDATION_ERROR', 'bad kind');
  expectError(await revokeMine({ id: 'nope' }), 400, 'VALIDATION_ERROR', 'bad id');

  // Revoking the key leaves the OAuth connection.
  const revoked = await revokeMine({ kind: 'PERSONAL_KEY' });
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.data.kind, 'PERSONAL_KEY');
  assert.equal(revoked.json.data.revokeReason, 'USER_REVOKED');
  assertMcpChallenge(await whoami(own), 'key after /mine/revoke');
  assert.equal((await whoami(oauth.access_token)).status, 200, 'OAuth stays');
  expectError(await revokeMine({ kind: 'PERSONAL_KEY' }), 404, 'MCP_CONNECTION_NOT_FOUND', 'no key left');

  // Default call shape (8.11) = the OAuth connection; it leaves a new key alone.
  const next = (await createKey(fixture.specialist)).json.data.key;
  const legacy = await revokeMine({});
  assert.equal(legacy.status, 200, legacy.text);
  assert.equal(legacy.json.data.kind, 'OAUTH');
  assertMcpChallenge(await whoami(oauth.access_token), 'OAuth after the default revoke');
  assert.equal((await whoami(next)).status, 200, 'key stays');

  // By id.
  const keyGrant: any = await McpGrantModel.findOne({ user: fixture.specialist.id, status: 'ACTIVE', kind: 'PERSONAL_KEY' }).lean();
  const leaderKey = (await createKey(fixture.leader)).json.data.key;
  const leaderGrant: any = await McpGrantModel.findOne({ user: fixture.leader.id, status: 'ACTIVE' }).lean();
  expectError(await revokeMine({ id: String(leaderGrant._id) }), 404, 'MCP_CONNECTION_NOT_FOUND', 'someone else\'s grant');
  assert.equal((await whoami(leaderKey)).status, 200);
  const byId = await revokeMine({ id: String(keyGrant._id) });
  assert.equal(byId.status, 200, byId.text);
  assertMcpChallenge(await whoami(next), 'key revoked by id');

  // Admin sees the kind and revokes the key.
  const list = await server.send({ path: `${BASE}/`, headers: { cookie: fixture.admin.cookie } });
  const row = list.json.data.find((item: any) => item.id === String(leaderGrant._id));
  assert.equal(row.kind, 'PERSONAL_KEY', 'admins see it is a personal key');
  const adminRevoke = await server.json('POST', `${BASE}/${leaderGrant._id}/revoke`, {}, { cookie: fixture.admin.cookie, ...CSRF });
  assert.equal(adminRevoke.status, 200, adminRevoke.text);
  assert.equal(adminRevoke.json.data.revokeReason, 'ADMIN_REVOKED');
  assertMcpChallenge(await whoami(leaderKey), 'after admin revoke');

  const self = (await createKey(fixture.specialist)).json.data.key;
  const rfc = await server.send({
    method: 'POST',
    path: '/api/oauth/revoke',
    body: new URLSearchParams({ token: self }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(rfc.status, 200, rfc.text);
  assertMcpChallenge(await whoami(self), 'after RFC 7009 revoke');
});

test('8.17 AC8: password change and account lock revoke BOTH connections; the org switch and kill switch block the key without revoking', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  const specialistOAuth = await connectAccount(server, fixture.specialist, fixture.clientId);
  const specialistKey = (await createKey(fixture.specialist)).json.data.key;
  const changed = await server.json('PUT', `/api/users/${fixture.specialist.id}/password`, {
    currentPassword: PASSWORD, newPassword: 'Mat-khau-moi-456', confirmPassword: 'Mat-khau-moi-456',
  }, { cookie: fixture.specialist.cookie });
  assert.equal(changed.status, 200, changed.text);
  assertMcpChallenge(await whoami(specialistKey), 'key after password change');
  assertMcpChallenge(await whoami(specialistOAuth.access_token), 'OAuth after password change');
  const specialistGrants: any[] = await McpGrantModel.find({ user: fixture.specialist.id }).lean();
  assert.equal(specialistGrants.length, 2);
  assert.ok(specialistGrants.every((grant) => grant.revokeReason === 'PASSWORD_CHANGED'));

  const leaderOAuth = await connectAccount(server, fixture.leader, fixture.clientId);
  const leaderKey = (await createKey(fixture.leader)).json.data.key;
  assert.equal((await whoami(leaderKey)).status, 200);

  await enableOrg(fixture.organizationId, false);
  const off = await whoami(leaderKey);
  assert.equal(off.status, 403, off.text);
  assert.equal(off.json.error.data.code, 'MCP_ORG_DISABLED');
  await enableOrg(fixture.organizationId, true);

  process.env.MCP_ENABLED = 'false';
  try {
    const disabled = await whoami(leaderKey);
    assert.equal(disabled.status, 403, disabled.text);
    assert.equal(disabled.json.error.data.code, 'MCP_DISABLED');
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
  assert.equal((await whoami(leaderKey)).status, 200, 'switches do not revoke');

  const locked = await server.json('PUT', `/api/users/${fixture.leader.id}`, { status: 'INACTIVE' }, { cookie: fixture.admin.cookie });
  assert.equal(locked.status, 200, locked.text);
  assertMcpChallenge(await whoami(leaderKey), 'key after account lock');
  assertMcpChallenge(await whoami(leaderOAuth.access_token), 'OAuth after account lock');
  const leaderGrants: any[] = await McpGrantModel.find({ user: fixture.leader.id }).lean();
  assert.deepEqual(leaderGrants.map((grant) => [grant.kind, grant.revokeReason]).sort(), [['OAUTH', 'USER_DEACTIVATED'], ['PERSONAL_KEY', 'USER_DEACTIVATED']]);
});

test('8.17 AC9: the key expires with its 90-day grant', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { key, expiresAt } = (await createKey(fixture.specialist)).json.data;
  const expiry = new Date(expiresAt).getTime();

  setOAuthClock(() => expiry - 60_000);
  try {
    assert.equal((await whoami(key)).status, 200, 'one minute before expiry');
    setOAuthClock(() => expiry + 1000);
    assertMcpChallenge(await whoami(key), 'after expiry');
  } finally {
    setOAuthClock();
  }
  const result = await runMcpHousekeeping(new Date(expiry + 1000));
  assert.equal(result.expired, 1);
  const mine = await server.send({ path: `${BASE}/mine`, headers: { cookie: fixture.specialist.cookie } });
  assert.equal(mine.json.data.personalKey, null);
});

test('8.17 AC10: the built-in client is never purged and cannot be used at /api/oauth/authorize or /api/oauth/token', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  await ensurePersonalKeyClient();
  await ensurePersonalKeyClient();
  assert.equal(await McpOAuthClientModel.countDocuments({ clientId: MCP_PERSONAL_KEY_CLIENT_ID }), 1, 'find-or-create');

  // Old, never granted: a DCR client like it would be purged; the built-in one stays.
  const old = new Date(Date.now() - 30 * DAY);
  await McpOAuthClientModel.create({ clientId: 'ewk_client_old_unused', clientName: 'Cũ', redirectUris: [CLAUDE_CALLBACK] });
  await McpOAuthClientModel.collection.updateMany({ clientId: { $in: ['ewk_client_old_unused', MCP_PERSONAL_KEY_CLIENT_ID] } }, { $set: { createdAt: old } });
  const result = await runMcpHousekeeping(new Date());
  assert.equal(result.purgedClients, 1);
  assert.equal(await McpOAuthClientModel.countDocuments({ clientId: MCP_PERSONAL_KEY_CLIENT_ID }), 1);
  assert.equal(await McpOAuthClientModel.countDocuments({ clientId: 'ewk_client_old_unused' }), 0);

  // authorize: same error page as an unknown client, nothing stored.
  const { challenge, verifier } = pkcePair();
  const authorize = await server.send({
    path: authorizeQuery(validAuthorizeParams(MCP_PERSONAL_KEY_CLIENT_ID, challenge)),
    headers: { 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(authorize.status, 400, authorize.text);
  assert.equal(authorize.headers.location, undefined, 'never redirected');
  assert.equal(await McpAuthRequestModel.countDocuments({}), 0);

  const token = (params: Record<string, string>) => server.send({
    method: 'POST',
    path: '/api/oauth/token',
    body: new URLSearchParams({ client_id: MCP_PERSONAL_KEY_CLIENT_ID, resource: MCP_URL, ...params }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': MCP_TEST_IP },
  });
  const code = await token({ grant_type: 'authorization_code', code: 'a'.repeat(43), code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK });
  assert.equal(code.status, 401, code.text);
  assert.equal(code.json.error, 'invalid_client');

  const { key } = (await createKey(fixture.specialist)).json.data;
  const refresh = await token({ grant_type: 'refresh_token', refresh_token: key });
  assert.equal(refresh.status, 401, refresh.text);
  assert.equal(refresh.json.error, 'invalid_client');
  assert.equal((await whoami(key)).status, 200, 'the key is untouched');
});
