import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { MCP_AUTH_CODE_TTL_MS, McpAuthCodeModel } from '../models/mcp-auth-code.model';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { MCP_GRANT_DURATIONS_DAYS } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { AuditLogModel } from '../models/audit-log.model';
import { clientDisplayName } from '../mcp/untrusted';
import { organizationRepository } from '../repositories/organization.repository';
import { authService } from '../services/auth.service';
import { isGrantDuration, mcpGrantService } from '../services/mcp-grant.service';
import { isMcpEnabledForOrganization } from '../services/mcp-org-setting.service';
import { createNotification } from '../services/notification.service';
import type { AuthUser } from '../types/auth';
import { parseCookies } from '../utils/cookie';
import { HttpError, badRequest, notFound } from '../utils/http-error';
import { hitRateLimit, peekRateLimit, refundRateLimit } from '../utils/rate-limit';
import { runMutation } from '../utils/run-mutation';
import { candidateTokenHashes, hashToken, verifyTokenHash } from '../utils/token-hash';
import { CONSENT_BINDING_COOKIE } from './authorize';
import { clientIp, clientRateKey } from './http';
import { buildClientRedirect, redirectHostOf } from './redirect';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type DenyReason = 'ROLE_NOT_ALLOWED' | 'NO_ORGANIZATION' | 'ORG_MCP_DISABLED';

const DENY_MESSAGES: Record<DenyReason, string> = {
  ROLE_NOT_ALLOWED: 'Tài khoản quản trị hệ thống không được kết nối Claude.',
  NO_ORGANIZATION: 'Tài khoản chưa thuộc tổ chức nào nên không thể kết nối Claude.',
  ORG_MCP_DISABLED: 'Tổ chức của bạn chưa bật kết nối Claude (MCP).',
};

export const CONSENT_LOCKED_MESSAGE =
  'Bạn đã nhập sai mật khẩu quá nhiều lần. Yêu cầu kết nối đã bị hủy, vui lòng thử lại sau.';

const gone = (message: string, code: string) => new HttpError(410, message, undefined, code);
const httpError = (status: number, message: string, code: string, details?: unknown) =>
  new HttpError(status, message, details, code);

/** Why this user may never consent, or null (AD-37, AD-48). */
export const consentDenyReason = async (user: AuthUser): Promise<DenyReason | null> => {
  if (user.role?.code === 'ADMIN') return 'ROLE_NOT_ALLOWED';
  if (!user.organization) return 'NO_ORGANIZATION';
  if (!(await isMcpEnabledForOrganization(user.organization))) return 'ORG_MCP_DISABLED';
  return null;
};

export const consentFailSubject = (req: Request, user: AuthUser) => `${user.id}|${clientRateKey(req)}`;

/**
 * The one `CONSENT_LOCKED` answer (review H1): same code, message and
 * Retry-After rule whatever led to it (wrong password, a bucket already full,
 * a request already invalidated, a right password that lost the race), so it
 * never tells whether a password was right.
 */
export const consentLockedError = async (req: Request, user: AuthUser, message = CONSENT_LOCKED_MESSAGE) => {
  const buckets = await Promise.all([
    peekRateLimit('consent-fail', consentFailSubject(req, user)),
    peekRateLimit('consent-fail-user', user.id),
  ]);
  const full = buckets.filter((bucket) => bucket.count >= bucket.limit);
  const retryAfterSeconds = Math.max(...(full.length ? full : buckets.slice(0, 1)).map((bucket) => bucket.retryAfterSeconds));
  return new HttpError(429, message, { retryAfterSeconds }, 'CONSENT_LOCKED');
};

export type ConsentPasswordCheck =
  /** Right password; the reserved attempt was given back. */
  | { status: 'ok' }
  /** A bucket was already full: the password was not checked. */
  | { status: 'blocked' }
  /** Wrong password; `exhausted` lists the buckets this attempt filled. */
  | { status: 'wrong'; exhausted: Array<'consent-fail' | 'consent-fail-user'>; remainingAttempts: number };

/**
 * Password re-entry under the `consent-fail` (user + IP) and
 * `consent-fail-user` buckets, shared by the consent page and the personal
 * MCP key (Story 8.17). Review H1: the attempt is reserved atomically in both
 * buckets BEFORE pbkdf2, so concurrent guesses cannot all pass a read-only
 * check; over the limit → no check. Only failures count: a right password
 * gives the reserved attempt back.
 */
