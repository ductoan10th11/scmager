import { Types, isValidObjectId } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import type { MutationSession } from '../utils/run-mutation';

/**
 * Read side of the per-organization kill switch (AD-48). A missing setting,
 * or one that fails to read, means off. Cached for at most 5 s per instance.
 */
export const MCP_ORG_SETTING_CACHE_MS = 5_000;

const cache = new Map<string, { enabled: boolean; at: number }>();

export const isMcpEnabledForOrganization = async (organizationId: string | null | undefined, now = Date.now()): Promise<boolean> => {
  if (!organizationId || !isValidObjectId(organizationId)) return false;
  const key = String(organizationId);
  const cached = cache.get(key);
  if (cached && now - cached.at < MCP_ORG_SETTING_CACHE_MS) return cached.enabled;
  let enabled = false;
  try {
    const setting: any = await McpOrgSettingModel.findOne({ organization: key }).select('enabled').lean();
    enabled = setting?.enabled === true;
  } catch {
    // Read error: off, and not cached so the next call retries.
    return false;
  }
  cache.set(key, { enabled, at: now });
  return enabled;
};

/** Drops cached values (tests, and the 8.12 admin toggle on this instance). */
export const clearMcpOrgSettingCache = () => cache.clear();

export type McpOrgToggleResult = {
  organizationId: string;
  enabled: boolean;
  previous: boolean;
  changed: boolean;
  updatedAt: Date | null;
};

/**
 * Write side of the kill switch (AD-48), called only by the MCP admin
 * endpoints inside their `runMutation`. The write is conditional on the value
 * read, so two concurrent switches cannot both report a change (and both send
 * the switch-off notices). Audits `MCP_ORG_TOGGLED` in the same session when
 * the value changed. Callers clear this instance's cache after commit; other
 * instances pick the change up within `MCP_ORG_SETTING_CACHE_MS`.
 */
export const setMcpEnabledForOrganization = async (
  organizationId: string,
  enabled: boolean,
  options: { session: MutationSession; actorId: string; ipAddress?: string | null; userAgent?: string | null; now?: Date },
): Promise<McpOrgToggleResult> => {
  const session = options.session ?? undefined;
  const now = options.now ?? new Date();
  const current: any = await McpOrgSettingModel.findOne({ organization: organizationId }).session(options.session ?? null).lean();
  const previous = current?.enabled === true;
  if (previous === enabled) {
    return { organizationId, enabled, previous, changed: false, updatedAt: current?.updatedAt ?? null };
  }
  if (current) {
    const result = await McpOrgSettingModel.updateOne(
      { _id: current._id, enabled: previous ? true : { $ne: true } },
      { $set: { enabled, updatedBy: options.actorId } },
      { session },
    );
    if (!result.modifiedCount) {
      // Lost a race without transactions: the other writer reports the change.
      return { organizationId, enabled, previous: enabled, changed: false, updatedAt: null };
    }
  }
  const settingId = current?._id ?? new Types.ObjectId();
  if (!current) {
    // A concurrent first write hits the unique index (E11000 → 409).
    await McpOrgSettingModel.create([{ _id: settingId, organization: organizationId, enabled, updatedBy: options.actorId }], { session });
  }
  await AuditLogModel.create([{
    actor: options.actorId,
    action: 'MCP_ORG_TOGGLED',
    entityModel: 'McpOrgSetting',
    entityId: settingId,
    organization: organizationId,
    metadata: { enabled, previous },
    ipAddress: options.ipAddress ?? undefined,
    userAgent: options.userAgent ?? undefined,
  }], { session });
  return { organizationId, enabled, previous, changed: true, updatedAt: now };
};
