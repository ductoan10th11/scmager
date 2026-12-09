import { isValidObjectId } from "mongoose";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import type { AuthUser } from "../types/auth";
import { badRequest, conflict, forbidden, notFound } from "../utils/http-error";
import { runMutation, type MutationSession } from "../utils/run-mutation";
import { appendOfficeDocumentManagementNote } from "./office-document-completion.service";
import {
  OFFICE_DOCUMENT_AUDIT_ACTIONS,
  afterOfficeDocumentCommit,
  assertOfficeDocumentFingerprint,
  assertOfficeDocumentOrganization,
  officeDocumentComplaintState,
  officeDocumentFingerprint,
  officeDocumentNotRequiredState,
  officeDocumentScopeState,
  writeOfficeDocumentAudit,
  type OfficeDocumentMutationOptions,
} from "./office-document-mutation.service";
import { notifyDepartmentLeaders, notifyRoleUsers, notifyUser } from "./notification.service";
import { officeDocumentOwnerDirectoryFor } from "./office-document-owner-directory.service";
import {
  effectiveOfficeDocumentOwner,
  effectiveOfficeDocumentOwnerId,
} from "./office-document-owner.service";
import { officeDocumentNotRequiredStatus } from "./office-document-not-required-state.service";
import { isSupervisor, worksAsSpecialist } from "../utils/roles";

const idOf = (value: any) => String(value?._id ?? value ?? "");
const actorName = (actor: AuthUser) => actor.fullName || actor.username || "";

// These roles span the organization, so a department with no leader is not stuck.
const ORGANIZATION_DECIDER_ROLES = ["ADMIN", "OFFICE_CHIEF", "SUPERVISOR", "COMMUNE_LEADER"];
const MAX_TEXT_LENGTH = 2_000;

const requiredText = (value: unknown, emptyMessage: string, tooLongMessage: string) => {
  const text = String(value ?? "").trim();
  if (!text) throw badRequest(emptyMessage);
  if (text.length > MAX_TEXT_LENGTH) throw badRequest(tooLongMessage);
  return text;
};

const optionalText = (value: unknown, tooLongMessage: string) => {
  const text = String(value ?? "").trim();
  if (text.length > MAX_TEXT_LENGTH) throw badRequest(tooLongMessage);
  return text;
};

const loadContext = async (actor: AuthUser, id: unknown, session: MutationSession = null) => {
  const contextId = String(id ?? "");
  if (!isValidObjectId(contextId)) throw badRequest("id must be a valid ObjectId.");
  const context: any = await OfficeDocumentContextModel.findById(contextId, null, session ? { session } : undefined).lean();
  if (!context) throw notFound("Office document context was not found.");
  assertOfficeDocumentOrganization(actor, context);
  if (context.pageType !== "incoming") {
    throw badRequest("Chỉ văn bản đến mới được chuyển lại lãnh đạo là việc không cần làm.");
  }
  return context;
};

const symbolOf = (context: any) =>
  context.management?.overrides?.soKyHieu ?? context.observation?.soKyHieu ?? "";

const summarize = (context: any) => {
  const state = context.management?.notRequired ?? {};
  return {
    id: idOf(context._id),
    soKyHieu: symbolOf(context),
    subject: context.management?.overrides?.subject ?? context.observation?.subject ?? "",
    notRequired: {
      status: state.status ?? "NONE",
      reason: state.reason ?? "",
      decisionNote: state.decisionNote ?? "",
      requestedBy: state.requestedBy ? idOf(state.requestedBy) : null,
      requestedByName: state.requestedByName ?? "",
      requestedAt: state.requestedAt ?? null,
      decidedBy: state.decidedBy ? idOf(state.decidedBy) : null,
      decidedAt: state.decidedAt ?? null,
      history: state.history ?? [],
    },
  };
};

/**
 * What a not-required action reads or writes: the owner, the review state, and
 * the result and complaint that can block it.
 */
