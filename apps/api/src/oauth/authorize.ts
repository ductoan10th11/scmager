import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { getOAuthUrls } from '../configs/mcp';
import { MCP_AUTH_REQUEST_TTL_MS, McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { hitRateLimit } from '../utils/rate-limit';
import { hashToken } from '../utils/token-hash';
import { AS_SCOPES_SUPPORTED } from './metadata';
import { clientRateKey } from './http';
import { buildClientRedirect } from './redirect';
import { isAllowedRedirectUri } from './register';

/** Browser-binding cookie set at `/authorize` and required by the consent API (AD-58). */
export const CONSENT_BINDING_COOKIE = '__Host-ework_oauth_req';
export const MAX_STATE_LENGTH = 1024;
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] as string
));

/**
 * Error page for a request we cannot safely redirect (unknown client or
 * redirect URI): shown on eWork, never redirected (AD-54). Fixed text only.
 */
const sendAuthorizeErrorPage = (res: Response, status: number, message: string) => {
  res
    .status(status)
    .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
    .type('html')
    .send(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Không thể kết nối</title>`
      + `<style>body{font-family:sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2937}</style></head>`
      + `<body><h1>Không thể kết nối với eWork</h1><p>${escapeHtml(message)}</p>`
      + `<p>Hãy quay lại ứng dụng đã mở trang này và thử kết nối lại.</p></body></html>`);
};

/** Single string query parameter; repeated or non-string values count as invalid. */
const single = (value: unknown): string | undefined | null => {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
};

/** Resource indicator equal to the canonical MCP URL (one trailing slash tolerated). */
export const isCanonicalResource = (value: string, mcpUrl = getOAuthUrls().mcpUrl): boolean => {
  if (value.includes('#') || value.includes('?')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const path = url.pathname.endsWith('/') && url.pathname.length > 1 ? url.pathname.slice(0, -1) : url.pathname;
  return `${url.origin.toLowerCase()}${path}` === mcpUrl;
};

const parseScopes = (raw: string | undefined): string[] | null => {
  if (raw === undefined || raw.trim() === '') return ['mcp'];
  const scopes = [...new Set(raw.split(' ').filter(Boolean))];
  if (!scopes.every((scope) => (AS_SCOPES_SUPPORTED as readonly string[]).includes(scope))) return null;
  // Every token carries `mcp` (AD-54); `offline_access` changes nothing for allowlisted clients.
  return scopes.includes('mcp') ? scopes : ['mcp', ...scopes];
};

/**
 * `GET /api/oauth/authorize` (AD-54, AD-58).
 * - Unknown `client_id` or a `redirect_uri` not registered for it: error page, no redirect.
 * - Any other invalid parameter: redirect to `redirect_uri` with `error`, `state`, `iss`.
 * - Valid: store `McpAuthRequest` (10 min, ids hashed), set the `__Host-`
 *   binding cookie and redirect to the SPA consent page.
 */
export const authorize = async (req: Request, res: Response) => {
  // Review L2: unauthenticated and stores a document, so limited per IP before anything else.
  try {
    const rate = await hitRateLimit('oauth-authorize', clientRateKey(req));
    if (!rate.allowed) {
      res.set('Retry-After', String(rate.retryAfterSeconds));
      sendAuthorizeErrorPage(res, 429, 'Có quá nhiều yêu cầu kết nối từ địa chỉ này. Vui lòng thử lại sau ít phút.');
      return;
    }
  } catch {
    sendAuthorizeErrorPage(res, 503, 'Máy chủ tạm thời không xử lý được yêu cầu kết nối. Vui lòng thử lại sau.');
    return;
  }

  const query = req.query as Record<string, unknown>;
  const clientId = single(query.client_id);
  const redirectUri = single(query.redirect_uri);

  if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) {
    sendAuthorizeErrorPage(res, 400, 'Ứng dụng yêu cầu kết nối không hợp lệ (thiếu hoặc sai client_id).');
    return;
  }
  const client: any = await McpOAuthClientModel.findOne({ clientId }).lean();
  // The built-in personal-key client (Story 8.17) cannot start an OAuth flow: same answer as unknown.
  if (!client || client.kind === 'PERSONAL_KEY') {
    sendAuthorizeErrorPage(res, 400, 'Ứng dụng yêu cầu kết nối chưa được đăng ký với eWork.');
    return;
  }
  // Also re-checked against the current allowlist (it may have been narrowed since registration).
  if (!redirectUri || !(client.redirectUris as string[]).includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
    sendAuthorizeErrorPage(res, 400, 'Địa chỉ quay lại (redirect_uri) không khớp với ứng dụng đã đăng ký.');
    return;
  }

  // From here on every failure goes back to the client with state and iss.
  const rawState = single(query.state);
  const state = typeof rawState === 'string' && rawState.length <= MAX_STATE_LENGTH ? rawState : undefined;
  const fail = (error: string, errorDescription: string) => {
    res.redirect(302, buildClientRedirect(redirectUri, { error, errorDescription, state }));
  };

  const responseType = single(query.response_type);
  if (responseType !== 'code') {
    fail(responseType ? 'unsupported_response_type' : 'invalid_request', 'response_type phải là code.');
    return;
  }
  if (!state) {
    fail('invalid_request', 'Thiếu tham số state hợp lệ.');
    return;
  }
  const codeChallenge = single(query.code_challenge);
  if (!codeChallenge || !CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
    fail('invalid_request', 'Thiếu hoặc sai code_challenge (PKCE bắt buộc).');
    return;
  }
  if (single(query.code_challenge_method) !== 'S256') {
    fail('invalid_request', 'code_challenge_method phải là S256.');
    return;
  }
  const resource = single(query.resource);
  const { issuer, mcpUrl } = getOAuthUrls();
  if (!resource || !isCanonicalResource(resource, mcpUrl)) {
    fail('invalid_target', 'resource phải là địa chỉ MCP của eWork.');
    return;
  }
  const scope = single(query.scope);
  const scopes = scope === null ? null : parseScopes(scope);
  if (!scopes) {
    fail('invalid_scope', 'scope không được hỗ trợ.');
    return;
  }

  const requestId = randomBytes(32).toString('base64url');
  const binding = randomBytes(32).toString('base64url');
  const requestIdHash = hashToken(requestId);
  const bindingHash = hashToken(binding);
  await McpAuthRequestModel.create({
    requestIdHash: requestIdHash.hash,
    requestIdPepperVersion: requestIdHash.pepperVersion,
    bindingHash: bindingHash.hash,
    bindingPepperVersion: bindingHash.pepperVersion,
    client: client._id,
    clientId: client.clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod: 'S256',
    resource: mcpUrl,
    scopes,
    status: 'PENDING',
    expiresAt: new Date(Date.now() + MCP_AUTH_REQUEST_TTL_MS),
  });

  res.cookie(CONSENT_BINDING_COOKIE, binding, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: MCP_AUTH_REQUEST_TTL_MS,
  });
  res.redirect(302, `${issuer}/connect/consent/${requestId}`);
};
