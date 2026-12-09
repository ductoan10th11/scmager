import { isValidObjectId } from "mongoose";
import {
  AuditLogModel,
  DocumentResultLinkModel,
  OfficeDocumentContextModel,
  UserModel,
} from "../models";
import { userRepository } from "../repositories/user.repository";
import type { AuthUser } from "../types/auth";
import { canonicalHash } from "../utils/canonical-hash";
import { badRequest, conflict, forbidden, notFound } from "../utils/http-error";
import { runMutation, type MutationSession } from "../utils/run-mutation";
import {
  createNotification,
  markAllDocumentResultNotificationsRead,
} from "./notification.service";
import {
  applyOfficeDocumentBusinessCompletion,
  clearOfficeDocumentBusinessCompletion,
  effectiveOfficeDocumentPoint,
  effectiveOfficeDocumentReworkCount,
  normalizeOfficeDocumentSymbol,
} from "./office-document-completion.service";
import { effectiveOfficeDocumentOwner } from "./office-document-owner.service";
import { isOfficeDocumentNotRequired } from "./office-document-not-required-state.service";
import { officeDocumentOwnerDirectoryFor } from "./office-document-owner-directory.service";
import { parseOfficeDate } from "./office-document-projection.service";

import { hasOfficeChiefPowers, isSupervisor, worksAsSpecialist } from "../utils/roles";
const idOf = (value: any) => String(value?._id ?? value ?? "");
const isAdmin = (actor: AuthUser) => actor.role.code === "ADMIN";
// SUPERVISOR holds the office chief's powers (I2), except on its own links (I3).
const isOrganizationLeader = (actor: AuthUser) =>
  hasOfficeChiefPowers(actor.role) || actor.role.code === "COMMUNE_LEADER";
const isApproverRole = (role: any) => hasOfficeChiefPowers(role) || role?.code === "COMMUNE_LEADER";
const isDepartmentLeader = (actor: AuthUser) =>
  actor.role.code === "DEPARTMENT_LEADER";
const isDuplicateKeyError = (error: any) => Number(error?.code) === 11000;
/** Query options carrying the mutation's session (none on the web fallback or in a preview). */
const inSession = (session: MutationSession | undefined) => (session ? { session } : {});

export const DOCUMENT_RESULT_INCOMING_POPULATE_SELECT =
  "_id organizationId externalDocumentId pageType observation management statusSync observedAt";
export const DOCUMENT_RESULT_OUTGOING_POPULATE_SELECT =
  "_id organizationId externalDocumentId pageType observation management statusSync observedAt";

const assertObjectId = (value: unknown, field: string) => {
  const result = String(value ?? "");
  if (!isValidObjectId(result)) throw badRequest(`${field} must be a valid ObjectId.`);
  return result;
};

const normalizedNote = (value: unknown, required = false) => {
  if (value === undefined || value === null) {
    if (required) throw badRequest("note is required.");
    return null;
  }
  if (typeof value !== "string") throw badRequest("note must be a string.");
  const result = value.trim().slice(0, 2_000);
  if (required && !result) throw badRequest("note is required.");
  return result || null;
};

const expectedRevision = (value: unknown) => {
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw badRequest("revision must be a positive integer.");
  }
  return revision;
};

const ensureOrganization = (actor: AuthUser, organizationId: unknown) => {
  if (isAdmin(actor)) return;
  if (!actor.organization || actor.organization !== idOf(organizationId)) {
    throw notFound("Document result link was not found.");
  }
};

const personMatchesActor = (person: any, actor: AuthUser) => {
  const values = [person?.userId, person?.username, person?.externalUsername]
    .map((value) => String(value ?? "").trim().toLowerCase())
    .filter(Boolean);
  return values.includes(actor.id.toLowerCase())
    || values.includes(String(actor.username ?? "").trim().toLowerCase());
};

const canReadIncoming = (actor: AuthUser, incoming: any) => {
  ensureOrganization(actor, incoming.organizationId);
  if (isAdmin(actor) || isOrganizationLeader(actor)) return true;
  const assignment = incoming.management?.assignment ?? {};
  const processing = incoming.statusSync?.processing ?? {};
  const directlyAssigned = idOf(assignment.userId) === actor.id
    || personMatchesActor(processing.currentAssignee, actor)
    || (processing.assignees ?? []).some((item: any) => personMatchesActor(item, actor));
  if (actor.role.code === "SPECIALIST") {
    return directlyAssigned
      || (incoming.observation?.recipients ?? []).some(
        (recipient: any) => recipient.role === "main" && personMatchesActor(recipient, actor),
      );
  }
  return directlyAssigned
    || (actor.department
      && (
        idOf(assignment.departmentId) === actor.department
        || (processing.assignees ?? []).some(
          (item: any) => idOf(item.departmentId) === actor.department,
        )
      ));
};

const canUseOutgoing = (actor: AuthUser, outgoing: any) => {
  ensureOrganization(actor, outgoing.organizationId);
  if (isAdmin(actor) || isOrganizationLeader(actor)) return true;
  const assignment = outgoing.management?.assignment ?? {};
  if (isDepartmentLeader(actor)) {
    return idOf(assignment.userId) === actor.id
      || Boolean(actor.department && idOf(assignment.departmentId) === actor.department);
  }
  return idOf(assignment.userId) === actor.id
    || personMatchesActor({
      userId: outgoing.management?.overrides?.draftingUserId
        ?? outgoing.observation?.draftingUserId,
    }, actor);
};

