import { isValidObjectId } from 'mongoose';
import { ROLE_CODES, USER_STATUSES } from '../models/enums';
import { departmentRepository } from '../repositories/department.repository';
import { roleRepository } from '../repositories/role.repository';
import { userRepository } from '../repositories/user.repository';
import { AuthUser } from '../types/auth';
import { badRequest, conflict, forbidden, notFound } from '../utils/http-error';
import { hashPassword, verifyPassword } from '../utils/password';
import { isSupervisor } from '../utils/roles';
import { AuditLogModel } from '../models/audit-log.model';
import type { McpGrantRevokeReason } from '../models/mcp-grant.model';
import { runMutation, type MutationSession } from '../utils/run-mutation';
import { mcpGrantService } from './mcp-grant.service';
import { mcpGrantNoticeService } from './mcp-grant-notice.service';

export type ChangePasswordPayload = {
  currentPassword?: unknown;
  newPassword?: unknown;
  confirmPassword?: unknown;
};

type RoleCode = (typeof ROLE_CODES)[number];
type UserStatus = (typeof USER_STATUSES)[number];

export type ListUsersQuery = {
  page?: unknown;
  limit?: unknown;
  search?: unknown;
  status?: unknown;
  role?: unknown;
  roleCode?: unknown;
  organization?: unknown;
  department?: unknown;
  departmentId?: unknown;
};

export type CreateUserPayload = {
  username?: unknown;
  fullName?: unknown;
  position?: unknown;
  email?: unknown;
  password?: unknown;
  phone?: unknown;
  avatarUrl?: unknown;
  role?: unknown;
  roleCode?: unknown;
  organization?: unknown;
  department?: unknown;
  manager?: unknown;
  status?: unknown;
  notificationSettings?: unknown;
};

export type UpdateUserPayload = Partial<CreateUserPayload>;

const DEFAULT_ROLES = [
  { code: 'ADMIN', name: 'Quản trị hệ thống', level: 0, permissions: ['*'] },
  { code: 'OFFICE_CHIEF', name: 'Chánh văn phòng', level: 1, permissions: [] },
  { code: 'COMMUNE_LEADER', name: 'Lãnh đạo UBND xã', level: 2, permissions: [] },
  { code: 'DEPARTMENT_LEADER', name: 'Lãnh đạo phòng', level: 3, permissions: [] },
  { code: 'SPECIALIST', name: 'Chuyên viên', level: 4, permissions: [] },
  // A specialist by level (I3); acts as an office chief (I2): see utils/roles.ts.
  { code: 'SUPERVISOR', name: 'Chuyên viên giám sát', level: 4, permissions: [] },
] as const;

const parsePagination = (query: ListUsersQuery) => {
  const page = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const assertObjectId = (value: unknown, field: string) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isValidObjectId(value)) {
    throw badRequest(`${field} must be a valid ObjectId.`);
  }
  return value;
};

const assertRoleCode = (roleCode: unknown) => {
  if (roleCode === undefined || roleCode === null || roleCode === '') return undefined;
  if (typeof roleCode !== 'string' || !ROLE_CODES.includes(roleCode as RoleCode)) {
    throw badRequest('roleCode is invalid.');
  }
  return roleCode as RoleCode;
};

const assertStatus = (status: unknown) => {
  if (status === undefined || status === null || status === '') return undefined;
  if (typeof status !== 'string' || !USER_STATUSES.includes(status as UserStatus)) {
    throw badRequest('status is invalid.');
  }
  return status as UserStatus;
};

const normalizeText = (value: unknown, field: string, required = false) => {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} is required.`);
    return undefined;
  }

  if (typeof value !== 'string') throw badRequest(`${field} must be a string.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw badRequest(`${field} is required.`);

  return trimmed || undefined;
};

/** Longest display name (review M2 of 8.13–8.16: names reach MCP previews and every PersonRef). */
export const USER_FULL_NAME_MAX = 120;

