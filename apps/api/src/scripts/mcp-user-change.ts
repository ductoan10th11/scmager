import '../oauth/token-store';
import { mcpGrantNoticeService } from '../services/mcp-grant-notice.service';
import { mcpGrantService } from '../services/mcp-grant.service';
import { mcpRevokeReasonForUserChange } from '../services/user.service';
import { runMutation } from '../utils/run-mutation';

/**
 * For scripts that change users outside `user.service` (review L7, AD-39):
 * applies `changes` to a loaded user document and saves it in one
 * `runMutation` with the same MCP revocation `updateUser` performs (status
 * not ACTIVE, other organization, role ADMIN → every ACTIVE grant revoked
 * with its tokens and an `MCP_GRANT_REVOKED` audit), then notifies the owner
 * after commit. Importing this module registers the token invalidator.
 *
 * Scripts run from `dist/` (e.g. `scripts/import-xtt-accounts.cjs`) must use
 * it for every update of an existing user; `mcp-review-fixes.test.ts` guards
 * that statically.
 */
export const saveUserWithMcpRevocation = async (
  user: any,
  changes: Record<string, unknown>,
  options: { roleCodeAfter?: string | null } = {},
) => {
  const organizationBefore = user.organization ? String(user.organization._id ?? user.organization) : null;
  Object.assign(user, changes);
  const organizationAfter = user.organization ? String(user.organization._id ?? user.organization) : null;
  const reason = mcpRevokeReasonForUserChange({
    statusAfter: user.status ?? null,
    organizationBefore,
    organizationAfter,
    roleCodeAfter: options.roleCodeAfter ?? null,
  });
  const dirtyPaths: string[] = user.directModifiedPaths();
  const userId = String(user._id);

  const revoked = await runMutation(async (session) => {
    // `withTransaction` may run this again: mark the changed paths every time.
    for (const path of dirtyPaths) user.markModified(path);
    await user.save({ session: session ?? undefined });
    return reason ? mcpGrantService.revokeAllForUser(userId, reason, { session }) : [];
  });
  user.$session(null);

  for (const grant of revoked) {
    try {
      await mcpGrantNoticeService.notifyRevoked(userId, grant, reason!);
    } catch (error) {
      console.error('MCP grant revoke notification failed:', { message: (error as Error)?.message });
    }
  }
  return { reason, revoked: revoked.length };
};