export const canReadDocumentResultLink = (
  actor: AuthUser,
  link: any,
  requireBothSides = false,
) => {
  const incoming = link?.incomingDocument;
  const outgoing = link?.outgoingDocument;
  if (!outgoing) return false;
  const canReadSource = incoming ? canReadIncoming(actor, incoming) : true;
  const canReadResult = canUseOutgoing(actor, outgoing);
  return requireBothSides
    ? canReadSource && canReadResult
    : canReadSource || canReadResult;
};

const loadIncomingById = async (actor: AuthUser, id: string, session?: MutationSession) => {
  const incoming: any = await OfficeDocumentContextModel.findOne({
    _id: id,
    pageType: "incoming",
  }, null, inSession(session)).lean();
  if (!incoming || !canReadIncoming(actor, incoming)) {
    throw notFound("Nhiệm vụ liên quan không tồn tại hoặc nằm ngoài phạm vi.");
  }
  return incoming;
};

const symbolOf = (context: any) =>
  context.management?.overrides?.soKyHieu
  ?? context.observation?.soKyHieu
  ?? "";

/**
 * `backfill: false` (previews) skips caching the normalized symbol on the
 * matched task, so a preview writes nothing.
 */
const resolveIncomingBySymbol = async (
  actor: AuthUser,
  rawSymbol: unknown,
  options: { session?: MutationSession; backfill?: boolean } = {},
) => {
  const symbol = normalizeOfficeDocumentSymbol(rawSymbol);
  if (!symbol) throw badRequest("soKyHieu is required.");
  if (!actor.organization && !isAdmin(actor)) {
    throw forbidden("User has no organization assigned.");
  }
  const candidates: any[] = await OfficeDocumentContextModel.find({
    pageType: "incoming",
    ...(actor.organization ? { organizationId: actor.organization } : {}),
    $or: [
      { normalizedSoKyHieu: symbol },
      { normalizedSoKyHieu: "" },
      { normalizedSoKyHieu: { $exists: false } },
    ],
  }, null, inSession(options.session))
    .select("organizationId observation statusSync management normalizedSoKyHieu")
    .limit(5_000)
    .lean();
  const matches = candidates.filter(
    (context) => normalizeOfficeDocumentSymbol(symbolOf(context)) === symbol
      && canReadIncoming(actor, context),
  );
  if (!matches.length) {
    throw notFound("Không tìm thấy nhiệm vụ có số ký hiệu này trong phạm vi của bạn.");
  }
  if (matches.length > 1) {
    throw conflict("Số ký hiệu khớp nhiều nhiệm vụ. Hãy mở nhiệm vụ và liên kết trực tiếp.", {
      matches: matches.map((item) => ({
        id: idOf(item),
        soKyHieu: symbolOf(item),
        subject: item.management?.overrides?.subject ?? item.observation?.subject ?? "",
      })),
    });
  }
  const incoming = matches[0];
  if (!incoming.normalizedSoKyHieu && options.backfill !== false) {
    await OfficeDocumentContextModel.updateOne(
      { _id: incoming._id },
      { $set: { normalizedSoKyHieu: symbol } },
      inSession(options.session),
    );
  }
  return incoming;
};

const loadOutgoing = async (actor: AuthUser, id: string, session?: MutationSession) => {
  const outgoing: any = await OfficeDocumentContextModel.findOne({
    _id: id,
    pageType: { $in: ["outgoing", "outgoing_c2"] },
  }, null, inSession(session)).lean();
  if (!outgoing || !canUseOutgoing(actor, outgoing)) {
    throw notFound("Sản phẩm không tồn tại hoặc nằm ngoài phạm vi.");
  }
  return outgoing;
};

const submittedAtFor = (outgoing: any, fallback: Date) => {
  const observed = {
    ...(outgoing.observation ?? {}),
    ...(outgoing.management?.overrides ?? {}),
  };
  const timelineDates = (observed.timeline ?? [])
    .flatMap((entry: any) => [
      entry?.["Thời gian"],
      entry?.["Đã xử lý"],
      entry?.["Đang xử lý"],
    ])
    .map((value: unknown) => parseOfficeDate(value))
    .filter((value: Date | null): value is Date => Boolean(value));
  if (timelineDates.length) {
    return timelineDates.sort(
      (left: Date, right: Date) => right.getTime() - left.getTime(),
    )[0];
  }
  return parseOfficeDate(outgoing.observedAt)
    ?? parseOfficeDate(observed.createdDate)
    ?? fallback;
};

const populateLink = (query: any) => query
  .populate(
    "incomingDocument",
    DOCUMENT_RESULT_INCOMING_POPULATE_SELECT,
  )
  .populate(
    "outgoingDocument",
    DOCUMENT_RESULT_OUTGOING_POPULATE_SELECT,
  )
  .populate("submittedBy", "_id username fullName position department role")
  .populate("performedBy", "_id username fullName position department role")
  .populate("approval.currentApprover", "_id username fullName position role")
  .populate("approval.history.actor", "_id username fullName position")
  .populate("approval.history.fromApprover", "_id username fullName position")
  .populate("approval.history.toApprover", "_id username fullName position");

const reload = async (id: string, session?: MutationSession) => {
  const link = await populateLink(DocumentResultLinkModel.findById(id, null, inSession(session)));
  if (!link) throw notFound("Document result link was not found.");
  return link;
};

