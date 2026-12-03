import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';

/** DCR clients that never received a grant are deleted after this age (AD-49). */
export const UNUSED_CLIENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Worker purge (AD-49): deletes dynamically registered clients older than
 * 7 days that never had a grant (any status) and have no pending, unexpired
 * authorization request; never the built-in personal-key client. A TTL index cannot express "never had a grant".
 * Returns the number of deleted clients.
 */
export const purgeUnusedOAuthClients = async (now: Date = new Date(), limit = 500): Promise<number> => {
  const cutoff = new Date(now.getTime() - UNUSED_CLIENT_MAX_AGE_MS);
  const candidates: Array<{ clientId: string }> = await McpOAuthClientModel.aggregate([
    // The built-in personal-key client (Story 8.17) is never purged.
    { $match: { createdAt: { $lte: cutoff }, kind: { $ne: 'PERSONAL_KEY' } } },
    {
      $lookup: {
        from: McpGrantModel.collection.name,
        localField: 'clientId',
        foreignField: 'clientId',
        as: 'grants',
        pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }],
      },
    },
    { $match: { grants: { $size: 0 } } },
    {
      $lookup: {
        from: McpAuthRequestModel.collection.name,
        localField: 'clientId',
        foreignField: 'clientId',
        as: 'pending',
        pipeline: [{ $match: { status: 'PENDING', expiresAt: { $gt: now } } }, { $limit: 1 }, { $project: { _id: 1 } }],
      },
    },
    { $match: { pending: { $size: 0 } } },
    { $limit: limit },
    { $project: { _id: 0, clientId: 1 } },
  ]);
  let deleted = 0;
  for (const { clientId } of candidates) {
    // Re-check right before deleting: a consent may have just created a grant,
    // or an authorize a pending request (review L8).
    if (await McpGrantModel.exists({ clientId })) continue;
    if (await McpAuthRequestModel.exists({ clientId, status: 'PENDING', expiresAt: { $gt: now } })) continue;
    const result = await McpOAuthClientModel.deleteOne({ clientId, createdAt: { $lte: cutoff }, kind: { $ne: 'PERSONAL_KEY' } });
    deleted += result.deletedCount ?? 0;
  }
  return deleted;
};
