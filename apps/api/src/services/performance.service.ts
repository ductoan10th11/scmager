import {
  DocumentResultLinkModel,
  LeadershipAssessmentModel,
  OfficeDocumentContextModel,
  UserModel,
  WorkDeclarationModel,
} from '../models';
import type { AuthUser } from '../types/auth';
import { badRequest, forbidden } from '../utils/http-error';
import { calculateCreditedPoint } from './kpi.service';
import { vietnamPeriodKey, workingDaysLate } from './work-policy.service';
import {
  effectiveOfficeDocumentCompletion,
  effectiveOfficeDocumentPoint,
  effectiveOfficeDocumentReworkCount,
} from './office-document-completion.service';
import {
  effectiveOfficeDocumentOwner,
  effectiveOfficeDocumentOwnerId,
} from './office-document-owner.service';
import {
  isOfficeDocumentNotRequired,
  isOfficeDocumentUnderNotRequiredReview,
} from './office-document-not-required-state.service';
import { worksAsSpecialist } from '../utils/roles';

const idOf = (value: any) => String(value?._id ?? value ?? '');
const isSpecialist = (actor: AuthUser) => actor.role.code === 'SPECIALIST';
const isDepartmentLeader = (actor: AuthUser) => actor.role.code === 'DEPARTMENT_LEADER';
const isOrganizationViewer = (actor: AuthUser) => ['ADMIN', 'OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER'].includes(actor.role.code);

const parsePeriod = (value: unknown) => {
  if (value === undefined || value === null || value === '') return vietnamPeriodKey(new Date());
  const period = String(value);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('period must use YYYY-MM.');
  return period;
};

