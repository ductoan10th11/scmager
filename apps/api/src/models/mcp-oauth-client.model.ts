import { Schema, model, models } from 'mongoose';

export const MCP_OAUTH_CLIENT_KINDS = ['DCR', 'PERSONAL_KEY'] as const;
export type McpOAuthClientKind = (typeof MCP_OAUTH_CLIENT_KINDS)[number];

/**
 * Built-in client of personal MCP keys (Story 8.17): one record, found or
 * created by `oauth/personal-key`. It has no redirect URI, is never purged and
 * is refused by `/api/oauth/authorize` and `/api/oauth/token`.
 */
export const MCP_PERSONAL_KEY_CLIENT_ID = 'ewk_builtin_personal_key';
export const MCP_PERSONAL_KEY_CLIENT_NAME = 'Khóa cá nhân (Claude Code / Claude Desktop)';

/**
 * Dynamically registered public OAuth client (RFC 7591, AD-54). Written only by
 * `oauth/`. URL fields other than `redirectUris` are never stored.
 * Clients that never received a grant are purged by the worker (AD-49).
 */
const mcpOAuthClientSchema = new Schema(
  {
    clientId: { type: String, required: true, unique: true, trim: true },
    clientName: { type: String, trim: true, maxlength: 64, default: null },
    /** `DCR`: registered through `/api/oauth/register`. `PERSONAL_KEY`: the built-in client (Story 8.17). */
    kind: { type: String, enum: [...MCP_OAUTH_CLIENT_KINDS], default: 'DCR' },
    redirectUris: {
      type: [String],
      validate: {
        validator(this: { kind?: string }, value: string[]) {
          if (this?.kind === 'PERSONAL_KEY') return Array.isArray(value) && value.length === 0;
          return Array.isArray(value) && value.length >= 1 && value.length <= 2;
        },
        message: 'redirectUris must contain 1 or 2 entries (none for the personal-key client).',
      },
    },
    tokenEndpointAuthMethod: { type: String, enum: ['none'], default: 'none' },
    grantTypes: { type: [String], default: ['authorization_code', 'refresh_token'] },
    responseTypes: { type: [String], default: ['code'] },
  },
  { timestamps: true },
);

export const McpOAuthClientModel = models.McpOAuthClient || model('McpOAuthClient', mcpOAuthClientSchema);
export default McpOAuthClientModel;
