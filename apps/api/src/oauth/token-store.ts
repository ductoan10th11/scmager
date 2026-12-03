import type { Types } from 'mongoose';
import { getOAuthUrls } from '../configs/mcp';
import { McpGrantModel, type McpGrantRevokeReason } from '../models/mcp-grant.model';
import { MCP_ACCESS_TOKEN_TTL_MS, McpTokenModel } from '../models/mcp-token.model';
import { isGrantValid, mcpGrantService, setGrantTokenInvalidator } from '../services/mcp-grant.service';
import type { MutationSession } from '../utils/run-mutation';
import { candidateTokenHashes, hashToken } from '../utils/token-hash';
import { oauthNow } from './clock';
import type { IssuedPair } from './replay';
import { generateOAuthToken, parseOAuthToken } from './token-format';

/**
 * `McpToken` writes and lookups (AD-38: `oauth/` is the only writer of
 * `McpToken`; grant state changes go through `mcp-grant.service`).
 */

type GrantLike = {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  organization: Types.ObjectId;
  expiresAt: Date;
};

export type NewPair = IssuedPair & { accessId: Types.ObjectId; refreshId: Types.ObjectId };

/**
 * Inserts a new access + refresh token for `grant` in the caller's session.
 * Access: 1 h, never past the grant. Refresh: until the grant expires (refresh
 * never extends the grant, AD-38).
 */
export const issueTokenPair = async (
  input: { grant: GrantLike; clientId: string; resource: string; scopes: string[]; now: Date },
  session: MutationSession,
): Promise<NewPair> => {
  const { grant, now } = input;
  const grantExpiry = new Date(grant.expiresAt).getTime();
  const accessExpiresAt = Math.min(now.getTime() + MCP_ACCESS_TOKEN_TTL_MS, grantExpiry);
  const accessToken = generateOAuthToken('access');
  const refreshToken = generateOAuthToken('refresh');
  const accessHash = hashToken(accessToken);
  const refreshHash = hashToken(refreshToken);
  const common = {
    grant: grant._id,
    clientId: input.clientId,
    user: grant.user,
    organization: grant.organization,
    resource: input.resource,
    scopes: input.scopes,
    status: 'ACTIVE',
  };
  const [access, refresh] = await McpTokenModel.create([
    { ...common, kind: 'access', tokenHash: accessHash.hash, pepperVersion: accessHash.pepperVersion, expiresAt: new Date(accessExpiresAt) },
    { ...common, kind: 'refresh', tokenHash: refreshHash.hash, pepperVersion: refreshHash.pepperVersion, expiresAt: new Date(grantExpiry) },
  ], { session: session ?? undefined, ordered: true });
  return {
    accessToken,
    refreshToken,
    accessExpiresAt,
    scope: input.scopes.join(' '),
    accessId: access._id,
    refreshId: refresh._id,
  };
};

/**
 * Personal MCP key (Story 8.17): ONE access token of the usual format and
 * storage that lives as long as its grant (at most 90 days) instead of 1 h,
 * with no refresh token. The verifier needs no change: it already caps the
 * expiry at the grant's and checks the grant, user, organization and
 * audience on every call. Returns the plaintext once; only its HMAC is stored.
 */
export const issuePersonalKeyToken = async (
  input: { grant: GrantLike; clientId: string; resource: string; scopes: string[] },
  session: MutationSession,
): Promise<{ key: string; expiresAt: Date }> => {
  const { grant } = input;
  const key = generateOAuthToken('access');
  const hashed = hashToken(key);
  const expiresAt = new Date(grant.expiresAt);
  await McpTokenModel.create([{
    grant: grant._id,
    clientId: input.clientId,
    user: grant.user,
    organization: grant.organization,
    resource: input.resource,
    scopes: input.scopes,
    status: 'ACTIVE',
    kind: 'access',
    tokenHash: hashed.hash,
    pepperVersion: hashed.pepperVersion,
    expiresAt,
  }], { session: session ?? undefined });
  return { key, expiresAt };
};

/**
 * Invalidates every token of the given grants in the caller's session: ACTIVE
 * tokens become REVOKED and sealed replay copies are erased. USED refresh
 * tokens stay USED so later reuse is still recognised.
 */
export const invalidateGrantTokens = async (
  grantIds: Array<Types.ObjectId | string>,
  options: { session: MutationSession; now: Date },
) => {
  if (!grantIds.length) return;
  const session = options.session ?? undefined;
  const grant = { $in: grantIds };
  await McpTokenModel.updateMany(
    { grant, status: 'ACTIVE' },
    { $set: { status: 'REVOKED', revokedAt: options.now, replay: null, replayUntil: null } },
    { session },
  );
  await McpTokenModel.updateMany(
    { grant, replay: { $ne: null } },
    { $set: { replay: null, replayUntil: null } },
    { session },
  );
};

// Lifecycle revocations (`mcpGrantService.revokeAllForUser`, AD-39) reach the
// tokens through this hook, keeping `oauth/` the only writer of `McpToken`.
setGrantTokenInvalidator(invalidateGrantTokens);

/**
 * Revokes the grant (through `mcp-grant.service`) and invalidates every token
 * of it in the same transaction. Call inside `runMutation`.
 */
export const revokeGrantWithTokens = async (
  grantId: Types.ObjectId | string,
  reason: McpGrantRevokeReason,
  options: { session: MutationSession; now: Date; ipAddress?: string | null; userAgent?: string | null },
) => {
  const revoked = await mcpGrantService.revokeGrant(grantId, reason, {
    session: options.session,
    now: options.now,
    ipAddress: options.ipAddress,
    userAgent: options.userAgent,
  });
  await invalidateGrantTokens([grantId], { session: options.session, now: options.now });
  return revoked;
};

/** Finds a token row by its presented value under every configured pepper. */
export const findTokenByValue = async (value: string, session: MutationSession = null, withReplay = false) => {
  const hashes = candidateTokenHashes(value).map((item) => item.hash);
  const query = McpTokenModel.findOne({ tokenHash: { $in: hashes } }).session(session ?? null);
  if (withReplay) query.select('+replay');
  return query.lean() as Promise<any>;
};

export type ValidAccessToken = {
  token: {
    _id: Types.ObjectId;
    grant: Types.ObjectId;
    clientId: string;
    user: Types.ObjectId;
    organization: Types.ObjectId;
    resource: string;
    scopes: string[];
    expiresAt: Date;
  };
  grant: any;
};

/**
 * For the MCP verifier (Story 8.8, AD-59): resolves a presented bearer value
 * to an ACTIVE, unexpired access token whose audience is the canonical MCP URL
 * and whose grant is valid; null otherwise. A value with a bad prefix, length
 * or checksum is refused without any database read. Callers still check the
 * user (role, organization) and map null to `InvalidToken`.
 */
export const findValidAccessToken = async (presented: unknown, now: Date = oauthNow()): Promise<ValidAccessToken | null> => {
  const parsed = parseOAuthToken(presented);
  if (!parsed || parsed.kind !== 'access') return null;
  const token: any = await findTokenByValue(presented as string);
  if (!token || token.kind !== 'access' || token.status !== 'ACTIVE') return null;
  if (new Date(token.expiresAt).getTime() <= now.getTime()) return null;
  if (token.resource !== getOAuthUrls().mcpUrl) return null;
  const grant: any = await McpGrantModel.findById(token.grant).lean();
  if (!isGrantValid(grant, now)) return null;
  return { token, grant };
};
