import { isMcpEnabled } from '../configs/mcp';
import { purgeUnusedOAuthClients } from '../oauth/client-purge';
import { mcpGrantNoticeService } from '../services/mcp-grant-notice.service';
import { mcpGrantService, type GrantNoticeKind } from '../services/mcp-grant.service';

/** Minimum gap between two housekeeping runs in one worker process. */
export const MCP_HOUSEKEEPING_INTERVAL_MS = 60_000;

export type McpHousekeepingResult = {
  expired: number;
  expiryNotices: number;
  expiredNotices: number;
  purgedClients: number;
};

const sendNotices = async (kind: GrantNoticeKind, now: Date): Promise<number> => {
  let sent = 0;
  const candidates = await mcpGrantService.findNoticeCandidates(kind, now);
  for (const candidate of candidates) {
    // Exactly once across worker instances: only the claim winner notifies.
    const claimed = await mcpGrantService.claimNotice(candidate._id, kind, now);
    if (!claimed) continue;
    try {
      if (kind === 'expiry') await mcpGrantNoticeService.notifyExpiring(claimed);
      else await mcpGrantNoticeService.notifyExpired(claimed);
      sent += 1;
    } catch (error) {
      await mcpGrantService.releaseNotice(candidate._id, kind, now).catch(() => undefined);
      console.error('MCP grant notice failed:', { kind, message: (error as Error).message });
    }
  }
  return sent;
};

/**
 * One housekeeping pass (AD-49): ACTIVE grants past `expiresAt` become
 * EXPIRED, T-7 and expired notices go out once per grant to ACTIVE owners,
 * and DCR clients that never had a grant are purged after 7 days.
 */
export const runMcpHousekeeping = async (now: Date = new Date()): Promise<McpHousekeepingResult> => {
  const expired = await mcpGrantService.expireDueGrants(now);
  const expiryNotices = await sendNotices('expiry', now);
  const expiredNotices = await sendNotices('expired', now);
  const purgedClients = await purgeUnusedOAuthClients(now);
  return { expired, expiryNotices, expiredNotices, purgedClients };
};

let lastRunAt = 0;
let running = false;

/** Worker job (`apps/api/worker.ts`); a no-op unless `MCP_ENABLED=true`. Never throws. */
export const mcpHousekeepingJob = {
  async tick(now: Date = new Date()): Promise<McpHousekeepingResult | null> {
    if (!isMcpEnabled() || running) return null;
    if (now.getTime() - lastRunAt < MCP_HOUSEKEEPING_INTERVAL_MS) return null;
    running = true;
    lastRunAt = now.getTime();
    try {
      return await runMcpHousekeeping(now);
    } catch (error) {
      console.error('MCP housekeeping failed:', error instanceof Error ? error.message : 'unknown error');
      return null;
    } finally {
      running = false;
    }
  },

  /** Test hook: forget the last run time. */
  reset() {
    lastRunAt = 0;
    running = false;
  },
};
