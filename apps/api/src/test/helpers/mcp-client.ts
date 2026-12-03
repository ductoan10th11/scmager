/**
 * Real OAuth connect + `/api/mcp` calls for tests outside `mcp-endpoint.test.ts`
 * (same steps as its `connect`/`post` helpers: authorize → consent → token,
 * then JSON-RPC over Streamable HTTP).
 */
import assert from 'node:assert/strict';
import { CONSENT_BINDING_COOKIE } from '../../oauth/authorize';
import { CLAUDE_CALLBACK, MCP_URL, PASSWORD, authorizeQuery, pkcePair, validAuthorizeParams } from './oauth-fixtures';
import { parseSetCookies, type RawResponse, type TestServer } from './oauth-http';

export const MCP_TEST_IP = '203.0.113.40';
export const MCP_PRM_URL = 'https://ework.example.vn/.well-known/oauth-protected-resource/api/mcp';
const PROTOCOL = '2025-06-18';

export type McpAccount = { id: string; cookie: string };

/** Full authorize → consent → token flow for `account`; returns the token pair. */
export const connectAccount = async (server: TestServer, account: McpAccount, clientId: string, ip = MCP_TEST_IP) => {
  const { verifier, challenge } = pkcePair();
  const authorize = await server.send({ path: authorizeQuery(validAuthorizeParams(clientId, challenge)), headers: { 'x-forwarded-for': ip } });
  assert.equal(authorize.status, 302, authorize.text);
  const requestId = String(authorize.headers.location).split('/').pop()!;
  const binding = parseSetCookies(authorize.headers)[CONSENT_BINDING_COOKIE].value;
  const approved = await server.json('POST', `/api/oauth/consent/${requestId}`, {
    decision: 'approve', password: PASSWORD, durationDays: 30,
  }, {
    cookie: `${account.cookie}; ${CONSENT_BINDING_COOKIE}=${binding}`,
    'x-requested-with': 'ework',
    'x-forwarded-for': ip,
  });
  assert.equal(approved.status, 200, approved.text);
  const code = new URL(approved.json.redirectTo).searchParams.get('code')!;
  const token = await server.send({
    method: 'POST',
    path: '/api/oauth/token',
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, resource: MCP_URL,
    }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
  });
  assert.equal(token.status, 200, token.text);
  return token.json as { access_token: string; refresh_token: string; expires_in: number };
};

let seq = 0;
export const mcpRpc = (method: string, params?: Record<string, unknown>) => ({ jsonrpc: '2.0', id: ++seq, method, ...(params ? { params } : {}) });

export const mcpPost = (server: TestServer, token: string, body: unknown, ip = MCP_TEST_IP) => server.send({
  method: 'POST',
  path: '/api/mcp',
  body: JSON.stringify(body),
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL,
    'x-forwarded-for': ip,
    authorization: `Bearer ${token}`,
  },
});

export const mcpCallTool = (server: TestServer, token: string, name: string, args: Record<string, unknown> = {}) =>
  mcpPost(server, token, mcpRpc('tools/call', { name, arguments: args }));

/** 401 with the RFC 9728 challenge Claude uses to show Reconnect. */
export const assertMcpChallenge = (response: RawResponse, label: string) => {
  assert.equal(response.status, 401, `${label}: ${response.status} ${response.text}`);
  const challenge = String(response.headers['www-authenticate'] ?? '');
  assert.match(challenge, /^Bearer /, label);
  assert.ok(challenge.includes(`resource_metadata="${MCP_PRM_URL}"`), `${label}: ${challenge}`);
};
