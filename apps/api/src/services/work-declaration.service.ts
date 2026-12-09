import { isValidObjectId } from 'mongoose';
import { DepartmentModel, OfficeDocumentContextModel, WorkDeclarationModel } from '../models';
import { workDeclarationRepository } from '../repositories/work-declaration.repository';
import { userRepository } from '../repositories/user.repository';
import { AuthUser } from '../types/auth';
import { badRequest, conflict, forbidden, notFound } from '../utils/http-error';
import {
  enqueueWorkDeclarationNotification,
  markAllWorkDeclarationPointAdjustmentNotificationsRead,
  markAllWorkDeclarationNotificationsRead,
  markWorkDeclarationPointAdjustmentNotificationsRead,
  markWorkDeclarationNotificationsRead,
} from './notification.service';
import { AuditLogModel } from '../models/audit-log.model';
import { runMutation, type MutationSession } from '../utils/run-mutation';
import { effectiveOfficeDocumentOwnerId } from './office-document-owner.service';
import { isOfficeDocumentNotRequired } from './office-document-not-required-state.service';
import { emitWorkDeclarationChanged } from '../realtime/ingest.socket';
import { ensureDailyCapacity, getEffectiveWorkPolicy, type EffectiveWorkPolicy } from './work-policy.service';
import {
  applyOfficeDocumentBusinessCompletion,
  clearOfficeDocumentBusinessCompletion,
  appendOfficeDocumentManagementNote,
  updateOfficeDocumentBusinessCompletionValues,
} from './office-document-completion.service';
import { authorityLevel, hasOfficeChiefPowers, isSupervisor, worksAsSpecialist } from '../utils/roles';

const idOf = (value: any) => String(value?._id ?? value ?? '');
const isAdmin = (actor: AuthUser) => actor.role.code === 'ADMIN';
const isSpecialist = (actor: AuthUser) => actor.role.code === 'SPECIALIST';
const isDepartmentLeader = (actor: AuthUser) => actor.role.code === 'DEPARTMENT_LEADER';
const isSelfApprover = (actor: AuthUser) => ['ADMIN', 'OFFICE_CHIEF', 'COMMUNE_LEADER'].includes(actor.role.code);
// Org-wide roles that outrank the people they act on. A supervisor (I2) acts
// as an office chief on other people's work, never on their own (I3).
const actsOrgWide = (actor: AuthUser) => isSelfApprover(actor) || isSupervisor(actor.role);
// Higher-level org roles (OFFICE_CHIEF/COMMUNE_LEADER, and SUPERVISOR on
// others' work) may act on any work declaration/point adjustment in the org,
// at any stage, not only when they are the recorded currentApprover — they
// outrank whoever is currently set.
const isElevatedOverride = async (actor: AuthUser, ownerId: string, organizationId: string) => {
  if (!actsOrgWide(actor)) return false;
  if (isSupervisor(actor.role) && ownerId === actor.id) return false;
  if (!actor.organization || actor.organization !== organizationId) return false;
  const owner = await userRepository.findPublicById(ownerId);
  if (!owner) return false;
  return authorityLevel(actor.role) < Number((owner as any).role?.level);
};
const scheduleLocks = new Map<string, Promise<void>>();
type WorkMutationSession = MutationSession;

/**
 * Kept for existing callers; the runner lives in `utils/run-mutation.ts` (AD-45).
 * Standalone mongod still falls back to a non-transactional run unless MCP is enabled.
 */
export const runWorkDeclarationMutation = runMutation;

