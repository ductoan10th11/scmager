import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { OAuthError } from '@modelcontextprotocol/server';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { CONSENT_BINDING_COOKIE } from '../oauth/authorize';
import { setOAuthClock } from '../oauth/clock';
import { generateOAuthToken } from '../oauth/token-format';
import { verifyMcpAccessToken } from '../oauth/verifier';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
import { organizationService } from '../services/organization.service';
import { HttpError } from '../utils/http-error';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { getRequestContext } from '../utils/request-context';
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
import { TEST_HOST, parseSetCookies, setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

// Story 8.8: /api/mcp endpoint, verifier, transport envelope, kill switch,
// grant rate limit, McpCallLog and the `whoami` tool.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const IP = '203.0.113.30';
const PRM_URL = 'https://ework.example.vn/.well-known/oauth-protected-resource/api/mcp';
const LEGACY_PROTOCOL = '2025-06-18';

const seed = async () => {
  setOAuthClock();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  const fixture = await seedOAuthFixture();
  const [department] = await DepartmentModel.create([{ organization: fixture.organizationId, name: 'Phòng Tư pháp', code: 'TP' }]);
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { department: department._id, position: 'Chuyên viên pháp chế' } });
  return fixture;
};

type Account = { id: string; cookie: string };

/** Real authorize → consent → token flow for `account`; returns the access token. */
const connect = async (fixture: Fixture, account: Account = fixture.specialist, clientId = fixture.clientId) => {
  const { verifier, challenge } = pkcePair();
  const authorize = await server.send({
    path: authorizeQuery(validAuthorizeParams(clientId, challenge)),
    headers: { 'x-forwarded-for': IP },
  });
  assert.equal(authorize.status, 302, authorize.text);
  const requestId = String(authorize.headers.location).split('/').pop()!;
  const binding = parseSetCookies(authorize.headers)[CONSENT_BINDING_COOKIE].value;
  const approved = await server.json('POST', `/api/oauth/consent/${requestId}`, {
    decision: 'approve', password: PASSWORD, durationDays: 30,
  }, {
    cookie: `${account.cookie}; ${CONSENT_BINDING_COOKIE}=${binding}`,
    'x-requested-with': 'ework',
    'x-forwarded-for': IP,
  });
  assert.equal(approved.status, 200, approved.text);
  const code = new URL(approved.json.redirectTo).searchParams.get('code')!;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: CLAUDE_CALLBACK,
    client_id: clientId,
    resource: MCP_URL,
  });
  const token = await server.send({
    method: 'POST',
    path: '/api/oauth/token',
    body: body.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': IP },
  });
  assert.equal(token.status, 200, token.text);
  return token.json as { access_token: string; refresh_token: string; expires_in: number };
};

let rpcSeq = 0;
const rpc = (method: string, params?: Record<string, unknown>) => ({ jsonrpc: '2.0', id: ++rpcSeq, method, ...(params ? { params } : {}) });

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': LEGACY_PROTOCOL,
  'x-forwarded-for': IP,
};