const eligibleApproversFor = async (actor: AuthUser, organizationId: string) => {
  const users: any[] = await userRepository.findAssignmentParticipants({
    organization: organizationId,
    status: "ACTIVE",
  });
  return users.filter((candidate: any) => {
    if (idOf(candidate) === actor.id) return false;
    if (isApproverRole(candidate.role)) return true;
    return candidate.role?.code === "DEPARTMENT_LEADER"
      && actor.department
      && idOf(candidate.department) === actor.department;
  });
};

const fixedApproverFor = async (
  actor: AuthUser,
  organizationId: string,
  requestedApprover: unknown,
) => {
  // A supervisor's own link goes up like a specialist's (I3).
  if (worksAsSpecialist(actor.role)) {
    return { selfApproved: false, currentApprover: null };
  }
  if (isOrganizationLeader(actor)) return { selfApproved: true, currentApprover: actor.id };
  if (!isDepartmentLeader(actor)) {
    throw forbidden("Vai trò này không được gửi duyệt liên kết sản phẩm.");
  }
  const candidates: any[] = await userRepository.findAssignmentParticipants({
    organization: organizationId,
    status: "ACTIVE",
  });
  const requestedId = requestedApprover
    ? assertObjectId(requestedApprover, "approverId")
    : "";
  const target = requestedId
    ? candidates.find((candidate: any) => idOf(candidate) === requestedId)
    : candidates.find((candidate: any) =>
      ["OFFICE_CHIEF", "COMMUNE_LEADER"].includes(candidate.role?.code))
      ?? candidates.find((candidate: any) => isSupervisor(candidate.role));
  if (!target || !isApproverRole(target.role)) {
    throw badRequest("Trưởng phòng phải gửi Chánh văn phòng hoặc Lãnh đạo xã duyệt.");
  }
  return { selfApproved: false, currentApprover: idOf(target) };
};

const canApproveOpen = async (actor: AuthUser, link: any) => {
  if (!link.approval?.openToHigher || isAdmin(actor)) return false;
  ensureOrganization(actor, link.organization);
  if (isSupervisor(actor.role)
    && [link.performedBy, link.submittedBy].some((person) => idOf(person) === actor.id)) return false;
  if (isOrganizationLeader(actor)) return true;
  if (!isDepartmentLeader(actor) || !actor.department) return false;
  const performer: any = link.performedBy?._id
    ? link.performedBy
    : await userRepository.findPublicById(
      idOf(link.performedBy ?? link.submittedBy),
    );
  return idOf(performer?.department) === actor.department;
};

const canDecide = async (actor: AuthUser, link: any) =>
  idOf(link.approval?.currentApprover) === actor.id
  || canApproveOpen(actor, link);

export const DOCUMENT_RESULT_LINK_AUDIT_ACTIONS = {
  submitted: "DOCUMENT_RESULT_LINK_SUBMITTED",
  approved: "DOCUMENT_RESULT_LINK_APPROVED",
  returned: "DOCUMENT_RESULT_LINK_RETURNED",
  forwarded: "DOCUMENT_RESULT_LINK_FORWARDED",
} as const;

/** One AuditLog row of a result link, in the mutation's session (Story 9.4, AD-45). */
const createAudit = async (
  actor: AuthUser,
  action: string,
  link: any,
  metadata: Record<string, unknown>,
  session: MutationSession,
) => {
  const entry = {
    actor: actor.id,
    action,
    entityModel: "DocumentResultLink",
    entityId: link._id,
    organization: link.organization,
    department: actor.department,
    metadata,
  };
  if (session) {
    const [created] = await AuditLogModel.create([entry], { session });
    return created;
  }
  return AuditLogModel.create(entry);
};

/**
 * A step after the commit (notifications, marking read): the write already
 * happened, so a failure is logged and never thrown (as before, when these
 * steps ran in `Promise.allSettled`; an MCP call would end UNKNOWN_OUTCOME).
 */
const afterCommit = async (step: string, work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    console.error("Document result link post-commit step failed:", { step, message: (error as Error)?.message });
  }
};

/** Same message as an approval losing the race: the source task is already completed by other evidence. */
const SOURCE_COMPLETED_ELSEWHERE = "Nhiệm vụ nguồn đã được hoàn thành bằng một kết quả khác.";

/**
 * Read-only twin of the filter of `applyOfficeDocumentBusinessCompletion`:
 * whether approving `linkId` would find the source task completed by other
 * evidence (previews only; the write learns it from the conditional update).
 */
const sourceCompletedElsewhere = (incoming: any, linkId: string, outgoingId = "") => {
  const business = incoming?.management?.businessCompletion ?? {};
  if (business.completed !== true || business.evidenceType === "MANUAL") return false;
  // The clerk published this very product: the link only confirms that completion.
  if (business.evidenceType === "PUBLICATION" && outgoingId && idOf(business.evidenceId) === outgoingId) return false;
  return !(business.evidenceType === "DOCUMENT_RESULT" && idOf(business.evidenceId) === linkId);
};

const notify = (
  recipient: string,
  actor: AuthUser,
  type: string,
  title: string,
  link: any,
  revision: number,
  message?: string,
) => createNotification({
  recipient,
  actor: actor.id,
  type,
  title,
  message,
  relatedModel: "DocumentResultLink",
  relatedId: idOf(link),
  metadata: {
    revision,
    dedupeKey: `document-result:${idOf(link)}:${type}:${revision}`,
  },
});

