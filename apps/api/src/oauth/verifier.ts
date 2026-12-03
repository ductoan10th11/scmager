import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { getOAuthUrls } from '../configs/mcp';
import { userRepository } from '../repositories/user.repository';
import { mcpGrantNoticeService } from '../services/mcp-grant-notice.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { hitRateLimit } from '../utils/rate-limit';
import { runMutation } from '../utils/run-mutation';
import { oauthNow } from './clock';
import { parseOAuthToken } from './token-format';
import { findValidAccessToken, revokeGrantWithTokens } from './token-store';

/** What the MCP layer reads from `AuthInfo.extra` (AD-37). */
export type McpAuthExtra = {
  authUser: AuthUser;
  grantId: string;
  clientId: string;
  clientName: string | null;
  /** ISO 8601 expiry of the grant (the connection), not of the access token. */
  grantExpiresAt: string;
};

export type VerifyMeta = {
  /** Client IP, used only for the `auth-fail` observation bucket. */
  ip?: string;
};

const INVALID_TOKEN_MESSAGE = 'Token không hợp lệ hoặc đã hết hiệu lực.';

const invalidToken = () => new OAuthError(OAuthErrorCode.InvalidToken, INVALID_TOKEN_MESSAGE);

/** Counts one authentication failure for `ip`; observation only, never blocks or throws (AD-44). */
export const recordAuthFailure = async (ip: string | undefined) => {
  try {
    await hitRateLimit('auth-fail', ip || 'unknown');
  } catch {
    // observation only
  }
};

const revokeForOrgChange = async (grant: { _id: unknown; user: unknown; clientName?: string | null }) => {
  const grantId = String(grant._id);
  let revoked = false;
  try {
    const now = oauthNow();
    revoked = await runMutation((session) => revokeGrantWithTokens(grantId, 'ORG_CHANGED', { session, now }));
  } catch (error) {
    console.error('MCP verifier could not revoke a grant after an organization change:', {
      grantId,
      message: (error as Error)?.message,
    });
  }
  if (!revoked) return;
  // Review I2: tell the owner like every other lifecycle revocation; after commit, best effort.
  try {
    await mcpGrantNoticeService.notifyRevoked(String(grant.user), grant, 'ORG_CHANGED');
  } catch (error) {
    console.error('MCP grant revoke notification failed:', { grantId, message: (error as Error)?.message });
  }
};

/**
 * The only MCP access-token verifier (AD-59). Every call rebuilds the
 * `AuthUser` from the database through `utils/auth-user.ts` (AD-37), so a role
 * or department change applies on the next request.
 *
 * Throws only `OAuthError`: `InvalidToken` (→ 401 with challenge) for a
 * malformed (no DB read), unknown, expired or revoked token, an expired or
 * revoked grant, a wrong audience, an inactive or deleted user, an ADMIN, a
 * user without organization, or an organization different from the grant's
 * (which also revokes the grant, `ORG_CHANGED`). A store failure becomes
 * `ServerError` (fail closed). Each `InvalidToken` counts once in the
 * `auth-fail` bucket of the caller's IP.
 */
export const verifyMcpAccessToken = async (token: string, meta: VerifyMeta = {}): Promise<AuthInfo> => {
  const reject = async (): Promise<never> => {
    await recordAuthFailure(meta.ip);
    throw invalidToken();
  };

  if (!parseOAuthToken(token)) return reject();

  let authInfo: AuthInfo;
  let orgChangedGrant: { _id: unknown; user: unknown; clientName?: string | null } | null = null;
  try {
    const now = oauthNow();
    const found = await findValidAccessToken(token, now);
    if (!found) return await reject();
    const { token: row, grant } = found;

    const user = await userRepository.findAuthById(String(grant.user));
    if (!user || (user as any).status !== 'ACTIVE') return await reject();
    const authUser = toAuthUser(user);
    if (!authUser || authUser.role.code === 'ADMIN' || !authUser.organization) return await reject();
    if (authUser.organization !== String(grant.organization)) {
      orgChangedGrant = grant;
    } else {
      const expiresMs = Math.min(new Date(row.expiresAt).getTime(), new Date(grant.expiresAt).getTime());
      const extra: McpAuthExtra = {
        authUser,
        grantId: String(grant._id),
        clientId: row.clientId,
        clientName: grant.clientName ?? null,
        grantExpiresAt: new Date(grant.expiresAt).toISOString(),
      };
      authInfo = {
        token,
        clientId: row.clientId,
        scopes: (row.scopes ?? []).includes('mcp') ? ['mcp'] : [],
        expiresAt: Math.floor(expiresMs / 1000),
        resource: new URL(getOAuthUrls().mcpUrl),
        extra,
      };
    }
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    console.error('MCP verifier store error:', { message: (error as Error)?.message });
    throw new OAuthError(OAuthErrorCode.ServerError, 'Máy chủ tạm thời không xác thực được token.');
  }

  if (orgChangedGrant) {
    await revokeForOrgChange(orgChangedGrant);
    return reject();
  }
  return authInfo!;
};

/** `OAuthTokenVerifier` for `requireBearerAuth`, bound to the request's IP. */
export const mcpTokenVerifier = (meta: VerifyMeta = {}): OAuthTokenVerifier => ({
  verifyAccessToken: (token: string) => verifyMcpAccessToken(token, meta),
});