const post = (token: string | null, body: unknown, headers: Record<string, string | undefined> = {}, options: { https?: boolean } = {}) =>
  server.send({
    method: 'POST',
    path: '/api/mcp',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    https: options.https,
    headers: { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });

/** JSON-RPC message from a JSON or SSE response. */
const message = (response: RawResponse): any => {
  if (response.json) return response.json;
  const data = response.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  assert.ok(data.length, `no JSON-RPC message in: ${response.text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]);
};

const initialize = (token: string) => post(token, rpc('initialize', {
  protocolVersion: LEGACY_PROTOCOL,
  capabilities: {},
  clientInfo: { name: 'claude-test', version: '1.0.0' },
}));

const callTool = (token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  post(token, rpc('tools/call', { name, arguments: args }), headers);

const whoami = async (token: string) => {
  const response = await callTool(token, 'whoami');
  assert.equal(response.status, 200, response.text);
  const result = message(response).result;
  assert.ok(result, response.text);
  return result;
};

const assertChallenge = (response: RawResponse, label: string) => {
  assert.equal(response.status, 401, `${label}: ${response.status} ${response.text}`);
  const challenge = String(response.headers['www-authenticate'] ?? '');
  assert.match(challenge, /^Bearer /, label);
  assert.ok(challenge.includes(`resource_metadata="${PRM_URL}"`), `${label}: ${challenge}`);
};

const authFailCount = async (ip = IP) => {
  const buckets: any[] = await McpRateBucketModel.find({ scope: 'auth-fail', subject: ip }).lean();
  return buckets.reduce((sum, bucket) => sum + bucket.count, 0);
};

const logs = async (filter: Record<string, unknown> = {}) => {
  await flushCallLogs();
  return McpCallLogModel.find(filter).sort({ createdAt: 1 }).lean() as Promise<any[]>;
};

// ---------------------------------------------------------------------------
// AC 3: full OAuth path + initialize / tools/list / whoami
// ---------------------------------------------------------------------------

test('8.8 AC3: register → authorize → consent → token → initialize, tools/list and whoami over Streamable HTTP', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();

  const registered = await server.json('POST', '/api/oauth/register', {
    client_name: 'Claude',
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }, { 'x-forwarded-for': IP });
  assert.equal(registered.status, 201, registered.text);
  const tokens = await connect(fixture, fixture.specialist, registered.json.client_id);

  const init = await initialize(tokens.access_token);
  assert.equal(init.status, 200, init.text);
  const initResult = message(init).result;
  assert.equal(initResult.serverInfo.name, 'ework');
  assert.ok(initResult.capabilities.tools, 'tools capability advertised');
  assert.equal(init.headers['access-control-allow-origin'], undefined, 'no global CORS on /api/mcp');

  const list = await post(tokens.access_token, rpc('tools/list'));
  assert.equal(list.status, 200, list.text);
  const tools = message(list).result.tools;
  // Approved wave-1 surface of a specialist (8.8 whoami + 8.9/8.10 read tools + 8.14 direct writes; the 8.15
  // confirm tools and confirm_action are for leaders only); a new tool turns this red until reviewed.
  const directWrites = [
    'create_my_work_declaration', 'update_my_work_declaration', 'reschedule_my_work_declaration', 'submit_my_work_declaration',
    'cancel_my_work_declaration', 'submit_my_completion', 'request_point_adjustment', 'cancel_point_adjustment',
    'mark_notification_read', 'mark_all_notifications_read',
  ];
  assert.deepEqual(tools.map((tool: any) => tool.name), [
    'whoami', 'search_documents', 'get_document', 'list_work_declarations', 'get_work_declaration', 'list_assignment_participants',
    'get_dashboard_summary', 'get_workload', 'get_deadlines', 'get_my_timesheet', 'list_notifications', 'get_unread_count',
    'list_result_links', 'resolve_result_link', 'get_kpi_overview', 'get_audit_trail',
    ...directWrites,
  ]);
  for (const listed of tools) {
    assert.equal(listed.annotations.readOnlyHint, !directWrites.includes(listed.name), listed.name);
    assert.equal(listed.outputSchema.type, 'object', listed.name);
    assert.equal(listed.inputSchema.additionalProperties, false, listed.name);
  }
  const [tool] = tools;
  assert.equal(tool.title, 'Tôi là ai');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.outputSchema.type, 'object');
  assert.equal(tool.inputSchema.additionalProperties, false);

  const result = await whoami(tokens.access_token);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const grant: any = await McpGrantModel.findOne({ user: fixture.specialist.id, status: 'ACTIVE' }).lean();
  assert.deepEqual(result.structuredContent, {
    fullName: 'Người dùng chuyenvien',
    position: 'Chuyên viên pháp chế',
    role: { code: 'SPECIALIST', name: 'Chuyên viên' },
    departmentName: 'Phòng Tư pháp',
    organizationName: 'UBND Xã A',
    connection: {
      expiresAt: `${new Date(new Date(grant.expiresAt).getTime() + 7 * 3600_000).toISOString().slice(0, 19)}+07:00`,
      // Review M4: the DCR client name is data, returned only inside `untrusted`.
      untrusted: { clientName: 'Claude' },
    },
  });
  assert.equal(result.content[0].type, 'text');
  const serialized = JSON.stringify(result);
  for (const forbidden of ['chuyenvien@example.test', '@', '"email"', '"username"', '"passwordHash"']) {
    assert.ok(!serialized.includes(forbidden), `whoami leaks ${forbidden}`);
  }
});

test('8.8 AC3: the verifier returns the AuthInfo contract (seconds, URL resource, extra) and tools see it through ctx and ALS', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const info = await verifyMcpAccessToken(token, { ip: IP });
  const row: any = await McpTokenModel.findOne({ kind: 'access' }).lean();
  const grant: any = await McpGrantModel.findOne({ status: 'ACTIVE' }).lean();
  assert.deepEqual(info.scopes, ['mcp']);
  assert.ok(Number.isInteger(info.expiresAt) && info.expiresAt! < 1e11, 'expiresAt is in seconds');
  assert.equal(info.expiresAt, Math.floor(Math.min(new Date(row.expiresAt).getTime(), new Date(grant.expiresAt).getTime()) / 1000));
  assert.ok(info.resource instanceof URL);
  assert.equal(info.resource!.href, MCP_URL);
  assert.equal(info.clientId, fixture.clientId);
  const extra = info.extra as any;
  assert.equal(extra.grantId, String(grant._id));
  assert.equal(extra.authUser.id, fixture.specialist.id);
  assert.equal(extra.authUser.role.code, 'SPECIALIST');

  let seen: any = null;
  t.mock.method(organizationService, 'getOrganizationById', async (actor: any) => {
    seen = { context: { ...getRequestContext() }, actorId: actor.id };
    return { data: { name: 'UBND Xã A' } };
  });
  await whoami(token);
  assert.equal(seen.actorId, fixture.specialist.id);
  assert.equal(seen.context.via, 'mcp');
  assert.equal(seen.context.grantId, String(grant._id));
  assert.equal(seen.context.actorId, fixture.specialist.id);
  assert.equal(seen.context.tool, 'whoami');
});

// ---------------------------------------------------------------------------
// AC 1: every authentication failure is 401 + challenge, never 500
// ---------------------------------------------------------------------------

test('8.8 AC1: missing, malformed, unknown, refresh-kind and expired tokens → 401 with resource_metadata; auth-fail counted once each', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const tokens = await connect(fixture);
  const before = await authFailCount();

  assertChallenge(await post(null, rpc('tools/list')), 'no header');
  assertChallenge(await post(null, rpc('tools/list'), { authorization: 'Basic abc' }), 'not bearer');
  assertChallenge(await post('not-a-token', rpc('tools/list')), 'malformed');
  assertChallenge(await post(generateOAuthToken('access'), rpc('tools/list')), 'unknown');
  assertChallenge(await post(tokens.refresh_token, rpc('tools/list')), 'refresh token as bearer');
  setOAuthClock(() => Date.now() + 2 * 3600_000);
  assertChallenge(await post(tokens.access_token, rpc('tools/list')), 'expired');
  setOAuthClock();
  assert.equal(await authFailCount() - before, 6, 'one auth-fail per failure');
  assert.equal((await logs()).length, 0, 'unauthenticated requests write no McpCallLog');

  // A malformed token is refused without any database read.
  const reads = t.mock.method(McpTokenModel, 'findOne');
  assertChallenge(await post(`${tokens.access_token.slice(0, -1)}x`, rpc('tools/list')), 'bad checksum');
  assert.equal(reads.mock.callCount(), 0);
});

test('8.8 AC1: revoked or expired grant, wrong audience, ADMIN, no organization, inactive user → 401; verifier throws only OAuthError', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const adminRole: any = await RoleModel.findOne({ code: 'ADMIN' }).lean();
  const specialistRole: any = await RoleModel.findOne({ code: 'SPECIALIST' }).lean();

  const cases: Array<{ label: string; mutate: (token: string) => Promise<void>; restore?: () => Promise<void> }> = [
    {
      label: 'grant revoked',
      mutate: async () => { await McpGrantModel.collection.updateOne({ status: 'ACTIVE' }, { $set: { status: 'REVOKED', revokeReason: 'USER_REVOKED' } }); },
    },
    {
      label: 'grant expired',
      mutate: async () => { await McpGrantModel.collection.updateOne({ status: 'ACTIVE' }, { $set: { expiresAt: new Date(Date.now() - 1000) } }); },
    },
    {
      label: 'wrong audience',
      mutate: async () => { await McpTokenModel.collection.updateMany({ kind: 'access' }, { $set: { resource: 'https://other.example.vn/api/mcp' } }); },
    },
    {
      label: 'ADMIN',
      mutate: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { role: adminRole._id } }); },
      restore: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { role: specialistRole._id } }); },
    },
    {
      label: 'no organization',
      mutate: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { organization: null } }); },
      restore: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { organization: fixture.organizationId } }); },
    },
    {
      label: 'inactive user',
      mutate: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { status: 'INACTIVE' } }); },
      restore: async () => { await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { status: 'ACTIVE' } }); },
    },
    {
      label: 'user deleted',
      mutate: async () => { await UserModel.deleteOne({ _id: fixture.specialist.id }); },
    },
  ];

  for (const item of cases) {
    await McpGrantModel.deleteMany({});
    await McpTokenModel.deleteMany({});
    const { access_token: token } = await connect(fixture);
    assert.equal((await post(token, rpc('tools/list'))).status, 200, `${item.label}: valid before`);
    await item.mutate(token);
    const before = await authFailCount();
    assertChallenge(await post(token, rpc('tools/list')), item.label);
    assert.equal(await authFailCount() - before, 1, `${item.label}: auth-fail counted`);
    await assert.rejects(verifyMcpAccessToken(token), (error: unknown) => {
      assert.ok(error instanceof OAuthError, `${item.label}: ${String(error)}`);
      assert.equal((error as OAuthError).code, 'invalid_token');
      return true;
    });
    await item.restore?.();
  }
});

test('8.8 AC1: organization different from the grant → 401 and the grant is revoked (ORG_CHANGED) with its tokens', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { organization: fixture.otherOrganizationId } });

  assertChallenge(await post(token, rpc('tools/list')), 'org mismatch');
  const grant: any = await McpGrantModel.findOne({ user: fixture.specialist.id }).lean();
  assert.equal(grant.status, 'REVOKED');
  assert.equal(grant.revokeReason, 'ORG_CHANGED');
  assert.equal(await McpTokenModel.countDocuments({ grant: grant._id, status: 'ACTIVE' }), 0);
  const audit: any = await AuditLogModel.findOne({ action: 'MCP_GRANT_REVOKED', entityId: grant._id }).lean();
  assert.equal(audit?.metadata?.reason, 'ORG_CHANGED');

  // Moving back does not resurrect the grant.
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { organization: fixture.organizationId } });
  assertChallenge(await post(token, rpc('tools/list')), 'after revoke');
});

test('8.8 AC1: a store failure in the verifier fails closed (no 2xx, no tool runs) and is not a 401', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const tool = t.mock.method(organizationService, 'getOrganizationById', async () => ({ data: { name: 'x' } }));
  t.mock.method(McpTokenModel, 'findOne', () => { throw new Error('store down'); });
  const response = await callTool(token, 'whoami');
  assert.ok(response.status >= 500, `${response.status} ${response.text}`);
  assert.equal(response.json?.error, 'server_error');
  assert.equal(tool.mock.callCount(), 0);
  await assert.rejects(verifyMcpAccessToken(token), (error: unknown) => error instanceof OAuthError && error.code === 'server_error');
});

// ---------------------------------------------------------------------------
// AC 2: MCP tokens are useless on REST
// ---------------------------------------------------------------------------

test('8.8 AC2: an MCP access token as Bearer or as the session cookie on REST → 401', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  for (const path of ['/api/auth/me', '/api/users', '/api/work-declarations', '/api/notifications', '/auth/me']) {
    const bearer = await server.send({ path, headers: { authorization: `Bearer ${token}` } });
    assert.equal(bearer.status, 401, `${path} bearer: ${bearer.text}`);
    const cookie = await server.send({ path, headers: { cookie: `ework_token=${token}; token=${token}` } });
    assert.equal(cookie.status, 401, `${path} cookie: ${cookie.text}`);
  }
  // The session cookie itself still works (control).
  const me = await server.send({ path: '/api/auth/me', headers: { cookie: fixture.specialist.cookie } });
  assert.equal(me.status, 200, me.text);
});

// ---------------------------------------------------------------------------
// AC 4: kill switch
// ---------------------------------------------------------------------------

test('8.8 AC4: organization switched off → 403 MCP_ORG_DISABLED; MCP_ENABLED=false → 403 MCP_DISABLED', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  assert.equal((await callTool(token, 'whoami')).status, 200);

  await McpOrgSettingModel.updateOne({ organization: fixture.organizationId }, { $set: { enabled: false } });
  clearMcpOrgSettingCache();
  const off = await callTool(token, 'whoami');
  assert.equal(off.status, 403, off.text);
  assert.equal(off.json.error.data.code, 'MCP_ORG_DISABLED');
  assert.equal(off.json.error.data.statusCode, 403);
  assert.equal((await post(token, rpc('tools/list'))).status, 403);
  // The grant is not revoked by the switch.
  assert.equal(await McpGrantModel.countDocuments({ status: 'ACTIVE' }), 1);

  await McpOrgSettingModel.deleteMany({ organization: fixture.organizationId });
  clearMcpOrgSettingCache();
  assert.equal((await callTool(token, 'whoami')).status, 403, 'missing setting means off');

  await McpOrgSettingModel.create({ organization: fixture.organizationId, enabled: true });
  clearMcpOrgSettingCache();
  assert.equal((await callTool(token, 'whoami')).status, 200);

  process.env.MCP_ENABLED = 'false';
  try {
    const disabled = await callTool(token, 'whoami');
    assert.equal(disabled.status, 403, disabled.text);
    assert.equal(disabled.json.error.data.code, 'MCP_DISABLED');
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
  const rows = await logs({ code: 'MCP_ORG_DISABLED' });
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.outcome === 'denied'));
});

// ---------------------------------------------------------------------------
// AC 5: transport envelope
// ---------------------------------------------------------------------------

const sendChunked = (path: string, chunks: Buffer[], headers: Record<string, string>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
  const req = httpRequest({
    host: '127.0.0.1',
    port: server.port,
    method: 'POST',
    path,
    headers: { host: TEST_HOST, 'x-forwarded-proto': 'https', 'transfer-encoding': 'chunked', ...headers },
  }, (res) => {
    const parts: Buffer[] = [];
    res.on('data', (chunk) => parts.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }));
  });
  req.on('error', (error: NodeJS.ErrnoException) => {
    // The server may close the socket after answering 413.
    if (error.code === 'EPIPE' || error.code === 'ECONNRESET') resolve({ status: 413, text: '' });
    else reject(error);
  });
  for (const chunk of chunks) req.write(chunk);
  req.end();
});

test('8.8 AC5: batch, > 1 MiB (JSON or not, with or without Content-Length), Origin, HTTP and CIDR are refused before any tool', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const tool = t.mock.method(organizationService, 'getOrganizationById', async () => ({ data: { name: 'UBND Xã A' } }));

  const batch = await post(token, [rpc('tools/call', { name: 'whoami', arguments: {} })]);
  assert.equal(batch.status, 400, batch.text);
  assert.equal(batch.json.error.data.code, 'BATCH_NOT_SUPPORTED');

  const bigJson = JSON.stringify({ ...rpc('tools/call', { name: 'whoami', arguments: {} }), padding: 'x'.repeat(1024 * 1024) });
  const tooBig = await post(token, bigJson);
  assert.equal(tooBig.status, 413, tooBig.text.slice(0, 200));
  assert.equal(tooBig.json.error.data.code, 'PAYLOAD_TOO_LARGE');

  const twoMb = Buffer.alloc(2 * 1024 * 1024, 'a');
  const plain = await post(token, twoMb.toString(), { 'content-type': 'text/plain' });
  assert.equal(plain.status, 413, plain.text.slice(0, 200));

  const auth = { authorization: `Bearer ${token}`, accept: MCP_HEADERS.accept, 'mcp-protocol-version': LEGACY_PROTOCOL, 'x-forwarded-for': IP };
  const chunkedJson = await sendChunked('/api/mcp', [Buffer.from(bigJson)], { ...auth, 'content-type': 'application/json' });
  assert.equal(chunkedJson.status, 413, chunkedJson.text.slice(0, 200));
  const chunkedPlain = await sendChunked('/api/mcp', [twoMb], { ...auth, 'content-type': 'text/plain' });
  assert.equal(chunkedPlain.status, 413, chunkedPlain.text.slice(0, 200));

  const evil = await callTool(token, 'whoami', {}, { origin: 'https://evil.example' });
  assert.equal(evil.status, 403, evil.text);
  assert.equal(evil.json.error.data.code, 'ORIGIN_NOT_ALLOWED');
  assert.equal((await callTool(token, 'whoami', {}, { origin: 'null' })).status, 403);

  process.env.MCP_ALLOWED_ORIGINS = 'https://claude.ai';
  try {
    const allowed = await callTool(token, 'whoami', {}, { origin: 'https://claude.ai' });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.headers['access-control-allow-origin'], undefined);
    assert.equal((await callTool(token, 'whoami', {}, { origin: 'https://claude.ai.evil.example' })).status, 403);
  } finally {
    delete process.env.MCP_ALLOWED_ORIGINS;
  }

  const insecure = await post(token, rpc('tools/call', { name: 'whoami', arguments: {} }), {}, { https: false });
  assert.equal(insecure.status, 403, insecure.text);
  assert.equal(insecure.json.error.data.code, 'HTTPS_REQUIRED');

  process.env.MCP_ALLOWED_CIDRS = '160.79.104.0/21';
  try {
    const outside = await callTool(token, 'whoami');
    assert.equal(outside.status, 403, outside.text);
    assert.equal(outside.json.error.data.code, 'IP_NOT_ALLOWED');
    assert.equal((await callTool(token, 'whoami', {}, { 'x-forwarded-for': '160.79.104.10' })).status, 200);
  } finally {
    delete process.env.MCP_ALLOWED_CIDRS;
  }

  const preflight = await server.send({ method: 'OPTIONS', path: '/api/mcp', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(preflight.headers['access-control-allow-origin'], undefined, 'no CORS preflight answer');

  const alias = await server.send({ method: 'POST', path: '/mcp', body: JSON.stringify(rpc('tools/list')), headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` } });
  assert.equal(alias.status, 404, `/mcp is not an alias: ${alias.status}`);

  // Only the two allowed calls (Origin allowlisted, CIDR inside) reached the tool.
  assert.equal(tool.mock.callCount(), 2);
});