const applyLinkCompletion = async (
  link: any,
  incoming: any,
  outgoing: any,
  approvedBy: string,
  approvedAt: Date,
  session: MutationSession,
) => {
  if (!incoming) return { standalone: true };
  const values = documentResultCompletionValues(
    incoming,
    link.approval?.history ?? [],
  );
  return applyOfficeDocumentBusinessCompletion({
  incomingDocumentId: idOf(link.incomingDocument),
  organizationId: idOf(link.organization),
  evidenceType: "DOCUMENT_RESULT",
  evidenceId: idOf(link),
  submittedBy: idOf(link.performedBy ?? link.submittedBy),
  submittedAt: new Date(link.submittedAt),
  approvedBy,
  approvedAt,
  point: values.point,
  reworkCount: values.reworkCount,
  answeringProductId: idOf(link.outgoingDocument),
}, session);
};

export const documentResultCompletionValues = (
  incoming: any,
  approvalHistory: any[] = [],
) => ({
  point: effectiveOfficeDocumentPoint(incoming),
  reworkCount: effectiveOfficeDocumentReworkCount(incoming)
    + approvalHistory.filter(
      (entry: any) => entry.action === "RETURNED",
    ).length,
});

export const resolveDocumentResultPerformerId = (
  _actorId: string,
  outgoing: any,
  _incoming?: any,
) => {
  const assignedUserId = outgoing.management?.product?.performerStatus === "RESOLVED"
    ? idOf(outgoing.management?.assignment?.userId)
    : "";
  return isValidObjectId(assignedUserId) ? assignedUserId : null;
};

const resolveDocumentResultPerformer = async (
  actorId: string,
  outgoing: any,
  incoming?: any,
) => {
  const organizationId = idOf(outgoing.organizationId);
  const observed = {
    ...(outgoing.observation ?? {}),
    ...(outgoing.management?.overrides ?? {}),
  };
  const draftingUserId = String(observed.draftingUserId ?? "").trim();
  const draftingUser = String(observed.draftingUser ?? "").trim();
  const usernameCandidates = draftingUserId
    ? [...new Set([
      draftingUserId.toLowerCase(),
      draftingUserId.toLowerCase().replace(/\.lsn$/u, ""),
    ])]
    : [];
  const identityFilters: Record<string, unknown>[] = [];
  if (isValidObjectId(draftingUserId)) {
    identityFilters.push({ _id: draftingUserId });
  }
  if (usernameCandidates.length) {
    identityFilters.push({ username: { $in: usernameCandidates } });
  }
  if (identityFilters.length) {
    const users: any[] = await UserModel.find({
      organization: organizationId,
      status: "ACTIVE",
      $or: identityFilters,
    })
      .select("_id")
      .limit(2)
      .lean();
    if (users.length === 1) return idOf(users[0]);
    if (users.length > 1) {
      throw conflict("Danh tính người soạn thảo khớp nhiều tài khoản trong tổ chức.");
    }
  }
  if (draftingUser) {
    const users: any[] = await UserModel.find({
      organization: organizationId,
      status: "ACTIVE",
      fullName: draftingUser,
    })
      .select("_id")
      .limit(2)
      .lean();
    if (users.length === 1) return idOf(users[0]);
  }
  const resolved = resolveDocumentResultPerformerId(actorId, outgoing, incoming);
  if (resolved) {
    const verified: any = await UserModel.findOne({
      _id: resolved,
      organization: organizationId,
      status: "ACTIVE",
    }).select("_id").lean();
    if (verified) return idOf(verified);
  }
  throw conflict(
    "Không xác định duy nhất người soạn thảo của sản phẩm. Hãy phân công lại trước khi gửi duyệt.",
  );
};

const finalizeLinkApproval = async ({
  actor,
  link,
  incoming,
  outgoing,
  now,
  note,
  session,
}: {
  actor: AuthUser;
  link: any;
  incoming: any;
  outgoing: any;
  now: Date;
  note: string | null;
  session: MutationSession;
}) => {
  const linkId = idOf(link);
  const organizationId = idOf(link.organization);
  const incomingDocumentId = idOf(link.incomingDocument);
  const source = await applyLinkCompletion(
    link,
    incoming,
    outgoing,
    actor.id,
    now,
    session,
  );
  if (!source) {
    throw conflict(SOURCE_COMPLETED_ELSEWHERE);
  }

  const updated: any = await DocumentResultLinkModel.findOneAndUpdate(
    {
      _id: linkId,
      status: "PENDING_APPROVAL",
      revision: Number(link.revision),
    },
    {
      $set: {
        status: "APPROVED",
        approvedAt: now,
        "approval.currentApprover": actor.id,
        "approval.openToHigher": false,
        "approval.approvedAt": now,
      },
      $inc: { revision: 1 },
      $push: {
        "approval.history": {
          action: "APPROVED",
          actor: actor.id,
          fromApprover: actor.id,
          toApprover: null,
          note,
          actedAt: now,
        },
      },
    },
    { new: true, runValidators: true, ...inSession(session) },
  );
  if (updated) {
    await OfficeDocumentContextModel.updateOne(
      { _id: idOf(outgoing), organizationId },
      {
        $set: {
          // D1: linking marks the task as answered; the product keeps its own score.
          "management.product.classification": "LINKED_RESULT",
          "management.product.lastReconciledAt": now,
          "management.product.lastError": "",
        },
      },
      inSession(session),
    );
    return updated;
  }

  const latest: any = await DocumentResultLinkModel.findById(linkId, null, inSession(session)).lean();
  if (incoming && latest?.status !== "APPROVED") {
    await clearOfficeDocumentBusinessCompletion({
      incomingDocumentId,
      organizationId,
      evidenceType: "DOCUMENT_RESULT",
      evidenceId: linkId,
    }, session);
  }
  throw conflict("Sản phẩm đã được người khác xử lý. Hãy tải lại.");
};