const notRequiredFingerprintState = (context: any) => ({
  scope: officeDocumentScopeState(context),
  notRequired: officeDocumentNotRequiredState(context),
  businessCompleted: context.management?.businessCompletion?.completed === true,
  complaintStatus: officeDocumentComplaintState(context).status,
});

const ownerOf = async (context: any) => effectiveOfficeDocumentOwner(context, {
  directory: await officeDocumentOwnerDirectoryFor(context),
});

/**
 * The leader of the owner's department, or anyone senior across the organization.
 * Ownership comes from the effective owner: the assignment on the document usually
 * names whoever dispatched it, and that leader may sit in another department.
 */
export const assertCanManageOfficeDocumentOwner = async (actor: AuthUser, context: any) => {
  // I3: a supervisor acts as an office chief on other people's documents only.
  if (isSupervisor(actor.role) && effectiveOfficeDocumentOwnerId(context) === actor.id) {
    throw forbidden("Chuyên viên giám sát không được tự xử lý văn bản của mình.");
  }
  if (ORGANIZATION_DECIDER_ROLES.includes(actor.role.code)) return;
  if (actor.role.code !== "DEPARTMENT_LEADER") {
    throw forbidden("Chỉ lãnh đạo mới thực hiện được thao tác này.");
  }
  const owner = await ownerOf(context);
  if (!actor.department || owner.departmentId !== actor.department) {
    throw forbidden("Trưởng phòng chỉ xử lý việc của chuyên viên trong phòng mình.");
  }
};

/**
 * Applies a state change only if the document is still in the state it was read
 * in, so two leaders deciding at once cannot both win and lose a history entry.
 * Only management.notRequired is written: never management.updatedBy, which would
 * turn the document into a manual assignment, nor assignmentMode or the assignment.
 */
const applyTransition = async (
  actor: AuthUser,
  context: any,
  input: {
    from: Record<string, unknown>;
    action: "REQUESTED" | "CONFIRMED" | "REJECTED" | "CANCELLED" | "RESTORED" | "DISCARDED";
    note: string;
    at: Date;
    set: Record<string, unknown>;
  },
  session: MutationSession = null,
): Promise<any> => OfficeDocumentContextModel.findOneAndUpdate(
    { _id: context._id, ...input.from },
    {
      $set: Object.fromEntries(
        Object.entries(input.set).map(([field, value]) => [`management.notRequired.${field}`, value]),
      ),
      $push: {
        "management.notRequired.history": {
          action: input.action,
          actor: actor.id,
          actorName: actorName(actor),
          note: input.note,
          actedAt: input.at,
        },
      },
    },
    { new: true, runValidators: true, ...(session ? { session } : {}) },
  ).lean();

const transition = async (
  actor: AuthUser,
  context: any,
  input: Parameters<typeof applyTransition>[2] & { conflictMessage: string },
  session: MutationSession = null,
) => {
  const { conflictMessage, ...change } = input;
  const updated = await applyTransition(actor, context, change, session);
  if (!updated) throw conflict(conflictMessage);
  return updated;
};

const appendNote = (context: any, entry: string, session: MutationSession = null) => appendOfficeDocumentManagementNote({
  contextId: idOf(context._id),
  organizationId: String(context.organizationId ?? ""),
  entry,
}, session);

type Plan = {
  from: Record<string, unknown>;
  action: "REQUESTED" | "CONFIRMED" | "REJECTED" | "CANCELLED" | "RESTORED" | "DISCARDED";
  note: string;
  set: Record<string, unknown>;
  conflictMessage: string;
  auditAction: string;
  entry: string;
};

/** The preview of a planned transition: the current state and the one it leads to. */
const previewOf = (context: any, plan: Plan) => ({
  data: summarize(context),
  change: { action: plan.action, note: plan.note, notRequired: plan.set },
  fingerprint: officeDocumentFingerprint(notRequiredFingerprintState(context)),
});

