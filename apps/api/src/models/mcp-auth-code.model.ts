import { Schema, model, models } from 'mongoose';

export const MCP_AUTH_CODE_TTL_MS = 60 * 1000;

/**
 * Authorization code (AD-54): stored only as HMAC, single use, 60 s, bound to
 * the client, redirect URI, PKCE challenge, resource and grant. Created in the
 * same transaction as the grant (AD-38); redeemed by `/api/oauth/token` (8.6).
 */
const mcpAuthCodeSchema = new Schema(
  {
    codeHash: { type: String, required: true, unique: true },
    pepperVersion: { type: Number, required: true, min: 1 },
    clientId: { type: String, required: true },
    redirectUri: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: { type: String, enum: ['S256'], required: true },
    resource: { type: String, required: true },
    scopes: { type: [String], default: ['mcp'] },
    grant: { type: Schema.Types.ObjectId, ref: 'McpGrant', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

mcpAuthCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpAuthCodeModel = models.McpAuthCode || model('McpAuthCode', mcpAuthCodeSchema);
export default McpAuthCodeModel;
