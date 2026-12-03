import { Types, isValidObjectId } from 'mongoose';
import { getOAuthUrls, isMcpEnabled } from '../configs/mcp';
import { DepartmentModel } from '../models/department.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel, grantKindFilter, grantKindOf, isGrantKind, type McpGrantKind } from '../models/mcp-grant.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { OrganizationModel } from '../models/organization.model';
import { UserModel } from '../models/user.model';
import type { AuthUser } from '../types/auth';
import { HttpError, badRequest, forbidden, notFound } from '../utils/http-error';
import { clientDisplayName } from '../mcp/untrusted';
import { runMutation } from '../utils/run-mutation';
import { isGrantValid, mcpGrantService } from './mcp-grant.service';
import { mcpGrantNoticeService } from './mcp-grant-notice.service';
import { clearMcpOrgSettingCache, setMcpEnabledForOrganization } from './mcp-org-setting.service';

/**
 * `/api/mcp-connections` (Stories 8.11–8.12, CAP-1, CAP-2, AD-38, AD-48).
 * Reads grants and call logs directly; every `McpGrant` change goes through
 * `mcpGrantService` and every `McpOrgSetting` change through
 * `setMcpEnabledForOrganization`.
 */

export type RequestMeta = { ipAddress?: string | null; userAgent?: string | null };

/** Why the user cannot connect Claude at all (role or organization), or null. */
export type McpIneligibleReason = 'ROLE_NOT_ALLOWED' | 'NO_ORGANIZATION';
/** Why an eligible user cannot use MCP right now, or null. */
export type McpUnavailableReason = McpIneligibleReason | 'MCP_DISABLED' | 'ORG_MCP_DISABLED';

export const REASON_MESSAGES: Record<McpUnavailableReason, string> = {
  ROLE_NOT_ALLOWED: 'Tài khoản quản trị không được kết nối Claude. Quản trị viên chỉ bật/tắt MCP và quản lý kết nối của người dùng trong tổ chức.',
  NO_ORGANIZATION: 'Tài khoản chưa thuộc tổ chức nào nên không thể kết nối Claude. Liên hệ quản trị viên để được gán tổ chức.',
  MCP_DISABLED: 'Máy chủ eWork chưa bật tính năng kết nối Claude (MCP).',
  ORG_MCP_DISABLED: 'Tổ chức của bạn chưa bật kết nối Claude (MCP). Liên hệ quản trị viên tổ chức để bật.',
};

const CALLS_DEFAULT_LIMIT = 20;
const CALLS_MAX_LIMIT = 50;
const ADMIN_DEFAULT_LIMIT = 20;
const ADMIN_MAX_LIMIT = 100;
const ADMIN_STATUS_FILTERS = ['ACTIVE', 'REVOKED', 'EXPIRED', 'ALL'] as const;

const isAdmin = (actor: AuthUser) => actor.role?.code === 'ADMIN';
/** Platform admin: ADMIN without an organization (same rule as connector.service). */
const isPlatformAdmin = (actor: AuthUser) => isAdmin(actor) && !actor.organization;

export const ineligibleReason = (actor: AuthUser): McpIneligibleReason | null => {
  if (isAdmin(actor)) return 'ROLE_NOT_ALLOWED';
  if (!actor.organization) return 'NO_ORGANIZATION';
  return null;
};

/** Canonical MCP URL from `PUBLIC_BASE_URL`, or null when it is not configured. */
export const publicMcpUrl = (): string | null => {
  try {
    return getOAuthUrls().mcpUrl;
  } catch {
    return null;
  }
};

const parsePage = (query: Record<string, unknown>, defaultLimit: number, maxLimit: number) => {
  const page = Math.max(Math.floor(Number(query.page)) || 1, 1);
  const limit = Math.min(Math.max(Math.floor(Number(query.limit)) || defaultLimit, 1), maxLimit);
  return { page, limit, skip: (page - 1) * limit };
};

const pagination = (page: number, limit: number, total: number) => ({
  page,
  limit,
  total,
  totalPages: Math.ceil(total / limit),
  hasMore: page * limit < total,
});

/** Display status: an ACTIVE grant past `expiresAt` is shown as EXPIRED before the worker sweeps it. */
const displayStatus = (grant: any, now: Date) =>
  grant.status === 'ACTIVE' && !isGrantValid(grant, now) ? 'EXPIRED' : grant.status;

