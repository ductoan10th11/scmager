import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { getOAuthUrls } from '../configs/mcp';
import { McpAuthCodeModel } from '../models/mcp-auth-code.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { MCP_PERSONAL_KEY_CLIENT_ID, McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { MCP_REFRESH_GRACE_MS, McpTokenModel } from '../models/mcp-token.model';
import { isGrantValid } from '../services/mcp-grant.service';
import { HttpError } from '../utils/http-error';
import { hitRateLimit } from '../utils/rate-limit';
import { runMutation, type MutationSession } from '../utils/run-mutation';
import { candidateTokenHashes, safeEqual } from '../utils/token-hash';
import { isCanonicalResource } from './authorize';
import { oauthNow } from './clock';
import { clientIp, sendOAuthError } from './http';
import { isAllowedRedirectUri, isIpInAllowedCidrs } from './register';
import { openPair, sealPair, type IssuedPair } from './replay';
import { parseOAuthToken } from './token-format';
import { findTokenByValue, issueTokenPair, revokeGrantWithTokens } from './token-store';

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/** RFC 6749 §5.2 error raised inside the token/revoke handlers. */
export class OAuthEndpointError extends Error {
  constructor(readonly status: number, readonly error: string, readonly description: string) {
    super(description);
  }
}

const invalidRequest = (description: string) => new OAuthEndpointError(400, 'invalid_request', description);
const invalidGrant = (description = 'Mã cấp quyền hoặc refresh token không hợp lệ, đã hết hạn hoặc đã bị thu hồi.') =>
  new OAuthEndpointError(400, 'invalid_grant', description);
const invalidTarget = () => new OAuthEndpointError(400, 'invalid_target', 'resource phải là URL MCP của eWork.');

const isFormRequest = (req: Request) => Boolean(req.is('application/x-www-form-urlencoded'));

/** One string parameter; a repeated parameter is refused (RFC 6749 §3.2). */
const param = (req: Request, name: string): string | undefined => {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalidRequest(`Tham số ${name} không hợp lệ hoặc bị lặp lại.`);
  return value === '' ? undefined : value;
};

/** Missing → canonical MCP URL; anything else must be that URL (RFC 8707). */
const requestedResource = (req: Request): string => {
  const { mcpUrl } = getOAuthUrls();
  const value = param(req, 'resource');
  if (value === undefined) return mcpUrl;
  if (!isCanonicalResource(value, mcpUrl)) throw invalidTarget();
  return mcpUrl;
};

const pkceMatches = (verifier: string, challenge: string) =>
  safeEqual(createHash('sha256').update(verifier, 'ascii').digest('base64url'), challenge);

const sendTokens = (res: Response, pair: IssuedPair, now: Date) => {
  res.status(200).json({
    access_token: pair.accessToken,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.ceil((pair.accessExpiresAt - now.getTime()) / 1000)),
    refresh_token: pair.refreshToken,
    scope: pair.scope,
  });
};

const auditInfo = (req: Request) => ({ ipAddress: clientIp(req), userAgent: req.get('user-agent') ?? null });

type Outcome = { pair: IssuedPair } | { error: OAuthEndpointError };

// ---------------------------------------------------------------------------
// authorization_code
// ---------------------------------------------------------------------------

