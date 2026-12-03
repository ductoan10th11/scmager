import type { NextFunction, Request, Response } from 'express';
import { isMcpEnabled } from '../configs/mcp';
import {
  MCP_PERSONAL_KEY_CLIENT_ID,
  MCP_PERSONAL_KEY_CLIENT_NAME,
  McpOAuthClientModel,
} from '../models/mcp-oauth-client.model';
import {
  REASON_MESSAGES,
  ineligibleReason,
  publicMcpUrl,
  type McpUnavailableReason,
} from '../services/mcp-connection.service';
import { mcpGrantService } from '../services/mcp-grant.service';
import { isMcpEnabledForOrganization } from '../services/mcp-org-setting.service';
import { createNotification } from '../services/notification.service';
import type { AuthUser } from '../types/auth';
import { HttpError, badRequest } from '../utils/http-error';
import { hitRateLimit, rateLimitedError, refundRateLimit } from '../utils/rate-limit';
import { runMutation } from '../utils/run-mutation';
import { oauthNow } from './clock';
import { checkPasswordWithConsentLimits, consentLockedError, invalidPasswordError } from './consent';
import { clientIp } from './http';
import { invalidateGrantTokens, issuePersonalKeyToken } from './token-store';

/**
 * Personal MCP key (Story 8.17): `POST /api/mcp-connections/mine/key`.
 *
 * Lets a user connect Claude Code (CLI) or Claude Desktop (through
 * `mcp-remote`) with a bearer key pasted once, besides the OAuth connector
 * flow. Same eligibility and password re-entry as the consent page; the key
 * is an ordinary access token of a normal grant of kind `PERSONAL_KEY` (one
 * ACTIVE per user, next to at most one OAuth grant; 90 days), so the
 * verifier, rate scopes, call log, revocation and switches all apply.
 */

export const PERSONAL_KEY_DURATION_DAYS = 90;
export const PERSONAL_KEY_LOCKED_MESSAGE =
  'Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.';
export const PERSONAL_KEY_RATE_MESSAGE =
  'Bạn đã tạo quá nhiều key trong một giờ. Vui lòng thử lại sau.';

/** Same rules as the consent page plus the server switch (AD-37, AD-48). */
export const personalKeyDenyReason = async (user: AuthUser): Promise<McpUnavailableReason | null> => {
  const ineligible = ineligibleReason(user);
  if (ineligible) return ineligible;
  if (!isMcpEnabled()) return 'MCP_DISABLED';
  if (!(await isMcpEnabledForOrganization(user.organization!))) return 'ORG_MCP_DISABLED';
  return null;
};

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

/** Finds or creates the built-in client record (never purged, refused by authorize/token). */
export const ensurePersonalKeyClient = async () => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await McpOAuthClientModel.findOneAndUpdate(
        { clientId: MCP_PERSONAL_KEY_CLIENT_ID },
        {
          $setOnInsert: {
            clientId: MCP_PERSONAL_KEY_CLIENT_ID,
            clientName: MCP_PERSONAL_KEY_CLIENT_NAME,
            kind: 'PERSONAL_KEY',
            redirectUris: [],
            tokenEndpointAuthMethod: 'none',
            grantTypes: [],
            responseTypes: [],
          },
        },
        { upsert: true, returnDocument: 'after', lean: true },
      );
    } catch (error) {
      // Two first-ever creations at once: the loser reads the winner's record.
      if (isDuplicateKey(error) && attempt === 0) continue;
      throw error;
    }
  }
};

const notifyKeyCreated = async (user: AuthUser, grant: any) => {
  try {
    await createNotification({
      recipient: user.id,
      type: 'MCP_GRANT_CREATED',
      title: 'Đã tạo key cá nhân kết nối Claude',
      message: `Key cá nhân cho Claude Code / Claude Desktop có hiệu lực tới ${new Date(grant.expiresAt).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}. Nếu không phải bạn, hãy thu hồi ngay trong Cài đặt > MCP và đổi mật khẩu.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
    });
  } catch (error) {
    console.error('MCP personal key notification failed:', { message: (error as Error).message });
  }
};

/**
 * Body `{password}`. Order: eligibility (403 with the tab's reason code),
 * `mcp-key-create` slot (5 per user per hour, given back unless a key is
 * created), password under the consent buckets, then one `runMutation`:
 * `mcpGrantService.consent` with `kind: PERSONAL_KEY` (replaces only the
 * previous personal-key grant: `REPLACED`; the OAuth grant is untouched;
 * audited `MCP_GRANT_CREATED` with `kind: PERSONAL_KEY`), the replaced grant's tokens
 * invalidated, one access token issued for the grant's lifetime. Response
 * `{data: {key, expiresAt, mcpUrl}}`; the key is never stored, logged or
 * returned again.
 */
export const createPersonalKey = async (req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  try {
    const user = (req as any).currentUser as AuthUser;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Dữ liệu không hợp lệ.');
    if (typeof body.password !== 'string' || !body.password) throw badRequest('Vui lòng nhập mật khẩu để xác nhận.');

    const reason = await personalKeyDenyReason(user);
    if (reason) throw new HttpError(403, REASON_MESSAGES[reason], undefined, reason);
    const mcpUrl = publicMcpUrl();
    if (!mcpUrl) throw new HttpError(503, 'Máy chủ chưa cấu hình địa chỉ công khai nên chưa tạo được key.', undefined, 'MCP_NOT_CONFIGURED');

    const slot = await hitRateLimit('mcp-key-create', user.id);
    if (!slot.allowed) throw rateLimitedError(slot, PERSONAL_KEY_RATE_MESSAGE);

    let created: { grant: any; key: string; expiresAt: Date } | null = null;
    try {
      const check = await checkPasswordWithConsentLimits(req, user, body.password);
      if (check.status === 'blocked' || (check.status === 'wrong' && check.exhausted.length)) {
        throw await consentLockedError(req, user, PERSONAL_KEY_LOCKED_MESSAGE);
      }
      if (check.status === 'wrong') throw invalidPasswordError(check.remainingAttempts);

      await ensurePersonalKeyClient();
      created = await runMutation(async (session) => {
        const now = oauthNow();
        const consented = await mcpGrantService.consent({
          actor: user,
          clientId: MCP_PERSONAL_KEY_CLIENT_ID,
          clientName: MCP_PERSONAL_KEY_CLIENT_NAME,
          redirectHost: null,
          scopes: ['mcp'],
          durationDays: PERSONAL_KEY_DURATION_DAYS,
          ipAddress: clientIp(req),
          userAgent: req.get('user-agent') ?? null,
          now,
          kind: 'PERSONAL_KEY',
        }, session);
        // The replaced key stops at once (its grant is no longer ACTIVE); its token too.
        if (consented.replaced.length) await invalidateGrantTokens(consented.replaced, { session, now });
        const issued = await issuePersonalKeyToken({
          grant: consented.grant,
          clientId: MCP_PERSONAL_KEY_CLIENT_ID,
          resource: mcpUrl,
          scopes: ['mcp'],
        }, session);
        return { grant: consented.grant, ...issued };
      });
    } finally {
      if (!created) await refundRateLimit('mcp-key-create', user.id, slot);
    }

    await notifyKeyCreated(user, created.grant);
    res.json({ data: { key: created.key, expiresAt: created.expiresAt.toISOString(), mcpUrl } });
  } catch (error) {
    const retryAfter = (error as HttpError | null)?.statusCode === 429
      ? Number(((error as HttpError).details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds)
      : 0;
    if (retryAfter > 0) res.set('Retry-After', String(retryAfter));
    next(error);
  }
};