test('8.8 AC5: invalid JSON → 400 parse error (no HTML), unknown subpath → 404 JSON', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const broken = await post(token, '{"jsonrpc": "2.0", ');
  assert.equal(broken.status, 400);
  assert.equal(broken.json.error.code, -32700);
  assert.equal(broken.json.error.data.code, 'PARSE_ERROR');
  const sub = await server.send({ method: 'POST', path: '/api/mcp/other', body: '{}', headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` } });
  assert.equal(sub.status, 404);
  assert.equal(sub.json.error.data.code, 'NOT_FOUND');
});

// ---------------------------------------------------------------------------
// AC 6: grant rate limit
// ---------------------------------------------------------------------------

/** Avoids a window boundary between seeding a bucket and using it. */
const awaitFreshWindow = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 8_000) await new Promise((resolve) => setTimeout(resolve, left + 50));
};

test('8.8 AC6: grant-read 60/min → 429 with Retry-After; garbage tokens from the same IP never spend another grant\'s quota', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const specialist = await connect(fixture, fixture.specialist);
  const leader = await connect(fixture, fixture.leader);
  const grantOf = async (user: string) => String((await McpGrantModel.findOne({ user, status: 'ACTIVE' }).lean() as any)._id);
  const specialistGrant = await grantOf(fixture.specialist.id);
  await awaitFreshWindow();

  // Each tools/call counts exactly once, by its registry mode (whoami = read).
  await whoami(specialist.access_token);
  const bucket = async () => (await McpRateBucketModel.findOne({ scope: 'grant-read', subject: specialistGrant }).lean() as any)?.count ?? 0;
  assert.equal(await bucket(), 1);
  await initialize(specialist.access_token);
  assert.equal(await bucket(), 2, 'initialize counts as a read');
  await post(specialist.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(await bucket(), 2, 'notifications are not counted');

  // Garbage from the same IP: 401s, counted only in auth-fail.
  for (let index = 0; index < 30; index += 1) {
    assert.equal((await post(generateOAuthToken('access'), rpc('tools/list'))).status, 401);
  }
  assert.equal(await bucket(), 2);

  for (let index = await bucket(); index < 60; index += 1) {
    const ok = await callTool(specialist.access_token, 'whoami');
    assert.equal(ok.status, 200, `call ${index + 1}: ${ok.text}`);
  }
  const limited = await callTool(specialist.access_token, 'whoami');
  assert.equal(limited.status, 429, limited.text);
  assert.equal(limited.json.error.data.code, 'RATE_LIMITED');
  const retryAfter = Number(limited.headers['retry-after']);
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After ${retryAfter}`);

  // Another grant on the same IP is unaffected, and a valid token after garbage works.
  assert.equal((await callTool(leader.access_token, 'whoami')).status, 200);

  const denied = await logs({ code: 'RATE_LIMITED' });
  assert.equal(denied.length, 1);
  assert.equal(denied[0].outcome, 'denied');
});