export const resolveDocumentResultLinkService = async (
  actor: AuthUser,
  query: Record<string, unknown>,
  // Review L2 (Epic 9): a caller inside a transaction passes its session; a preview passes `backfill: false`.
  options: { session?: MutationSession; backfill?: boolean } = {},
) => {
  const incoming = await resolveIncomingBySymbol(actor, query.soKyHieu, options);
  return {
    data: {
      id: idOf(incoming),
      soKyHieu: symbolOf(incoming),
      subject: incoming.management?.overrides?.subject ?? incoming.observation?.subject ?? "",
      dueDate: incoming.management?.overrides?.dueDate ?? incoming.observation?.dueDate ?? "",
      assignee: effectiveOfficeDocumentOwner(incoming, {
        directory: await officeDocumentOwnerDirectoryFor(incoming),
      }),
      point: effectiveOfficeDocumentPoint(incoming),
    },
  };
};

export const listDocumentResultLinksService = async (
  actor: AuthUser,
  query: Record<string, unknown>,
) => {
  const allowed = new Set([
    "incomingDocumentId",
    "outgoingDocumentId",
    "pendingForMe",
    "status",
    "page",
    "limit",
  ]);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) throw badRequest(`Unsupported query parameter: ${key}.`);
  }
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
  const filter: Record<string, unknown> = {};
  if (!isAdmin(actor)) {
    if (!actor.organization) throw forbidden("User has no organization assigned.");
    filter.organization = actor.organization;
  }
  if (query.incomingDocumentId) {
    filter.incomingDocument = assertObjectId(query.incomingDocumentId, "incomingDocumentId");
  }
  if (query.outgoingDocumentId) {
    filter.outgoingDocument = assertObjectId(query.outgoingDocumentId, "outgoingDocumentId");
  }
  if (query.status) {
    const requestedStatuses = String(query.status)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const invalid = requestedStatuses.find(
      (value) => ![
        "PENDING_APPROVAL",
        "APPROVED",
        "RETURNED",
        "SUPERSEDED",
      ].includes(value),
    );
    if (invalid) throw badRequest(`status is invalid: ${invalid}.`);
    if (requestedStatuses.length) filter.status = { $in: requestedStatuses };
  }
  if (query.pendingForMe === "true") {
    filter.status = "PENDING_APPROVAL";
    filter.$or = [
      { "approval.currentApprover": actor.id },
      { "approval.openToHigher": true },
    ];
  }
  const links: any[] = await populateLink(
    DocumentResultLinkModel.find(filter).sort({ updatedAt: -1 }),
  );
  const visible = [];
  for (const link of links) {
    const incoming = link.incomingDocument;
    const outgoing = link.outgoingDocument;
    if (!outgoing) continue;
    if (!canReadDocumentResultLink(actor, link)) continue;
    if (query.pendingForMe === "true" && !(await canDecide(actor, link))) continue;
    visible.push(link);
  }
  const start = (page - 1) * limit;
  const participants: any[] = actor.organization
    ? await userRepository.findAssignmentParticipants({
      organization: actor.organization,
      status: "ACTIVE",
    })
    : [];
  const approvers = participants
    .filter((candidate: any) => {
      if (idOf(candidate) === actor.id) return false;
      if (isDepartmentLeader(actor)) {
        return isApproverRole(candidate.role);
      }
      if (hasOfficeChiefPowers(actor.role)) {
        return candidate.role?.code === "COMMUNE_LEADER";
      }
      return false;
    })
    .map((candidate: any) => ({
      id: idOf(candidate),
      fullName: candidate.fullName ?? "",
      position: candidate.position ?? "",
      roleCode: candidate.role?.code ?? "",
    }));
  return {
    data: visible.slice(start, start + limit),
    meta: {
      page,
      limit,
      total: visible.length,
      totalPages: Math.ceil(visible.length / limit),
      approvers,
    },
  };
};

/**
 * Every check of `POST /document-result-links`, in the web's order, with
 * reads in the mutation's session (Story 9.4). Shared by the write and its
 * preview so both refuse the same way. Writes nothing but, on the write path,
 * the normalized-symbol cache of a task matched by `soKyHieu`.
 */
