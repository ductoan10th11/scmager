import { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { UserModel } from '../models/user.model';
import {
  MCP_GRANT_DURATIONS_DAYS,
  McpGrantModel,
  grantKindFilter,
  type McpGrantKind,
  type McpGrantDurationDays,
  type McpGrantRevokeReason,
} from '../models/mcp-grant.model';
import type { AuthUser } from '../types/auth';
import { badRequest } from '../utils/http-error';
import type { MutationSession } from '../utils/run-mutation';

const DAY_MS = 24 * 60 * 60 * 1000;

/** T-7 expiry notice window (AD-49). */
export const MCP_GRANT_EXPIRY_NOTICE_MS = 7 * DAY_MS;

export type GrantNoticeKind = 'expiry' | 'expired';
const NOTICE_FIELD: Record<GrantNoticeKind, 'expiryNoticeSentAt' | 'expiredNoticeSentAt'> = {
  expiry: 'expiryNoticeSentAt',
  expired: 'expiredNoticeSentAt',
};

/**
 * Invalidates the tokens of revoked grants in the caller's session. Registered
 * by `oauth/token-store` (the only writer of `McpToken`, AD-38) so domain
 * services revoking through `revokeAllForUser` never import `oauth/`. Tokens are
 * already unusable once their grant is not ACTIVE; this is defence in depth.
 */
export type GrantTokenInvalidator = (
  grantIds: Array<string | Types.ObjectId>,
  options: { session: MutationSession; now: Date },
) => Promise<void>;

let grantTokenInvalidator: GrantTokenInvalidator | null = null;

export const setGrantTokenInvalidator = (invalidator: GrantTokenInvalidator | null) => {
  grantTokenInvalidator = invalidator;
};

/** A grant is usable only while ACTIVE and before `expiresAt` (AD-38). */
export const isGrantValid = (grant: { status?: string; expiresAt?: Date | string | null } | null | undefined, now = new Date()) =>
  Boolean(grant && grant.status === 'ACTIVE' && grant.expiresAt && new Date(grant.expiresAt).getTime() > now.getTime());

export const isGrantDuration = (value: unknown): value is McpGrantDurationDays =>
  typeof value === 'number' && (MCP_GRANT_DURATIONS_DAYS as readonly number[]).includes(value);

export type ConsentInput = {
  actor: AuthUser;
  clientId: string;
  clientName: string | null;
  redirectHost: string | null;
  scopes: string[];
  durationDays: number;
  ipAddress?: string | null;
  userAgent?: string | null;
  now?: Date;
  /** Story 8.17: `PERSONAL_KEY` for a personal MCP key; default `OAUTH` (connector consent). */
  kind?: McpGrantKind;
};

const auditEntry = (input: ConsentInput, action: string, grantId: Types.ObjectId, metadata: Record<string, unknown>) => ({
  actor: input.actor.id,
  action,
  entityModel: 'McpGrant',
  entityId: grantId,
  organization: input.actor.organization,
  department: input.actor.department,
  metadata,
  ipAddress: input.ipAddress ?? undefined,
  userAgent: input.userAgent ?? undefined,
});

/**
 * The only writer of `McpGrant` (AD-38). Must run inside the caller's
 * `runMutation`: revokes the user's ACTIVE grant OF THE SAME KIND
 * (`REPLACED`; Story 8.17: an OAuth consent never touches the personal-key
 * grant and vice versa), creates the new one (copying `clientName`) and
 * writes the audit entries in the same transaction. The partial unique index
 * rejects a second ACTIVE grant of one kind.
 */
export const mcpGrantService = {
  async consent(input: ConsentInput, session: MutationSession) {
    if (!isGrantDuration(input.durationDays)) throw badRequest('Thời hạn kết nối phải là 30, 60 hoặc 90 ngày.');
    if (!input.actor.organization) throw badRequest('Người dùng chưa thuộc tổ chức nào.');
    const now = input.now ?? new Date();
    const newId = new Types.ObjectId();
    const kind: McpGrantKind = input.kind ?? 'OAUTH';

    const previous: any[] = await McpGrantModel.find({ user: input.actor.id, status: 'ACTIVE', ...grantKindFilter(kind) })
      .select('_id clientId clientName expiresAt')
      .session(session ?? null)
      .lean();
    if (previous.length) {
      await McpGrantModel.updateMany(
        { _id: { $in: previous.map((grant) => grant._id) }, status: 'ACTIVE' },
        { $set: { status: 'REVOKED', revokedAt: now, revokeReason: 'REPLACED' satisfies McpGrantRevokeReason, revokedBy: input.actor.id, replacedBy: newId } },
        { session: session ?? undefined },
      );
    }

    const expiresAt = new Date(now.getTime() + input.durationDays * DAY_MS);
    const [grant] = await McpGrantModel.create([{
      _id: newId,
      user: input.actor.id,
      organization: input.actor.organization,
      kind,
      clientId: input.clientId,
      clientName: input.clientName,
      redirectHost: input.redirectHost,
      scopes: input.scopes,
      durationDays: input.durationDays,
      status: 'ACTIVE',
      expiresAt,
    }], { session: session ?? undefined });

    await AuditLogModel.create([
      ...previous.map((old) => auditEntry(input, 'MCP_GRANT_REPLACED', old._id, {
        reason: 'REPLACED', replacedBy: String(newId), clientName: old.clientName ?? null, kind,
      })),
      auditEntry(input, 'MCP_GRANT_CREATED', newId, {
        clientId: input.clientId,
        clientName: input.clientName,
        durationDays: input.durationDays,
        expiresAt: expiresAt.toISOString(),
        replaced: previous.map((old) => String(old._id)),
        kind,
      }),
    ], { session: session ?? undefined, ordered: true });

    return { grant: grant.toObject(), replaced: previous.map((old) => String(old._id)) };
  },

  /**
   * Revokes one grant if it is still ACTIVE and writes `MCP_GRANT_REVOKED`
   * in the caller's transaction. Returns false when it was not ACTIVE (already
   * revoked, replaced or expired), in which case nothing is written.
   */
  async revokeGrant(
    grantId: string | Types.ObjectId,
    reason: McpGrantRevokeReason,
    options: { session: MutationSession; actorId?: string | Types.ObjectId | null; now?: Date; ipAddress?: string | null; userAgent?: string | null },
  ): Promise<boolean> {
    const now = options.now ?? new Date();
    const session = options.session ?? undefined;
    const grant: any = await McpGrantModel.findOneAndUpdate(
      { _id: grantId, status: 'ACTIVE' },
      { $set: { status: 'REVOKED', revokedAt: now, revokeReason: reason, revokedBy: options.actorId ?? null } },
      { session, returnDocument: 'after' },
    ).lean();
    if (!grant) return false;
    await AuditLogModel.create([{
      actor: options.actorId ?? grant.user,
      action: 'MCP_GRANT_REVOKED',
      entityModel: 'McpGrant',
      entityId: grant._id,
      organization: grant.organization,
      metadata: { reason, clientId: grant.clientId, clientName: grant.clientName ?? null, kind: grant.kind === 'PERSONAL_KEY' ? 'PERSONAL_KEY' : 'OAUTH' },
      ipAddress: options.ipAddress ?? undefined,
      userAgent: options.userAgent ?? undefined,
    }], { session });
    return true;
  },

  /**
   * `revokeGrant` plus token invalidation through the registered hook, in the
   * caller's session. Used by the MCP connection endpoints (Stories 8.11–8.12:
   * `USER_REVOKED`, `ADMIN_REVOKED`). Returns the revoked grant, or null when
   * it was not ACTIVE.
   */
  async revokeWithTokens(
    grantId: string | Types.ObjectId,
    reason: McpGrantRevokeReason,
    options: { session: MutationSession; actorId?: string | Types.ObjectId | null; now?: Date; ipAddress?: string | null; userAgent?: string | null },
  ): Promise<any | null> {
    const now = options.now ?? new Date();
    const changed = await mcpGrantService.revokeGrant(grantId, reason, { ...options, now });
    if (!changed) return null;
    if (grantTokenInvalidator) await grantTokenInvalidator([grantId], { session: options.session, now });
    return McpGrantModel.findById(grantId).session(options.session ?? null).lean();
  },

  /**
   * Revokes every ACTIVE grant of a user with a lifecycle reason (AD-39) and
   * invalidates their tokens, all in the caller's `runMutation` session. Each
   * revoked grant gets its own `MCP_GRANT_REVOKED` audit. Returns the revoked
   * grants (id, organization, clientName) for post-commit notices.
   */
  async revokeAllForUser(
    userId: string | Types.ObjectId,
    reason: McpGrantRevokeReason,
    options: { session: MutationSession; actorId?: string | Types.ObjectId | null; now?: Date },
  ): Promise<Array<{ _id: Types.ObjectId; organization: Types.ObjectId; clientName: string | null }>> {
    const now = options.now ?? new Date();
    const active: any[] = await McpGrantModel.find({ user: userId, status: 'ACTIVE' })
      .select('_id organization clientName')
      .session(options.session ?? null)
      .lean();
    const revoked: Array<{ _id: Types.ObjectId; organization: Types.ObjectId; clientName: string | null }> = [];
    for (const grant of active) {
      const changed = await mcpGrantService.revokeGrant(grant._id, reason, {
        session: options.session,
        actorId: options.actorId ?? null,
        now,
      });
      if (changed) revoked.push({ _id: grant._id, organization: grant.organization, clientName: grant.clientName ?? null });
    }
    if (revoked.length && grantTokenInvalidator) {
      await grantTokenInvalidator(revoked.map((grant) => grant._id), { session: options.session, now });
    }
    return revoked;
  },

  /** Worker (AD-49): ACTIVE grants past `expiresAt` become EXPIRED. Idempotent. */
  async expireDueGrants(now = new Date()): Promise<number> {
    const result = await McpGrantModel.updateMany(
      { status: 'ACTIVE', expiresAt: { $lte: now } },
      { $set: { status: 'EXPIRED' } },
    );
    return result.modifiedCount ?? 0;
  },

  /**
   * Worker (AD-49): grants due a notice whose owner is ACTIVE.
   * - `expiry`: ACTIVE, expiring within 7 days, T-7 notice not sent.
   * - `expired`: EXPIRED, expired notice not sent.
   */
  async findNoticeCandidates(kind: GrantNoticeKind, now = new Date(), limit = 200): Promise<any[]> {
    const match: Record<string, unknown> = kind === 'expiry'
      ? { status: 'ACTIVE', expiresAt: { $gt: now, $lte: new Date(now.getTime() + MCP_GRANT_EXPIRY_NOTICE_MS) }, expiryNoticeSentAt: null }
      : { status: 'EXPIRED', expiredNoticeSentAt: null };
    return McpGrantModel.aggregate([
      { $match: match },
      { $sort: { expiresAt: 1 } },
      {
        $lookup: {
          from: UserModel.collection.name,
          localField: 'user',
          foreignField: '_id',
          as: 'owner',
          pipeline: [{ $project: { status: 1 } }],
        },
      },
      { $match: { 'owner.status': 'ACTIVE' } },
      { $limit: limit },
      { $project: { owner: 0 } },
    ]);
  },

  /**
   * Claims a notice exactly once across workers: `findOneAndUpdate` on a null
   * `expiryNoticeSentAt` / `expiredNoticeSentAt` (AD-49). Returns the grant when
   * this caller won the claim, null otherwise.
   */
  async claimNotice(grantId: string | Types.ObjectId, kind: GrantNoticeKind, now = new Date()): Promise<any | null> {
    const field = NOTICE_FIELD[kind];
    return McpGrantModel.findOneAndUpdate(
      { _id: grantId, status: kind === 'expiry' ? 'ACTIVE' : 'EXPIRED', [field]: null },
      { $set: { [field]: now } },
      { returnDocument: 'after' },
    ).lean();
  },

  /** Gives a claim back when the notice could not be written, so a later run retries. */
  async releaseNotice(grantId: string | Types.ObjectId, kind: GrantNoticeKind, claimedAt: Date): Promise<void> {
    const field = NOTICE_FIELD[kind];
    await McpGrantModel.updateOne({ _id: grantId, [field]: claimedAt }, { $set: { [field]: null } });
  },

  /**
   * MCP router (Story 8.8, AD-46): records that the grant was used. Throttled
   * in the filter, so at most one write per grant per `throttleMs` across all
   * instances. Returns true when `lastUsedAt` changed.
   */
  async touchLastUsed(grantId: string | Types.ObjectId, now = new Date(), throttleMs = 60_000): Promise<boolean> {
    const result = await McpGrantModel.updateOne(
      {
        _id: grantId,
        status: 'ACTIVE',
        $or: [{ lastUsedAt: null }, { lastUsedAt: { $lte: new Date(now.getTime() - throttleMs) } }],
      },
      { $set: { lastUsedAt: now } },
    );
    return (result.modifiedCount ?? 0) > 0;
  },

  /**
   * Story 8.17: grants written before `kind` existed are OAuth grants. Run by
   * `mcp/indexes.ts#syncMcpIndexes` before the `{user, kind}` index replaces
   * `{user}`. Idempotent; returns the number of grants updated.
   */
  async backfillKind(): Promise<number> {
    const result = await McpGrantModel.updateMany({ kind: { $exists: false } }, { $set: { kind: 'OAUTH' } });
    return result.modifiedCount ?? 0;
  },

  /** Current valid connection of a user of one kind (default OAuth), or null. */
  async findActiveForUser(userId: string, now = new Date(), kind: McpGrantKind = 'OAUTH') {
    const grant: any = await McpGrantModel.findOne({ user: userId, status: 'ACTIVE', ...grantKindFilter(kind) }).lean();
    return isGrantValid(grant, now) ? grant : null;
  },
};
