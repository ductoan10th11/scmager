import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLogModel } from '../models/audit-log.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { NotificationModel } from '../models/notification.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { setOAuthClock } from '../oauth/clock';
import {
  MCP_ORG_SETTING_CACHE_MS,
  clearMcpOrgSettingCache,
  isMcpEnabledForOrganization,
} from '../services/mcp-org-setting.service';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { signJwt } from '../utils/jwt';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { assertMcpChallenge, connectAccount, mcpCallTool, mcpPost, mcpRpc, MCP_TEST_IP } from './helpers/mcp-client';
import { useMongoReplSet } from './helpers/mongo-rs';
import { MCP_URL, seedOAuthFixture, type Fixture } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

// Stories 8.11 (tab MCP: /api/mcp-connections/mine*) and 8.12 (admin:
// /api/mcp-connections, /settings/:organizationId). Test design 8.UI-INT-001/002.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const BASE = '/api/mcp-connections';
const CSRF = { 'x-requested-with': 'ework' };

type Account = { id: string; cookie: string };
type World = Fixture & { platformAdmin: Account; otherAdmin: Account };

const seed = async (): Promise<World> => {
  setOAuthClock();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  await McpOrgSettingModel.syncIndexes();
  const fixture = await seedOAuthFixture();
  const adminRole: any = await RoleModel.findOne({ code: 'ADMIN' }).lean();
  const makeAdmin = async (username: string, organization: string | null) => {
    const user = await UserModel.create({
      username,
      fullName: `Quản trị ${username}`,
      email: `${username}@example.test`,
      passwordHash: 'pbkdf2$unused',
      role: adminRole._id,
      organization,
      status: 'ACTIVE',
    });
    const cookie = `${AUTH_COOKIE_NAME}=${signJwt({ id: String(user._id), email: `${username}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
    return { id: String(user._id), cookie };
  };
  return {
    ...fixture,
    platformAdmin: await makeAdmin('platform', null),
    otherAdmin: await makeAdmin('quantrib', fixture.otherOrganizationId),
  };
};

const get = (account: Account | null, path: string) =>
  server.send({ path: `${BASE}${path}`, headers: account ? { cookie: account.cookie } : {} });

const mutate = (account: Account, method: string, path: string, body: unknown = {}, headers: Record<string, string | undefined> = CSRF) =>
  server.json(method, `${BASE}${path}`, body, { cookie: account.cookie, ...headers });

const enableOrg = async (organizationId: string, enabled = true) => {
  await McpOrgSettingModel.updateOne({ organization: organizationId }, { $set: { enabled } }, { upsert: true });
  clearMcpOrgSettingCache();
};

const whoami = (token: string) => mcpCallTool(server, token, 'whoami');

const expectError = (response: RawResponse, status: number, code: string, label = '') => {
  assert.equal(response.status, status, `${label} ${response.text}`);
  assert.equal(response.json?.error?.code, code, `${label} ${response.text}`);
};

// ---------------------------------------------------------------------------
// Story 8.11
// ---------------------------------------------------------------------------

