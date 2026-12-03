import { Schema, model, models } from 'mongoose';

export const MCP_CALL_OUTCOMES = ['ok', 'denied', 'error'] as const;
export type McpCallOutcome = (typeof MCP_CALL_OUTCOMES)[number];

/**
 * One row per authenticated `/api/mcp` request (AD-46). Permanent and
 * append-only: written once by `mcp/call-log.ts` after the response ends,
 * never updated or deleted (no TTL).
 */
const mcpCallLogSchema = new Schema(
  {
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    clientId: { type: String, default: null },
    /** JSON-RPC method (`initialize`, `tools/list`, `tools/call`, …); null when the body had none. */
    method: { type: String, default: null },
    /** Tool name for `tools/call`, otherwise null. */
    tool: { type: String, default: null },
    /** Tool arguments with the tool's declared keys redacted (AD-46). */
    args: { type: Schema.Types.Mixed, default: null },
    outcome: { type: String, enum: [...MCP_CALL_OUTCOMES], required: true },
    /** `UPPER_SNAKE` error code when the outcome is not `ok`. */
    code: { type: String, default: null },
    httpStatus: { type: Number, default: null },
    durationMs: { type: Number, required: true, min: 0 },
    ipAddress: { type: String, default: null },
    traceId: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, minimize: false },
);

mcpCallLogSchema.index({ user: 1, createdAt: -1 });
mcpCallLogSchema.index({ organization: 1, createdAt: -1 });
mcpCallLogSchema.index({ grant: 1, createdAt: -1 });

export const McpCallLogModel = models.McpCallLog || model('McpCallLog', mcpCallLogSchema);
export default McpCallLogModel;