/**
 * Runs a planned transition with its note and audit in one transaction. The
 * plan is rebuilt from the document read inside it, with the same checks as
 * the preview; the expected fingerprint is compared on that read (CAS).
 */
const runTransition = async (
  actor: AuthUser,
  id: unknown,
  plan: (context: any, now: Date) => Promise<Plan> | Plan,
  options: OfficeDocumentMutationOptions,
) => {
  const now = new Date();
  return runMutation(async (session) => {
    const context = await loadContext(actor, id, session);
    const planned = await plan(context, now);
    assertOfficeDocumentFingerprint(options.expectedFingerprint, notRequiredFingerprintState(context));
    const updated = await transition(actor, context, {
      from: planned.from,
      action: planned.action,
      note: planned.note,
      at: now,
      set: planned.set,
      conflictMessage: planned.conflictMessage,
    }, session);
    await appendNote(context, planned.entry, session);
    await writeOfficeDocumentAudit(actor, planned.auditAction, context, { note: planned.note }, session);
    return { context, updated, planned };
  });
};

const planRequest = (actor: AuthUser, context: any, body: Record<string, unknown>, now: Date): Plan => {
  if (!worksAsSpecialist(actor.role) || effectiveOfficeDocumentOwnerId(context) !== actor.id) {
    throw forbidden("Chỉ chuyên viên đang phụ trách văn bản mới được chuyển lại lãnh đạo.");
  }
  const status = officeDocumentNotRequiredStatus(context);
  if (status === "PENDING") throw conflict("Văn bản đang chờ lãnh đạo xem xét.");
  if (status === "CONFIRMED") throw conflict("Lãnh đạo đã xác nhận văn bản này không cần làm.");
  // eOffice alone marking it done proves nothing about the work; a submitted
  // result does, so that document cannot be called unnecessary afterwards.
  if (context.management?.businessCompletion?.completed === true) {
    throw conflict("Văn bản đã có kết quả nên không thể chuyển lại là việc không cần làm.");
  }
  const reason = requiredText(body.reason, "Nhập lý do chuyển lại lãnh đạo.", "Lý do quá dài.");
  return {
    from: {
      "management.notRequired.status": { $nin: ["PENDING", "CONFIRMED"] },
      "management.businessCompletion.completed": { $ne: true },
    },
    action: "REQUESTED",
    note: reason,
    set: {
      status: "PENDING",
      reason,
      requestedBy: actor.id,
      requestedByName: actorName(actor),
      requestedAt: now,
      decisionNote: "",
      decidedBy: null,
      decidedAt: null,
    },
    conflictMessage: "Trạng thái văn bản vừa thay đổi, hãy tải lại rồi thử lại.",
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRequested,
    entry: `${actorName(actor)} chuyển lại lãnh đạo: việc không cần làm. Lý do: ${reason}`,
  };
};

/** Read-only dry run of a request, with the request's checks and errors. */
export const previewOfficeDocumentNotRequiredRequestService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const context = await loadContext(actor, id);
  return previewOf(context, planRequest(actor, context, body, new Date()));
};

/** The specialist who owns a document hands it back as assigned by mistake. */
export const requestOfficeDocumentNotRequiredService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
  options: OfficeDocumentMutationOptions = {},
) => {
  const { context, updated, planned } = await runTransition(
    actor,
    id,
    (current, now) => planRequest(actor, current, body, now),
    options,
  );
  const reason = planned.note;
  const requestedAt = planned.set.requestedAt as Date;

  // Everyone who can act on it: the leaders of the owner's department and the
  // organization-wide roles. Leaders of other departments cannot decide it.
  await afterOfficeDocumentCommit("notify-deciders", async () => {
    const owner = await ownerOf(context);
    const notification = {
      actor: actor.id,
      type: "OFFICE_DOCUMENT_NOT_REQUIRED_REQUESTED",
      title: "Có văn bản đề nghị xem xét là việc không cần làm",
      message: `${symbolOf(context)}: ${reason}`,
      relatedModel: "IncomingDocument",
      relatedId: idOf(context._id),
      metadata: { reason, dedupeKey: `not-required:${idOf(context._id)}:${requestedAt.getTime()}` },
    };
    await notifyDepartmentLeaders(owner.departmentId, notification);
    for (const roleCode of ORGANIZATION_DECIDER_ROLES) {
      await notifyRoleUsers(roleCode, String(context.organizationId ?? ""), notification);
    }
  });

  return { data: summarize(updated) };
};