test('8.8 AC6: grant-read store failure falls back to the in-process counter and keeps serving', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  t.mock.method(McpRateBucketModel, 'findOneAndUpdate', () => { throw new Error('bucket store down'); });
  const response = await callTool(token, 'whoami');
  assert.equal(response.status, 200, response.text);
});

// ---------------------------------------------------------------------------
// AC 7: McpCallLog and lastUsedAt
// ---------------------------------------------------------------------------

test('8.8 AC7: exactly one permanent McpCallLog per authenticated request, including tool errors; lastUsedAt throttled', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const grant: any = await McpGrantModel.findOne({ status: 'ACTIVE' }).lean();
  assert.equal(grant.lastUsedAt, null);

  const init = await initialize(token);
  assert.equal(init.status, 200);
  const ok = await callTool(token, 'whoami', {}, { 'x-correlation-id': 'trace-mcp-0001' });
  assert.equal(ok.status, 200);

  let rows = await logs();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].method, 'initialize');
  assert.equal(rows[0].tool, null);
  assert.equal(rows[0].outcome, 'ok');
  const call = rows[1];
  assert.equal(call.method, 'tools/call');
  assert.equal(call.tool, 'whoami');
  assert.equal(call.outcome, 'ok');
  assert.equal(call.code, null);
  assert.equal(String(call.grant), String(grant._id));
  assert.equal(String(call.user), fixture.specialist.id);
  assert.equal(String(call.organization), fixture.organizationId);
  assert.equal(call.clientId, fixture.clientId);
  assert.equal(call.ipAddress, IP);
  assert.equal(call.traceId, 'trace-mcp-0001');
  assert.equal(call.httpStatus, 200);
  assert.ok(Number.isFinite(call.durationMs) && call.durationMs >= 0);
  assert.deepEqual(call.args, {});
  assert.equal(McpCallLogModel.schema.indexes().some(([, options]: any) => options?.expireAfterSeconds !== undefined), false, 'no TTL: permanent');

  const used: any = await McpGrantModel.findById(grant._id).lean();
  assert.ok(used.lastUsedAt instanceof Date, 'lastUsedAt set');

  // Tool error: isError result with {statusCode, code, message}, logged as error with its code.
  t.mock.method(organizationService, 'getOrganizationById', async () => {
    throw new HttpError(503, 'Dịch vụ tạm thời gián đoạn.', undefined, 'SERVICE_UNAVAILABLE');
  });
  const failed = await callTool(token, 'whoami');
  assert.equal(failed.status, 200, failed.text);
  const failedResult = message(failed).result;
  assert.equal(failedResult.isError, true);
  assert.deepEqual(JSON.parse(failedResult.content[0].text), { statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: 'Dịch vụ tạm thời gián đoạn.' });

  // Unknown (never registered) tool: refused by the SDK, still logged once.
  const unknown = await callTool(token, 'delete_work_declaration', { id: 'x' });
  assert.equal(unknown.status, 200, unknown.text);
  const unknownMessage = message(unknown);
  assert.ok(unknownMessage.error || unknownMessage.result?.isError, unknown.text);

  rows = await logs();
  assert.equal(rows.length, 4);
  assert.equal(rows[2].tool, 'whoami');
  assert.equal(rows[2].outcome, 'error');
  assert.equal(rows[2].code, 'SERVICE_UNAVAILABLE');
  assert.equal(rows[3].tool, 'delete_work_declaration');
  assert.equal(rows[3].outcome, 'error');
  assert.equal(rows[3].code, 'INVALID_TOOL_CALL');
  assert.equal(rows[3].args, null, 'arguments of unknown tools are not stored');

  // Still the same lastUsedAt within the minute (throttled).
  const after: any = await McpGrantModel.findById(grant._id).lean();
  assert.equal(after.lastUsedAt.getTime(), used.lastUsedAt.getTime());
});