const withScheduleLock = async <T>(userId: string, operation: () => Promise<T>) => {
  const previous = scheduleLocks.get(userId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.then(() => undefined, () => undefined);
  scheduleLocks.set(userId, settled);
  try {
    return await current;
  } finally {
    if (scheduleLocks.get(userId) === settled) scheduleLocks.delete(userId);
  }
};

const ensureNoScheduleOverlap = async (
  organizationId: string,
  userId: string,
  workStartAt: Date,
  workEndAt: Date,
  excludeId?: string,
  session?: WorkMutationSession,
) => {
  const filter: Record<string, unknown> = {
    organization: organizationId,
    createdBy: userId,
    status: { $ne: 'CANCELLED' },
    workStartAt: { $lt: workEndAt },
    workEndAt: { $gt: workStartAt },
  };
  if (excludeId) filter._id = { $ne: excludeId };
  const overlapping = await WorkDeclarationModel.findOne(filter).session(session ?? null).select('_id title workStartAt workEndAt').lean();
  if (overlapping) {
    throw conflict('Khoảng thời gian này đang trùng với một công việc khác.', {
      workDeclarationId: idOf(overlapping),
      title: (overlapping as any).title,
      workStartAt: (overlapping as any).workStartAt,
      workEndAt: (overlapping as any).workEndAt,
    });
  }
};

const parsePagination = (query: Record<string, unknown>) => {
  const page = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const assertObjectId = (value: unknown, field: string) => {
  if (!value || typeof value !== 'string' || !isValidObjectId(value)) {
    throw badRequest(`${field} must be a valid ObjectId.`);
  }
  return value;
};

const normalizeText = (value: unknown, field: string, required = false) => {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} is required.`);
    return undefined;
  }
  if (typeof value !== 'string') throw badRequest(`${field} must be a string.`);
  const normalized = value.trim().slice(0, field === 'description' ? 10_000 : 1_000);
  if (required && !normalized) throw badRequest(`${field} is required.`);
  return normalized;
};

const expectedRevision = (body: Record<string, unknown>): number => {
  const revision = Number(body.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw badRequest('revision must be a positive integer.');
  }
  return revision;
};

const parseWorkDateTime = (value: unknown) => {
  const raw = String(value ?? '').trim();
  const vietnamTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)
    ? `${raw}:00+07:00`
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
      ? `${raw}+07:00`
      : raw;
  return new Date(vietnamTime);
};

const parseDeclarationPayload = (body: Record<string, unknown>) => {
  const title = normalizeText(body.title, 'title', true) as string;
  const description = normalizeText(body.description, 'description') ?? '';
  const workStartAt = parseWorkDateTime(body.workStartAt);
  const workEndAt = parseWorkDateTime(body.workEndAt);
  const declaredPoint = Number(body.declaredPoint);

  if (Number.isNaN(workStartAt.getTime())) throw badRequest('workStartAt must be a valid date.');
  if (Number.isNaN(workEndAt.getTime())) throw badRequest('workEndAt must be a valid date.');
  if (workEndAt <= workStartAt) throw badRequest('workEndAt must be after workStartAt.');
  if (!Number.isFinite(declaredPoint) || declaredPoint < 0) {
    throw badRequest('declaredPoint must be a non-negative number.');
  }

  return {
    title,
    description,
    workStartAt,
    workEndAt,
    durationMinutes: Math.max(1, Math.round((workEndAt.getTime() - workStartAt.getTime()) / 60_000)),
    declaredPoint,
  };
};

const parsePoint = (value: unknown, field: string) => {
  const point = Number(value);
  if (!Number.isFinite(point) || point < 0 || point > 1_000_000) {
    throw badRequest(`${field} must be a non-negative number.`);
  }
  return point;
};

const parseReworkCount = (value: unknown, field: string) => {
  const count = Number(value);
  if (!Number.isFinite(count) || !Number.isInteger(count) || count < 0) {
    throw badRequest(`${field} must be a non-negative integer.`);
  }
  return count;
};

const parseWorkSource = (value: unknown, assignedByLeader: boolean) => {
  if (assignedByLeader) return 'MANAGER_ASSIGNED';
  if (value === undefined || value === null || value === '') return 'SELF_REPORTED';
  if (value !== 'SELF_REPORTED') throw badRequest('workSource is managed by the server.');
  return 'SELF_REPORTED';
};

export const assertSourceDocumentCanBeLinked = (
  source: any,
  ownerId: string,
) => {
  if (effectiveOfficeDocumentOwnerId(source) !== ownerId) {
    throw forbidden('Nhiệm vụ nguồn không được giao cho người thực hiện đã chọn.');
  }
  if (source?.management?.businessCompletion?.completed === true) {
    throw conflict('Nhiệm vụ nguồn đã được xác nhận hoàn thành.');
  }
  if (isOfficeDocumentNotRequired(source)) {
    throw conflict('Nhiệm vụ nguồn đã được xác nhận không cần làm. Lãnh đạo cần khôi phục trước.');
  }
};

const ensureSameOrganization = (actor: AuthUser, entity: any) => {
  if (isAdmin(actor)) return;
  if (!actor.organization || idOf(entity.organization) !== actor.organization) {
    throw forbidden('Access denied.');
  }
};

const resolveDeclarationOwner = async (actor: AuthUser, assigneeId: unknown) => {
  if (assigneeId === undefined || assigneeId === null || assigneeId === '' || String(assigneeId) === actor.id) {
    let org = actor.organization;
    if (!org && isAdmin(actor)) {
      const firstDept = await DepartmentModel.findOne().select('organization').lean();
      org = firstDept ? idOf((firstDept as any).organization) : null;
    }
    if (!org) throw forbidden('User has no organization assigned.');
    return {
      id: actor.id,
      organization: org,
      department: actor.department,
      assignedByLeader: false,
    };
  }

  if (authorityLevel(actor.role) > 3) throw forbidden('Only leaders can assign work to another user.');
  const targetId = assertObjectId(assigneeId, 'assigneeId');
  const target = await userRepository.findPublicById(targetId);
  if (!target || (target as any).status !== 'ACTIVE') throw badRequest('assigneeId must reference an active user.');
  const targetRoleLevel = Number((target as any).role?.level);
  if (!Number.isFinite(targetRoleLevel) || (!isAdmin(actor) && !hasOfficeChiefPowers(actor.role) && actor.role.code !== 'COMMUNE_LEADER' && targetRoleLevel <= actor.role.level)) {
    throw forbidden('Work can only be assigned to a user with a lower role level.');
  }
  ensureSameOrganization(actor, target);

  const targetOrganization = idOf((target as any).organization);
  const targetDepartment = idOf((target as any).department) || null;
  if (!targetOrganization) throw badRequest('The selected user has no organization assigned.');
  if (isDepartmentLeader(actor) && (!actor.department || targetDepartment !== actor.department)) {
    throw forbidden('Department leaders can only assign work within their department.');
  }

  return {
    id: targetId,
    organization: targetOrganization,
    department: targetDepartment,
    assignedByLeader: true,
  };
};

const findEligibleUser = async (actor: AuthUser, userId: string) => {
  const user = await userRepository.findPublicById(userId);
  if (!user || (user as any).status !== 'ACTIVE') throw badRequest('approver must be an active user.');
  ensureSameOrganization(actor, user);
  return user;
};

const resolveSubmissionApprover = async (
  actor: AuthUser,
  approverId: unknown,
) => {
  if (isSelfApprover(actor)) return { approverId: actor.id, selfApproved: true, openToHigher: false };

  // A supervisor's own work goes up like a specialist's (I3).
  if (worksAsSpecialist(actor.role)) {
    // The business rule is deliberately not tied to a single department
    // leader: any higher-level user in the same organization may approve.
    return { approverId: null, selfApproved: false, openToHigher: true };
  }

  if (isDepartmentLeader(actor)) {
    let targetId = approverId ? assertObjectId(approverId, 'approverId') : '';
    if (!targetId) {
      const candidates = await userRepository.findAssignmentParticipants({
        organization: actor.organization,
        status: 'ACTIVE',
      });
      const defaultApprover = candidates.find((candidate: any) =>
        ['OFFICE_CHIEF', 'COMMUNE_LEADER'].includes(candidate.role?.code),
      ) ?? candidates.find((candidate: any) => isSupervisor(candidate.role));
      targetId = idOf(defaultApprover);
      if (!targetId) throw badRequest('Không có Chánh văn phòng hoặc Lãnh đạo xã để duyệt công việc.');
    }
    const target = await findEligibleUser(actor, targetId);
    if (!hasOfficeChiefPowers((target as any).role) && (target as any).role?.code !== 'COMMUNE_LEADER') {
      throw badRequest('Department leaders must submit to an OFFICE_CHIEF or COMMUNE_LEADER.');
    }
    return { approverId: targetId, selfApproved: false, openToHigher: false };
  }

  if (actor.role.code === 'OFFICE_CHIEF') {
    const targetId = assertObjectId(approverId, 'approverId');
    const target = await findEligibleUser(actor, targetId);
    if ((target as any).role?.code !== 'COMMUNE_LEADER') {
      throw badRequest('Office chiefs must submit to a COMMUNE_LEADER when self approval is disabled.');
    }
    return { approverId: targetId, selfApproved: false, openToHigher: false };
  }

  throw forbidden('Your role cannot submit work declarations.');
};

const findHigherLevelApprovers = async (actor: AuthUser) => {
  if (!actor.organization) return [] as any[];
  const users = await userRepository.findAssignmentParticipants({
    organization: actor.organization,
    status: 'ACTIVE',
  });
  return users.filter((user: any) => {
    if (String(user._id) === actor.id) return false;
    if (hasOfficeChiefPowers(user.role) || user.role?.code === 'COMMUNE_LEADER') return true;
    return user.role?.code === 'DEPARTMENT_LEADER'
      && actor.department
      && idOf(user.department) === actor.department;
  });
};

const canApproveOpenRequest = async (actor: AuthUser, declaration: any) => {
  if (!(declaration.approval?.openToHigher)) return false;
  if (isAdmin(actor)) return false;
  if (!actor.organization || actor.organization !== idOf(declaration.organization)) return false;
  const owner = await userRepository.findPublicById(idOf(declaration.createdBy));
  if (!owner || idOf(owner) === actor.id) return false;
  if (authorityLevel(actor.role) >= Number((owner as any).role?.level)) return false;
  if (hasOfficeChiefPowers(actor.role) || actor.role.code === 'COMMUNE_LEADER') return true;
  return actor.role.code === 'DEPARTMENT_LEADER'
    && Boolean(actor.department)
    && idOf((owner as any).department) === actor.department;
};

const ensureForwardTarget = async (actor: AuthUser, targetId: string) => {
  const target = await findEligibleUser(actor, targetId);
  if (targetId === actor.id) throw badRequest('Cannot forward to yourself.');
  const targetRole = (target as any).role?.code;

  if (isDepartmentLeader(actor) && (hasOfficeChiefPowers(targetRole) || targetRole === 'COMMUNE_LEADER')) return target;
  if (hasOfficeChiefPowers(actor.role) && targetRole === 'COMMUNE_LEADER') return target;
  throw forbidden('The selected approver is not a valid higher-level approver.');
};

const ensureDeclarationAccess = (actor: AuthUser, declaration: any) => {
  ensureSameOrganization(actor, declaration);
  if (isAdmin(actor)) return;
  if (idOf(declaration.createdBy) === actor.id || idOf(declaration.approval?.currentApprover) === actor.id) return;
  if (isDepartmentLeader(actor) && actor.department && idOf(declaration.department) === actor.department) return;
  if (hasOfficeChiefPowers(actor.role) || actor.role.code === 'COMMUNE_LEADER') return;
  throw forbidden('Access denied.');
};

const reload = async (id: string) => {
  const declaration = await workDeclarationRepository.findById(id);
  if (!declaration) throw notFound('Work declaration not found.');
  return declaration;
};

const createAudit = (
  actor: AuthUser,
  action: string,
  declaration: any,
  metadata: Record<string, unknown> = {},
  session?: WorkMutationSession,
) => {
  const entry = {
    actor: actor.id,
    action,
    entityModel: 'WorkDeclaration',
    entityId: declaration._id,
    organization: declaration.organization,
    department: declaration.department,
    metadata,
  };
  return session
    ? AuditLogModel.create([entry], { session }).then(([created]) => created)
    : AuditLogModel.create(entry);
};

const loadCurrentForMutation = async (
  actor: AuthUser,
  declarationId: string,
  revision: number,
  session: WorkMutationSession,
) => {
  const declaration = await WorkDeclarationModel.findById(declarationId).session(session);
  if (!declaration) throw notFound('Work declaration not found.');
  ensureDeclarationAccess(actor, declaration);
  if (Number((declaration as any).revision) !== revision) {
    throw conflict('Khai báo đã thay đổi. Hãy tải lại dữ liệu mới nhất.', {
      revision: Number((declaration as any).revision),
    });
  }
  return declaration;
};

const saveRevisioned = async (declaration: any, session: WorkMutationSession) => {
  declaration.revision = Number(declaration.revision ?? 1) + 1;
  await declaration.save({ session: session ?? undefined });
};

/**
 * Post-commit side effect (realtime push, closing read reminders): the write
 * already committed, so a failure here is logged and never thrown — otherwise
 * the caller would see an error for a write that happened (an MCP call would
 * end `UNKNOWN_OUTCOME`, AD-43).
 */
const afterCommit = async (step: string, work: () => unknown) => {
  try {
    await work();
  } catch (error) {
    console.error('Work declaration post-commit step failed:', { step, message: (error as Error)?.message });
  }
};

const emitDeclarationChanged = (declaration: any) => {
  const organizationId = idOf(declaration.organization);
  if (!organizationId) return;
  try {
    emitWorkDeclarationChanged(organizationId, {
      id: idOf(declaration._id),
      status: declaration.status,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Work declaration post-commit step failed:', { step: 'emit', message: (error as Error)?.message });
  }
};

// ---------------------------------------------------------------------------
// Action checks shared by the mutations below and by the MCP preview (AD-42):
// one copy of each permission/state rule, so a preview refuses exactly what
// the web refuses, with the same error, and writes nothing.
// ---------------------------------------------------------------------------

const assertPendingApprovalDecision = async (actor: AuthUser, current: any) => {
  if (current.status !== 'PENDING_APPROVAL') throw conflict('Work declaration is not pending approval.');
  if (idOf(current.approval?.currentApprover) !== actor.id && !(await canApproveOpenRequest(actor, current))) throw forbidden('You are not an eligible approver.');
};

const assertCurrentApproverOrElevated = async (actor: AuthUser, current: any, approverId: unknown, message: string) => {
  if (idOf(approverId) !== actor.id
    && !(await isElevatedOverride(actor, idOf(current.createdBy), idOf(current.organization)))) {
    throw forbidden(message);
  }
};

const assertCanForwardDeclaration = async (actor: AuthUser, current: any, targetId: string) => {
  if (!['PENDING_APPROVAL', 'PENDING_COMPLETION'].includes(current.status)) throw conflict('Work declaration is not pending approval.');
  await assertCurrentApproverOrElevated(actor, current, current.approval?.currentApprover, 'You are not the current approver.');
  return ensureForwardTarget(actor, targetId);
};

const assertPendingCompletionDecision = async (actor: AuthUser, current: any) => {
  if (current.status !== 'PENDING_COMPLETION') throw conflict('Work result is not pending confirmation.');
  await assertCurrentApproverOrElevated(actor, current, current.approval?.currentApprover, 'You are not the current approver.');
};

const assertPendingPointAdjustmentDecision = async (actor: AuthUser, current: any) => {
  const adjustment = current.pointAdjustment;
  if (adjustment?.status !== 'PENDING') throw conflict('Point adjustment is not pending approval.');
  await assertCurrentApproverOrElevated(actor, current, adjustment.currentApprover, 'You are not the current point adjustment approver.');
  return adjustment;
};

const resolvePointAdjustmentDecision = (adjustment: any, body: Record<string, unknown>) => {
  const hasPointDecision = adjustment.requestedPoint !== null && adjustment.requestedPoint !== undefined;
  const hasReworkDecision = adjustment.requestedReworkCount !== null && adjustment.requestedReworkCount !== undefined;
  const approvedPoint = hasPointDecision
    ? (body.approvedPoint === undefined ? parsePoint(adjustment.requestedPoint, 'requestedPoint') : parsePoint(body.approvedPoint, 'approvedPoint'))
    : null;
  const approvedReworkCount = hasReworkDecision
    ? (body.approvedReworkCount === undefined ? parseReworkCount(adjustment.requestedReworkCount, 'requestedReworkCount') : parseReworkCount(body.approvedReworkCount, 'approvedReworkCount'))
    : null;
  return { hasPointDecision, hasReworkDecision, approvedPoint, approvedReworkCount };
};

const parseScheduleBody = (body: Record<string, unknown>) => {
  const workStartAt = parseWorkDateTime(body.workStartAt);
  const workEndAt = parseWorkDateTime(body.workEndAt);
  if (Number.isNaN(workStartAt.getTime())) throw badRequest('workStartAt must be a valid date.');
  if (Number.isNaN(workEndAt.getTime())) throw badRequest('workEndAt must be a valid date.');
  if (workEndAt <= workStartAt) throw badRequest('workEndAt must be after workStartAt.');
  return { workStartAt, workEndAt };
};

const assertCanReschedule = async (
  actor: AuthUser,
  current: any,
  declarationId: string,
  workStartAt: Date,
  workEndAt: Date,
  session?: WorkMutationSession,
) => {
  const status = String(current.status);
  if (!['DRAFT', 'RETURNED', 'APPROVED', 'PENDING_COMPLETION', 'COMPLETED'].includes(status)) {
    throw conflict('Cancelled or pending-approval work cannot be rescheduled.');
  }
  // Work that already reached the completion stage carries settled KPI, so
  // only a leader may correct its schedule — typically when the specialist
  // did the work on time but declared it late.
  const ownerId = idOf(current.createdBy);
  if (
    ['PENDING_COMPLETION', 'COMPLETED'].includes(status)
    && (isSpecialist(actor) || (isSupervisor(actor.role) && ownerId === actor.id))
  ) {
    throw forbidden('Only a leader can reschedule work that is already completed.');
  }
  const organization = idOf(current.organization);
  const policy = await getEffectiveWorkPolicy(organization);
  await ensureNoScheduleOverlap(organization, ownerId, workStartAt, workEndAt, declarationId, session);
  await ensureDailyCapacity(organization, ownerId, workStartAt, workEndAt, policy, declarationId, session);
  return { status, ownerId, organization };
};

const assertCanCancel = (actor: AuthUser, current: any) => {
  const isCreator = idOf(current.createdBy) === actor.id;
  const isAssignee = idOf(current.assignedTo) === actor.id;
  const isAssignedBy = idOf(current.assignedBy) === actor.id;
  if (!isCreator && !isAssignee && !isAssignedBy && !isAdmin(actor)) throw forbidden('Only the creator or assignee can cancel this declaration.');
  if (!['DRAFT', 'RETURNED', 'PENDING_APPROVAL'].includes(current.status)) throw conflict('Approved declarations cannot be cancelled.');
};

export type WorkDeclarationPreviewAction =
  | 'reschedule'
  | 'cancel'
  | 'approve'
  | 'return'
  | 'forward'
  | 'confirmCompletion'
  | 'returnCompletion'
  | 'approvePointAdjustment'
  | 'rejectPointAdjustment'
  | 'forwardPointAdjustment';

/**
 * Read-only dry run of a leader action for the MCP preview (AD-42): parses
 * the body and runs the same checks, in the same order and with the same
 * errors, as the matching service below (except the `revision` CAS, which the
 * confirm step carries). Returns the populated declaration plus what the
 * action resolves (forward target, point decision, new schedule). Writes
 * nothing.
 */
export const previewWorkDeclarationActionService = async (
  actor: AuthUser,
  id: unknown,
  action: WorkDeclarationPreviewAction,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const schedule = action === 'reschedule' ? parseScheduleBody(body) : null;
  const targetId = action === 'forward' || action === 'forwardPointAdjustment' ? assertObjectId(body.approverId, 'approverId') : null;
  if (['return', 'forward', 'returnCompletion', 'rejectPointAdjustment', 'forwardPointAdjustment'].includes(action)) normalizeText(body.note, 'note', true);
  else normalizeText(body.note, 'note');

  const current: any = await reload(declarationId);
  ensureDeclarationAccess(actor, current);
  let target: any = null;
  let decision: { approvedPoint: number | null; approvedReworkCount: number | null } | null = null;
  switch (action) {
    case 'reschedule':
      await assertCanReschedule(actor, current, declarationId, schedule!.workStartAt, schedule!.workEndAt);
      break;
    case 'cancel':
      assertCanCancel(actor, current);
      break;
    case 'approve':
    case 'return':
      await assertPendingApprovalDecision(actor, current);
      break;
    case 'forward':
      target = await assertCanForwardDeclaration(actor, current, targetId!);
      break;
    case 'confirmCompletion':
    case 'returnCompletion':
      await assertPendingCompletionDecision(actor, current);
      break;
    case 'approvePointAdjustment': {
      const adjustment = await assertPendingPointAdjustmentDecision(actor, current);
      const resolved = resolvePointAdjustmentDecision(adjustment, body);
      decision = { approvedPoint: resolved.approvedPoint, approvedReworkCount: resolved.approvedReworkCount };
      break;
    }
    case 'rejectPointAdjustment':
      await assertPendingPointAdjustmentDecision(actor, current);
      break;
    case 'forwardPointAdjustment':
      await assertPendingPointAdjustmentDecision(actor, current);
      target = await ensureForwardTarget(actor, targetId!);
      break;
    default:
      throw badRequest('Unknown action.');
  }
  return { data: current, target, decision, schedule };
};

export const listWorkDeclarationsService = async (actor: AuthUser, query: Record<string, unknown>) => {
  const { page, limit, skip } = parsePagination(query);
  const filter: Record<string, unknown> = {};
  const conditions: Record<string, unknown>[] = [];

  if (!isAdmin(actor)) {
    if (!actor.organization) throw forbidden('User has no organization assigned.');
    filter.organization = actor.organization;
  }

  if (isSpecialist(actor)) {
    filter.createdBy = actor.id;
  } else if (isDepartmentLeader(actor)) {
    if (!actor.department) throw forbidden('Department leader has no department assigned.');
    conditions.push({
      $or: [
        { department: actor.department },
        { createdBy: actor.id },
        { 'approval.currentApprover': actor.id },
        // Specialist declarations deliberately have no single approver. A
        // department leader remains eligible even when the specialist is in
        // another department of the same organization.
        ...(query.pendingForMe === 'true'
          ? [{ 'approval.openToHigher': true, department: actor.department }]
          : []),
      ],
    });
  }

  if (query.status) filter.status = String(query.status);
  if (query.mine === 'true') filter.createdBy = actor.id;
  if (query.pendingForMe === 'true') {
    const canReviewOpenRequests = isAdmin(actor) || authorityLevel(actor.role) < 4;
    const pendingOr: Record<string, unknown>[] = [{ 'approval.currentApprover': actor.id }];
    if (canReviewOpenRequests) pendingOr.push({ 'approval.openToHigher': true });
    // OFFICE_CHIEF/COMMUNE_LEADER outrank everyone, so they can act on any
    // pending item org-wide even when someone else is the recorded
    // currentApprover (see isElevatedOverride).
    if (actsOrgWide(actor)) pendingOr.push({ status: { $in: ['PENDING_APPROVAL', 'PENDING_COMPLETION'] } });
    conditions.push({ $or: pendingOr });
  }
  if (query.approvalActionByMe) {
    const action = String(query.approvalActionByMe);
    if (!['APPROVED', 'RETURNED'].includes(action)) throw badRequest('approvalActionByMe is invalid.');
    conditions.push({
      'approval.history': {
        $elemMatch: { actor: actor.id, action },
      },
    });
  }

  const search = normalizeText(query.search, 'search');
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    conditions.push({ $or: [{ title: regex }, { description: regex }] });
  }
  if (conditions.length) filter.$and = conditions;

  const [data, total, draft, pendingApproval, returned, approved] = await Promise.all([
    workDeclarationRepository.findMany(filter, skip, limit),
    workDeclarationRepository.count(filter),
    workDeclarationRepository.count({ ...filter, status: 'DRAFT' }),
    workDeclarationRepository.count({ ...filter, status: 'PENDING_APPROVAL' }),
    workDeclarationRepository.count({ ...filter, status: 'RETURNED' }),
    workDeclarationRepository.count({ ...filter, status: 'APPROVED' }),
  ]);

  return {
    data,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    summary: { total, draft, pendingApproval, returned, approved },
  };
};

export const listAssignmentParticipantsService = async (actor: AuthUser, query: Record<string, unknown>) => {
  const requestedDepartment = query.departmentId
    ? assertObjectId(query.departmentId, 'departmentId')
    : null;
  const filter: Record<string, unknown> = { status: 'ACTIVE' };

  if (isAdmin(actor)) {
    if (requestedDepartment) filter.department = requestedDepartment;
  } else {
    if (!actor.organization) throw forbidden('User has no organization assigned.');
    filter.organization = actor.organization;

    if (isSpecialist(actor)) {
      filter._id = actor.id;
    } else if (isDepartmentLeader(actor)) {
      if (!actor.department) throw forbidden('Department leader has no department assigned.');
      if (requestedDepartment && requestedDepartment !== actor.department) throw forbidden('Access denied.');
      filter.department = actor.department;
    } else if (requestedDepartment) {
      const department = await DepartmentModel.findById(requestedDepartment).select('organization');
      if (!department || idOf((department as any).organization) !== actor.organization) {
        throw badRequest('departmentId must belong to your organization.');
      }
      filter.department = requestedDepartment;
    }
  }

  const users = await userRepository.findAssignmentParticipants(filter);
  return {
    data: users.map((user: any) => ({
      _id: String(user._id),
      fullName: user.fullName,
      position: user.position ?? null,
      avatarUrl: user.avatarUrl ?? null,
      role: user.role
        ? {
            _id: String(user.role._id),
            code: user.role.code,
            name: user.role.name,
            level: user.role.level,
          }
        : null,
      department: user.department
        ? {
            _id: String(user.department._id),
            name: user.department.name,
            code: user.department.code,
          }
        : null,
    })),
  };
};

export const getWorkDeclarationService = async (actor: AuthUser, id: unknown) => {
  const declarationId = assertObjectId(id, 'id');
  const declaration = await reload(declarationId);
  ensureDeclarationAccess(actor, declaration);
  return { data: declaration };
};

/** Validation and permission checks of a create, before any write (shared with the MCP assignment preview). */
const prepareWorkDeclarationCreate = async (actor: AuthUser, body: Record<string, unknown>) => {
  const payload = parseDeclarationPayload(body);
  const rawAssigneeIds = Array.isArray(body.assigneeIds)
    ? body.assigneeIds
    : [body.assigneeId];
  if (!rawAssigneeIds.length || rawAssigneeIds.length > 50) {
    throw badRequest('assigneeIds must contain from 1 to 50 users.');
  }
  const owners = await Promise.all(rawAssigneeIds.map((assigneeId) => resolveDeclarationOwner(actor, assigneeId)));
  const uniqueOwners = owners.filter((owner, index) => owners.findIndex((item) => item.id === owner.id) === index);
  let sourceDocument: string | null = null;
  if (body.sourceDocument !== undefined && body.sourceDocument !== null && body.sourceDocument !== '') {
    if (uniqueOwners.length !== 1) {
      throw badRequest('Một nhiệm vụ nguồn chỉ được liên kết với một người thực hiện.');
    }
    sourceDocument = assertObjectId(body.sourceDocument, 'sourceDocument');
    const source: any = await OfficeDocumentContextModel.findOne({
      _id: sourceDocument,
      organizationId: uniqueOwners[0].organization,
      pageType: 'incoming',
    }).select('_id management.assignment management.assignmentMode management.updatedBy management.businessCompletion management.notRequired statusSync.completed statusSync.processing');
    if (!source) throw notFound('Source document not found.');
    assertSourceDocumentCanBeLinked(source, uniqueOwners[0].id);
  }
  return { payload, uniqueOwners, sourceDocument };
};

/**
 * Read-only dry run of an assignment for the MCP preview (AD-42): the same
 * validation, permission, source-task, overlap and daily-capacity checks as
 * `createWorkDeclarationService`, with the same errors; returns the
 * recipients (public user records), the parsed work and the source task.
 * Writes nothing.
 */
export const previewWorkDeclarationAssignmentService = async (actor: AuthUser, body: Record<string, unknown>) => {
  const { payload, uniqueOwners, sourceDocument } = await prepareWorkDeclarationCreate(actor, body);
  if (sourceDocument) {
    const duplicate = await WorkDeclarationModel.findOne({ sourceDocument, status: { $ne: 'CANCELLED' } }).select('_id status').lean();
    if (duplicate) {
      throw conflict('Nhiệm vụ nguồn đã được liên kết với một công việc khác.', {
        workDeclarationId: idOf(duplicate),
        status: (duplicate as any).status,
      });
    }
  }
  const recipients = [] as any[];
  for (const owner of uniqueOwners) {
    const policy = await getEffectiveWorkPolicy(owner.organization);
    await ensureNoScheduleOverlap(owner.organization, owner.id, payload.workStartAt, payload.workEndAt);
    await ensureDailyCapacity(owner.organization, owner.id, payload.workStartAt, payload.workEndAt, policy);
    recipients.push(await userRepository.findPublicById(owner.id));
  }
  return { payload, sourceDocument, recipients };
};

/**
 * What an assignment depends on for each recipient (AD-53 fingerprint):
 * `{id, status, organization, department}` as stored now; a missing user is
 * `status: null`. A recipient locked or moved after the preview changes it.
 */
export const readAssignmentRecipientStatesService = async (ids: readonly string[]) => Promise.all(ids.map(async (id) => {
  const user: any = isValidObjectId(id) ? await userRepository.findById(id).select('_id status organization department').lean() : null;
  return {
    id: String(id),
    status: user ? String(user.status ?? '') : null,
    organization: user ? idOf(user.organization) || null : null,
    department: user ? idOf(user.department) || null : null,
  };
}));

export const createWorkDeclarationService = async (actor: AuthUser, body: Record<string, unknown>) => {
  const { payload, uniqueOwners, sourceDocument } = await prepareWorkDeclarationCreate(actor, body);
  const now = new Date();
  const lockOwners = [...uniqueOwners].sort((left, right) => left.id.localeCompare(right.id));
  const createAll = async (index: number): Promise<any[]> => {
    if (index >= lockOwners.length) {
      return runWorkDeclarationMutation(async (session) => {
        const created = [] as any[];
        for (const owner of uniqueOwners) {
          if (sourceDocument) {
            const duplicate = await WorkDeclarationModel.findOne({
              sourceDocument,
              status: { $ne: 'CANCELLED' },
            })
              .session(session ?? null)
              .select('_id status')
              .lean();
            if (duplicate) {
              throw conflict('Nhiệm vụ nguồn đã được liên kết với một công việc khác.', {
                workDeclarationId: idOf(duplicate),
                status: (duplicate as any).status,
              });
            }
          }
          const policy = await getEffectiveWorkPolicy(owner.organization);
          await ensureNoScheduleOverlap(owner.organization, owner.id, payload.workStartAt, payload.workEndAt, undefined, session);
          await ensureDailyCapacity(owner.organization, owner.id, payload.workStartAt, payload.workEndAt, policy, undefined, session);
          const workSource = parseWorkSource(body.workSource, owner.assignedByLeader);
          const [item] = await WorkDeclarationModel.create([{
            ...payload, organization: owner.organization, department: owner.department, createdBy: owner.id,
            assignedBy: owner.assignedByLeader ? actor.id : null, workSource,
            sourceDocument, revision: 1, status: owner.assignedByLeader ? 'APPROVED' : 'DRAFT',
            approval: owner.assignedByLeader ? {
              currentApprover: actor.id, openToHigher: false, submittedAt: now, approvedAt: now,
              history: [{ action: 'APPROVED', actor: actor.id, fromApprover: actor.id, toApprover: owner.id, note: 'Công việc được giao trực tiếp.', actedAt: now }],
            } : undefined,
          }], { session: session ?? undefined });
          await createAudit(actor, owner.assignedByLeader ? 'WORK_DECLARATION_ASSIGNED' : 'WORK_DECLARATION_CREATED', item, {
            declaredPoint: payload.declaredPoint, sourceDocument, assigneeId: owner.id, revision: 1,
          }, session);
          if (owner.assignedByLeader) {
            await enqueueWorkDeclarationNotification({ session, recipient: owner.id, actor: actor.id, type: 'WORK_DECLARATION_APPROVED', title: 'Công việc được giao', message: item.title, entityId: String(item._id), organizationId: owner.organization, revision: 1 });
          }
          created.push(item);
        }
        return created;
      });
    }
    return withScheduleLock(lockOwners[index].id, () => createAll(index + 1));
  };
  const declarations = await createAll(0);
  declarations.forEach(emitDeclarationChanged);
  const data = await Promise.all(declarations.map((item) => reload(String(item._id))));
  return { data: data[0], meta: { created: data.length, ids: data.map((item: any) => String(item._id)) } };
};

/**
 * Creates many distinct declarations in one call — each row carries its own
 * title, schedule, point and assignee. This is the "nhập việc hàng loạt" case
 * where a leader types up a whole department's work, as opposed to
 * createWorkDeclarationService which copies one work item to several people.
 */
export const createWorkDeclarationsBatchService = async (actor: AuthUser, body: Record<string, unknown>) => {
  const rawItems = Array.isArray(body.items) ? body.items : null;
  if (!rawItems || !rawItems.length || rawItems.length > 50) {
    throw badRequest('items must contain from 1 to 50 work declarations.');
  }

  // Validate and resolve everything up front so a bad row rejects the whole
  // batch before any write happens.
  const rows = await Promise.all(rawItems.map(async (raw: any, index: number) => {
    if (!raw || typeof raw !== 'object') throw badRequest(`items[${index}] must be an object.`);
    let payload;
    try {
      payload = parseDeclarationPayload(raw);
    } catch (error) {
      throw badRequest(`items[${index}]: ${(error as Error).message}`);
    }
    const owner = await resolveDeclarationOwner(actor, raw.assigneeId);
    return { payload, owner };
  }));

  const now = new Date();
  const lockOwnerIds = [...new Set(rows.map((row) => row.owner.id))].sort((left, right) => left.localeCompare(right));
  const createAll = async (index: number): Promise<any[]> => {
    if (index >= lockOwnerIds.length) {
      return runWorkDeclarationMutation(async (session) => {
        const created = [] as any[];
        for (const { payload, owner } of rows) {
          const policy = await getEffectiveWorkPolicy(owner.organization);
          await ensureNoScheduleOverlap(owner.organization, owner.id, payload.workStartAt, payload.workEndAt, undefined, session);
          await ensureDailyCapacity(owner.organization, owner.id, payload.workStartAt, payload.workEndAt, policy, undefined, session);
          const [item] = await WorkDeclarationModel.create([{
            ...payload, organization: owner.organization, department: owner.department, createdBy: owner.id,
            assignedBy: owner.assignedByLeader ? actor.id : null,
            workSource: owner.assignedByLeader ? 'MANAGER_ASSIGNED' : 'SELF_REPORTED',
            sourceDocument: null, revision: 1, status: owner.assignedByLeader ? 'APPROVED' : 'DRAFT',
            approval: owner.assignedByLeader ? {
              currentApprover: actor.id, openToHigher: false, submittedAt: now, approvedAt: now,
              history: [{ action: 'APPROVED', actor: actor.id, fromApprover: actor.id, toApprover: owner.id, note: 'Công việc được giao trực tiếp.', actedAt: now }],
            } : undefined,
          }], { session: session ?? undefined });
          await createAudit(actor, owner.assignedByLeader ? 'WORK_DECLARATION_ASSIGNED' : 'WORK_DECLARATION_CREATED', item, {
            declaredPoint: payload.declaredPoint, assigneeId: owner.id, batch: true, revision: 1,
          }, session);
          if (owner.assignedByLeader) {
            await enqueueWorkDeclarationNotification({
              session, recipient: owner.id, actor: actor.id, type: 'WORK_DECLARATION_APPROVED',
              title: 'Công việc được giao', message: item.title, entityId: String(item._id),
              organizationId: owner.organization, revision: 1,
            });
          }
          created.push(item);
        }
        return created;
      });
    }
    return withScheduleLock(lockOwnerIds[index], () => createAll(index + 1));
  };

  const declarations = await createAll(0);
  declarations.forEach(emitDeclarationChanged);
  const data = await Promise.all(declarations.map((item) => reload(String(item._id))));
  return { data, meta: { created: data.length, ids: data.map((item: any) => String(item._id)) } };
};

export const updateWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const payload = parseDeclarationPayload(body);
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    if (idOf((current as any).createdBy) !== actor.id) throw forbidden('Only the creator can update this declaration.');
    if (!['DRAFT', 'RETURNED'].includes((current as any).status)) throw conflict('Only draft or returned declarations can be updated.');
    const ownerId = idOf((current as any).createdBy);
    const organization = idOf((current as any).organization);
    const policy = await getEffectiveWorkPolicy(organization);
    await ensureNoScheduleOverlap(organization, ownerId, payload.workStartAt, payload.workEndAt, declarationId, session);
    await ensureDailyCapacity(organization, ownerId, payload.workStartAt, payload.workEndAt, policy, declarationId, session);
    Object.assign(current, payload);
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_UPDATED', current, { declaredPoint: payload.declaredPoint, revision: current.revision }, session);
    return current;
  });
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const rescheduleWorkDeclarationService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const { workStartAt, workEndAt } = parseScheduleBody(body);

  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    const { status, ownerId, organization } = await assertCanReschedule(actor, current, declarationId, workStartAt, workEndAt, session);
    const previousStartAt = (current as any).workStartAt;
    const previousEndAt = (current as any).workEndAt;
    Object.assign(current, { workStartAt, workEndAt, durationMinutes: Math.max(1, Math.round((workEndAt.getTime() - workStartAt.getTime()) / 60_000)) });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_RESCHEDULED', current, {
      workStartAt, workEndAt, previousStartAt, previousEndAt, status, revision: current.revision,
    }, session);
    if (ownerId !== actor.id) {
      await enqueueWorkDeclarationNotification({
        session, recipient: ownerId, actor: actor.id, type: 'WORK_DECLARATION_RESCHEDULED',
        title: 'Thời gian công việc đã được điều chỉnh', message: (current as any).title,
        entityId: declarationId, organizationId: organization, revision: current.revision,
        metadata: { workStartAt, workEndAt, previousStartAt, previousEndAt },
      });
    }
    return current;
  });
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const submitWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    if (idOf((current as any).createdBy) !== actor.id) throw forbidden('Only the creator can submit this declaration.');
    if (!['DRAFT', 'RETURNED'].includes((current as any).status)) throw conflict('Only draft or returned declarations can be submitted.');
    const { approverId, selfApproved, openToHigher } = await resolveSubmissionApprover(actor, body.approverId);
    const now = new Date();
    const note = normalizeText(body.note, 'note') ?? null;
    const history = [...((current as any).approval?.history ?? [])];
    history.push({ action: 'SUBMITTED', actor: actor.id, fromApprover: null, toApprover: approverId, note, actedAt: now });
    if (selfApproved) {
      history.push({ action: 'SELF_APPROVED', actor: actor.id, fromApprover: actor.id, toApprover: actor.id, note, actedAt: now });
      Object.assign(current, { status: 'APPROVED', approval: { currentApprover: actor.id, openToHigher: false, submittedAt: now, approvedAt: now, returnedAt: null, history } });
      await saveRevisioned(current, session);
      await createAudit(actor, 'WORK_DECLARATION_SELF_APPROVED', current, { note, revision: current.revision }, session);
    } else {
      Object.assign(current, { status: 'PENDING_APPROVAL', approval: { currentApprover: approverId, openToHigher, submittedAt: now, approvedAt: null, returnedAt: null, history } });
      await saveRevisioned(current, session);
      await createAudit(actor, 'WORK_DECLARATION_SUBMITTED', current, { approverId, openToHigher, note, revision: current.revision }, session);
      const recipients = approverId ? [{ _id: approverId }] : await findHigherLevelApprovers(actor);
      await Promise.all(recipients.map((recipient: any) => enqueueWorkDeclarationNotification({ session, recipient: idOf(recipient), actor: actor.id, type: 'WORK_DECLARATION_SUBMITTED', title: 'Có công việc chờ duyệt', message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision })));
    }
    return current;
  });
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const approveWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const note = normalizeText(body.note, 'note') ?? null;
  const editableFields = ['title', 'description', 'workStartAt', 'workEndAt', 'declaredPoint'] as const;
  const hasEdits = editableFields.some((field) => Object.prototype.hasOwnProperty.call(body, field));
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    await assertPendingApprovalDecision(actor, current);
    const editedPayload = hasEdits ? parseDeclarationPayload({
      title: body.title ?? (current as any).title, description: body.description ?? (current as any).description,
      workStartAt: body.workStartAt ?? (current as any).workStartAt, workEndAt: body.workEndAt ?? (current as any).workEndAt,
      declaredPoint: body.declaredPoint ?? (current as any).declaredPoint,
    }) : null;
    const ownerId = idOf((current as any).createdBy);
    const organization = idOf((current as any).organization);
    const now = new Date();
    if (editedPayload) {
      const policy = await getEffectiveWorkPolicy(organization);
      await ensureNoScheduleOverlap(organization, ownerId, editedPayload.workStartAt, editedPayload.workEndAt, declarationId, session);
      await ensureDailyCapacity(organization, ownerId, editedPayload.workStartAt, editedPayload.workEndAt, policy, declarationId, session);
      Object.assign(current, editedPayload);
    }
    current.status = 'APPROVED'; current.approval.currentApprover = actor.id; current.approval.openToHigher = false; current.approval.approvedAt = now;
    current.approval.history.push({ action: 'APPROVED', actor: actor.id, fromApprover: actor.id, toApprover: null, note, actedAt: now });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_APPROVED', current, { note, editedFields: hasEdits ? editableFields.filter((field) => Object.prototype.hasOwnProperty.call(body, field)) : [], revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: ownerId, actor: actor.id, type: 'WORK_DECLARATION_APPROVED', title: 'Công việc đã được duyệt', message: current.title, entityId: declarationId, organizationId: organization, revision: current.revision });
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const returnWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const note = normalizeText(body.note, 'note', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    await assertPendingApprovalDecision(actor, current);
    const now = new Date(); const ownerId = idOf(current.createdBy); const organization = idOf(current.organization);
    current.status = 'RETURNED'; current.approval.currentApprover = null; current.approval.openToHigher = false; current.approval.returnedAt = now;
    current.approval.history.push({ action: 'RETURNED', actor: actor.id, fromApprover: actor.id, toApprover: ownerId, note, actedAt: now });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_RETURNED', current, { note, revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: ownerId, actor: actor.id, type: 'WORK_DECLARATION_RETURNED', title: 'Công việc cần bổ sung', message: current.title, entityId: declarationId, organizationId: organization, revision: current.revision, metadata: { note } });
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const forwardWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const targetId = assertObjectId(body.approverId, 'approverId');
  const note = normalizeText(body.note, 'note', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    await assertCanForwardDeclaration(actor, current, targetId);
    const now = new Date();
    current.approval.currentApprover = targetId;
    current.approval.history.push({ action: 'FORWARDED', actor: actor.id, fromApprover: actor.id, toApprover: targetId, note, actedAt: now });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_FORWARDED', current, { targetId, note, revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: targetId, actor: actor.id, type: 'WORK_DECLARATION_FORWARDED', title: 'Công việc được chuyển duyệt', message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision, metadata: { note } });
    return current;
  });
  await afterCommit('mark-read', () => markWorkDeclarationNotificationsRead(actor.id, declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const requestWorkDeclarationPointAdjustmentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const hasPoint = body.requestedPoint !== undefined && body.requestedPoint !== null && body.requestedPoint !== '';
  const hasRework = body.requestedReworkCount !== undefined && body.requestedReworkCount !== null && body.requestedReworkCount !== '';
  if (!hasPoint && !hasRework) throw badRequest('Provide requestedPoint and/or requestedReworkCount.');
  const requestedPoint = hasPoint ? parsePoint(body.requestedPoint, 'requestedPoint') : null;
  const requestedReworkCount = hasRework ? parseReworkCount(body.requestedReworkCount, 'requestedReworkCount') : null;
  const reason = normalizeText(body.reason, 'reason', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    if (idOf(current.createdBy) !== actor.id) throw forbidden('Only the assignee can request a point adjustment.');
    if (!['APPROVED', 'COMPLETED'].includes(current.status)) {
      throw conflict('Only active approved or completed work can request an adjustment.');
    }
    if (current.pointAdjustment?.status === 'PENDING') throw conflict('A point adjustment is already pending.');

    const now = new Date();
    const approverId = current.workSource === 'MANAGER_ASSIGNED' && current.assignedBy
      ? idOf(current.assignedBy)
      : idOf(current.approval?.currentApprover);
    if (!approverId) throw conflict('Work declaration has no eligible approver for a complaint.');
    const history = [...(current.pointAdjustment?.history ?? [])];
    history.push({
      action: 'REQUESTED', actor: actor.id, fromApprover: null, toApprover: approverId,
      requestedPoint, approvedPoint: null, requestedReworkCount, approvedReworkCount: null, note: reason, actedAt: now,
    });
    current.pointAdjustment = {
      status: 'PENDING', requestedPoint, approvedPoint: null, requestedReworkCount, approvedReworkCount: null, reason,
      requestedBy: actor.id, requestedAt: now, currentApprover: approverId,
      decidedBy: null, decidedAt: null, decisionNote: '', history,
    };
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_POINT_ADJUSTMENT_REQUESTED', current, {
      originalPoint: current.declaredPoint, requestedPoint, requestedReworkCount, reason, approverId, revision: current.revision,
    }, session);
    await enqueueWorkDeclarationNotification({
      session, recipient: approverId, actor: actor.id,
      type: 'WORK_DECLARATION_POINT_ADJUSTMENT_REQUESTED', title: 'Có khiếu nại điểm / số lần làm lại',
      message: `${current.title}: ${hasPoint ? `${current.declaredPoint} điểm -> đề xuất ${requestedPoint} điểm` : ''}${hasPoint && hasRework ? '; ' : ''}${hasRework ? `đề xuất làm lại: ${requestedReworkCount}` : ''}`,
      entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision,
      metadata: { requestedPoint, requestedReworkCount, reason },
    });
    return current;
  });
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const approveWorkDeclarationPointAdjustmentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    const adjustment = await assertPendingPointAdjustmentDecision(actor, current);
    const { hasPointDecision, hasReworkDecision, approvedPoint, approvedReworkCount } = resolvePointAdjustmentDecision(adjustment, body);
    const decisionNote = normalizeText(body.note, 'note') ?? '';
    const now = new Date();
    adjustment.status = 'APPROVED'; adjustment.approvedPoint = approvedPoint; adjustment.approvedReworkCount = approvedReworkCount;
    adjustment.currentApprover = actor.id; adjustment.decidedBy = actor.id;
    adjustment.decidedAt = now; adjustment.decisionNote = decisionNote;
    adjustment.history.push({
      action: 'APPROVED', actor: actor.id, fromApprover: actor.id, toApprover: null,
      requestedPoint: adjustment.requestedPoint, approvedPoint,
      requestedReworkCount: adjustment.requestedReworkCount, approvedReworkCount, note: decisionNote || null, actedAt: now,
    });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_POINT_ADJUSTMENT_APPROVED', current, {
      originalPoint: current.declaredPoint, requestedPoint: adjustment.requestedPoint,
      approvedPoint, requestedReworkCount: adjustment.requestedReworkCount, approvedReworkCount, note: decisionNote, revision: current.revision,
    }, session);
    await enqueueWorkDeclarationNotification({
      session, recipient: idOf(current.createdBy), actor: actor.id,
      type: 'WORK_DECLARATION_POINT_ADJUSTMENT_APPROVED', title: 'Khiếu nại đã được duyệt',
      message: `${current.title}: ${hasPointDecision ? `điểm hiệu lực ${approvedPoint}` : ''}${hasPointDecision && hasReworkDecision ? '; ' : ''}${hasReworkDecision ? `làm lại hiệu lực ${approvedReworkCount}` : ''}`,
      entityId: declarationId,
      organizationId: idOf(current.organization), revision: current.revision,
      metadata: { approvedPoint, approvedReworkCount, originalPoint: current.declaredPoint },
    });
    const sourceDocumentId = idOf(current.sourceDocument);
    if (sourceDocumentId) {
      const noteParts = [`Khiếu nại điểm/số lần làm lại của "${current.title}" đã được CHẤP NHẬN.`];
      if (hasPointDecision) noteParts.push(`Điểm: ${adjustment.requestedPoint} -> ${approvedPoint}.`);
      if (hasReworkDecision) noteParts.push(`Số lần làm lại: ${adjustment.requestedReworkCount} -> ${approvedReworkCount}.`);
      if (decisionNote) noteParts.push(`Lý do: ${decisionNote}`);
      await appendOfficeDocumentManagementNote({
        contextId: sourceDocumentId, organizationId: idOf(current.organization), entry: noteParts.join(' '),
      }, session);
      if (current.status === 'COMPLETED') {
        await updateOfficeDocumentBusinessCompletionValues({
          incomingDocumentId: sourceDocumentId, organizationId: idOf(current.organization),
          evidenceType: 'WORK_DECLARATION', evidenceId: declarationId,
          point: approvedPoint, reworkCount: approvedReworkCount,
        }, session);
      }
    }
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationPointAdjustmentNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const rejectWorkDeclarationPointAdjustmentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const note = normalizeText(body.note, 'note', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    const adjustment = await assertPendingPointAdjustmentDecision(actor, current);
    const now = new Date();
    adjustment.status = 'REJECTED'; adjustment.currentApprover = actor.id;
    adjustment.decidedBy = actor.id; adjustment.decidedAt = now; adjustment.decisionNote = note;
    adjustment.history.push({
      action: 'REJECTED', actor: actor.id, fromApprover: actor.id, toApprover: null,
      requestedPoint: adjustment.requestedPoint, approvedPoint: null,
      requestedReworkCount: adjustment.requestedReworkCount, approvedReworkCount: null, note, actedAt: now,
    });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_POINT_ADJUSTMENT_REJECTED', current, {
      originalPoint: current.declaredPoint, requestedPoint: adjustment.requestedPoint,
      requestedReworkCount: adjustment.requestedReworkCount, note, revision: current.revision,
    }, session);
    await enqueueWorkDeclarationNotification({
      session, recipient: idOf(current.createdBy), actor: actor.id,
      type: 'WORK_DECLARATION_POINT_ADJUSTMENT_REJECTED', title: 'Khiếu nại chưa được duyệt',
      message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision,
      metadata: { note },
    });
    const sourceDocumentId = idOf(current.sourceDocument);
    if (sourceDocumentId) {
      await appendOfficeDocumentManagementNote({
        contextId: sourceDocumentId, organizationId: idOf(current.organization),
        entry: `Khiếu nại điểm/số lần làm lại của "${current.title}" đã bị TỪ CHỐI. Lý do: ${note}`,
      }, session);
    }
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationPointAdjustmentNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const forwardWorkDeclarationPointAdjustmentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const targetId = assertObjectId(body.approverId, 'approverId');
  const note = normalizeText(body.note, 'note', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    const adjustment = await assertPendingPointAdjustmentDecision(actor, current);
    await ensureForwardTarget(actor, targetId);
    const now = new Date();
    adjustment.currentApprover = targetId;
    adjustment.history.push({
      action: 'FORWARDED', actor: actor.id, fromApprover: actor.id, toApprover: targetId,
      requestedPoint: adjustment.requestedPoint, approvedPoint: null,
      requestedReworkCount: adjustment.requestedReworkCount, approvedReworkCount: null, note, actedAt: now,
    });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_POINT_ADJUSTMENT_FORWARDED', current, {
      targetId, requestedPoint: adjustment.requestedPoint, note, revision: current.revision,
    }, session);
    await enqueueWorkDeclarationNotification({
      session, recipient: targetId, actor: actor.id,
      type: 'WORK_DECLARATION_POINT_ADJUSTMENT_FORWARDED', title: 'Kiến nghị điểm được chuyển duyệt',
      message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision,
      metadata: { note, requestedPoint: adjustment.requestedPoint },
    });
    return current;
  });
  await afterCommit('mark-read', () => markWorkDeclarationPointAdjustmentNotificationsRead(actor.id, declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const cancelWorkDeclarationPointAdjustmentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    const adjustment = current.pointAdjustment;
    if (adjustment?.status !== 'PENDING') throw conflict('Point adjustment is not pending approval.');
    if (idOf(current.createdBy) !== actor.id || idOf(adjustment.requestedBy) !== actor.id) {
      throw forbidden('Only the requester can cancel a point adjustment.');
    }
    const now = new Date();
    adjustment.status = 'CANCELLED'; adjustment.decidedBy = actor.id; adjustment.decidedAt = now;
    adjustment.history.push({
      action: 'CANCELLED', actor: actor.id, fromApprover: null, toApprover: null,
      requestedPoint: adjustment.requestedPoint, approvedPoint: null,
      requestedReworkCount: adjustment.requestedReworkCount, approvedReworkCount: null, note: null, actedAt: now,
    });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_POINT_ADJUSTMENT_CANCELLED', current, {
      requestedPoint: adjustment.requestedPoint, revision: current.revision,
    }, session);
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationPointAdjustmentNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const submitWorkDeclarationCompletionService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const result = normalizeText(body.result, 'result', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    if (idOf(current.createdBy) !== actor.id) throw forbidden('Only the assignee can submit a work result.');
    if (current.status !== 'APPROVED') throw conflict('Only approved work can submit a result.');
    const approverId = idOf(current.approval?.currentApprover);
    if (!approverId) throw conflict('Work has no approver for completion confirmation.');
    const now = new Date();
    current.status = 'PENDING_COMPLETION';
    current.completion = { ...((current as any).completion?.toObject?.() ?? (current as any).completion), submittedAt: now, submittedResult: result, returnedAt: null };
    current.approval.history.push({ action: 'COMPLETION_SUBMITTED', actor: actor.id, fromApprover: null, toApprover: approverId, note: result, actedAt: now });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_COMPLETION_SUBMITTED', current, { revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: approverId, actor: actor.id, type: 'WORK_DECLARATION_SUBMITTED', title: 'Có kết quả công việc chờ xác nhận', message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision });
    return current;
  });
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const confirmWorkDeclarationCompletionService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const note = normalizeText(body.note, 'note') ?? null;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    await assertPendingCompletionDecision(actor, current);
    const now = new Date();
    current.status = 'COMPLETED';
    current.completion = { ...((current as any).completion?.toObject?.() ?? (current as any).completion), confirmedAt: now, confirmationNote: note };
    current.approval.history.push({ action: 'COMPLETED', actor: actor.id, fromApprover: actor.id, toApprover: null, note, actedAt: now });
    const sourceDocumentId = idOf(current.sourceDocument);
    let sourceCompletionApplied = false;
    if (sourceDocumentId) {
      const effectivePoint = current.pointAdjustment?.status === 'APPROVED'
        ? Number(current.pointAdjustment.approvedPoint ?? current.declaredPoint)
        : Number(current.declaredPoint);
      const reworkCount = current.pointAdjustment?.status === 'APPROVED'
          && current.pointAdjustment.approvedReworkCount !== null
          && current.pointAdjustment.approvedReworkCount !== undefined
        ? Number(current.pointAdjustment.approvedReworkCount)
        : (current.approval?.history ?? []).filter((entry: any) => entry.action === 'RETURNED').length;
      const source = await applyOfficeDocumentBusinessCompletion({
        incomingDocumentId: sourceDocumentId,
        organizationId: idOf(current.organization),
        evidenceType: 'WORK_DECLARATION',
        evidenceId: declarationId,
        submittedBy: idOf(current.createdBy),
        submittedAt: new Date(current.completion?.submittedAt ?? now),
        approvedBy: actor.id,
        approvedAt: now,
        point: Number.isFinite(effectivePoint) ? Math.max(0, effectivePoint) : 0,
        reworkCount,
      }, session);
      if (!source) {
        throw conflict('Nhiệm vụ nguồn đã được hoàn thành bằng một kết quả khác.');
      }
      sourceCompletionApplied = true;
    }
    try {
      await saveRevisioned(current, session);
    } catch (error) {
      if (sourceDocumentId && sourceCompletionApplied && !session) {
        await clearOfficeDocumentBusinessCompletion({
          incomingDocumentId: sourceDocumentId,
          organizationId: idOf(current.organization),
          evidenceType: 'WORK_DECLARATION',
          evidenceId: declarationId,
        });
      }
      throw error;
    }
    // AD-45: the audit (and the outbox notification) commit or roll back with the mutation.
    await createAudit(actor, 'WORK_DECLARATION_COMPLETED', current, { revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: idOf(current.createdBy), actor: actor.id, type: 'WORK_DECLARATION_APPROVED', title: 'Kết quả công việc đã được xác nhận', message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision });
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const returnWorkDeclarationCompletionService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const note = normalizeText(body.note, 'note', true) as string;
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    await assertPendingCompletionDecision(actor, current);
    const now = new Date();
    current.status = 'APPROVED';
    current.completion = { ...((current as any).completion?.toObject?.() ?? (current as any).completion), returnedAt: now, confirmationNote: note };
    current.approval.history.push({ action: 'RETURNED', actor: actor.id, fromApprover: actor.id, toApprover: idOf(current.createdBy), note, actedAt: now });
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_COMPLETION_RETURNED', current, { note, revision: current.revision }, session);
    await enqueueWorkDeclarationNotification({ session, recipient: idOf(current.createdBy), actor: actor.id, type: 'WORK_DECLARATION_RETURNED', title: 'Kết quả công việc cần làm lại', message: current.title, entityId: declarationId, organizationId: idOf(current.organization), revision: current.revision, metadata: { note } });
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};

export const cancelWorkDeclarationService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const declarationId = assertObjectId(id, 'id');
  const revision = expectedRevision(body);
  const declaration = await runWorkDeclarationMutation(async (session) => {
    const current = await loadCurrentForMutation(actor, declarationId, revision, session);
    assertCanCancel(actor, current);
    current.status = 'CANCELLED';
    current.approval.currentApprover = null;
    await saveRevisioned(current, session);
    await createAudit(actor, 'WORK_DECLARATION_CANCELLED', current, { revision: current.revision }, session);
    return current;
  });
  await afterCommit('mark-read', () => markAllWorkDeclarationNotificationsRead(declarationId));
  emitDeclarationChanged(declaration);
  return { data: await reload(declarationId) };
};