const planCancel = (actor: AuthUser, context: any, now: Date): Plan => {
  const state = context.management?.notRequired;
  if (state?.status !== "PENDING") throw conflict("Không có đề nghị nào đang chờ xem xét.");
  if (idOf(state.requestedBy) !== actor.id) {
    throw forbidden("Chỉ người gửi mới hủy được đề nghị.");
  }
  return {
    from: { "management.notRequired.status": "PENDING" },
    action: "CANCELLED",
    note: "",
    set: { status: "CANCELLED", decidedAt: now },
    conflictMessage: "Đề nghị vừa được lãnh đạo xử lý.",
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredCancelled,
    entry: `${actorName(actor)} đã hủy đề nghị việc không cần làm.`,
  };
};

/** Read-only dry run of withdrawing a request, with the cancellation's checks and errors. */
export const previewOfficeDocumentNotRequiredCancelService = async (actor: AuthUser, id: unknown) => {
  const context = await loadContext(actor, id);
  return previewOf(context, planCancel(actor, context, new Date()));
};

/** The requester takes their own pending request back. */
export const cancelOfficeDocumentNotRequiredService = async (
  actor: AuthUser,
  id: unknown,
  options: OfficeDocumentMutationOptions = {},
) => {
  const { updated } = await runTransition(actor, id, (context, now) => planCancel(actor, context, now), options);
  return { data: summarize(updated) };
};

/**
 * Moving a task to someone else answers a pending request: the requester no
 * longer holds it, and leaving it pending would park it in the new owner's review
 * section, out of their KPI, with nobody having asked for that. Someone deciding
 * in the same instant simply wins, so a lost race is not an error here.
 */
export const closeNotRequiredAfterReassignment = async (
  actor: AuthUser,
  context: any,
  session: MutationSession = null,
) => {
  if (context.management?.notRequired?.status !== "PENDING") return false;
  const now = new Date();
  const closed = await applyTransition(actor, context, {
    from: { "management.notRequired.status": "PENDING" },
    action: "CANCELLED",
    note: "Đã giao lại cho người khác.",
    at: now,
    set: { status: "CANCELLED", decidedBy: actor.id, decidedAt: now },
  }, session);
  if (closed) {
    await appendNote(context, `${actorName(actor)} đã giao lại văn bản nên đề nghị việc không cần làm được đóng.`, session);
  }
  return Boolean(closed);
};

const planDecision = async (actor: AuthUser, context: any, body: Record<string, unknown>, now: Date): Promise<Plan> => {
  await assertCanManageOfficeDocumentOwner(actor, context);
  const state = context.management?.notRequired;
  if (state?.status !== "PENDING") throw conflict("Không có đề nghị nào đang chờ xem xét.");

  const accept = body.accept === true || body.accept === "true";
  const decisionNote = accept
    ? optionalText(body.note, "Ý kiến quá dài.")
    : requiredText(body.note, "Nhập lý do từ chối.", "Lý do quá dài.");
  // A result can still be approved while the request waits. The work was done
  // then, and confirming would silently drop its points from the KPI.
  if (accept && context.management?.businessCompletion?.completed === true) {
    throw conflict("Văn bản đã có kết quả được duyệt nên không thể xác nhận không cần làm.");
  }
  return {
    from: {
      "management.notRequired.status": "PENDING",
      ...(accept ? { "management.businessCompletion.completed": { $ne: true } } : {}),
    },
    action: accept ? "CONFIRMED" : "REJECTED",
    note: decisionNote,
    set: {
      status: accept ? "CONFIRMED" : "REJECTED",
      decisionNote,
      decidedBy: actor.id,
      decidedAt: now,
    },
    conflictMessage: "Đề nghị vừa thay đổi, hãy tải lại rồi thử lại.",
    auditAction: accept
      ? OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredConfirmed
      : OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRejected,
    entry: accept
      ? `${actorName(actor)} xác nhận việc không cần làm; văn bản không tính vào KPI.${decisionNote ? ` Ý kiến: ${decisionNote}` : ""}`
      : `${actorName(actor)} từ chối đề nghị việc không cần làm; văn bản tính KPI lại theo hạn cũ. Lý do: ${decisionNote}`,
  };
};

