import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { CONSENT_BINDING_COOKIE } from '../oauth/authorize';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { flushCallLogs } from '../mcp/call-log';
import { setOAuthClock } from '../oauth/clock';
import { organizationService } from '../services/organization.service';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { useMongoReplSet } from './helpers/mongo-rs';
import { MCP_TEST_IP, connectAccount, mcpCallTool, mcpPost } from './helpers/mcp-client';
import { CLAUDE_CALLBACK, authorizeQuery, pkcePair, seedOAuthFixture, validAuthorizeParams } from './helpers/oauth-fixtures';
import { TEST_HOST, parseSetCookies, setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Review 8.7–8.12 over the real /api/mcp endpoint: M1 (client disconnect and
// the call log), M2 (id-less messages and the grant-notify bucket), M4
// (client_name sanitised at registration, shown only inside untrusted).
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const seed = async () => {
  setOAuthClock();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  return seedOAuthFixture();
};

const message = (response: { json: any; text: string }): any => {
  if (response.json) return response.json;
  const data = response.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  assert.ok(data.length, `no JSON-RPC message in: ${response.text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]);
};

/** Avoids a rate window boundary in the middle of a counting test. */
const awaitFreshWindow = async (needMs = 20_000) => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await new Promise((resolve) => setTimeout(resolve, left + 50));
};

test('review M1: the client disconnects during a slow tool → exactly one row with the tool outcome, never INVALID_TOOL_CALL', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connectAccount(server, fixture.specialist, fixture.clientId);
  let finished = false;
  const original = organizationService.getOrganizationById.bind(organizationService);
  t.mock.method(organizationService, 'getOrganizationById', async (...args: any[]) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const result = await (original as any)(...args);
    finished = true;
    return result;
  });

  const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
  await new Promise<void>((resolve) => {
    const req = httpRequest({
      host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/mcp',
      headers: {
        host: TEST_HOST, 'x-forwarded-proto': 'https', 'x-forwarded-for': MCP_TEST_IP,
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        authorization: `Bearer ${token}`, 'content-length': String(Buffer.byteLength(body)),
      },
    });
    req.on('error', () => resolve());
    req.on('close', () => resolve());
    req.write(body);
    req.end();
    setTimeout(() => req.destroy(), 150);
  });

  await new Promise((resolve) => setTimeout(resolve, 900));
  await flushCallLogs();
  assert.equal(finished, true, 'the tool ran to the end');
  const rows: any[] = await McpCallLogModel.find({ method: 'tools/call' }).lean();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].tool, 'whoami');
  assert.notEqual(rows[0].code, 'INVALID_TOOL_CALL');
  assert.equal(rows[0].outcome, 'ok');
  assert.ok(rows[0].durationMs >= 550, `durationMs ${rows[0].durationMs}`);
});

test('review M2: known notifications use grant-notify (120/min → 429); any other id-less message counts as a read; one log row each', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const { access_token: token } = await connectAccount(server, fixture.specialist, fixture.clientId);
  const grant: any = await McpGrantModel.findOne({ user: fixture.specialist.id, status: 'ACTIVE' }).lean();
  const bucket = async (scope: string) =>
    (await McpRateBucketModel.findOne({ scope, subject: String(grant._id) }).sort({ windowStart: -1 }).lean() as any)?.count ?? 0;
  await awaitFreshWindow();

  for (let index = 0; index < 120; index += 1) {
    const response = await mcpPost(server, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.ok(response.status < 300, `notification ${index + 1}: ${response.status} ${response.text}`);
  }
  const limited = await mcpPost(server, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(limited.status, 429, limited.text);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.equal(await bucket('grant-notify'), 121);
  assert.equal(await bucket('grant-read'), 0, 'notifications never spend the read quota');

  // Dropping the id does not make a request free.
  for (let index = 0; index < 60; index += 1) {
    const response = await mcpPost(server, token, { jsonrpc: '2.0', method: 'tools/list' });
    assert.ok(response.status < 300, `id-less tools/list ${index + 1}: ${response.status} ${response.text}`);
  }
  const idless = await mcpPost(server, token, { jsonrpc: '2.0', method: 'tools/list' });
  assert.equal(idless.status, 429, idless.text);
  assert.equal(await bucket('grant-read'), 61);

  await flushCallLogs();
  assert.equal(await McpCallLogModel.countDocuments({ method: 'notifications/initialized' }), 121, 'one row per request');
  assert.equal(await McpCallLogModel.countDocuments({ method: 'tools/list' }), 61);
  assert.equal(await McpCallLogModel.countDocuments({ code: 'RATE_LIMITED', outcome: 'denied' }), 2);
});

test('review M4: client_name is stored sanitised at registration; consent, connections and whoami show the clean name (whoami inside untrusted)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const registered = await server.json('POST', '/api/oauth/register', {
    client_name: 'Claude (beta) https://x.y​',
    redirect_uris: [CLAUDE_CALLBACK],
    token_endpoint_auth_method: 'none',
  }, { 'x-forwarded-for': MCP_TEST_IP });
  assert.equal(registered.status, 201, registered.text);
  assert.equal(registered.json.client_name, 'Claude (beta) [liên kết]');
  const stored: any = await McpOAuthClientModel.findOne({ clientId: registered.json.client_id }).lean();
  assert.equal(stored.clientName, 'Claude (beta) [liên kết]');

  // Consent page data.
  const { challenge } = pkcePair();
  const authorize = await server.send({
    path: authorizeQuery(validAuthorizeParams(registered.json.client_id, challenge)),
    headers: { 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(authorize.status, 302, authorize.text);
  const requestId = String(authorize.headers.location).split('/').pop()!;
  const binding = parseSetCookies(authorize.headers)[CONSENT_BINDING_COOKIE].value;
  const consent = await server.send({
    path: `/api/oauth/consent/${requestId}`,
    headers: { cookie: `${fixture.specialist.cookie}; ${CONSENT_BINDING_COOKIE}=${binding}`, 'x-forwarded-for': MCP_TEST_IP },
  });
  assert.equal(consent.status, 200, consent.text);
  assert.equal(consent.json.data.client.name, 'Claude (beta) [liên kết]');

  const { access_token: token } = await connectAccount(server, fixture.specialist, registered.json.client_id);
  const whoami = message(await mcpCallTool(server, token, 'whoami')).result;
  assert.equal(whoami.isError, undefined, JSON.stringify(whoami));
  assert.deepEqual(whoami.structuredContent.connection.untrusted, { clientName: 'Claude (beta) [liên kết]' });
  assert.equal('clientName' in whoami.structuredContent.connection, false);
  assert.ok(!JSON.stringify(whoami).includes('https://x.y'));

  // A row written before the fix is cleaned when read.
  await McpGrantModel.updateOne({ user: fixture.specialist.id, status: 'ACTIVE' }, { $set: { clientName: 'Tool (dev) https://a.vn' } });
  const mine = await server.send({ path: '/api/mcp-connections/mine', headers: { cookie: fixture.specialist.cookie, 'x-forwarded-for': MCP_TEST_IP } });
  assert.equal(mine.status, 200, mine.text);
  assert.ok(mine.text.includes('Tool (dev) [liên kết]'), mine.text);
  assert.ok(!mine.text.includes('https://a.vn'));
  const legacy = message(await mcpCallTool(server, token, 'whoami')).result;
  assert.deepEqual(legacy.structuredContent.connection.untrusted, { clientName: 'Tool (dev) [liên kết]' });
  await flushCallLogs();
});