test('8.11 AC1: GET /mine shows the MCP URL, org status and the current connection (client, granted, expiry, last use)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();

  expectError(await get(null, '/mine'), 401, 'UNAUTHORIZED', 'no session');

  const before = await get(world.specialist, '/mine');
  assert.equal(before.status, 200, before.text);
  assert.equal(before.headers['cache-control'], 'no-store');
  assert.deepEqual(before.json.data, {
    eligible: true,
    canUse: true,
    reason: null,
    reasonMessage: null,
    mcpUrl: MCP_URL,
    serverEnabled: true,
    organization: { id: world.organizationId, name: 'UBND Xã A', mcpEnabled: true },
    connection: null,
    personalKey: null,
  });

  const tokens = await connectAccount(server, world.specialist, world.clientId);
  assert.equal((await whoami(tokens.access_token)).status, 200);
  await flushCallLogs();
  const grant: any = await McpGrantModel.findOne({ user: world.specialist.id, status: 'ACTIVE' }).lean();

  const after = await get(world.specialist, '/mine');
  assert.equal(after.status, 200, after.text);
  const connection = after.json.data.connection;
  assert.equal(connection.id, String(grant._id));
  assert.equal(connection.clientName, 'Claude');
  assert.equal(connection.status, 'ACTIVE');
  assert.equal(connection.durationDays, 30);
  assert.equal(new Date(connection.createdAt).getTime(), grant.createdAt.getTime());
  assert.equal(new Date(connection.expiresAt).getTime(), grant.expiresAt.getTime());
  assert.ok(connection.lastUsedAt, 'lastUsedAt set by the MCP call');
  for (const key of ['user', 'clientId', 'organization', 'scopes', 'ipAddress']) assert.equal(key in connection, false, key);

  // Another user never sees this connection.
  const leader = await get(world.leader, '/mine');
  assert.equal(leader.json.data.connection, null);

  // Organization switched off: still eligible and shown the URL, but cannot use MCP now.
  await enableOrg(world.organizationId, false);
  const off = await get(world.specialist, '/mine');
  assert.equal(off.json.data.eligible, true);
  assert.equal(off.json.data.canUse, false);
  assert.equal(off.json.data.reason, 'ORG_MCP_DISABLED');
  assert.equal(off.json.data.organization.mcpEnabled, false);
  assert.equal(off.json.data.mcpUrl, MCP_URL);
  assert.ok(off.json.data.connection, 'the switch does not revoke the grant');

  // An ACTIVE grant past its expiry is not the current connection.
  await McpGrantModel.collection.updateOne({ _id: grant._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await get(world.specialist, '/mine')).json.data.connection, null);
});

test('8.11 AC4: ADMIN (tenant or platform) and users without an organization get an explanation and no URL', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  const cases: Array<[Account, string]> = [
    [world.admin, 'ROLE_NOT_ALLOWED'],
    [world.platformAdmin, 'ROLE_NOT_ALLOWED'],
    [world.orphan, 'NO_ORGANIZATION'],
  ];
  for (const [account, reason] of cases) {
    const response = await get(account, '/mine');
    assert.equal(response.status, 200, response.text);
    const data = response.json.data;
    assert.equal(data.eligible, false, reason);
    assert.equal(data.canUse, false, reason);
    assert.equal(data.reason, reason);
    assert.match(data.reasonMessage, /Claude/);
    assert.equal(data.mcpUrl, null, `${reason}: no connection URL`);
    assert.equal(data.connection, null);
  }

  // MCP_ENABLED=false: an eligible user is told the server has MCP off.
  process.env.MCP_ENABLED = 'false';
  try {
    const response = await get(world.specialist, '/mine');
    assert.equal(response.json.data.canUse, false);
    assert.equal(response.json.data.reason, 'MCP_DISABLED');
    assert.equal(response.json.data.serverEnabled, false);
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
});