export const checkPasswordWithConsentLimits = async (req: Request, user: AuthUser, password: string): Promise<ConsentPasswordCheck> => {
  const subject = consentFailSubject(req, user);
  const perIp = await hitRateLimit('consent-fail', subject);
  if (!perIp.allowed) return { status: 'blocked' };
  const perUser = await hitRateLimit('consent-fail-user', user.id);
  if (!perUser.allowed) return { status: 'blocked' };

  const passwordOk = await authService.verifyUserPassword(user.id, password);
  if (!passwordOk) {
    const exhausted = ([['consent-fail', perIp], ['consent-fail-user', perUser]] as const)
      .filter(([, bucket]) => bucket.count >= bucket.limit)
      .map(([scope]) => scope);
    return {
      status: 'wrong',
      exhausted,
      remainingAttempts: Math.max(0, Math.min(perIp.limit - perIp.count, perUser.limit - perUser.count)),
    };
  }
  await Promise.all([
    refundRateLimit('consent-fail', subject, perIp),
    refundRateLimit('consent-fail-user', user.id, perUser),
  ]);
  return { status: 'ok' };
};

export const invalidPasswordError = (remainingAttempts: number) =>
  httpError(400, 'Mật khẩu không đúng.', 'INVALID_PASSWORD', { remainingAttempts });

/**
 * Loads the request by its hashed id, checks the browser binding cookie and
 * expiry, and locks it to the session user (first authenticated access wins).
 */
const loadAndLock = async (req: Request) => {
  const requestId = String(req.params.requestId ?? '');
  if (!REQUEST_ID_PATTERN.test(requestId)) throw notFound('Không tìm thấy yêu cầu kết nối.');
  const hashes = candidateTokenHashes(requestId).map((item) => item.hash);
  const request: any = await McpAuthRequestModel.findOne({ requestIdHash: { $in: hashes } }).lean();
  if (!request) throw notFound('Không tìm thấy yêu cầu kết nối.');

  const binding = parseCookies(req.headers.cookie)[CONSENT_BINDING_COOKIE];
  if (!binding || !verifyTokenHash(binding, { hash: request.bindingHash, pepperVersion: request.bindingPepperVersion })) {
    throw httpError(403, 'Yêu cầu kết nối không được mở từ trình duyệt này. Hãy bấm Connect lại trong Claude.', 'OAUTH_BROWSER_MISMATCH');
  }

  const user = (req as any).currentUser as AuthUser;
  if (request.user && String(request.user) !== user.id) {
    throw httpError(403, 'Yêu cầu kết nối này thuộc về tài khoản khác.', 'OAUTH_REQUEST_LOCKED');
  }
  const now = new Date();
  if (new Date(request.expiresAt).getTime() <= now.getTime()) {
    throw gone('Yêu cầu kết nối đã hết hạn. Hãy bấm Connect lại trong Claude.', 'OAUTH_REQUEST_EXPIRED');
  }
  if (request.status === 'INVALIDATED' && request.user) throw await consentLockedError(req, user);
  if (request.status !== 'PENDING') {
    throw gone('Yêu cầu kết nối đã được xử lý.', 'OAUTH_REQUEST_USED');
  }
  if (!request.user) {
    const locked: any = await McpAuthRequestModel.findOneAndUpdate(
      { _id: request._id, status: 'PENDING', user: null, expiresAt: { $gt: now } },
      { $set: { user: user.id, lockedAt: now } },
      { returnDocument: 'after', lean: true },
    );
    if (!locked) {
      const current: any = await McpAuthRequestModel.findById(request._id).lean();
      if (current?.user && String(current.user) !== user.id) {
        throw httpError(403, 'Yêu cầu kết nối này thuộc về tài khoản khác.', 'OAUTH_REQUEST_LOCKED');
      }
      if (current?.status === 'INVALIDATED') throw await consentLockedError(req, user);
      // A concurrent request of the same user locked it first.
      if (current?.status === 'PENDING' && current.user && new Date(current.expiresAt).getTime() > Date.now()) {
        return { request: current, user };
      }
      if (!current || current.status !== 'PENDING') throw gone('Yêu cầu kết nối đã được xử lý.', 'OAUTH_REQUEST_USED');
      throw gone('Yêu cầu kết nối đã hết hạn. Hãy bấm Connect lại trong Claude.', 'OAUTH_REQUEST_EXPIRED');
    }
    return { request: locked, user };
  }
  return { request, user };
};

