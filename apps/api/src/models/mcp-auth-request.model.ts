import { Schema, model, models } from 'mongoose';

export const MCP_AUTH_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'DENIED', 'INVALIDATED'] as const;
export type McpAuthRequestStatus = (typeof MCP_AUTH_REQUEST_STATUSES)[number];
export const MCP_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;

/**
 * Pending authorization request between `/api/oauth/authorize` and the consent
 * decision (AD-54, AD-58). `requestId` (32 random bytes) and the browser
 * binding nonce are stored only as HMAC (`utils/token-hash`). The first
 * authenticated consent read locks `user`; the decision moves PENDING to
 * APPROVED / DENIED exactly once. INVALIDATED = locked after too many wrong
 * passwords (AD-44 `consent-fail`).
 */
const mcpAuthRequestSchema = new Schema(
  {
    requestIdHash: { type: String, required: true, unique: true },
    requestIdPepperVersion: { type: Number, required: true, min: 1 },
    bindingHash: { type: String, required: true },
    bindingPepperVersion: { type: Number, required: true, min: 1 },
    client: { type: Schema.Types.ObjectId, ref: 'McpOAuthClient', required: true },
    clientId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    state: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: { type: String, enum: ['S256'], required: true },
    resource: { type: String, required: true },
    scopes: { type: [String], default: ['mcp'] },
    status: { type: String, enum: [...MCP_AUTH_REQUEST_STATUSES], default: 'PENDING', index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    lockedAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// TTL cleanup; queries still check `expiresAt` because the TTL monitor lags.
mcpAuthRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpAuthRequestModel = models.McpAuthRequest || model('McpAuthRequest', mcpAuthRequestSchema);
export default McpAuthRequestModel;