const planDocumentResultLinkCreate = async (
  actor: AuthUser,
  body: Record<string, unknown>,
  session: MutationSession,
  options: { backfill: boolean },
) => {
  const outgoingId = assertObjectId(body.outgoingDocumentId, "outgoingDocumentId");
  const outgoing = await loadOutgoing(actor, outgoingId, session);
  const hasIncomingReference = Boolean(
    body.incomingDocumentId
    || String(body.soKyHieu ?? "").trim(),
  );
  if (!hasIncomingReference) {
    throw badRequest(
      "Nhiệm vụ liên quan là bắt buộc khi tạo liên kết sản phẩm.",
    );
  }
  const incoming = body.incomingDocumentId
    ? await loadIncomingById(
      actor,
      assertObjectId(body.incomingDocumentId, "incomingDocumentId"),
      session,
    )
    : await resolveIncomingBySymbol(actor, body.soKyHieu, { session, backfill: options.backfill });
  if (
    incoming
    && idOf(incoming.organizationId) !== idOf(outgoing.organizationId)
  ) {
    throw forbidden("Nhiệm vụ và sản phẩm phải thuộc cùng tổ chức.");
  }
  // Its result would be approved and then counted nowhere, the task being out of KPI.
  if (isOfficeDocumentNotRequired(incoming)) {
    throw conflict("Nhiệm vụ đã được xác nhận không cần làm. Lãnh đạo cần khôi phục trước khi liên kết sản phẩm.");
  }
  const existingForOutgoing: any = await DocumentResultLinkModel.findOne({
    organization: outgoing.organizationId,
    outgoingDocument: outgoing._id,
  }, null, inSession(session));
  if (
    existingForOutgoing
    && idOf(existingForOutgoing.incomingDocument) !== idOf(incoming)
  ) {
    throw conflict("Sản phẩm đã được liên kết với một nhiệm vụ khác.", {
      id: idOf(existingForOutgoing),
      status: existingForOutgoing.status,
    });
  }
  const existing = existingForOutgoing;
  if (existing && existing.status !== "RETURNED") {
    throw conflict("Sản phẩm đã được liên kết với nhiệm vụ này.", {
      id: idOf(existing),
      status: existing.status,
    });
  }
  if (
    existing
    && ![idOf(existing.submittedBy), idOf(existing.performedBy)].includes(actor.id)
  ) {
    throw forbidden("Chỉ người đã khai báo sản phẩm mới được gửi duyệt lại.");
  }

  const now = new Date();
  const submittedAt = submittedAtFor(outgoing, now);
  const approver = await fixedApproverFor(
    actor,
    idOf(outgoing.organizationId),
    body.approverId,
  );
  const note = normalizedNote(body.note);
  const performedBy = await resolveDocumentResultPerformer(
    actor.id,
    outgoing,
    incoming,
  );
  return { outgoing, incoming, existing, now, submittedAt, approver, note, performedBy };
};

/**
 * Preview of `createDocumentResultLinkService` (Story 9.4): the same checks,
 * nothing written. `data`: the product, the task and the returned link being
 * resubmitted (if any); `change`: the link as it would be written.
 * `fingerprint`: the resubmitted link's `revision`, or a hash of the pair when
 * the link is new (the unique index guards a concurrent first creation).
 */
export const previewDocumentResultLinkCreateService = async (
  actor: AuthUser,
  body: Record<string, unknown>,
) => {
  const plan = await planDocumentResultLinkCreate(actor, body, null, { backfill: false });
  const { outgoing, incoming, existing, approver, performedBy } = plan;
  // A self-approved link is finalized at once: refuse now what the approval would refuse.
  if (approver.selfApproved && incoming && sourceCompletedElsewhere(incoming, existing ? idOf(existing) : "", idOf(outgoing))) {
    throw conflict(SOURCE_COMPLETED_ELSEWHERE);
  }
  return {
    data: { outgoing, incoming, existing: existing ?? null },
    change: {
      resubmitted: Boolean(existing),
      status: approver.selfApproved ? "APPROVED" : "PENDING_APPROVAL",
      selfApproved: approver.selfApproved,
      currentApprover: approver.currentApprover,
      openToHigher: !approver.selfApproved && !approver.currentApprover,
      performedBy,
      submittedBy: existing ? idOf(existing.submittedBy) : actor.id,
      note: plan.note,
    },
    fingerprint: existing
      ? String(Number(existing.revision))
      : canonicalHash({ outgoingDocumentId: idOf(outgoing), incomingDocumentId: idOf(incoming), existing: null }),
  };
};