/** PENDING → DENIED once; returns the `access_denied` redirect (with state and iss). */
const denyRequest = async (request: any, user: AuthUser) => {
  const updated = await McpAuthRequestModel.findOneAndUpdate(
    { _id: request._id, status: 'PENDING', user: user.id, expiresAt: { $gt: new Date() } },
    { $set: { status: 'DENIED', decidedAt: new Date() } },
    { returnDocument: 'after', lean: true },
  );
  if (!updated) throw gone('Yêu cầu kết nối đã được xử lý.', 'OAUTH_REQUEST_USED');
  return buildClientRedirect(request.redirectUri, {
    error: 'access_denied',
    errorDescription: 'Người dùng không cấp quyền.',
    state: request.state,
  });
};

/** `GET /api/oauth/consent/:requestId` — details for the consent page. */
export const getConsent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { request, user } = await loadAndLock(req);
    const reason = await consentDenyReason(user);
    if (reason) {
      const redirectTo = await denyRequest(request, user);
      res.json({ data: { allowed: false, reason, message: DENY_MESSAGES[reason], redirectTo } });
      return;
    }
    const client: any = await McpOAuthClientModel.findById(request.client).select('clientName').lean();
    const existing: any = await mcpGrantService.findActiveForUser(user.id);
    const organization: any = user.organization
      ? await organizationRepository.findRawById(user.organization).select('name').lean()
      : null;
    res.json({
      data: {
        allowed: true,
        client: {
          name: clientDisplayName(client?.clientName),
          redirectHost: redirectHostOf(request.redirectUri),
        },
        user: { fullName: user.fullName, position: user.position ?? null, organizationName: organization?.name ?? null },
        scopes: request.scopes,
        durations: [...MCP_GRANT_DURATIONS_DAYS],
        existingConnection: existing
          ? { clientName: clientDisplayName(existing.clientName), createdAt: existing.createdAt, expiresAt: existing.expiresAt }
          : null,
        expiresAt: request.expiresAt,
      },
    });
  } catch (error) {
    next(error);
  }
};

/** Mutations need JSON plus `X-Requested-With: ework` (CSRF, AD-58). */
export const requireConsentCsrf = (req: Request, res: Response, next: NextFunction) => {
  if (req.get('x-requested-with') !== 'ework') {
    next(httpError(403, 'Thiếu header bảo vệ X-Requested-With.', 'CSRF_REJECTED'));
    return;
  }
  if (!req.is('application/json')) {
    next(httpError(415, 'Yêu cầu phải là application/json.', 'UNSUPPORTED_MEDIA_TYPE'));
    return;
  }
  next();
};

const notifyLocked = async (user: AuthUser, request: any) => {
  try {
    await createNotification({
      recipient: user.id,
      type: 'MCP_CONSENT_LOCKED',
      title: 'Yêu cầu kết nối Claude bị hủy',
      message: 'Mật khẩu xác nhận kết nối Claude bị nhập sai nhiều lần. Nếu không phải bạn, hãy đổi mật khẩu ngay.',
      relatedModel: 'McpAuthRequest',
      relatedId: String(request._id),
    });
  } catch (error) {
    console.error('MCP consent lock notification failed:', { message: (error as Error).message });
  }
};