test('8.11 AC2: GET /mine/calls pages the caller\'s own call log, newest first, without IP or internal fields', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  const mine = await connectAccount(server, world.specialist, world.clientId);
  const theirs = await connectAccount(server, world.leader, world.clientId);
  for (let i = 0; i < 3; i += 1) assert.equal((await whoami(mine.access_token)).status, 200);
  assert.equal((await mcpPost(server, mine.access_token, mcpRpc('tools/list'))).status, 200);
  assert.equal((await whoami(theirs.access_token)).status, 200);
  await flushCallLogs();
  assert.equal(await McpCallLogModel.countDocuments({ user: world.specialist.id }), 4);
  assert.ok(await McpCallLogModel.countDocuments({ ipAddress: MCP_TEST_IP }), 'IP is stored in the log');

  const first = await get(world.specialist, '/mine/calls?limit=3');
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json.pagination, { page: 1, limit: 3, total: 4, totalPages: 2, hasMore: true });
  assert.equal(first.json.data.length, 3);
  const times = first.json.data.map((row: any) => new Date(row.createdAt).getTime());
  assert.deepEqual([...times].sort((a, b) => b - a), times, 'newest first');
  assert.equal(first.json.data[0].method, 'tools/list');
  assert.equal(first.json.data[1].tool, 'whoami');
  assert.equal(first.json.data[1].outcome, 'ok');
  for (const row of first.json.data) {
    assert.deepEqual(Object.keys(row).sort(), ['args', 'code', 'createdAt', 'durationMs', 'httpStatus', 'id', 'method', 'outcome', 'tool']);
  }
  assert.equal(first.text.includes(MCP_TEST_IP), false, 'no IP anywhere in the response');

  const second = await get(world.specialist, '/mine/calls?limit=3&page=2');
  assert.equal(second.json.data.length, 1);
  assert.equal(second.json.pagination.hasMore, false);

  // Limit is capped at 50; garbage paging falls back to defaults.
  assert.equal((await get(world.specialist, '/mine/calls?limit=500')).json.pagination.limit, 50);
  assert.deepEqual((await get(world.specialist, '/mine/calls?page=abc&limit=-1')).json.pagination.page, 1);

  // Only the caller's calls; a user with none gets an empty page.
  const leader = await get(world.leader, '/mine/calls');
  assert.equal(leader.json.pagination.total, 1);
  const orphan = await get(world.orphan, '/mine/calls');
  assert.deepEqual(orphan.json.data, []);
  expectError(await get(null, '/mine/calls'), 401, 'UNAUTHORIZED');
});

test('8.11 AC3: POST /mine/revoke needs JSON + X-Requested-With, revokes USER_REVOKED with audit, and the next MCP call gets 401', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  const tokens = await connectAccount(server, world.specialist, world.clientId);
  assert.equal((await whoami(tokens.access_token)).status, 200);

  expectError(await mutate(world.specialist, 'POST', '/mine/revoke', {}, {}), 403, 'CSRF_REJECTED', 'no header');
  expectError(await server.send({
    method: 'POST', path: `${BASE}/mine/revoke`, body: 'x=1',
    headers: { cookie: world.specialist.cookie, ...CSRF, 'content-type': 'application/x-www-form-urlencoded' },
  }), 415, 'UNSUPPORTED_MEDIA_TYPE', 'form body');
  assert.equal(await McpGrantModel.countDocuments({ user: world.specialist.id, status: 'ACTIVE' }), 1, 'rejected requests change nothing');

  const revoked = await mutate(world.specialist, 'POST', '/mine/revoke');
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.data.status, 'REVOKED');
  assert.equal(revoked.json.data.revokeReason, 'USER_REVOKED');

  const grant: any = await McpGrantModel.findById(revoked.json.data.id).lean();
  assert.equal(grant.status, 'REVOKED');
  assert.equal(grant.revokeReason, 'USER_REVOKED');
  assert.equal(String(grant.revokedBy), world.specialist.id);
  assert.equal(await McpTokenModel.countDocuments({ grant: grant._id, status: 'ACTIVE' }), 0, 'tokens invalidated');

  const audits: any[] = await AuditLogModel.find({ action: 'MCP_GRANT_REVOKED', entityId: grant._id }).lean();
  assert.equal(audits.length, 1);
  assert.equal(String(audits[0].actor), world.specialist.id);
  assert.equal(audits[0].metadata.reason, 'USER_REVOKED');
  assert.equal(audits[0].metadata.via, 'web');
  // Revoking one's own connection is not "revoked by someone else": no notice.
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_GRANT_REVOKED' }), 0);

  assertMcpChallenge(await whoami(tokens.access_token), 'next MCP call after revoke');
  const refreshed = await server.send({
    method: 'POST',
    path: '/api/oauth/token',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: world.clientId, resource: MCP_URL }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(refreshed.status, 400, refreshed.text);
  assert.equal(refreshed.json.error, 'invalid_grant');

  expectError(await mutate(world.specialist, 'POST', '/mine/revoke'), 404, 'MCP_CONNECTION_NOT_FOUND', 'nothing left to revoke');
  assert.equal((await get(world.specialist, '/mine')).json.data.connection, null);
});