const exchangeCode = async (req: Request, clientId: string): Promise<Outcome> => {
  const code = param(req, 'code');
  const verifier = param(req, 'code_verifier');
  const redirectUri = param(req, 'redirect_uri');
  if (!code || !verifier || !redirectUri) throw invalidRequest('Thiếu code, code_verifier hoặc redirect_uri.');
  const resource = requestedResource(req);

  const client: any = await McpOAuthClientModel.findOne({ clientId }).select('clientId kind').lean();
  if (!client || client.kind === 'PERSONAL_KEY') throw new OAuthEndpointError(401, 'invalid_client', 'Client không tồn tại.');
  if (!CODE_PATTERN.test(code)) throw invalidGrant();

  const hashes = candidateTokenHashes(code).map((item) => item.hash);
  const stored: any = await McpAuthCodeModel.findOne({ codeHash: { $in: hashes } }).lean();
  if (!stored) throw invalidGrant();

  // A code presented again by its own client revokes the grant (RFC 6749 §4.1.2);
  // another client only gets invalid_grant, so a leaked code cannot be used to revoke (review L4).
  if (stored.usedAt) {
    if (stored.clientId !== clientId) throw invalidGrant();
    await runMutation((session) => revokeGrantWithTokens(stored.grant, 'CODE_REUSE', { session, now: oauthNow(), ...auditInfo(req) }));
    throw invalidGrant('Mã cấp quyền đã được sử dụng; kết nối đã bị thu hồi.');
  }
  // The redirect URI must also still be in the current allowlist (review L3).
  if (stored.clientId !== clientId || stored.redirectUri !== redirectUri || !isAllowedRedirectUri(redirectUri)) throw invalidGrant();
  if (stored.resource !== resource) throw invalidTarget();
  if (new Date(stored.expiresAt).getTime() <= oauthNow().getTime()) throw invalidGrant('Mã cấp quyền đã hết hạn.');
  if (!CODE_VERIFIER_PATTERN.test(verifier) || stored.codeChallengeMethod !== 'S256' || !pkceMatches(verifier, stored.codeChallenge)) {
    throw invalidGrant('code_verifier không khớp.');
  }

  return runMutation(async (session): Promise<Outcome> => {
    const now = oauthNow();
    const claimed: any = await McpAuthCodeModel.findOneAndUpdate(
      { _id: stored._id, usedAt: null, expiresAt: { $gt: now } },
      { $set: { usedAt: now } },
      { session: session ?? undefined, returnDocument: 'after' },
    ).lean();
    if (!claimed) {
      // Redeemed concurrently: the second redemption is a reuse.
      const current: any = await McpAuthCodeModel.findById(stored._id).session(session ?? null).lean();
      if (current?.usedAt) {
        await revokeGrantWithTokens(stored.grant, 'CODE_REUSE', { session, now, ...auditInfo(req) });
        return { error: invalidGrant('Mã cấp quyền đã được sử dụng; kết nối đã bị thu hồi.') };
      }
      return { error: invalidGrant('Mã cấp quyền đã hết hạn.') };
    }
    const grant: any = await McpGrantModel.findById(stored.grant).session(session ?? null).lean();
    if (!isGrantValid(grant, now)) return { error: invalidGrant('Kết nối đã bị thu hồi hoặc hết hạn.') };
    const pair = await issueTokenPair({
      grant,
      clientId,
      resource,
      scopes: stored.scopes?.length ? stored.scopes : ['mcp'],
      now,
    }, session);
    return { pair };
  });
};

// ---------------------------------------------------------------------------
// refresh_token
// ---------------------------------------------------------------------------

const rotateRefresh = async (
  req: Request,
  clientId: string,
  presented: string,
  resource: string,
  session: MutationSession,
): Promise<Outcome> => {
  const now = oauthNow();
  const record: any = await findTokenByValue(presented, session, true);
  if (!record || record.kind !== 'refresh') return { error: invalidGrant() };

  if (record.status === 'ACTIVE') {
    if (record.clientId !== clientId) return { error: invalidGrant() };
    if (new Date(record.expiresAt).getTime() <= now.getTime()) return { error: invalidGrant() };
    if (record.resource !== resource) return { error: invalidTarget() };
    const grant: any = await McpGrantModel.findById(record.grant).session(session ?? null).lean();
    if (!isGrantValid(grant, now)) return { error: invalidGrant() };

    const pair = await issueTokenPair({ grant, clientId, resource: record.resource, scopes: record.scopes?.length ? record.scopes : ['mcp'], now }, session);
    const issued: IssuedPair = { accessToken: pair.accessToken, refreshToken: pair.refreshToken, accessExpiresAt: pair.accessExpiresAt, scope: pair.scope };
    // Atomic claim ACTIVE → USED; a concurrent claim makes this a write conflict and the transaction retries.
    const claimed = await McpTokenModel.findOneAndUpdate(
      { _id: record._id, status: 'ACTIVE' },
      {
        $set: {
          status: 'USED',
          usedAt: now,
          successor: pair.refreshId,
          successorAccess: pair.accessId,
          replay: sealPair(presented, String(record._id), issued),
          replayUntil: new Date(now.getTime() + MCP_REFRESH_GRACE_MS),
        },
      },
      { session: session ?? undefined, returnDocument: 'after' },
    ).lean();
    if (!claimed) throw new Error('Refresh token claim lost without a write conflict.');
    // The predecessor's sealed copy is no longer needed once its successor rotates
    // (its window stays, so a late same-client replay is refused without revoking).
    // Scoped to the grant so the `{grant, status}` index serves it (review M2).
    await McpTokenModel.updateOne(
      { grant: record.grant, successor: record._id, replay: { $ne: null } },
      { $set: { replay: null } },
      { session: session ?? undefined },
    );
    return { pair: issued };
  }

  if (record.status === 'USED') {
    const usedAt = record.usedAt ? new Date(record.usedAt).getTime() : 0;
    const withinGrace = record.clientId === clientId
      && usedAt > 0
      && now.getTime() - usedAt <= MCP_REFRESH_GRACE_MS
      && record.replayUntil && now.getTime() <= new Date(record.replayUntil).getTime();
    if (withinGrace) {
      const grant: any = await McpGrantModel.findById(record.grant).session(session ?? null).lean();
      if (!isGrantValid(grant, now)) return { error: invalidGrant() };
      if (record.resource !== resource) return { error: invalidTarget() };
      // Only while the pair is still the current one (its refresh token not rotated yet).
      const successor: any = record.successor
        ? await McpTokenModel.findById(record.successor).select('status').session(session ?? null).lean()
        : null;
      const pair = successor?.status === 'ACTIVE' ? openPair(presented, String(record._id), record.replay) : null;
      return pair ? { pair } : { error: invalidGrant() };
    }
    await revokeGrantWithTokens(record.grant, 'REFRESH_REUSE', { session, now, ...auditInfo(req) });
    return { error: invalidGrant('Refresh token đã được sử dụng; kết nối đã bị thu hồi.') };
  }

  return { error: invalidGrant() };
};