/** Read-only dry run of a decision, with the decision's checks and errors. */
export const previewOfficeDocumentNotRequiredDecisionService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const context = await loadContext(actor, id);
  return previewOf(context, await planDecision(actor, context, body, new Date()));
};

/** A leader settles the request. Rejecting needs a reason, accepting does not. */
export const decideOfficeDocumentNotRequiredService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
  options: OfficeDocumentMutationOptions = {},
) => {
  const { context, updated, planned } = await runTransition(
    actor,
    id,
    (current, now) => planDecision(actor, current, body, now),
    options,
  );
  const accept = planned.action === "CONFIRMED";
  const requesterId = idOf(context.management?.notRequired?.requestedBy);
  if (requesterId) {
    await afterOfficeDocumentCommit("notify-requester", () => notifyUser(requesterId, {
      actor: actor.id,
      type: accept ? "OFFICE_DOCUMENT_NOT_REQUIRED_CONFIRMED" : "OFFICE_DOCUMENT_NOT_REQUIRED_REJECTED",
      title: accept ? "Văn bản được xác nhận không cần làm" : "Đề nghị việc không cần làm bị từ chối",
      message: `${symbolOf(context)}: ${planned.entry}`,
      relatedModel: "IncomingDocument",
      relatedId: idOf(context._id),
      metadata: { note: planned.note },
    }));
  }

  return { data: summarize(updated) };
};

const planRestore = async (actor: AuthUser, context: any, body: Record<string, unknown>): Promise<Plan> => {
  await assertCanManageOfficeDocumentOwner(actor, context);
  const state = context.management?.notRequired;
  if (state?.status !== "CONFIRMED") throw conflict("Văn bản không ở trạng thái đã xác nhận không cần làm.");
  const note = optionalText(body.note, "Ý kiến quá dài.");
  return {
    from: { "management.notRequired.status": "CONFIRMED" },
    action: "RESTORED",
    note,
    set: {
      status: "NONE",
      reason: "",
      requestedBy: null,
      requestedByName: "",
      requestedAt: null,
      decisionNote: "",
      decidedBy: null,
      decidedAt: null,
    },
    conflictMessage: "Trạng thái văn bản vừa thay đổi, hãy tải lại rồi thử lại.",
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRestored,
    entry: `${actorName(actor)} khôi phục văn bản đã xác nhận không cần làm; văn bản tính KPI lại theo hạn cũ.${note ? ` Ý kiến: ${note}` : ""}`,
  };
};

/** Read-only dry run of a restore, with the restore's checks and errors. */
export const previewOfficeDocumentNotRequiredRestoreService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown> = {},
) => {
  const context = await loadContext(actor, id);
  return previewOf(context, await planRestore(actor, context, body));
};

/**
 * Undoes a confirmed exclusion, which is why the exclusion can be soft. The
 * document returns as if never requested, with its original deadline; the
 * request and this undo both stay in the history.
 */