// ---------------------------------------------------------------------------
// Story 8.12
// ---------------------------------------------------------------------------

test('8.12 AC1: an organization without a setting is off', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  const [org] = await OrganizationModel.create([{ name: 'UBND Xã C', code: 'XA-C', type: 'COMMUNE' }]);
  const orgId = String(org._id);

  const response = await get(world.platformAdmin, `/settings/${orgId}`);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.data.enabled, false);
  assert.equal(response.json.data.configured, false);
  assert.equal(response.json.data.activeConnections, 0);
  assert.equal(await isMcpEnabledForOrganization(orgId), false);

  const list = await get(world.platformAdmin, '/');
  const listed = list.json.organizations.find((item: any) => item.id === orgId);
  assert.deepEqual(listed, { id: orgId, name: 'UBND Xã C', mcpEnabled: false });
});

test('8.12 AC2: PUT /settings toggles with MCP_ORG_TOGGLED audit, applies at once (≤ 5 s elsewhere), switch-off notifies each ACTIVE owner once and keeps grants', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  const specialist = await connectAccount(server, world.specialist, world.clientId);
  await connectAccount(server, world.leader, world.clientId);
  // A revoked grant's owner gets nothing.
  await UserModel.updateOne({ _id: world.orphan.id }, { $set: { organization: world.organizationId } });
  const orphan = await connectAccount(server, world.orphan, world.clientId);
  assert.ok(orphan.access_token);
  await mutate(world.orphan, 'POST', '/mine/revoke');

  expectError(await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: false }, {}), 403, 'CSRF_REJECTED');
  expectError(await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: 'false' }), 400, 'VALIDATION_ERROR');
  expectError(await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, {}), 400, 'VALIDATION_ERROR');

  const off = await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: false });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.data.enabled, false);
  assert.equal(off.json.data.changed, true);
  assert.equal(off.json.data.notified, 2);
  assert.equal(off.json.data.activeConnections, 2);

  const toggles: any[] = await AuditLogModel.find({ action: 'MCP_ORG_TOGGLED' }).lean();
  assert.equal(toggles.length, 1);
  assert.equal(String(toggles[0].actor), world.admin.id);
  assert.equal(String(toggles[0].organization), world.organizationId);
  assert.deepEqual({ enabled: toggles[0].metadata.enabled, previous: toggles[0].metadata.previous, via: toggles[0].metadata.via },
    { enabled: false, previous: true, via: 'web' });

  // Effective at once on this instance; grants kept.
  const denied = await whoami(specialist.access_token);
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.error.data.code, 'MCP_ORG_DISABLED');
  assert.equal(await McpGrantModel.countDocuments({ organization: world.organizationId, status: 'ACTIVE' }), 2);

  const notices: any[] = await NotificationModel.find({ type: 'MCP_ORG_DISABLED' }).lean();
  assert.deepEqual(notices.map((notice) => String(notice.recipient)).sort(), [world.specialist.id, world.leader.id].sort());
  assert.ok(notices.every((notice) => notice.relatedModel === 'McpGrant' && String(notice.actor) === world.admin.id));

  // Same value again: no change, no audit, no notice.
  const again = await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: false });
  assert.equal(again.json.data.changed, false);
  assert.equal(again.json.data.notified, 0);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_ORG_TOGGLED' }), 1);
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_ORG_DISABLED' }), 2);

  // Back on: audited, MCP works again with the same token; no notices.
  const on = await mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: true });
  assert.equal(on.json.data.enabled, true);
  assert.equal(on.json.data.notified, 0);
  assert.equal((await whoami(specialist.access_token)).status, 200);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_ORG_TOGGLED' }), 2);

  // Two concurrent switch-offs: one change, one audit, one notice per owner.
  const [a, b] = await Promise.all([
    mutate(world.admin, 'PUT', `/settings/${world.organizationId}`, { enabled: false }),
    mutate(world.platformAdmin, 'PUT', `/settings/${world.organizationId}`, { enabled: false }),
  ]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.equal([a, b].filter((response) => response.json.data.changed).length, 1);
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_ORG_TOGGLED' }), 3);
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_ORG_DISABLED' }), 4, 'one more per owner for the second switch-off');
});

