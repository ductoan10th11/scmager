import { Schema, model, models } from 'mongoose';

export const MCP_TOKEN_KINDS = ['access', 'refresh'] as const;
export type McpTokenKind = (typeof MCP_TOKEN_KINDS)[number];

export const MCP_TOKEN_STATUSES = ['ACTIVE', 'USED', 'REVOKED'] as const;
export type McpTokenStatus = (typeof MCP_TOKEN_STATUSES)[number];

/** Access tokens live 1 h (AD-54), never past the grant. */
export const MCP_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
/** A USED refresh token re-presented by the same client within this window returns the pair already issued. */
export const MCP_REFRESH_GRACE_MS = 30 * 1000;

/**
 * OAuth access/refresh token (AD-38, AD-54). Written only by `oauth/`.
 * Stored as `HMAC(pepper[pepperVersion], token)`; the plaintext is never
 * stored. Valid only while its grant is valid.
 *
 * Refresh tokens expire with the grant and are kept (USED) until then, so a
 * reuse is always detected. `replay` holds the pair issued by the rotation,
 * AES-256-GCM encrypted under a key derived from the presented (rotated)
 * refresh token itself; it is only usable until `replayUntil`.
 */
const mcpTokenSchema = new Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    pepperVersion: { type: Number, required: true, min: 1 },
    kind: { type: String, enum: [...MCP_TOKEN_KINDS], required: true },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true },
    clientId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    /** Audience: canonical MCP URL at issuance. */
    resource: { type: String, required: true },
    scopes: { type: [String], default: ['mcp'] },
    status: { type: String, enum: [...MCP_TOKEN_STATUSES], default: 'ACTIVE' },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    /** Refresh token issued when this one was rotated (refresh only). */
    successor: { type: Schema.Types.ObjectId, ref: 'McpToken', default: null },
    /** Access token issued together with `successor`. */
    successorAccess: { type: Schema.Types.ObjectId, ref: 'McpToken', default: null },
    replay: {
      type: new Schema({ iv: String, tag: String, data: String }, { _id: false }),
      default: null,
      select: false,
    },
    replayUntil: { type: Date, default: null },
  },
  { timestamps: true },
);

mcpTokenSchema.index({ grant: 1, status: 1 });
mcpTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpTokenModel = models.McpToken || model('McpToken', mcpTokenSchema);
export default McpTokenModel;