test('8.8 AC7: a role or position change applies on the next call without a new token', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  assert.equal((await whoami(token)).structuredContent.role.code, 'SPECIALIST');
  const leaderRole: any = await RoleModel.findOne({ code: 'DEPARTMENT_LEADER' }).lean();
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { role: leaderRole._id, position: 'Trưởng phòng Tư pháp' } });
  const next = (await whoami(token)).structuredContent;
  assert.deepEqual(next.role, { code: 'DEPARTMENT_LEADER', name: 'Trưởng phòng' });
  assert.equal(next.position, 'Trưởng phòng Tư pháp');
  await flushCallLogs();
});

test('8.9: read tools over Streamable HTTP: SDK validates input (limit ≤ 50, strict) and output schema; results are PersonRef-only', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  const people = message(await callTool(token, 'list_assignment_participants', { limit: 5 })).result;
  assert.equal(people.isError, undefined, JSON.stringify(people));
  assert.deepEqual(people.structuredContent.items, [
    { id: fixture.specialist.id, fullName: 'Người dùng chuyenvien', position: 'Chuyên viên pháp chế', departmentName: 'Phòng Tư pháp' },
  ]);
  const documents = message(await callTool(token, 'search_documents', {})).result;
  assert.equal(documents.isError, undefined, JSON.stringify(documents));
  assert.deepEqual(documents.structuredContent, { items: [], total: 0, hasMore: false, nextCursor: null });
  const declarations = message(await callTool(token, 'list_work_declarations', { mine: true })).result;
  assert.equal(declarations.structuredContent.total, 0);
  const missing = message(await callTool(token, 'get_document', { id: '0'.repeat(24) })).result;
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.statusCode, 404);
  for (const args of [{ limit: 51 }, { unknown: true }]) {
    const refused = message(await callTool(token, 'search_documents', args));
    assert.ok(refused.error || refused.result?.isError, `refused ${JSON.stringify(args)}: ${JSON.stringify(refused)}`);
  }
  const bad = message(await callTool(token, 'search_documents', { cursor: 'forged.cursor' })).result;
  assert.equal(bad.structuredContent.code, 'INVALID_CURSOR');
  await flushCallLogs();
});