test('8.12 AC2: other instances see a change within 5 s (cache bound), and a missing setting created by the toggle', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  assert.ok(MCP_ORG_SETTING_CACHE_MS <= 5_000);
  const t0 = Date.now();
  assert.equal(await isMcpEnabledForOrganization(world.organizationId, t0), true);
  // Another instance switches off (simulated: the DB changes, this cache is not cleared).
  await McpOrgSettingModel.updateOne({ organization: world.organizationId }, { $set: { enabled: false } });
  assert.equal(await isMcpEnabledForOrganization(world.organizationId, t0 + 1_000), true, 'stale inside the window');
  assert.equal(await isMcpEnabledForOrganization(world.organizationId, t0 + 5_000), false, 'fresh at 5 s');

  // First toggle on an organization without a setting creates it.
  await McpOrgSettingModel.deleteMany({ organization: world.otherOrganizationId });
  const created = await mutate(world.otherAdmin, 'PUT', `/settings/${world.otherOrganizationId}`, { enabled: true });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.data.configured, true);
  assert.equal(created.json.data.enabled, true);
  const setting: any = await McpOrgSettingModel.findOne({ organization: world.otherOrganizationId }).lean();
  assert.equal(String(setting.updatedBy), world.otherAdmin.id);
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_ORG_TOGGLED' }).lean();
  assert.equal(String(audit.entityId), String(setting._id));
  assert.deepEqual([audit.metadata.enabled, audit.metadata.previous], [true, false]);
});

test('8.12 AC3: admin scope: other organization → 403, non-ADMIN → 403, platform admin manages all', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  await enableOrg(world.otherOrganizationId);
  await connectAccount(server, world.otherOrgUser, world.clientId);
  const otherGrant: any = await McpGrantModel.findOne({ user: world.otherOrgUser.id }).lean();

  // Tenant admin of A on organization B.
  expectError(await get(world.admin, `/settings/${world.otherOrganizationId}`), 403, 'FORBIDDEN', 'GET settings B');
  expectError(await mutate(world.admin, 'PUT', `/settings/${world.otherOrganizationId}`, { enabled: false }), 403, 'FORBIDDEN', 'PUT settings B');
  expectError(await get(world.admin, `/?organizationId=${world.otherOrganizationId}`), 403, 'FORBIDDEN', 'list B');
  expectError(await mutate(world.admin, 'POST', `/${otherGrant._id}/revoke`), 403, 'FORBIDDEN', 'revoke B');
  assert.equal((await McpGrantModel.findById(otherGrant._id).lean() as any).status, 'ACTIVE');
  assert.equal((await McpOrgSettingModel.findOne({ organization: world.otherOrganizationId }).lean() as any).enabled, true);
  assert.equal(await AuditLogModel.countDocuments({ action: { $in: ['MCP_ORG_TOGGLED', 'MCP_GRANT_REVOKED'] } }), 0);

  // Tenant admin of A only sees A.
  const listA = await get(world.admin, '/');
  assert.equal(listA.status, 200, listA.text);
  assert.deepEqual(listA.json.data, []);
  assert.deepEqual(listA.json.organizations.map((org: any) => org.id), [world.organizationId]);

  // Non-ADMIN users, on every admin endpoint.
  for (const account of [world.specialist, world.leader, world.orphan]) {
    expectError(await get(account, '/'), 403, 'FORBIDDEN', 'list');
    expectError(await get(account, `/settings/${world.organizationId}`), 403, 'FORBIDDEN', 'settings');
    expectError(await mutate(account, 'PUT', `/settings/${world.organizationId}`, { enabled: false }), 403, 'FORBIDDEN', 'toggle');
    expectError(await mutate(account, 'POST', `/${otherGrant._id}/revoke`), 403, 'FORBIDDEN', 'revoke');
  }

  // Platform admin: every organization.
  const all = await get(world.platformAdmin, '/');
  assert.deepEqual(all.json.data.map((grant: any) => grant.id), [String(otherGrant._id)]);
  assert.deepEqual(all.json.organizations.map((org: any) => org.name), ['UBND Xã A', 'UBND Xã B']);
  assert.equal((await get(world.platformAdmin, `/settings/${world.otherOrganizationId}`)).json.data.enabled, true);

  // Bad ids.
  expectError(await get(world.platformAdmin, '/settings/not-an-id'), 400, 'VALIDATION_ERROR');
  expectError(await get(world.platformAdmin, `/settings/${'a'.repeat(24)}`), 404, 'NOT_FOUND');
  expectError(await mutate(world.platformAdmin, 'POST', `/${'b'.repeat(24)}/revoke`), 404, 'NOT_FOUND');
  expectError(await get(world.platformAdmin, '/?status=weird'), 400, 'VALIDATION_ERROR');
});