export const restoreOfficeDocumentNotRequiredService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown> = {},
  options: OfficeDocumentMutationOptions = {},
) => {
  const { context, updated, planned } = await runTransition(
    actor,
    id,
    (current) => planRestore(actor, current, body),
    options,
  );

  // A task a leader discarded directly has no requester: tell its owner instead.
  const recipientId = idOf(context.management?.notRequired?.requestedBy) || effectiveOfficeDocumentOwnerId(context);
  if (recipientId && recipientId !== actor.id) {
    await afterOfficeDocumentCommit("notify-owner", () => notifyUser(recipientId, {
      actor: actor.id,
      type: "OFFICE_DOCUMENT_NOT_REQUIRED_RESTORED",
      title: "Văn bản được khôi phục vào danh sách tính KPI",
      message: `${symbolOf(context)}: ${planned.entry}`,
      relatedModel: "IncomingDocument",
      relatedId: idOf(context._id),
      metadata: { note: planned.note },
    }));
  }

  return { data: summarize(updated) };
};

const planDiscard = async (actor: AuthUser, context: any, body: Record<string, unknown>, now: Date): Promise<Plan> => {
  await assertCanManageOfficeDocumentOwner(actor, context);
  const status = officeDocumentNotRequiredStatus(context);
  if (status === "PENDING") throw conflict("Văn bản đang có đề nghị chờ xem xét, hãy dùng Xem xét.");
  if (status === "CONFIRMED") throw conflict("Văn bản đã được loại bỏ.");
  if (context.management?.businessCompletion?.completed === true) {
    throw conflict("Văn bản đã có kết quả nên không thể loại bỏ.");
  }
  // Discarding would hide it from the pending-complaint filter with nobody deciding it.
  if (context.management?.scoreComplaint?.status === "PENDING") {
    throw conflict("Văn bản đang có khiếu nại điểm chờ duyệt, hãy xử lý khiếu nại trước.");
  }
  const reason = requiredText(body.reason, "Nhập lý do loại bỏ.", "Lý do quá dài.");
  return {
    from: {
      "management.notRequired.status": { $nin: ["PENDING", "CONFIRMED"] },
      "management.businessCompletion.completed": { $ne: true },
      "management.scoreComplaint.status": { $ne: "PENDING" },
    },
    action: "DISCARDED",
    note: reason,
    set: {
      status: "CONFIRMED",
      reason,
      requestedBy: null,
      requestedByName: "",
      requestedAt: null,
      decisionNote: "",
      decidedBy: actor.id,
      decidedAt: now,
    },
    conflictMessage: "Trạng thái văn bản vừa thay đổi, hãy tải lại rồi thử lại.",
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredDiscarded,
    entry: `${actorName(actor)} loại bỏ nhiệm vụ; văn bản không tính vào KPI. Lý do: ${reason}`,
  };
};

/** Read-only dry run of a discard, with the discard's checks and errors. */
export const previewOfficeDocumentDiscardService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
) => {
  const context = await loadContext(actor, id);
  return previewOf(context, await planDiscard(actor, context, body, new Date()));
};

/**
 * A leader takes a task out of the KPI without waiting for a request. It lands
 * in the same CONFIRMED state a decided request does, so the KPI, the reports
 * and restore treat both alike; only the history tells them apart.
 */
export const discardOfficeDocumentService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
  options: OfficeDocumentMutationOptions = {},
) => {
  const { context, updated, planned } = await runTransition(
    actor,
    id,
    (current, now) => planDiscard(actor, current, body, now),
    options,
  );

  const ownerId = effectiveOfficeDocumentOwnerId(context);
  if (ownerId && ownerId !== actor.id) {
    await afterOfficeDocumentCommit("notify-owner", () => notifyUser(ownerId, {
      actor: actor.id,
      type: "OFFICE_DOCUMENT_NOT_REQUIRED_CONFIRMED",
      title: "Nhiệm vụ đã được lãnh đạo loại bỏ",
      message: `${symbolOf(context)}: ${planned.entry}`,
      relatedModel: "IncomingDocument",
      relatedId: idOf(context._id),
      metadata: { reason: planned.note },
    }));
  }

  return { data: summarize(updated) };
};
