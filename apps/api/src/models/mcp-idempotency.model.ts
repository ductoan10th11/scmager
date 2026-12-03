import { Schema, model, models } from 'mongoose';

export const MCP_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export const MCP_IDEMPOTENCY_STATUSES = ['IN_PROGRESS', 'DONE', 'UNKNOWN_OUTCOME'] as const;
export type McpIdempotencyStatus = (typeof MCP_IDEMPOTENCY_STATUSES)[number];

/**
 * Idempotency claim of one MCP write (AD-43): unique per `{user, tool,
 * idempotencyKey}`, kept 24 h, bound to the canonical hash of the arguments.
 * Inserted `IN_PROGRESS` with a lease equal to the tool timeout before the
 * executor runs; ends `DONE` (stored result or 4xx error) or
 * `UNKNOWN_OUTCOME`, or is deleted when the transaction is known to have
 * aborted. Queries always check `expiresAt` themselves (TTL lag).
 */
const mcpIdempotencySchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tool: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    argsHash: { type: String, required: true },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', default: null },
    /** Epic 10: `ai:<userId>` for claims of the eWork assistant (no grant). */
    channel: { type: String, default: null },
    status: { type: String, enum: MCP_IDEMPOTENCY_STATUSES, required: true },
    leaseUntil: { type: Date, default: null },
    /** JSON of the projected success payload (`DONE`). */
    resultJson: { type: String, default: null },
    /** `{statusCode, code, message, details?}` of a stored 4xx (`DONE`). */
    error: { type: Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

mcpIdempotencySchema.index({ user: 1, tool: 1, idempotencyKey: 1 }, { unique: true });
mcpIdempotencySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpIdempotencyModel = models.McpIdempotency || model('McpIdempotency', mcpIdempotencySchema);
export default McpIdempotencyModel;