/** `normalizeText` plus the length bound, for create, admin update and own-profile update. */
const normalizeFullName = (value: unknown, required = false) => {
  const fullName = normalizeText(value, 'fullName', required);
  if (fullName && fullName.length > USER_FULL_NAME_MAX) {
    throw badRequest(`fullName must be at most ${USER_FULL_NAME_MAX} characters.`);
  }
  return fullName;
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const objectIdOf = (value: unknown) => {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && '_id' in value) {
    return String((value as { _id?: unknown })._id ?? '');
  }
  return String(value);
};

const ensureOrganizationAccess = (actor: AuthUser, organizationId: string | null) => {
  if (actor.role.code === 'ADMIN') return;
  if (!actor.organization || organizationId !== actor.organization) {
    throw forbidden('Access denied.');
  }
};

const resolveUserOrganization = (actor: AuthUser, value: unknown, fallback: string | null = null) => {
  const requestedOrganization = assertObjectId(value, 'organization');
  if (actor.role.code === 'ADMIN') return requestedOrganization ?? fallback ?? actor.organization ?? null;

  if (!actor.organization) throw forbidden('User has no organization assigned.');
  if (requestedOrganization && requestedOrganization !== actor.organization) {
    throw forbidden('Access denied.');
  }
  return actor.organization;
};

const resolveUserDepartment = async (value: unknown, organizationId: string | null) => {
  const departmentId = assertObjectId(value, 'department');
  if (!departmentId) return null;
  if (!organizationId) throw badRequest('organization is required when department is set.');

  const department = await departmentRepository.findRawById(departmentId);
  if (!department || objectIdOf((department as any).organization) !== organizationId) {
    throw badRequest('department must belong to the selected organization.');
  }
  return departmentId;
};

const resolveRole = async (
  payload: { role?: unknown; roleCode?: unknown },
  options?: { allowAdmin?: boolean },
) => {
  const roleId = assertObjectId(payload.role, 'role');
  const roleCode = assertRoleCode(payload.roleCode);

  let role = null;
  if (roleId) {
    role = await roleRepository.findById(roleId);
  } else if (roleCode) {
    role = await roleRepository.findByCode(roleCode);
  } else {
    role = await roleRepository.findByCode('SPECIALIST');
  }

  if (!role) throw badRequest('role does not exist.');
  if (String((role as any).code) === 'ADMIN' && !options?.allowAdmin) {
    throw conflict('Only the default system admin can use ADMIN role.');
  }

  return role;
};

const isDuplicateKeyError = (error: unknown) => (
  typeof error === 'object'
  && error !== null
  && 'code' in error
  && (error as { code?: number }).code === 11000
);

const getRoleLevel = (user: any) => {
  const level = user?.role?.level;
  if (typeof level !== 'number') throw forbidden('Target user role is invalid.');
  return level;
};

const isSelf = (actor: AuthUser, target: any) => actor.id === String(target._id);

const canManageUser = (actor: AuthUser, target: any) => {
  if (actor.role.code === 'ADMIN') return true;
  if (['COMMUNE_LEADER', 'OFFICE_CHIEF'].includes(actor.role.code)) {
    return target?.role?.code !== 'ADMIN';
  }
  return actor.role.level < getRoleLevel(target);
};

// I2: a supervisor reads the people of its organization (to assign work), but
// manages none of them. The organization itself is checked by the callers.
const canReadUser = (actor: AuthUser, target: any) =>
  isSelf(actor, target) || canManageUser(actor, target)
  || (isSupervisor(actor.role.code) && target?.role?.code !== 'ADMIN');

const ensureCanReadUser = (actor: AuthUser, target: any) => {
  if (canReadUser(actor, target)) return;
  throw forbidden('You cannot access this user.');
};

const ensureCanManageUser = (actor: AuthUser, target: any) => {
  if (canManageUser(actor, target)) return;
  throw forbidden('You cannot manage a user with equal or higher role level.');
};

