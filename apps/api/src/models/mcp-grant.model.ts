import { Schema, model, models } from 'mongoose';

export const MCP_GRANT_STATUSES = ['ACTIVE', 'REVOKED', 'EXPIRED'] as const;
export type McpGrantStatus = (typeof MCP_GRANT_STATUSES)[number];

/** Closed revoke-reason enum (AD-38). */
export const MCP_GRANT_REVOKE_REASONS = [
  'USER_REVOKED',
  'ADMIN_REVOKED',
  'REPLACED',
  'REFRESH_REUSE',
  'CODE_REUSE',
  'CLIENT_REVOKED',
  'USER_DEACTIVATED',
  'ORG_CHANGED',
  'USER_DELETED',
  'PASSWORD_CHANGED',
  'ROLE_NOT_ALLOWED',
] as const;
export type McpGrantRevokeReason = (typeof MCP_GRANT_REVOKE_REASONS)[number];

/**
 * Story 8.17 (owner decision 2026-12-03): a user holds at most one ACTIVE
 * grant PER KIND: one OAuth connector grant and one personal-key grant.
 * Documents written before the field existed are OAuth (backfilled by
 * `mcp/indexes.ts#syncMcpIndexes`; queries also treat a missing kind as OAuth).
 */
export const MCP_GRANT_KINDS = ['OAUTH', 'PERSONAL_KEY'] as const;
export type McpGrantKind = (typeof MCP_GRANT_KINDS)[number];

export const isGrantKind = (value: unknown): value is McpGrantKind =>
  typeof value === 'string' && (MCP_GRANT_KINDS as readonly string[]).includes(value);

/** Mongo filter selecting the grants of one kind (missing kind = OAUTH). */
export const grantKindFilter = (kind: McpGrantKind) =>
  (kind === 'PERSONAL_KEY' ? { kind: 'PERSONAL_KEY' } : { kind: { $ne: 'PERSONAL_KEY' } });

/** Kind of a stored grant (missing kind = OAUTH). */
export const grantKindOf = (grant: { kind?: unknown } | null | undefined): McpGrantKind =>
  (grant?.kind === 'PERSONAL_KEY' ? 'PERSONAL_KEY' : 'OAUTH');

export const MCP_GRANT_DURATIONS_DAYS = [30, 60, 90] as const;
export type McpGrantDurationDays = (typeof MCP_GRANT_DURATIONS_DAYS)[number];

/**
 * A user's connection to Claude (AD-38). Only `mcp-grant.service` writes it.
 * Valid when `status === 'ACTIVE' && now < expiresAt`; at most one ACTIVE
 * grant per user and kind (partial unique index).
 */
const mcpGrantSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: [...MCP_GRANT_KINDS], default: 'OAUTH' },
    clientId: { type: String, required: true },
    clientName: { type: String, trim: true, maxlength: 64, default: null },
    redirectHost: { type: String, trim: true, default: null },
    scopes: { type: [String], default: ['mcp'] },
    durationDays: { type: Number, enum: [...MCP_GRANT_DURATIONS_DAYS], required: true },
    status: { type: String, enum: [...MCP_GRANT_STATUSES], default: 'ACTIVE' },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, enum: [...MCP_GRANT_REVOKE_REASONS, null], default: null },
    revokedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    replacedBy: { type: Schema.Types.ObjectId, ref: 'McpGrant', default: null },
    lastUsedAt: { type: Date, default: null },
    expiryNoticeSentAt: { type: Date, default: null },
    expiredNoticeSentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Story 8.17: replaces `one_active_grant_per_user` ({user: 1}); `syncIndexes` drops the old one.
mcpGrantSchema.index(
  { user: 1, kind: 1 },
  { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'one_active_grant_per_user_kind' },
);
mcpGrantSchema.index({ user: 1, createdAt: -1 });
mcpGrantSchema.index({ organization: 1, status: 1 });
mcpGrantSchema.index({ status: 1, expiresAt: 1 });
// Worker purge of DCR clients that never had a grant (AD-49).
mcpGrantSchema.index({ clientId: 1 });

export const McpGrantModel = models.McpGrant || model('McpGrant', mcpGrantSchema);
export default McpGrantModel;