const notifyGranted = async (user: AuthUser, grant: any) => {
  try {
    await createNotification({
      recipient: user.id,
      type: 'MCP_GRANT_CREATED',
      title: 'Đã kết nối Claude với tài khoản eWork',
      message: `Kết nối mới${grant.clientName ? ` (${grant.clientName})` : ''} có hiệu lực tới ${new Date(grant.expiresAt).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}. Nếu không phải bạn, hãy thu hồi trong Cài đặt > MCP.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
    });
  } catch (error) {
    console.error('MCP grant notification failed:', { message: (error as Error).message });
  }
};

/**
 * Invalidates the request when a wrong password fills `consent-fail` (5 per
 * user + IP, AD-44) or `consent-fail-user` (20 per user per hour, review M1).
 */
const lockRequest = async (req: Request, request: any, user: AuthUser, scopes: readonly string[]) => {
  const locked = await runMutation(async (session) => {
    const updated = await McpAuthRequestModel.findOneAndUpdate(
      { _id: request._id, status: 'PENDING' },
      { $set: { status: 'INVALIDATED', decidedAt: new Date() } },
      { session: session ?? undefined, returnDocument: 'after' },
    );
    if (!updated) return false;
    await AuditLogModel.create([{
      actor: user.id,
      action: 'MCP_CONSENT_PASSWORD_LOCKED',
      entityModel: 'McpAuthRequest',
      entityId: request._id,
      organization: user.organization,
      department: user.department,
      metadata: { clientId: request.clientId, limits: [...scopes] },
      ipAddress: clientIp(req),
      userAgent: req.get('user-agent') ?? undefined,
    }], { session: session ?? undefined });
    return true;
  });
  // One notice per invalidated request, even when several failures race.
  if (locked) await notifyLocked(user, request);
};

/**
 * `POST /api/oauth/consent/:requestId` — the decision (AD-38, AD-58).
 * Body `{decision: 'approve'|'deny', password?, durationDays?}`. Approve checks
 * the session user's password (async pbkdf2, `consent-fail` limit), then in
 * one `runMutation` claims the request (PENDING → APPROVED once), replaces the
 * grant and creates the hashed code. Response `{redirectTo}`.
 */
export const postConsent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Dữ liệu không hợp lệ.');
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'deny') throw badRequest('decision phải là approve hoặc deny.');

    const { request, user } = await loadAndLock(req);

    if (decision === 'deny' || (await consentDenyReason(user))) {
      res.json({ redirectTo: await denyRequest(request, user) });
      return;
    }

    const durationDays = body.durationDays;
    if (!isGrantDuration(durationDays)) throw badRequest('Thời hạn kết nối phải là 30, 60 hoặc 90 ngày.');
    if (typeof body.password !== 'string' || !body.password) throw badRequest('Vui lòng nhập mật khẩu để xác nhận.');

    const check = await checkPasswordWithConsentLimits(req, user, body.password);
    if (check.status === 'blocked') throw await consentLockedError(req, user);
    if (check.status === 'wrong') {
      if (check.exhausted.length) {
        await lockRequest(req, request, user, check.exhausted);
        throw await consentLockedError(req, user);
      }
      throw invalidPasswordError(check.remainingAttempts);
    }

    const client: any = await McpOAuthClientModel.findById(request.client).select('clientId clientName').lean();
    if (!client) throw gone('Ứng dụng yêu cầu kết nối không còn tồn tại.', 'OAUTH_CLIENT_GONE');

    const code = randomBytes(32).toString('base64url');
    const codeHash = hashToken(code);
    const result = await runMutation(async (session) => {
      const now = new Date();
      const claimed = await McpAuthRequestModel.findOneAndUpdate(
        { _id: request._id, status: 'PENDING', user: user.id, expiresAt: { $gt: now } },
        { $set: { status: 'APPROVED', decidedAt: now } },
        { session: session ?? undefined, returnDocument: 'after' },
      );
      if (!claimed) {
        const current: any = await McpAuthRequestModel.findById(request._id).select('status').session(session ?? null).lean();
        // Locked by a concurrent wrong attempt: same answer as a wrong password (review H1).
        if (current?.status === 'INVALIDATED') throw await consentLockedError(req, user);
        throw gone('Yêu cầu kết nối đã được xử lý.', 'OAUTH_REQUEST_USED');
      }

      const consented = await mcpGrantService.consent({
        actor: user,
        clientId: client.clientId,
        clientName: clientDisplayName(client.clientName),
        redirectHost: redirectHostOf(request.redirectUri),
        scopes: request.scopes?.length ? request.scopes : ['mcp'],
        durationDays,
        ipAddress: clientIp(req),
        userAgent: req.get('user-agent') ?? null,
        now,
      }, session);

      await McpAuthCodeModel.create([{
        codeHash: codeHash.hash,
        pepperVersion: codeHash.pepperVersion,
        clientId: client.clientId,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
        codeChallengeMethod: 'S256',
        resource: request.resource,
        scopes: request.scopes?.length ? request.scopes : ['mcp'],
        grant: consented.grant._id,
        user: user.id,
        organization: user.organization,
        expiresAt: new Date(now.getTime() + MCP_AUTH_CODE_TTL_MS),
      }], { session: session ?? undefined });
      return consented;
    });

    await notifyGranted(user, result.grant);
    res.json({ redirectTo: buildClientRedirect(request.redirectUri, { code, state: request.state }) });
  } catch (error) {
    next(error);
  }
};