const ensureCanAssignRole = (actor: AuthUser, role: any, previousRoleCode: string | null = null) => {
  if (String(role.code) === 'ADMIN') {
    throw conflict('Only the default system admin can use ADMIN role.');
  }
  // I4: only ADMIN gives or takes the supervisor role.
  const changesSupervisor = String(role.code) !== String(previousRoleCode ?? '')
    && (isSupervisor(String(role.code)) || isSupervisor(String(previousRoleCode ?? '')));
  if (changesSupervisor && actor.role.code !== 'ADMIN') {
    throw forbidden('Chỉ quản trị hệ thống được gán hoặc gỡ vai trò Chuyên viên giám sát.');
  }
  if (['ADMIN', 'COMMUNE_LEADER', 'OFFICE_CHIEF'].includes(actor.role.code)) {
    return;
  }
  if (actor.role.level >= Number(role.level)) {
    throw forbidden('You cannot assign a role with equal or higher level than your role.');
  }
};

const ensureOwnUpdatePayload = (payload: UpdateUserPayload) => {
  const allowed = new Set(['fullName', 'password']);
  const invalidFields = Object.keys(payload).filter((key) => !allowed.has(key));
  if (invalidFields.length > 0) {
    throw forbidden('You can only update your own fullName and password.');
  }
};

const writeUserAudit = async (
  actor: AuthUser,
  action: string,
  user: any,
  metadata: Record<string, unknown> = {},
  session?: MutationSession,
) => {
  const entry = {
    actor: actor.id,
    action,
    entityModel: 'User',
    entityId: user._id,
    organization: user.organization ?? actor.organization,
    department: user.department ?? null,
    metadata,
  };
  if (session === undefined) {
    await AuditLogModel.create(entry);
    return;
  }
  await AuditLogModel.create([entry], { session: session ?? undefined });
};

/**
 * Which AD-38 reason, if any, revokes the user's MCP grants after a change
 * (AD-39). A role change between allowed (non-ADMIN) roles keeps the grant: the
 * verifier rebuilds `AuthUser` on every call.
 */
export const mcpRevokeReasonForUserChange = (change: {
  statusAfter?: string | null;
  organizationBefore?: string | null;
  organizationAfter?: string | null;
  roleCodeAfter?: string | null;
  passwordChanged?: boolean;
}): McpGrantRevokeReason | null => {
  if (change.statusAfter && change.statusAfter !== 'ACTIVE') return 'USER_DEACTIVATED';
  if ((change.organizationBefore ?? null) !== (change.organizationAfter ?? null)) return 'ORG_CHANGED';
  if (change.roleCodeAfter === 'ADMIN') return 'ROLE_NOT_ALLOWED';
  if (change.passwordChanged) return 'PASSWORD_CHANGED';
  return null;
};

type RevokedGrant = Awaited<ReturnType<typeof mcpGrantService.revokeAllForUser>>[number];

const revokeUserGrants = (
  userId: string,
  reason: McpGrantRevokeReason | null,
  actor: AuthUser | null,
  session: MutationSession,
): Promise<RevokedGrant[]> => (reason
  ? mcpGrantService.revokeAllForUser(userId, reason, { session, actorId: actor?.id ?? null })
  : Promise.resolve([]));

/** Post-commit, best-effort notice to the owner (not for USER_DELETED). */
const notifyRevokedGrants = async (userId: string, revoked: RevokedGrant[], reason: McpGrantRevokeReason | null, actor: AuthUser | null) => {
  if (!reason || reason === 'USER_DELETED') return;
  for (const grant of revoked) {
    try {
      await mcpGrantNoticeService.notifyRevoked(userId, grant, reason, actor?.id ?? null);
    } catch (error) {
      console.error('MCP grant revoke notification failed:', { message: (error as Error).message });
    }
  }
};

