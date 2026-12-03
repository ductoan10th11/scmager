import type { Model } from 'mongoose';
import { isMcpEnabled } from '../configs/mcp';
import { McpAuthCodeModel } from '../models/mcp-auth-code.model';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpPendingActionModel } from '../models/mcp-pending-action.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { mcpGrantService } from '../services/mcp-grant.service';

/** Every `Mcp*` model; later stories add theirs here (AD-49). */
export const MCP_MODELS: Array<Model<any>> = [
  McpOAuthClientModel,
  McpAuthRequestModel,
  McpAuthCodeModel,
  McpGrantModel,
  McpTokenModel,
  McpOrgSettingModel,
  McpRateBucketModel,
  // Story 8.8 (review L2)
  McpCallLogModel,
  // Story 8.13
  McpIdempotencyModel,
  McpPendingActionModel,
];

/**
 * Runs `syncIndexes()` for every `Mcp*` model so the invariants that live in
 * indexes (one ACTIVE grant per user and kind, unique hashes, rate buckets, TTL) exist
 * before the process serves requests or runs jobs (AD-49, R-024).
 */
export const syncMcpIndexes = async (): Promise<string[]> => {
  const synced: string[] = [];
  for (const model of MCP_MODELS) {
    // Story 8.17: grants written before `kind` existed are OAuth grants. Backfilled
    // before the `{user, kind}` index replaces `{user}` (idempotent; at most one
    // ACTIVE grant per user existed, so the new unique index always builds).
    if (model === McpGrantModel) await mcpGrantService.backfillKind();
    await model.syncIndexes();
    synced.push(model.modelName);
  }
  return synced;
};

/**
 * Startup step for the API and worker roles, after `connectDB()` and before
 * listening / the first tick. With `MCP_ENABLED=true` a failure stops startup;
 * with MCP off it is logged and startup continues (MCP is not served then).
 */
export const syncMcpIndexesAtStartup = async (role: 'api' | 'worker'): Promise<void> => {
  try {
    await syncMcpIndexes();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    if (isMcpEnabled()) throw new Error(`MCP index sync failed (${role}): ${message}`);
    console.warn(`MCP index sync failed (${role}, MCP disabled):`, message);
  }
};