test('8.10: dashboard, notification, KPI and audit read tools over Streamable HTTP pass the SDK schemas; role-gated tools are unknown to other roles', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connect(fixture);
  for (const [name, args] of [
    ['get_dashboard_summary', {}], ['get_workload', { limit: 5 }], ['get_deadlines', {}], ['get_unread_count', {}],
    ['list_notifications', { unreadOnly: true }], ['list_result_links', {}], ['get_kpi_overview', { period: '2026-11' }],
    ['get_my_timesheet', { date: '2026-11-30' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const result = message(await callTool(token, name, args)).result;
    assert.equal(result?.isError, undefined, `${name}: ${JSON.stringify(result)}`);
    assert.equal(typeof result.structuredContent, 'object', name);
  }
  // Connecting sent the "new connection" notice (8.7): the count equals the unread list.
  const unread = message(await callTool(token, 'get_unread_count', {})).result;
  const unreadList = message(await callTool(token, 'list_notifications', { unreadOnly: true })).result;
  assert.equal(unread.structuredContent.count, unreadList.structuredContent.total);
  const audit = message(await callTool(token, 'get_audit_trail', { entityModel: 'WorkDeclaration', entityId: '0'.repeat(24) })).result;
  assert.equal(audit.isError, true);
  assert.equal(audit.structuredContent.statusCode, 403, 'unknown record: same 403 as the web');
  const unsupported = message(await callTool(token, 'get_audit_trail', { entityModel: 'User', entityId: fixture.specialist.id }));
  assert.ok(unsupported.error || unsupported.result?.isError, 'only SUPPORTED_ENTITY_MODELS');
  const hidden = message(await callTool(token, 'get_overdue_report', {}));
  assert.ok(hidden.error || hidden.result?.isError, 'a report tool is not registered for a specialist');
  await flushCallLogs();
});