export const createDocumentResultLinkService = async (
  actor: AuthUser,
  body: Record<string, unknown>,
) => {
  // Link, product classification, the approval of a self-approved link and the audit commit together (AD-45).
  const written = await runMutation(async (session) => {
    const plan = await planDocumentResultLinkCreate(actor, body, session, { backfill: true });
    const { outgoing, incoming, existing, now, submittedAt, approver, note, performedBy } = plan;
    let link: any;
    const resubmitted = Boolean(existing);
    if (existing) {
      const updated = await DocumentResultLinkModel.findOneAndUpdate(
        { _id: existing._id, status: "RETURNED", revision: existing.revision },
        {
          $set: {
            status: "PENDING_APPROVAL",
            submittedAt,
            approvedAt: null,
            performedBy,
            "approval.currentApprover": approver.currentApprover,
            "approval.openToHigher": !approver.selfApproved && !approver.currentApprover,
            "approval.submittedAt": now,
            "approval.approvedAt": null,
            "approval.returnedAt": null,
          },
          $inc: { revision: 1 },
          $push: {
            "approval.history": {
              action: "SUBMITTED",
              actor: actor.id,
              fromApprover: null,
              toApprover: approver.currentApprover,
              note,
              actedAt: now,
            },
          },
        },
        { new: true, runValidators: true, ...inSession(session) },
      );
      if (!updated) throw conflict("Liên kết đã thay đổi. Hãy tải lại.");
      link = updated;
    } else {
      const doc = {
        organization: outgoing.organizationId,
        incomingDocument: incoming?._id ?? null,
        outgoingDocument: outgoing._id,
        status: "PENDING_APPROVAL",
        submittedBy: actor.id,
        performedBy,
        submittedAt,
        approvedAt: null,
        revision: 1,
        approval: {
          currentApprover: approver.currentApprover,
          openToHigher: !approver.selfApproved && !approver.currentApprover,
          submittedAt: now,
          approvedAt: null,
          history: [{
            action: "SUBMITTED",
            actor: actor.id,
            fromApprover: null,
            toApprover: approver.currentApprover,
            note,
            actedAt: now,
          }],
        },
      };
      try {
        link = session
          ? (await DocumentResultLinkModel.create([doc], { session }))[0]
          : await DocumentResultLinkModel.create(doc);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw conflict("Sản phẩm đã được liên kết với một nhiệm vụ khác.");
        }
        throw error;
      }
    }

    await OfficeDocumentContextModel.updateOne(
      { _id: outgoing._id, organizationId: outgoing.organizationId },
      {
        $set: {
          "management.product.classification": "PENDING_RELATION",
          "management.product.lastReconciledAt": now,
          "management.product.lastError": "",
        },
      },
      inSession(session),
    );

    if (approver.selfApproved) {
      try {
        link = await finalizeLinkApproval({
          actor,
          link,
          incoming,
          outgoing,
          now,
          note,
          session,
        });
      } catch (error) {
        // In a transaction the abort undoes everything; the compensation is
        // for the standalone fallback (no transaction) only.
        if (!session) {
          if (resubmitted) {
            await DocumentResultLinkModel.updateOne(
              {
                _id: link._id,
                status: "PENDING_APPROVAL",
                revision: link.revision,
              },
              {
                $set: {
                  status: "RETURNED",
                  approvedAt: null,
                  "approval.currentApprover": null,
                  "approval.openToHigher": false,
                  "approval.approvedAt": null,
                  "approval.returnedAt": now,
                },
                $inc: { revision: 1 },
              },
            );
          } else {
            await DocumentResultLinkModel.deleteOne({
              _id: link._id,
              status: "PENDING_APPROVAL",
            });
          }
        }
        throw error;
      }
    }
    await createAudit(actor, approver.selfApproved
      ? DOCUMENT_RESULT_LINK_AUDIT_ACTIONS.approved
      : DOCUMENT_RESULT_LINK_AUDIT_ACTIONS.submitted, link, {
      incomingDocumentId: idOf(incoming),
      outgoingDocumentId: idOf(outgoing),
      revision: link.revision,
    }, session);
    return { link, approver, outgoing };
  });

  const { link, approver, outgoing } = written;
  if (!approver.selfApproved) {
    await afterCommit("notify approvers", async () => {
      const recipients = approver.currentApprover
        ? [{ _id: approver.currentApprover }]
        : await eligibleApproversFor(actor, idOf(outgoing.organizationId));
      await Promise.allSettled(recipients.map((recipient: any) => notify(
        idOf(recipient),
        actor,
        "DOCUMENT_RESULT_SUBMITTED",
        "Có sản phẩm chờ duyệt",
        link,
        Number(link.revision),
        outgoing.observation?.subject ?? "",
      )));
    });
  }
  return { data: await reload(idOf(link)) };
};

// ---------------------------------------------------------------------------
// Decisions: approve, return, forward (Story 9.4)
// ---------------------------------------------------------------------------

export type DocumentResultLinkDecision = "approve" | "return" | "forward";

const DECISION_FORBIDDEN: Record<DocumentResultLinkDecision, string> = {
  approve: "Bạn không có quyền duyệt sản phẩm này.",
  return: "Bạn không có quyền trả lại sản phẩm này.",
  forward: "Bạn không có quyền chuyển duyệt sản phẩm này.",
};

/**
 * Every check of `/:id/{approve,return,forward}`, in the web's order: body
 * fields the route reads first, then the link (read in the mutation's
 * session), organization, state, deciding right and the forward target.
 * `requireRevision: false` in a preview (the confirm step carries it).
 */
const checkDocumentResultLinkDecision = async (
  actor: AuthUser,
  action: DocumentResultLinkDecision,
  linkId: string,
  body: Record<string, unknown>,
  session: MutationSession,
  requireRevision: boolean,
) => {
  const revision = requireRevision ? expectedRevision(body.revision) : null;
  let note: string | null = null;
  let targetId: string | null = null;
  if (action === "forward") targetId = assertObjectId(body.approverId, "approverId");
  if (action !== "approve") note = normalizedNote(body.note, true);
  const current: any = await reload(linkId, session);
  ensureOrganization(actor, current.organization);
  if (current.status !== "PENDING_APPROVAL") {
    throw conflict("Sản phẩm không còn ở trạng thái chờ duyệt.");
  }
  if (!(await canDecide(actor, current))) throw forbidden(DECISION_FORBIDDEN[action]);
  let target: any = null;
  if (action === "approve") note = normalizedNote(body.note);
  if (action === "forward") {
    target = await userRepository.findPublicById(targetId!);
    if (!target || idOf(target.organization) !== idOf(current.organization) || target.status !== "ACTIVE") {
      throw badRequest("Người duyệt mới không hợp lệ.");
    }
    const validTarget = isDepartmentLeader(actor)
      ? isApproverRole(target.role)
      : hasOfficeChiefPowers(actor.role)
        ? target.role?.code === "COMMUNE_LEADER"
        : false;
    if (!validTarget || targetId === actor.id) {
      throw forbidden("Chỉ được chuyển lên người duyệt cấp cao hơn.");
    }
  }
  return { current, revision, note, targetId, target };
};

/**
 * Preview of approve/return/forward (Story 9.4): the write's checks, nothing
 * written. `data`: the link now (populated as the web returns it); `change`:
 * its state after the decision; `target`: the forward approver (public
 * profile); `fingerprint`: the link's `revision` (AD-53).
 */