const grantView = (grant: any, now: Date) => ({
  id: String(grant._id),
  // Review M4: registered names are sanitised; legacy rows are cleaned when read.
  clientName: clientDisplayName(grant.clientName),
  // Story 8.17: `PERSONAL_KEY` for a key made in the MCP tab, `OAUTH` for a connector consent.
  kind: grantKindOf(grant),
  redirectHost: grant.redirectHost ?? null,
  durationDays: grant.durationDays,
  createdAt: grant.createdAt,
  expiresAt: grant.expiresAt,
  lastUsedAt: grant.lastUsedAt ?? null,
  status: displayStatus(grant, now),
  revokedAt: grant.revokedAt ?? null,
  revokeReason: grant.revokeReason ?? null,
});

// ---------------------------------------------------------------------------
// Admin scope (AD-48): tenant ADMIN manages its own organization only;
// platform admin manages every organization. Anyone else gets 403.
// ---------------------------------------------------------------------------

const assertAdmin = (actor: AuthUser) => {
  if (!isAdmin(actor)) throw forbidden('Chỉ quản trị viên mới quản lý được kết nối MCP.');
};

const assertManagesOrganization = (actor: AuthUser, organizationId: string) => {
  assertAdmin(actor);
  if (!isValidObjectId(organizationId)) throw badRequest('Mã tổ chức không hợp lệ.');
  if (!isPlatformAdmin(actor) && actor.organization !== String(organizationId)) {
    throw forbidden('Bạn không quản lý tổ chức này.');
  }
};

const loadOrganization = async (organizationId: string) => {
  const organization: any = await OrganizationModel.findById(organizationId).select('name').lean();
  if (!organization) throw notFound('Không tìm thấy tổ chức.');
  return organization;
};

/** Organizations the actor administers, with their MCP switch. */
const managedOrganizations = async (actor: AuthUser) => {
  const filter = isPlatformAdmin(actor) ? {} : { _id: actor.organization };
  const organizations: any[] = await OrganizationModel.find(filter).select('name').sort({ name: 1 }).lean();
  const settings: any[] = await McpOrgSettingModel.find({ organization: { $in: organizations.map((org) => org._id) } })
    .select('organization enabled')
    .lean();
  const enabledById = new Map(settings.map((setting) => [String(setting.organization), setting.enabled === true]));
  return organizations.map((org) => ({ id: String(org._id), name: org.name, mcpEnabled: enabledById.get(String(org._id)) ?? false }));
};