test('8.12 AC4: admin revokes a connection → ADMIN_REVOKED, owner notified once, next MCP call 401', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const world = await seed();
  await UserModel.updateOne({ _id: world.specialist.id }, { $set: { position: 'Chuyên viên pháp chế' } });
  const tokens = await connectAccount(server, world.specialist, world.clientId);
  await connectAccount(server, world.leader, world.clientId);
  assert.equal((await whoami(tokens.access_token)).status, 200);
  await flushCallLogs();
  const grant: any = await McpGrantModel.findOne({ user: world.specialist.id, status: 'ACTIVE' }).lean();

  const list = await get(world.admin, '/');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.pagination.total, 2);
  const row = list.json.data.find((item: any) => item.id === String(grant._id));
  assert.equal(row.user.fullName, 'Người dùng chuyenvien');
  assert.equal(row.user.position, 'Chuyên viên pháp chế');
  assert.equal(row.organization.name, 'UBND Xã A');
  assert.equal(row.clientName, 'Claude');
  assert.equal(row.status, 'ACTIVE');
  assert.ok(row.lastUsedAt);
  assert.equal(list.text.includes('@example.test'), false, 'no email in the admin list');

  expectError(await mutate(world.admin, 'POST', `/${grant._id}/revoke`, {}, {}), 403, 'CSRF_REJECTED');
  const revoked = await mutate(world.admin, 'POST', `/${grant._id}/revoke`);
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.data.status, 'REVOKED');
  assert.equal(revoked.json.data.revokeReason, 'ADMIN_REVOKED');

  const stored: any = await McpGrantModel.findById(grant._id).lean();
  assert.equal(stored.revokeReason, 'ADMIN_REVOKED');
  assert.equal(String(stored.revokedBy), world.admin.id);
  assert.equal(await McpTokenModel.countDocuments({ grant: grant._id, status: 'ACTIVE' }), 0);
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_REVOKED', entityId: grant._id }).lean();
  assert.equal(String(audit.actor), world.admin.id);
  assert.equal(audit.metadata.reason, 'ADMIN_REVOKED');

  const notices: any[] = await NotificationModel.find({ type: 'MCP_GRANT_REVOKED' }).lean();
  assert.equal(notices.length, 1);
  assert.equal(String(notices[0].recipient), world.specialist.id);
  assert.equal(String(notices[0].actor), world.admin.id);
  assert.match(notices[0].body, /quản trị viên/);

  assertMcpChallenge(await whoami(tokens.access_token), 'next MCP call after admin revoke');

  // Again → 409, no second notice; the list filters.
  expectError(await mutate(world.admin, 'POST', `/${grant._id}/revoke`), 409, 'MCP_CONNECTION_NOT_ACTIVE');
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_GRANT_REVOKED' }), 1);
  assert.equal((await get(world.admin, '/')).json.pagination.total, 1, 'default filter: ACTIVE');
  const revokedList = await get(world.admin, '/?status=REVOKED');
  assert.deepEqual(revokedList.json.data.map((item: any) => [item.id, item.revokeReason]), [[String(grant._id), 'ADMIN_REVOKED']]);
  assert.equal((await get(world.admin, '/?status=ALL&limit=1')).json.pagination.totalPages, 2);
});