export const previewDocumentResultLinkDecisionService = async (
  actor: AuthUser,
  id: unknown,
  action: DocumentResultLinkDecision,
  body: Record<string, unknown> = {},
) => {
  const linkId = assertObjectId(id, "id");
  const checked = await checkDocumentResultLinkDecision(actor, action, linkId, body, null, false);
  const { current, note, targetId, target } = checked;
  if (action === "approve" && current.incomingDocument && sourceCompletedElsewhere(current.incomingDocument, linkId, idOf(current.outgoingDocument))) {
    throw conflict(SOURCE_COMPLETED_ELSEWHERE);
  }
  const change = action === "approve"
    ? { status: "APPROVED", currentApprover: actor.id, openToHigher: false, sourceCompleted: Boolean(current.incomingDocument) }
    : action === "return"
      ? { status: "RETURNED", currentApprover: null, openToHigher: false, sourceCompleted: false }
      : { status: "PENDING_APPROVAL", currentApprover: targetId, openToHigher: false, sourceCompleted: false };
  return {
    data: current,
    change: { ...change, action, note },
    target,
    fingerprint: String(Number(current.revision)),
  };
};

const linkRecipients = (link: any) => [...new Set([
  idOf(link.submittedBy),
  idOf(link.performedBy ?? link.submittedBy),
].filter(Boolean))];

export const approveDocumentResultLinkService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const linkId = assertObjectId(id, "id");
  const updated: any = await runMutation(async (session) => {
    const { current, revision, note } = await checkDocumentResultLinkDecision(actor, "approve", linkId, body, session, true);
    if (Number(current.revision) !== revision) {
      throw conflict("Sản phẩm đã thay đổi. Hãy tải lại.");
    }
    const approved = await finalizeLinkApproval({
      actor,
      link: current,
      incoming: current.incomingDocument ?? null,
      outgoing: current.outgoingDocument,
      now: new Date(),
      note,
      session,
    });
    await createAudit(actor, DOCUMENT_RESULT_LINK_AUDIT_ACTIONS.approved, approved, {
      revision: approved.revision,
    }, session);
    return approved;
  });
  await afterCommit("approve notifications", () => Promise.allSettled([
    markAllDocumentResultNotificationsRead(linkId),
    ...linkRecipients(updated).map((recipient) => notify(
      recipient,
      actor,
      "DOCUMENT_RESULT_APPROVED",
      "Sản phẩm đã được duyệt",
      updated,
      Number(updated.revision),
    )),
  ]));
  return { data: await reload(linkId) };
};

export const returnDocumentResultLinkService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const linkId = assertObjectId(id, "id");
  const { updated, note } = await runMutation(async (session) => {
    const checked = await checkDocumentResultLinkDecision(actor, "return", linkId, body, session, true);
    const { current, revision } = checked;
    const now = new Date();
    const returned: any = await DocumentResultLinkModel.findOneAndUpdate(
      { _id: linkId, status: "PENDING_APPROVAL", revision },
      {
        $set: {
          status: "RETURNED",
          "approval.currentApprover": null,
          "approval.openToHigher": false,
          "approval.returnedAt": now,
        },
        $inc: { revision: 1 },
        $push: {
          "approval.history": {
            action: "RETURNED",
            actor: actor.id,
            fromApprover: actor.id,
            toApprover: current.submittedBy?._id ?? current.submittedBy,
            note: checked.note,
            actedAt: now,
          },
        },
      },
      { new: true, runValidators: true, ...inSession(session) },
    );
    if (!returned) throw conflict("Sản phẩm đã được người khác xử lý. Hãy tải lại.");
    await createAudit(actor, DOCUMENT_RESULT_LINK_AUDIT_ACTIONS.returned, returned, {
      note: checked.note,
      revision: returned.revision,
    }, session);
    return { updated: returned, note: checked.note };
  });
  await afterCommit("return notifications", () => Promise.allSettled([
    markAllDocumentResultNotificationsRead(linkId),
    ...linkRecipients(updated).map((recipient) => notify(
      recipient,
      actor,
      "DOCUMENT_RESULT_RETURNED",
      "Sản phẩm cần bổ sung",
      updated,
      Number(updated.revision),
      note ?? undefined,
    )),
  ]));
  return { data: await reload(linkId) };
};

export const forwardDocumentResultLinkService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const linkId = assertObjectId(id, "id");
  const { updated, note, targetId } = await runMutation(async (session) => {
    const checked = await checkDocumentResultLinkDecision(actor, "forward", linkId, body, session, true);
    const now = new Date();
    const forwarded: any = await DocumentResultLinkModel.findOneAndUpdate(
      { _id: linkId, status: "PENDING_APPROVAL", revision: checked.revision },
      {
        $set: {
          "approval.currentApprover": checked.targetId,
          "approval.openToHigher": false,
        },
        $inc: { revision: 1 },
        $push: {
          "approval.history": {
            action: "FORWARDED",
            actor: actor.id,
            fromApprover: actor.id,
            toApprover: checked.targetId,
            note: checked.note,
            actedAt: now,
          },
        },
      },
      { new: true, runValidators: true, ...inSession(session) },
    );
    if (!forwarded) throw conflict("Sản phẩm đã được người khác xử lý. Hãy tải lại.");
    await createAudit(actor, DOCUMENT_RESULT_LINK_AUDIT_ACTIONS.forwarded, forwarded, {
      targetId: checked.targetId,
      note: checked.note,
      revision: forwarded.revision,
    }, session);
    return { updated: forwarded, note: checked.note, targetId: checked.targetId! };
  });
  await afterCommit("forward notifications", () => Promise.allSettled([
    markAllDocumentResultNotificationsRead(linkId),
    notify(
      targetId,
      actor,
      "DOCUMENT_RESULT_FORWARDED",
      "Sản phẩm được chuyển duyệt",
      updated,
      Number(updated.revision),
      note ?? undefined,
    ),
  ]));
  return { data: await reload(linkId) };
};