export const mcpConnectionService = {
  // -------------------------------------------------------------------------
  // CAP-1: own connection (Story 8.11)
  // -------------------------------------------------------------------------

  async getMine(actor: AuthUser, now = new Date()) {
    const ineligible = ineligibleReason(actor);
    const serverEnabled = isMcpEnabled();
    const organization = actor.organization
      ? await OrganizationModel.findById(actor.organization).select('name').lean() as any
      : null;
    // Read the setting directly (not the 5 s cache) so the tab shows the switch as saved.
    const setting: any = actor.organization
      ? await McpOrgSettingModel.findOne({ organization: actor.organization }).select('enabled').lean()
      : null;
    const orgEnabled = setting?.enabled === true;
    const reason: McpUnavailableReason | null = ineligible
      ?? (!serverEnabled ? 'MCP_DISABLED' : !orgEnabled ? 'ORG_MCP_DISABLED' : null);

    // Story 8.17: one ACTIVE grant per kind; each is shown (and revoked) on its own.
    const grants: any[] = await McpGrantModel.find({ user: actor.id, status: 'ACTIVE' }).sort({ createdAt: -1 }).lean();
    const validOf = (kind: McpGrantKind) => {
      const grant = grants.find((item) => grantKindOf(item) === kind);
      return grant && isGrantValid(grant, now) ? grantView(grant, now) : null;
    };
    return {
      eligible: !ineligible,
      canUse: !reason,
      reason,
      reasonMessage: reason ? REASON_MESSAGES[reason] : null,
      // AC 4 (8.11): ADMIN / no organization get no connection URL.
      mcpUrl: ineligible ? null : publicMcpUrl(),
      serverEnabled,
      organization: organization
        ? { id: String(organization._id), name: organization.name ?? null, mcpEnabled: orgEnabled }
        : null,
      /** The OAuth connector connection (field kept from 8.11). */
      connection: validOf('OAUTH'),
      /** Story 8.17: the personal-key connection (Claude Code / Claude Desktop). */
      personalKey: validOf('PERSONAL_KEY'),
    };
  },

  /**
   * `POST /mine/revoke`: `USER_REVOKED`, tokens invalidated, audited (AD-38).
   * Story 8.17: body `{kind?: 'OAUTH' | 'PERSONAL_KEY', id?}` picks the
   * connection; without either it is the OAuth one (8.11 call shape).
   */
  async revokeMine(actor: AuthUser, meta: RequestMeta = {}, body: unknown = {}) {
    const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as { kind?: unknown; id?: unknown };
    if (input.kind !== undefined && !isGrantKind(input.kind)) throw badRequest('kind phải là OAUTH hoặc PERSONAL_KEY.');
    if (input.id !== undefined && (typeof input.id !== 'string' || !isValidObjectId(input.id))) throw badRequest('Mã kết nối không hợp lệ.');
    const filter: Record<string, unknown> = { user: actor.id, status: 'ACTIVE' };
    if (typeof input.id === 'string') filter._id = input.id;
    if (input.kind !== undefined || input.id === undefined) Object.assign(filter, grantKindFilter((input.kind as McpGrantKind | undefined) ?? 'OAUTH'));
    const revoked = await runMutation(async (session) => {
      const grant: any = await McpGrantModel.findOne(filter)
        .select('_id')
        .session(session ?? null)
        .lean();
      if (!grant) return null;
      return mcpGrantService.revokeWithTokens(grant._id, 'USER_REVOKED', {
        session,
        actorId: actor.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
    });
    if (!revoked) throw new HttpError(404, 'Bạn không có kết nối Claude đang hoạt động.', undefined, 'MCP_CONNECTION_NOT_FOUND');
    return {
      id: String(revoked._id),
      kind: grantKindOf(revoked),
      status: revoked.status,
      revokeReason: revoked.revokeReason,
      revokedAt: revoked.revokedAt,
    };
  },

  /** `GET /mine/calls`: own call log, newest first, paged; never the IP (AD-46). */
  async listMyCalls(actor: AuthUser, query: Record<string, unknown> = {}) {
    const { page, limit, skip } = parsePage(query, CALLS_DEFAULT_LIMIT, CALLS_MAX_LIMIT);
    const filter = { user: actor.id };
    const [rows, total] = await Promise.all([
      McpCallLogModel.find(filter)
        .select('createdAt method tool outcome code httpStatus durationMs args')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      McpCallLogModel.countDocuments(filter),
    ]);
    return {
      data: (rows as any[]).map((row) => ({
        id: String(row._id),
        createdAt: row.createdAt,
        method: row.method ?? null,
        tool: row.tool ?? null,
        outcome: row.outcome,
        code: row.code ?? null,
        httpStatus: row.httpStatus ?? null,
        durationMs: row.durationMs,
        // Already redacted by the tool's declared list when written (AD-46).
        args: row.args ?? null,
      })),
      pagination: pagination(page, limit, total),
    };
  },

  // -------------------------------------------------------------------------
  // CAP-2: administration (Story 8.12)
  // -------------------------------------------------------------------------

  /** `GET /`: connections of the organizations the actor administers. */
  async listForAdmin(actor: AuthUser, query: Record<string, unknown> = {}, now = new Date()) {
    assertAdmin(actor);
    const organizationId = typeof query.organizationId === 'string' && query.organizationId ? query.organizationId : null;
    if (organizationId) assertManagesOrganization(actor, organizationId);

    const statusFilter = typeof query.status === 'string' && query.status ? query.status.toUpperCase() : 'ACTIVE';
    if (!(ADMIN_STATUS_FILTERS as readonly string[]).includes(statusFilter)) {
      throw badRequest('Trạng thái lọc phải là ACTIVE, REVOKED, EXPIRED hoặc ALL.');
    }
    const filter: Record<string, unknown> = {};
    const scopedOrg = organizationId ?? (isPlatformAdmin(actor) ? null : actor.organization);
    if (scopedOrg) filter.organization = new Types.ObjectId(scopedOrg);
    if (statusFilter === 'ACTIVE') Object.assign(filter, { status: 'ACTIVE', expiresAt: { $gt: now } });
    else if (statusFilter === 'EXPIRED') {
      filter.$or = [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiresAt: { $lte: now } }];
    } else if (statusFilter === 'REVOKED') filter.status = 'REVOKED';

    const { page, limit, skip } = parsePage(query, ADMIN_DEFAULT_LIMIT, ADMIN_MAX_LIMIT);
    const [grants, total, organizations] = await Promise.all([
      McpGrantModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean() as Promise<any[]>,
      McpGrantModel.countDocuments(filter),
      managedOrganizations(actor),
    ]);

    const users: any[] = await UserModel.find({ _id: { $in: grants.map((grant) => grant.user) } })
      .select('fullName position department')
      .lean();
    const departments: any[] = await DepartmentModel.find({ _id: { $in: users.map((user) => user.department).filter(Boolean) } })
      .select('name')
      .lean();
    const userById = new Map(users.map((user) => [String(user._id), user]));
    const departmentById = new Map(departments.map((department) => [String(department._id), department.name]));
    const orgById = new Map(organizations.map((org) => [org.id, org.name]));

    return {
      data: grants.map((grant) => {
        const owner = userById.get(String(grant.user));
        return {
          ...grantView(grant, now),
          user: owner
            ? {
              id: String(owner._id),
              fullName: owner.fullName ?? null,
              position: owner.position ?? null,
              departmentName: owner.department ? departmentById.get(String(owner.department)) ?? null : null,
            }
            : { id: String(grant.user), fullName: null, position: null, departmentName: null },
          organization: { id: String(grant.organization), name: orgById.get(String(grant.organization)) ?? null },
        };
      }),
      pagination: pagination(page, limit, total),
      organizations,
      serverEnabled: isMcpEnabled(),
    };
  },

  /** `POST /:id/revoke`: `ADMIN_REVOKED`, owner notified after commit. */
  async revokeForAdmin(actor: AuthUser, grantId: string, meta: RequestMeta = {}) {
    assertAdmin(actor);
    if (!isValidObjectId(grantId)) throw badRequest('Mã kết nối không hợp lệ.');
    const existing: any = await McpGrantModel.findById(grantId).select('organization status').lean();
    if (!existing) throw notFound('Không tìm thấy kết nối.');
    assertManagesOrganization(actor, String(existing.organization));

    const revoked = await runMutation((session) => mcpGrantService.revokeWithTokens(grantId, 'ADMIN_REVOKED', {
      session,
      actorId: actor.id,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    }));
    if (!revoked) throw new HttpError(409, 'Kết nối này không còn hoạt động.', undefined, 'MCP_CONNECTION_NOT_ACTIVE');

    try {
      await mcpGrantNoticeService.notifyRevoked(String(revoked.user), revoked, 'ADMIN_REVOKED', actor.id);
    } catch (error) {
      console.error('MCP admin revoke notification failed:', { message: (error as Error).message });
    }
    return grantView(revoked, new Date());
  },

  /** `GET /settings/:organizationId`. Missing setting means off (AD-48). */
  async getOrganizationSetting(actor: AuthUser, organizationId: string, now = new Date()) {
    assertManagesOrganization(actor, organizationId);
    const organization = await loadOrganization(organizationId);
    const setting: any = await McpOrgSettingModel.findOne({ organization: organizationId }).lean();
    const activeConnections = await McpGrantModel.countDocuments({
      organization: organizationId,
      status: 'ACTIVE',
      expiresAt: { $gt: now },
    });
    return {
      organizationId: String(organization._id),
      organizationName: organization.name ?? null,
      enabled: setting?.enabled === true,
      configured: Boolean(setting),
      updatedAt: setting?.updatedAt ?? null,
      activeConnections,
      serverEnabled: isMcpEnabled(),
    };
  },

  /**
   * `PUT /settings/:organizationId` with `{enabled: boolean}`. Audited as
   * `MCP_ORG_TOGGLED`; takes effect at once on this instance and within 5 s
   * elsewhere. Switching off notifies each ACTIVE grant owner once and keeps
   * the grants (AD-48).
   */
  async setOrganizationSetting(actor: AuthUser, organizationId: string, body: unknown, meta: RequestMeta = {}) {
    assertManagesOrganization(actor, organizationId);
    const enabled = (body as any)?.enabled;
    if (typeof enabled !== 'boolean') throw badRequest('Trường enabled phải là true hoặc false.');
    await loadOrganization(organizationId);

    const now = new Date();
    const result = await runMutation(async (session) => {
      const toggled = await setMcpEnabledForOrganization(organizationId, enabled, {
        session,
        actorId: actor.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        now,
      });
      const owners: any[] = toggled.changed && !enabled
        ? await McpGrantModel.find({ organization: organizationId, status: 'ACTIVE', expiresAt: { $gt: now } })
          .select('_id user clientName')
          .session(session ?? null)
          .lean()
        : [];
      return { toggled, owners };
    });
    clearMcpOrgSettingCache();

    let notified = 0;
    for (const grant of result.owners) {
      try {
        if (await mcpGrantNoticeService.notifyOrgDisabled(grant, actor.id, now)) notified += 1;
      } catch (error) {
        console.error('MCP org switch-off notification failed:', { message: (error as Error).message });
      }
    }

    const view = await mcpConnectionService.getOrganizationSetting(actor, organizationId);
    return { ...view, changed: result.toggled.changed, notified };
  },
};
