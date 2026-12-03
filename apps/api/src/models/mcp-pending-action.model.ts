import { Schema, model, models } from 'mongoose';

/** A preview can be confirmed for 5 minutes (AD-42). */
export const MCP_PENDING_ACTION_TTL_MS = 5 * 60 * 1000;
/** A settled action is kept this long so the same user repeating the token gets the stored result. */
export const MCP_PENDING_ACTION_RETENTION_MS = 24 * 60 * 60 * 1000;

export const MCP_PENDING_ACTION_STATUSES = ['PENDING', 'EXECUTING', 'USED', 'FAILED', 'UNKNOWN_OUTCOME'] as const;
export type McpPendingActionStatus = (typeof MCP_PENDING_ACTION_STATUSES)[number];

/**
 * Preview → confirm binding (AD-42). Written by a `confirm`-mode tool and only
 * executed by `confirm_action`, which moves it atomically PENDING → EXECUTING
 * (lease) → USED | FAILED; an EXECUTING action past its lease becomes
 * UNKNOWN_OUTCOME. `expiresAt` is the confirm deadline (checked in queries);
 * `purgeAt` drives the TTL index and is extended when the action settles.
 */
const mcpPendingActionSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    grant: {
      type: Schema.Types.ObjectId,
      ref: 'McpGrant',
      // Epic 10: an assistant action has no grant; it is bound to `channel` instead.
      required(this: { channel?: string | null }) { return !this.channel; },
      default: null,
    },
    /** Epic 10: `ai:<userId>` for actions previewed in the eWork assistant; null for MCP grants. */
    channel: { type: String, default: null },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    tool: { type: String, required: true },
    entityId: { type: String, default: null },
    canonicalArgs: { type: Schema.Types.Mixed, required: true },
    fingerprint: { type: String, required: true },
    roleCode: { type: String, required: true },
    status: { type: String, enum: MCP_PENDING_ACTION_STATUSES, required: true, default: 'PENDING' },
    leaseUntil: { type: Date, default: null },
    /** JSON of the executor's projected result (`USED`). */
    resultJson: { type: String, default: null },
    /** `{statusCode, code, message, details?}` (`FAILED`). */
    error: { type: Schema.Types.Mixed, default: null },
    executedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

mcpPendingActionSchema.index({ user: 1, createdAt: -1 });
mcpPendingActionSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const McpPendingActionModel = models.McpPendingAction || model('McpPendingAction', mcpPendingActionSchema);
export default McpPendingActionModel;