/**
 * Saves a loaded user document inside `runMutation`. `withTransaction` may run
 * the callback again after a transient error; a document already saved once
 * looks clean then, so the paths changed by the caller are marked again.
 */
const saveUserInMutation = async (user: any, dirtyPaths: string[], session: MutationSession) => {
  for (const path of dirtyPaths) user.markModified(path);
  await userRepository.save(user, session);
};

const resolveManager = async (value: unknown, organizationId: string | null, targetId?: string) => {
  const managerId = assertObjectId(value, 'manager');
  if (!managerId) return null;
  if (managerId === targetId) throw conflict('A user cannot be their own manager.');
  const manager = await userRepository.findPublicById(managerId);
  if (!manager || (manager as any).status !== 'ACTIVE') throw badRequest('manager must be an active user.');
  if (objectIdOf((manager as any).organization) !== String(organizationId ?? '')) {
    throw badRequest('manager must belong to the selected organization.');
  }
  return managerId;
};

const toSafeRole = (role: any) => {
  if (!role) return null;
  return {
    _id: String(role._id),
    code: role.code,
    name: role.name,
    level: role.level,
  };
};

const toSafeUser = (user: any) => {
  if (!user) return null;
  const raw = typeof user.toObject === 'function' ? user.toObject() : user;

  return {
    _id: String(raw._id),
    username: raw.username,
    fullName: raw.fullName,
    position: raw.position ?? null,
    email: raw.email,
    phone: raw.phone,
    avatarUrl: raw.avatarUrl,
    role: toSafeRole(raw.role),
    organization: raw.organization ?? null,
    department: raw.department ?? null,
    manager: raw.manager ?? null,
    status: raw.status,
    notificationSettings: raw.notificationSettings,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
};

const sanitizeUsers = (users: any[]) => users.map(toSafeUser).filter(Boolean);

export const userService = {
  async listUsers(actor: AuthUser, query: ListUsersQuery) {
    const { page, limit, skip } = parsePagination(query);
    const status = assertStatus(query.status);
    const roleId = (typeof query.role === 'string' && isValidObjectId(query.role))
      ? assertObjectId(query.role, 'role')
      : undefined;
    const roleCode = !roleId
      ? assertRoleCode(query.roleCode ?? query.role)
      : undefined;
    const requestedOrganization = assertObjectId(query.organization, 'organization');
    const requestedDepartment = assertObjectId(query.department ?? query.departmentId, 'department');
    const search = normalizeText(query.search, 'search');

    const filter: Record<string, unknown> = {};
    let scopedOrganization: string | undefined;

    if (status) filter.status = status;
    if (roleId) filter.role = roleId;
    if (roleCode) {
      const role = await roleRepository.findByCode(roleCode);
      if (!role) throw badRequest('roleCode is invalid.');
      filter.role = (role as any)._id;
    }
    if (actor.role.code !== 'ADMIN') {
      if (!actor.organization) throw forbidden('User has no organization assigned.');
      if (requestedOrganization && requestedOrganization !== actor.organization) {
        throw forbidden('Access denied.');
      }
      filter.organization = actor.organization;
      scopedOrganization = actor.organization;
    } else if (requestedOrganization) {
      filter.organization = requestedOrganization;
      scopedOrganization = requestedOrganization;
    }
    if (actor.role.code === 'DEPARTMENT_LEADER') {
      if (!actor.department) throw forbidden('Department leader has no department assigned.');
      if (requestedDepartment && requestedDepartment !== actor.department) throw forbidden('Access denied.');
      filter.department = actor.department;
    } else if (requestedDepartment) {
      if (scopedOrganization) {
        const department = await departmentRepository.findRawById(requestedDepartment);
        if (!department || objectIdOf((department as any).organization) !== scopedOrganization) {
          throw badRequest('department must belong to the selected organization.');
        }
      }
      filter.department = requestedDepartment;
    }
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ username: regex }, { fullName: regex }, { position: regex }, { email: regex }, { phone: regex }];
    }

    const [items, total] = await Promise.all([
      userRepository.findMany(filter, skip, limit),
      userRepository.count(filter),
    ]);
    const visibleItems = actor.role.level === 0
      ? items
      : items.filter((item: any) => canReadUser(actor, item));
    const data = sanitizeUsers(visibleItems);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  },

  async getUserById(actor: AuthUser, id: unknown) {
    const userId = assertObjectId(id, 'id');
    const user = await userRepository.findPublicById(userId as string);
    if (!user) throw notFound('User not found.');
    if (
      actor.role.code !== 'ADMIN'
      && (!actor.organization || String((user as any).organization?._id ?? (user as any).organization) !== actor.organization)
    ) {
      throw forbidden('Access denied.');
    }
    ensureCanReadUser(actor, user);

    return { data: toSafeUser(user) };
  },

  async createUser(actor: AuthUser, payload: CreateUserPayload) {
    const role = await resolveRole(payload);
    ensureCanAssignRole(actor, role);
    const username = normalizeText(payload.username, 'username', true)?.toLowerCase();
    const fullName = normalizeFullName(payload.fullName, true);
    const position = normalizeText(payload.position, 'position');
    const email = normalizeText(payload.email, 'email', true)?.toLowerCase();
    const password = normalizeText(payload.password, 'password', true);
    const status = assertStatus(payload.status) || 'ACTIVE';
    const organization = resolveUserOrganization(actor, payload.organization);
    const department = await resolveUserDepartment(payload.department, organization);

    try {
      const user = await userRepository.create({
        username,
        fullName,
        position: position || null,
        email,
        phone: normalizeText(payload.phone, 'phone'),
        passwordHash: hashPassword(password as string),
        avatarUrl: normalizeText(payload.avatarUrl, 'avatarUrl'),
        role: (role as any)._id,
        organization,
        department,
        manager: await resolveManager(payload.manager, organization),
        status,
        notificationSettings: payload.notificationSettings,
      });

      await writeUserAudit(actor, 'USER_CREATED', user, { role: (role as any).code, status });
      const created = await userRepository.findPublicById(String((user as any)._id));
      return { data: toSafeUser(created) };
    } catch (error) {
      if (isDuplicateKeyError(error)) throw conflict('username or email already exists.');
      throw error;
    }
  },

  async updateUser(actor: AuthUser, id: unknown, payload: UpdateUserPayload) {
    const userId = assertObjectId(id, 'id');
    const user = await userRepository.findByIdWithPassword(userId as string);
    if (!user) throw notFound('User not found.');
    ensureOrganizationAccess(actor, objectIdOf((user as any).organization) || null);
    const updatingSelf = isSelf(actor, user);

    if (updatingSelf) {
      ensureOwnUpdatePayload(payload);
    } else {
      ensureCanManageUser(actor, user);
    }

    const organizationBefore = objectIdOf((user as any).organization) || null;
    let roleCodeAfter: string | null = (user as any).role?.code ?? null;

    if (payload.role !== undefined || payload.roleCode !== undefined) {
      const role = await resolveRole(payload);
      ensureCanAssignRole(actor, role, roleCodeAfter);
      (user as any).role = (role as any)._id;
      roleCodeAfter = String((role as any).code);
    }

    const username = normalizeText(payload.username, 'username');
    if (username) {
      if ((user as any).isSystemAdmin && username.toLowerCase() !== (user as any).username) {
        throw conflict('System admin username cannot be changed.');
      }
      (user as any).username = username.toLowerCase();
    }

    const fullName = normalizeFullName(payload.fullName);
    if (fullName) (user as any).fullName = fullName;

    if (payload.position !== undefined) {
      (user as any).position = normalizeText(payload.position, 'position') || null;
    }

    const email = normalizeText(payload.email, 'email');
    if (email) (user as any).email = email.toLowerCase();

    const phone = normalizeText(payload.phone, 'phone');
    if (payload.phone !== undefined) (user as any).phone = phone;

    const avatarUrl = normalizeText(payload.avatarUrl, 'avatarUrl');
    if (payload.avatarUrl !== undefined) (user as any).avatarUrl = avatarUrl;

    const status = assertStatus(payload.status);
    if (status) {
      if ((user as any).isSystemAdmin && status !== 'ACTIVE') {
        throw conflict('System admin cannot be deactivated.');
      }
      (user as any).status = status;
    }

    const currentOrganization = objectIdOf((user as any).organization) || null;
    const currentDepartment = objectIdOf((user as any).department) || null;
    const organization = payload.organization !== undefined
      ? resolveUserOrganization(actor, payload.organization, currentOrganization)
      : currentOrganization;
    const department = payload.department !== undefined
      ? await resolveUserDepartment(payload.department, organization)
      : await resolveUserDepartment(currentDepartment, organization);

    if (payload.organization !== undefined && payload.manager === undefined && (user as any).manager) {
      const manager = await userRepository.findPublicById(objectIdOf((user as any).manager));
      if (!manager || objectIdOf((manager as any).organization) !== String(organization ?? '')) {
        throw conflict('Set a manager in the destination organization or clear manager before moving this user.');
      }
    }

    if (payload.organization !== undefined) (user as any).organization = organization;
    if (payload.department !== undefined) {
      (user as any).department = department;
    }
    if (payload.manager !== undefined) {
      (user as any).manager = await resolveManager(payload.manager, organization, userId as string);
    }
    if (payload.password !== undefined) {
      const password = normalizeText(payload.password, 'password', true);
      (user as any).passwordHash = hashPassword(password as string);
    }
    if (payload.notificationSettings !== undefined) {
      (user as any).notificationSettings = payload.notificationSettings;
    }

    const revokeReason = mcpRevokeReasonForUserChange({
      statusAfter: (user as any).status,
      organizationBefore,
      organizationAfter: objectIdOf((user as any).organization) || null,
      roleCodeAfter,
      passwordChanged: payload.password !== undefined,
    });
    const dirtyPaths = (user as any).directModifiedPaths() as string[];

    // AD-39: the user change, its audit and the grant revocation commit together.
    const revoked = await runMutation(async (session) => {
      try {
        await saveUserInMutation(user, dirtyPaths, session);
      } catch (error) {
        if (isDuplicateKeyError(error)) throw conflict('username or email already exists.');
        throw error;
      }
      await writeUserAudit(actor, 'USER_UPDATED', user, {
        fields: Object.keys(payload).filter((field) => !['password', 'notificationSettings'].includes(field)),
      }, session);
      return revokeUserGrants(String((user as any)._id), revokeReason, actor, session);
    });
    (user as any).$session(null);
    await notifyRevokedGrants(String((user as any)._id), revoked, revokeReason, actor);

    const updated = await userRepository.findPublicById(String((user as any)._id));
    return { data: toSafeUser(updated) };
  },

  async deleteUser(actor: AuthUser, id: unknown) {
    const userId = assertObjectId(id, 'id');
    const user = await userRepository.findByIdWithPassword(userId as string);
    if (!user) throw notFound('User not found.');
    if ((user as any).isSystemAdmin) throw conflict('System admin cannot be deleted.');
    if (isSelf(actor, user)) throw conflict('You cannot delete your own account.');
    ensureCanManageUser(actor, user);

    await runMutation(async (session) => {
      await writeUserAudit(actor, 'USER_DELETED', user, { status: (user as any).status }, session);
      await userRepository.deleteById(userId as string, session);
      await revokeUserGrants(userId as string, 'USER_DELETED', actor, session);
    });
  },

  async changePassword(actor: AuthUser, id: unknown, payload: ChangePasswordPayload) {
    const userId = assertObjectId(id, 'id');
    const user = await userRepository.findByIdWithPassword(userId as string);
    if (!user) throw notFound('User not found.');
    ensureOrganizationAccess(actor, objectIdOf((user as any).organization) || null);

    const updatingSelf = isSelf(actor, user);
    if (!updatingSelf) {
      ensureCanManageUser(actor, user);
    }

    const currentPassword = typeof payload.currentPassword === 'string' ? payload.currentPassword : '';
    const newPassword = typeof payload.newPassword === 'string' ? payload.newPassword : '';
    const confirmPassword = typeof payload.confirmPassword === 'string' ? payload.confirmPassword : '';

    if (updatingSelf) {
      if (!currentPassword) {
        throw badRequest('Vui lòng nhập mật khẩu hiện tại.');
      }
      if (!(user as any).passwordHash || !verifyPassword(currentPassword, (user as any).passwordHash)) {
        throw badRequest('Mật khẩu hiện tại không chính xác.');
      }
    }

    if (!newPassword || newPassword.length < 6) {
      throw badRequest('Mật khẩu mới phải có ít nhất 6 ký tự.');
    }

    if (confirmPassword && newPassword !== confirmPassword) {
      throw badRequest('Xác nhận mật khẩu mới không khớp.');
    }

    (user as any).passwordHash = hashPassword(newPassword);
    const dirtyPaths = (user as any).directModifiedPaths() as string[];

    const revoked = await runMutation(async (session) => {
      await saveUserInMutation(user, dirtyPaths, session);
      await writeUserAudit(actor, 'USER_PASSWORD_CHANGED', user, {
        bySelf: updatingSelf,
      }, session);
      return revokeUserGrants(String((user as any)._id), 'PASSWORD_CHANGED', actor, session);
    });
    (user as any).$session(null);
    await notifyRevokedGrants(String((user as any)._id), revoked, 'PASSWORD_CHANGED', actor);

    return { message: 'Đổi mật khẩu thành công.' };
  },

  async ensureDefaultAdmin() {
    await roleRepository.upsertDefaults(DEFAULT_ROLES);

    const adminRole = await roleRepository.findByCode('ADMIN');
    if (!adminRole) {
      throw new Error('Cannot seed default admin because ADMIN role was not created.');
    }

    const username = (process.env.DEFAULT_ADMIN_USERNAME || 'admin').toLowerCase();
    const password = process.env.DEFAULT_ADMIN_PASSWORD || '0';
    const email = process.env.DEFAULT_ADMIN_EMAIL || 'admin@scmager.local';

    const existingAdmin = await userRepository.findByUsernameWithPassword(username);

    if (!existingAdmin) {
      await userRepository.create({
        username,
        fullName: 'System Admin',
        email,
        passwordHash: hashPassword(password),
        role: (adminRole as any)._id,
        status: 'ACTIVE',
        isSystemAdmin: true,
      });
      return;
    }

    const becameAdmin = String((existingAdmin as any).role ?? '') !== String((adminRole as any)._id);
    (existingAdmin as any).role = (adminRole as any)._id;
    (existingAdmin as any).status = 'ACTIVE';
    (existingAdmin as any).isSystemAdmin = true;

    if (!(existingAdmin as any).passwordHash) {
      (existingAdmin as any).passwordHash = hashPassword(password);
    }

    if (!becameAdmin) {
      await userRepository.save(existingAdmin);
      return;
    }
    // AD-39: a user turned into ADMIN loses any MCP grant in the same transaction.
    const dirtyPaths = (existingAdmin as any).directModifiedPaths() as string[];
    await runMutation(async (session) => {
      await saveUserInMutation(existingAdmin, dirtyPaths, session);
      await revokeUserGrants(String((existingAdmin as any)._id), 'ROLE_NOT_ALLOWED', null, session);
    });
    (existingAdmin as any).$session(null);
  },
};