const parseVietnamDate = (value: unknown, endOfDay = false): Date | null => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?/);
  if (match) {
    const [, day, month, year, hour, minute] = match;
    return new Date(`${year}-${month}-${day}T${hour ?? (endOfDay ? '23' : '00')}:${minute ?? (endOfDay ? '59' : '00')}:${endOfDay && !hour ? '59' : '00'}+07:00`);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const userFilterFor = (actor: AuthUser) => {
  const filter: Record<string, unknown> = { status: 'ACTIVE' };
  if (actor.organization) filter.organization = actor.organization;
  if (isSpecialist(actor)) filter._id = actor.id;
  if (isDepartmentLeader(actor)) {
    if (!actor.department) throw forbidden('Department leader has no department assigned.');
    filter.department = actor.department;
  }
  if (!actor.organization && !isOrganizationViewer(actor)) throw forbidden('User has no organization assigned.');
  return filter;
};

const contextCompletedAt = (context: any) => {
  return effectiveOfficeDocumentCompletion(context).completedAt;
};

const documentStatus = (completed: boolean, deadline: Date | null) => {
  if (completed) return 'COMPLETED';
  if (deadline && deadline.getTime() < Date.now()) return 'OVERDUE';
  return 'IN_PROGRESS';
};

export const performanceDocumentOwnerId = (
  context: any,
  completion = effectiveOfficeDocumentCompletion(context),
) => effectiveOfficeDocumentOwnerId(context, completion);

/**
 * KPI is derived from the same extension-origin incoming documents shown to
 * users. Management.assignment is the persisted eOffice-to-internal-user map;
 * no legacy ingest rows are included here.
 */
export const performanceOverviewService = async (
  actor: AuthUser,
  query: Record<string, unknown> = {},
  options: { documentLimit?: number; sourceLimit?: number | null; deadlineRange?: { start: Date; end: Date } } = {},
) => {
  const period = parsePeriod(query.period);
  const users = await UserModel.find(userFilterFor(actor))
    .select('_id username fullName position email department role')
    .populate('department', '_id name code')
    .populate('role', '_id code name level')
    .limit(isOrganizationViewer(actor) ? 500 : 200)
    .lean();
  const userIds = new Set(users.map((user: any) => idOf(user._id)));
  const contextFilter: Record<string, unknown> = { pageType: 'incoming' };
  if (actor.organization) contextFilter.organizationId = actor.organization;
  else if (actor.role.code !== 'ADMIN') contextFilter._id = null;

  const sourceContextQuery = OfficeDocumentContextModel.find(contextFilter)
    // KPI needs neither the recipients nor the routing list, and they are most of
    // each document.
    .select('-observation.recipients -statusSync.processing.assignees')
    .sort({ observedAt: -1 });
  if (options.sourceLimit !== null && options.sourceLimit !== undefined) {
    sourceContextQuery.limit(options.sourceLimit);
  }
  const workDeclarationQuery = WorkDeclarationModel.find({
      ...(actor.organization ? { organization: actor.organization } : isOrganizationViewer(actor) ? {} : { _id: null }),
      createdBy: { $in: [...userIds] },
      // A6: a task carries no point, so work declared against one is scored on
      // its own like any other declared work.
      status: { $in: ['APPROVED', 'PENDING_COMPLETION', 'COMPLETED'] },
    })
      .select('createdBy title description workEndAt declaredPoint pointAdjustment completion approval status workSource kpiImport')
      .sort({ workEndAt: -1 });
  const productScope: Record<string, unknown> = {};
  if (isSpecialist(actor)) {
    productScope['management.assignment.userId'] = actor.id;
  } else if (isDepartmentLeader(actor)) {
    productScope['management.assignment.userId'] = { $in: [...userIds] };
  }
  const productContextQuery = OfficeDocumentContextModel.find({
    ...(actor.organization
      ? { organizationId: actor.organization }
      : isOrganizationViewer(actor)
        ? {}
        : { _id: null }),
    pageType: { $in: ['outgoing', 'outgoing_c2'] },
    ...productScope,
  })
    .select('externalDocumentId observation management observedAt pageType')
    .sort({ observedAt: -1 });
  const linkedProductQuery = DocumentResultLinkModel.find({
    ...(actor.organization
      ? { organization: actor.organization }
      : isOrganizationViewer(actor)
        ? {}
        : { _id: null }),
    incomingDocument: { $ne: null },
    status: 'APPROVED',
  })
    .select('outgoingDocument incomingDocument')
    .lean();
  if (options.sourceLimit !== null && options.sourceLimit !== undefined) {
    workDeclarationQuery.limit(options.sourceLimit);
    productContextQuery.limit(options.sourceLimit);
  }
  const [
    sourceContexts,
    workDeclarations,
    productContexts,
    linkedProductRows,
  ] = await Promise.all([
    sourceContextQuery.lean(),
    workDeclarationQuery.lean(),
    productContextQuery.lean(),
    linkedProductQuery,
  ]);

  const incomingDocuments = sourceContexts
    .map((context: any) => {
      // Confirmed as never needing work: not a document of this KPI at all.
      if (isOfficeDocumentNotRequired(context)) return null;
      const underReview = isOfficeDocumentUnderNotRequiredReview(context);
      const imported = context.management?.kpiImport ?? null;
      const deadline = parseVietnamDate(
        context.management?.overrides?.dueDate ?? context.observation?.dueDate,
        true,
      );
      const effectiveCompletion = effectiveOfficeDocumentCompletion(context);
      // A sheet only records what was true when it was filled in, so a leader's
      // later confirmation outranks it.
      const importDecides = Boolean(imported?.importKey) && effectiveCompletion.source !== 'MANUAL';
      const completed = importDecides
        ? Number(imported.completedQuantity ?? 0) >= Number(imported.assignedQuantity ?? 1)
        : effectiveCompletion.completed;
      const completedAt = importDecides && imported.completedAt
        ? new Date(imported.completedAt)
        : contextCompletedAt(context);
      const appearsInPeriod = options.deadlineRange
        ? Boolean(deadline && deadline >= options.deadlineRange.start && deadline <= options.deadlineRange.end)
        : completed
          ? Boolean(completedAt && vietnamPeriodKey(completedAt) === period)
          : Boolean(deadline && vietnamPeriodKey(deadline) === period);
      const ownerId = performanceDocumentOwnerId(
        context,
        effectiveCompletion,
      );
      const scopeAllows = isSpecialist(actor)
        ? ownerId === actor.id
        : isDepartmentLeader(actor)
          ? userIds.has(ownerId)
          : true;
      if (!appearsInPeriod || !scopeAllows) return null;

      // A6: a task is a deadline, not a score. It is listed and counted, but its
      // points are 0; the outgoing documents answering it carry the score.
      const point = 0;
      const reworkCount = 0;
      const lateWorkingDays = completed && deadline && completedAt
        ? workingDaysLate(deadline, completedAt)
        : 0;
      const status = documentStatus(completed, deadline);
      const owner = users.find((user: any) => idOf(user._id) === ownerId);
      const unlistedOwner = effectiveOfficeDocumentOwner(context, { completion: effectiveCompletion });
      return {
        id: idOf(context._id),
        source: 'OFFICE_CONTEXT',
        documentId: context.externalDocumentId,
        soDen: '',
        soKyHieu: context.management?.overrides?.soKyHieu ?? context.observation?.soKyHieu ?? '',
        trichYeu: context.management?.overrides?.subject ?? context.observation?.subject ?? '',
        ngayDen: context.management?.overrides?.receivedDate ?? context.observation?.receivedDate ?? '',
        doKhan: context.management?.overrides?.priority ?? context.observation?.priority ?? '',
        deadline,
        point: Number.isFinite(point) ? point : 0,
        reworkCount,
        creditedPoint: 0,
        scored: false,
        lateWorkingDays,
        submittedAt: completedAt,
        completedAt,
        completed,
        status,
        reviewSection: underReview,
        notRequired: {
          status: context.management?.notRequired?.status ?? 'NONE',
          reason: context.management?.notRequired?.reason ?? '',
          requestedByName: context.management?.notRequired?.requestedByName ?? '',
          requestedAt: context.management?.notRequired?.requestedAt ?? null,
          decisionNote: context.management?.notRequired?.decisionNote ?? '',
        },
        // The page polls this response, so it stays small; the detail view fetches
        // the track logs of the one document it opens.
        processing: context.statusSync?.processing
          ? { currentAssignee: context.statusSync.processing.currentAssignee ?? null }
          : null,
        owner: owner
          ? {
              id: idOf(owner._id),
              username: owner.username,
              fullName: owner.fullName,
              position: owner.position ?? null,
              department: owner.department ? { id: idOf(owner.department), name: owner.department.name, code: owner.department.code } : null,
            }
          : {
              id: ownerId || null,
              username: null,
              fullName: unlistedOwner.fullName || 'Chưa map được người xử lý',
              position: null,
              department: unlistedOwner.departmentId
                ? { id: unlistedOwner.departmentId, name: unlistedOwner.departmentName, code: '' }
                : null,
            },
      };
    })
    .filter(Boolean) as any[];

  const externalWork = workDeclarations
    .map((work: any) => {
      const deadline = work.workEndAt ? new Date(work.workEndAt) : null;
      const completed = work.status === 'COMPLETED';
      const completedAt = completed && work.completion?.confirmedAt
        ? new Date(work.completion.confirmedAt)
        : null;
      const appearsInPeriod = options.deadlineRange
        ? Boolean(deadline && deadline >= options.deadlineRange.start && deadline <= options.deadlineRange.end)
        : completed
          ? Boolean(completedAt && vietnamPeriodKey(completedAt) === period)
          : Boolean(deadline && vietnamPeriodKey(deadline) === period);
      if (!appearsInPeriod) return null;
      const ownerId = idOf(work.createdBy);
      const owner = users.find((user: any) => idOf(user._id) === ownerId);
      if (!owner) return null;
      const point = Number(work.pointAdjustment?.status === 'APPROVED'
        ? work.pointAdjustment.approvedPoint
        : work.declaredPoint ?? 0);
      const reworkCount = work.workSource === 'KPI_IMPORT'
        ? Math.max(0, Number(work.kpiImport?.reworkCount ?? 0))
        : (work.approval?.history ?? []).filter((item: any) => item.action === 'RETURNED').length;
      const submittedAt = work.completion?.submittedAt ? new Date(work.completion.submittedAt) : null;
      const lateWorkingDays = completed && deadline && submittedAt
        ? workingDaysLate(deadline, submittedAt)
        : 0;
      return {
        id: idOf(work._id), source: 'WORK_DECLARATION', documentId: idOf(work._id), soDen: '',
        soKyHieu: 'Công việc ngoài hệ thống', trichYeu: work.title ?? '', ngayDen: '', doKhan: '',
        product: 'Công việc ngoài hệ thống', deadline,
        point: Number.isFinite(point) ? point : 0, reworkCount,
        creditedPoint: completed
          ? calculateCreditedPoint(Number.isFinite(point) ? point : 0, reworkCount, lateWorkingDays)
          : 0,
        lateWorkingDays, submittedAt, completedAt, completed,
        status: documentStatus(completed, deadline), processing: null, trackLogs: [],
        owner: {
          id: ownerId, username: owner.username, fullName: owner.fullName,
          position: owner.position ?? null,
          department: owner.department ? { id: idOf(owner.department), name: owner.department.name, code: owner.department.code } : null,
        },
      };
    })
    .filter(Boolean) as any[];
  // D1/J1: a product answering a task is late when the clerk published it after
  // the task's deadline. Tasks are found by eOffice ID, then by an approved link.
  const taskByExternalId = new Map<string, any>(
    sourceContexts.map((context: any) => [String(context.externalDocumentId ?? ''), context]),
  );
  const taskById = new Map<string, any>(sourceContexts.map((context: any) => [idOf(context._id), context]));
  const linkedTaskByProduct = new Map<string, string>(
    linkedProductRows.map((link: any) => [idOf(link.outgoingDocument), idOf(link.incomingDocument)]),
  );
  const taskOfProduct = (product: any) => {
    const ids = [
      product.observation?.relatedIncomingDocumentId,
      ...(product.management?.product?.relatedIncomingExternalIds ?? []),
    ].map((value) => String(value ?? '').trim()).filter(Boolean);
    for (const id of ids) {
      const task = taskByExternalId.get(id);
      if (task) return task;
    }
    const linked = linkedTaskByProduct.get(idOf(product._id));
    return linked ? taskById.get(linked) ?? null : null;
  };
  const preferredProductByExternalId = new Map<string, string>();
  for (const product of productContexts) {
    const externalId = String(product.externalDocumentId ?? '');
    const preferredId = preferredProductByExternalId.get(externalId);
    if (!preferredId || product.pageType === 'outgoing') {
      preferredProductByExternalId.set(externalId, idOf(product));
    }
  }
  const productDocuments = productContexts
    .map((product: any) => {
      const productState = product.management?.product ?? {};
      // D1: every product counts, linked to a task or not; only a duplicate row of
      // the same eOffice document is skipped.
      if (preferredProductByExternalId.get(String(product.externalDocumentId ?? '')) !== idOf(product)) return null;
      const observation = {
        ...(product.observation ?? {}),
        ...(product.management?.overrides ?? {}),
      };
      const publishedAt = product.management?.publication?.published
        ? parseVietnamDate(product.management.publication.publishedAt)
        : null;
      const completedAt = publishedAt
        ?? parseVietnamDate(observation.createdDate)
        ?? parseVietnamDate(product.observedAt);
      const appearsInPeriod = options.deadlineRange
        ? Boolean(
          completedAt
          && completedAt >= options.deadlineRange.start
          && completedAt <= options.deadlineRange.end,
        )
        : Boolean(completedAt && vietnamPeriodKey(completedAt) === period);
      if (!appearsInPeriod) return null;
      const ownerId = idOf(product.management?.assignment?.userId);
      const owner = users.find((user: any) => idOf(user._id) === ownerId);
      const performerResolved = productState.performerStatus === 'RESOLVED'
        && Boolean(owner);
      const scoreApproved = productState.scoreStatus === 'APPROVED';
      const kpiEligible = performerResolved && scoreApproved;
      const point = scoreApproved
        ? effectiveOfficeDocumentPoint(product)
        : Number(
          productState.proposedPoint
          ?? product.observation?.point
          ?? 0,
        );
      const reworkCount = effectiveOfficeDocumentReworkCount(product);
      // J1: late only once published, against the deadline of the task it answers;
      // a product answering no task is on time.
      const task = taskOfProduct(product);
      const taskDeadline = task
        ? parseVietnamDate(task.management?.overrides?.dueDate ?? task.observation?.dueDate, true)
        : null;
      const lateWorkingDays = publishedAt && taskDeadline
        ? workingDaysLate(taskDeadline, publishedAt)
        : 0;
      return {
        id: idOf(product._id),
        source: 'OFFICE_PRODUCT',
        documentId: product.externalDocumentId,
        soDen: '',
        soKyHieu: observation.soKyHieu ?? '',
        trichYeu: observation.subject ?? '',
        ngayDen: observation.createdDate ?? '',
        doKhan: observation.priority ?? '',
        product: product.pageType === 'outgoing_c2'
          ? 'Sản phẩm C2'
          : 'Sản phẩm',
        deadline: taskDeadline ?? completedAt,
        point,
        reworkCount,
        creditedPoint: kpiEligible
          ? calculateCreditedPoint(point, reworkCount, lateWorkingDays)
          : 0,
        lateWorkingDays,
        published: Boolean(publishedAt),
        relatedIncoming: task
          ? { id: idOf(task._id), soKyHieu: task.management?.overrides?.soKyHieu ?? task.observation?.soKyHieu ?? '' }
          : null,
        submittedAt: completedAt,
        completedAt,
        completed: true,
        status: performerResolved
          ? scoreApproved
            ? 'COMPLETED'
            : 'PENDING_SCORE'
          : 'UNRESOLVED_PERFORMER',
        kpiEligible,
        reconciliation: {
          classification: productState.classification ?? 'STANDALONE_PRODUCT',
          performerStatus: productState.performerStatus ?? 'UNRESOLVED',
          scoreStatus: productState.scoreStatus ?? 'PENDING',
          lastError: productState.lastError ?? '',
        },
        processing: null,
        trackLogs: [],
        owner: owner ? {
          id: ownerId,
          username: owner.username,
          fullName: owner.fullName,
          position: owner.position ?? null,
          department: owner.department
            ? {
                id: idOf(owner.department),
                name: owner.department.name,
                code: owner.department.code,
              }
            : null,
        } : {
          id: null,
          username: null,
          fullName: product.management?.assignment?.fullName
            || observation.draftingUser
            || 'Chưa map được người soạn thảo',
          position: null,
          department: null,
        },
      };
    })
    .filter(Boolean) as any[];
  // Awaiting a leader's decision is not scored work: these rows stay out of every
  // total below and are returned next to the scored ones, flagged reviewSection.
  const reviewDocuments = incomingDocuments
    .filter((document) => document.reviewSection)
    .sort((left, right) => (left.deadline?.getTime?.() ?? 0) - (right.deadline?.getTime?.() ?? 0));
  const documents = [
    ...incomingDocuments.filter((document) => !document.reviewSection),
    ...externalWork,
    ...productDocuments,
  ];

  const perUser = new Map(users.map((user: any) => [idOf(user._id), {
    user,
    totalPoint: 0,
    monthlyKpi: 0,
    pendingPoint: 0,
    documentCount: 0,
    completedDocumentCount: 0,
    inProgressDocumentCount: 0,
    overdueDocumentCount: 0,
    lateWorkingDays: 0,
    reviewDocumentCount: 0,
  }]));
  const summary = {
    totalDocuments: documents.length,
    completedDocuments: 0,
    inProgressDocuments: 0,
    overdueDocuments: 0,
    totalPoint: 0,
    pendingPoint: 0,
    lateWorkingDays: 0,
    unmappedDocuments: 0,
    reviewDocumentCount: reviewDocuments.length,
  };

  for (const document of documents) {
    const finalized = document.status === 'COMPLETED';
    if (finalized) summary.completedDocuments += 1;
    else summary.inProgressDocuments += 1;
    if (document.status === 'OVERDUE') summary.overdueDocuments += 1;
    if (finalized && document.kpiEligible !== false) {
      summary.totalPoint += Number(document.creditedPoint ?? 0);
      summary.lateWorkingDays += Number(document.lateWorkingDays ?? 0);
    } else {
      summary.pendingPoint += Number(document.point ?? 0);
    }

    const row = document.owner.id ? perUser.get(document.owner.id) : null;
    if (!row) {
      summary.unmappedDocuments += 1;
      continue;
    }
    row.documentCount += 1;
    if (finalized && document.kpiEligible !== false) {
      row.completedDocumentCount += 1;
      row.totalPoint += Number(document.creditedPoint ?? 0);
      row.monthlyKpi += Number(document.creditedPoint ?? 0);
      row.lateWorkingDays += Number(document.lateWorkingDays ?? 0);
    } else {
      row.inProgressDocumentCount += 1;
      if (document.status === 'OVERDUE') row.overdueDocumentCount += 1;
      row.pendingPoint += Number(document.point ?? 0);
    }
  }

  for (const document of reviewDocuments) {
    const row = document.owner.id ? perUser.get(document.owner.id) : null;
    if (row) row.reviewDocumentCount += 1;
  }

  const assignees = [...perUser.values()]
    .map((row: any) => ({
      user: {
        id: idOf(row.user._id),
        username: row.user.username,
        fullName: row.user.fullName,
        position: row.user.position ?? null,
        email: row.user.email,
        department: row.user.department ? { id: idOf(row.user.department), name: row.user.department.name, code: row.user.department.code } : null,
        role: row.user.role ? { code: row.user.role.code, name: row.user.role.name, level: row.user.role.level } : null,
      },
      totalPoint: row.totalPoint,
      monthlyKpi: row.monthlyKpi,
      pendingPoint: row.pendingPoint,
      projectedPoint: row.totalPoint + row.pendingPoint,
      documentCount: row.documentCount,
      completedDocumentCount: row.completedDocumentCount,
      inProgressDocumentCount: row.inProgressDocumentCount,
      overdueDocumentCount: row.overdueDocumentCount,
      lateWorkingDays: row.lateWorkingDays,
      reviewDocumentCount: row.reviewDocumentCount,
    }))
    .sort((left, right) => {
      // A supervisor is ranked as the specialist it is (I3).
      const priority = (row: any) => worksAsSpecialist(row.user.role?.code) && row.documentCount > 0 ? 0 : row.documentCount > 0 ? 1 : 2;
      return priority(left) - priority(right)
        || right.projectedPoint - left.projectedPoint
        || right.inProgressDocumentCount - left.inProgressDocumentCount
        || left.user.fullName.localeCompare(right.user.fullName, 'vi');
    });

  // A department leader carries the department's whole workload, not just their
  // own paperwork: every task and every point of the specialists they manage
  // adds up on their row. The three PL4 leadership criteria on top of that are
  // filled in by a higher-level leader.
  type DepartmentTotals = {
    members: number;
    monthlyKpi: number;
    totalPoint: number;
    pendingPoint: number;
    documentCount: number;
    completedDocumentCount: number;
    inProgressDocumentCount: number;
    overdueDocumentCount: number;
    lateWorkingDays: number;
    reviewDocumentCount: number;
  };
  const departmentTotals = new Map<string, DepartmentTotals>();
  for (const row of assignees) {
    if (!worksAsSpecialist(row.user.role?.code)) continue;
    const departmentId = row.user.department?.id;
    if (!departmentId) continue;
    if (!departmentTotals.has(departmentId)) {
      departmentTotals.set(departmentId, {
        members: 0, monthlyKpi: 0, totalPoint: 0, pendingPoint: 0, documentCount: 0,
        completedDocumentCount: 0, inProgressDocumentCount: 0, overdueDocumentCount: 0, lateWorkingDays: 0,
        reviewDocumentCount: 0,
      });
    }
    const totals = departmentTotals.get(departmentId)!;
    totals.members += 1;
    totals.monthlyKpi += row.monthlyKpi;
    totals.totalPoint += row.totalPoint;
    totals.pendingPoint += row.pendingPoint;
    totals.documentCount += row.documentCount;
    totals.completedDocumentCount += row.completedDocumentCount;
    totals.inProgressDocumentCount += row.inProgressDocumentCount;
    totals.overdueDocumentCount += row.overdueDocumentCount;
    totals.lateWorkingDays += row.lateWorkingDays;
    totals.reviewDocumentCount += row.reviewDocumentCount;
  }

  const leaderIds = assignees
    .filter((row) => row.user.role?.code === 'DEPARTMENT_LEADER')
    .map((row) => row.user.id);
  const assessments = leaderIds.length && actor.organization
    ? await LeadershipAssessmentModel.find({
      organization: actor.organization,
      period,
      user: { $in: leaderIds },
    }).lean()
    : [];
  const assessmentByUser = new Map(assessments.map((item: any) => [idOf(item.user), item]));

  const enrichedAssignees = assignees.map((row) => {
    if (row.user.role?.code !== 'DEPARTMENT_LEADER') return row;
    const totals = departmentTotals.get(row.user.department?.id ?? '');
    const assessment: any = assessmentByUser.get(row.user.id) ?? null;
    // The leader's own figures are rolled into the department total, so their
    // row shows the department's whole output.
    return {
      ...row,
      monthlyKpi: row.monthlyKpi + (totals?.monthlyKpi ?? 0),
      totalPoint: row.totalPoint + (totals?.totalPoint ?? 0),
      pendingPoint: row.pendingPoint + (totals?.pendingPoint ?? 0),
      projectedPoint: row.projectedPoint + (totals?.totalPoint ?? 0) + (totals?.pendingPoint ?? 0),
      documentCount: row.documentCount + (totals?.documentCount ?? 0),
      completedDocumentCount: row.completedDocumentCount + (totals?.completedDocumentCount ?? 0),
      inProgressDocumentCount: row.inProgressDocumentCount + (totals?.inProgressDocumentCount ?? 0),
      overdueDocumentCount: row.overdueDocumentCount + (totals?.overdueDocumentCount ?? 0),
      lateWorkingDays: row.lateWorkingDays + (totals?.lateWorkingDays ?? 0),
      reviewDocumentCount: row.reviewDocumentCount + (totals?.reviewDocumentCount ?? 0),
      ownMonthlyKpi: row.monthlyKpi,
      ownDocumentCount: row.documentCount,
      departmentMemberCount: totals?.members ?? 0,
      leadership: {
        fieldResultScore: assessment?.fieldResultScore ?? null,
        executionScore: assessment?.executionScore ?? null,
        cohesionScore: assessment?.cohesionScore ?? null,
        note: assessment?.note ?? '',
        ratedAt: assessment?.ratedAt ?? null,
      },
    };
  });

  documents.sort((left, right) => {
    const statusRank = {
      OVERDUE: 0,
      PENDING_RECONCILIATION: 1,
      UNRESOLVED_PERFORMER: 2,
      PENDING_SCORE: 3,
      IN_PROGRESS: 4,
      COMPLETED: 5,
    } as Record<string, number>;
    return (statusRank[left.status] ?? 99) - (statusRank[right.status] ?? 99)
      || (right.deadline?.getTime?.() ?? 0) - (left.deadline?.getTime?.() ?? 0);
  });

  return {
    data: {
      period,
      scope: { role: actor.role.code, userId: actor.id, organizationId: actor.organization, departmentId: actor.department },
      summary: { ...summary, projectedPoint: summary.totalPoint + summary.pendingPoint },
      assignees: enrichedAssignees,
      // Kept out of the slice: the sort above would otherwise let a long list of
      // scored rows cut the documents a leader still has to decide.
      documents: [...reviewDocuments, ...documents.slice(0, options.documentLimit ?? 2_000)],
    },
  };
};