const refresh = async (req: Request, clientId: string): Promise<Outcome> => {
  const presented = param(req, 'refresh_token');
  if (!presented) throw invalidRequest('Thiếu refresh_token.');
  const resource = requestedResource(req);
  const parsed = parseOAuthToken(presented);
  if (!parsed || parsed.kind !== 'refresh') throw invalidGrant();
  return runMutation((session) => rotateRefresh(req, clientId, presented, resource, session));
};

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

const handleError = (res: Response, error: unknown) => {
  if (error instanceof OAuthEndpointError) {
    sendOAuthError(res, error.status, error.error, error.description);
    return;
  }
  throw error;
};

/**
 * `POST /api/oauth/token` (AD-54): form-urlencoded only; `authorization_code`
 * (PKCE S256, client, redirect URI, resource, grant ACTIVE, single use) and
 * `refresh_token` (atomic rotation, 30 s same-client replay, reuse revokes the
 * grant). `MCP_ALLOWED_CIDRS` applies (AD-47); `oauth-token` limit per client,
 * fail closed (AD-44). Store failures surface as 503 through the router.
 */
export const tokenEndpoint = async (req: Request, res: Response) => {
  try {
    const cidr = isIpInAllowedCidrs(clientIp(req));
    if (cidr.configured && !cidr.inside) {
      throw new OAuthEndpointError(403, 'access_denied', 'Địa chỉ nguồn không được phép gọi token endpoint.');
    }
    if (!isFormRequest(req)) throw invalidRequest('Yêu cầu phải là application/x-www-form-urlencoded.');

    const clientId = param(req, 'client_id');
    if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) throw invalidRequest('Thiếu hoặc sai client_id.');
    // Personal keys (Story 8.17) are issued only by `/api/mcp-connections/mine/key`: no code, no refresh.
    if (clientId === MCP_PERSONAL_KEY_CLIENT_ID) throw new OAuthEndpointError(401, 'invalid_client', 'Client không tồn tại.');

    try {
      const rate = await hitRateLimit('oauth-token', clientId);
      if (!rate.allowed) {
        res.set('Retry-After', String(rate.retryAfterSeconds));
        throw new OAuthEndpointError(429, 'too_many_requests', 'Quá nhiều yêu cầu cấp token. Vui lòng thử lại sau.');
      }
    } catch (error) {
      if (error instanceof OAuthEndpointError) throw error;
      const status = error instanceof HttpError ? error.statusCode : 503;
      throw new OAuthEndpointError(status, 'temporarily_unavailable', 'Không kiểm tra được giới hạn tần suất. Vui lòng thử lại sau.');
    }

    const grantType = param(req, 'grant_type');
    let outcome: Outcome;
    if (grantType === 'authorization_code') outcome = await exchangeCode(req, clientId);
    else if (grantType === 'refresh_token') outcome = await refresh(req, clientId);
    else if (!grantType) throw invalidRequest('Thiếu grant_type.');
    else throw new OAuthEndpointError(400, 'unsupported_grant_type', 'grant_type không được hỗ trợ.');

    if ('error' in outcome) throw outcome.error;
    sendTokens(res, outcome.pair, oauthNow());
  } catch (error) {
    handleError(res, error);
  }
};

/**
 * `POST /api/oauth/revoke` (RFC 7009, AD-54): an access or refresh token of a
 * grant revokes the whole grant (`CLIENT_REVOKED`) and all its tokens. Always
 * 200 for unknown, malformed or foreign tokens (a `client_id` that does not
 * own the token is treated as unknown).
 */
export const revokeEndpoint = async (req: Request, res: Response) => {
  try {
    if (!isFormRequest(req)) throw invalidRequest('Yêu cầu phải là application/x-www-form-urlencoded.');
    const token = param(req, 'token');
    if (!token) throw invalidRequest('Thiếu token.');
    const clientId = param(req, 'client_id');
    param(req, 'token_type_hint');

    if (parseOAuthToken(token)) {
      const record: any = await findTokenByValue(token);
      if (record && (!clientId || record.clientId === clientId)) {
        await runMutation((session) => revokeGrantWithTokens(record.grant, 'CLIENT_REVOKED', { session, now: oauthNow(), ...auditInfo(req) }));
      }
    }
    res.status(200).end();
  } catch (error) {
    handleError(res, error);
  }
};
