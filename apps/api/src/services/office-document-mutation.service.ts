import AuditLogModel from "../models/audit-log.model";
import type { AuthUser } from "../types/auth";
import { canonicalHash } from "../utils/canonical-hash";
import { HttpError, notFound } from "../utils/http-error";
import type { MutationSession } from "../utils/run-mutation";
import {
  effectiveOfficeDocumentReworkCount,
  rawOfficeDocumentPoint,
} from "./office-document-completion.service";
import { effectiveOfficeDocumentOwner, isAssignmentManual } from "./office-document-owner.service";

/**
 * Write foundation shared by the office-document task services (Story 9.1,
 * AD-45/53/57): org check, audit inside `runMutation`, fingerprint over the
 * fields an action reads or writes (never `updatedAt`), and post-commit steps.
 */

const idOf = (value: any) => String(value?._id ?? value ?? "");
const idOrNull = (value: unknown) => idOf(value) || null;
const stamp = (value: unknown) => {
  if (value === undefined || value === null || value === "") return null;
  return value instanceof Date ? value.toISOString() : value;
};

/** The audit trail reads office documents under this model (audit-log.service, get_audit_trail). */
export const OFFICE_DOCUMENT_AUDIT_ENTITY = "IncomingDocument";

export const OFFICE_DOCUMENT_AUDIT_ACTIONS = {
  updated: "OFFICE_DOCUMENT_UPDATED",
  updateReverted: "OFFICE_DOCUMENT_UPDATE_REVERTED",
  manualCompleted: "OFFICE_DOCUMENT_MANUALLY_COMPLETED",
  manualCompletionUndone: "OFFICE_DOCUMENT_MANUAL_COMPLETION_UNDONE",
  complaintRequested: "OFFICE_DOCUMENT_COMPLAINT_REQUESTED",
  complaintCancelled: "OFFICE_DOCUMENT_COMPLAINT_CANCELLED",
  complaintApproved: "OFFICE_DOCUMENT_COMPLAINT_APPROVED",
  complaintRejected: "OFFICE_DOCUMENT_COMPLAINT_REJECTED",
  notRequiredRequested: "OFFICE_DOCUMENT_NOT_REQUIRED_REQUESTED",
  notRequiredCancelled: "OFFICE_DOCUMENT_NOT_REQUIRED_CANCELLED",
  notRequiredConfirmed: "OFFICE_DOCUMENT_NOT_REQUIRED_CONFIRMED",
  notRequiredRejected: "OFFICE_DOCUMENT_NOT_REQUIRED_REJECTED",
  notRequiredDiscarded: "OFFICE_DOCUMENT_DISCARDED",
  notRequiredRestored: "OFFICE_DOCUMENT_NOT_REQUIRED_RESTORED",
} as const;

/** `expectedFingerprint`: the fingerprint a preview returned. The web passes none. */
export type OfficeDocumentMutationOptions = { expectedFingerprint?: string | null };

export const OFFICE_DOCUMENT_STALE_CODE = "STALE_FINGERPRINT";
export const OFFICE_DOCUMENT_STALE_MESSAGE =
  "Nhiệm vụ đã thay đổi sau khi xem trước. Hãy tải lại rồi thử lại.";

/**
 * The tenant rule of every office-document write and its preview: a non-ADMIN
 * actor needs an organization and it must be the document's. ADMIN is exempt,
 * as everywhere else in these services. Same 404 as an unknown id.
 */
export const assertOfficeDocumentOrganization = (actor: AuthUser, context: any) => {
  if (actor.role.code === "ADMIN") return;
  if (!actor.organization || String(context?.organizationId ?? "") !== actor.organization) {
    throw notFound("Office document context was not found.");
  }
};

/** Whose document it is and where: what every permission check of these services reads. */
export const officeDocumentScopeState = (context: any) => {
  const owner = effectiveOfficeDocumentOwner(context);
  const assignment = context?.management?.assignment ?? {};
  return {
    id: idOf(context?._id),
    organizationId: idOrNull(context?.organizationId),
    pageType: context?.pageType ?? null,
    owner: { userId: owner.userId || null, departmentId: owner.departmentId || null },
    assignment: { userId: idOrNull(assignment.userId), departmentId: idOrNull(assignment.departmentId) },
    manualAssignment: isAssignmentManual(context),
  };
};

/** The score and rework count a task counts today, with every field they come from. */
export const officeDocumentScoreState = (context: any) => {
  const management = context?.management ?? {};
  const kpiImport = management.kpiImport ?? {};
  return {
    point: rawOfficeDocumentPoint(context),
    reworkCount: effectiveOfficeDocumentReworkCount(context),
    manualScore: management.manualScore ?? null,
    overridePoint: management.overrides?.point ?? null,
    overrideReworkCount: management.overrides?.reworkCount ?? null,
    observedPoint: context?.observation?.point ?? null,
    observedReworkCount: context?.observation?.reworkCount ?? null,
    kpiImport: {
      importKey: kpiImport.importKey || "",
      point: kpiImport.point ?? null,
      reworkCount: kpiImport.reworkCount ?? 0,
    },
  };
};

export const officeDocumentCompletionState = (context: any) => {
  const business = context?.management?.businessCompletion ?? {};
  return {
    eofficeCompleted: context?.statusSync?.completed === true,
    business: {
      completed: business.completed === true,
      evidenceType: business.evidenceType ?? null,
      evidenceId: idOrNull(business.evidenceId),
      submittedBy: idOrNull(business.submittedBy),
      submittedAt: stamp(business.submittedAt),
      approvedBy: idOrNull(business.approvedBy),
      approvedAt: stamp(business.approvedAt),
      point: business.point ?? null,
      reworkCount: business.reworkCount ?? 0,
    },
  };
};

export const officeDocumentNotRequiredState = (context: any) => {
  const state = context?.management?.notRequired ?? {};
  return {
    status: state.status ?? "NONE",
    reason: state.reason ?? "",
    requestedBy: idOrNull(state.requestedBy),
    requestedByName: state.requestedByName ?? "",
    requestedAt: stamp(state.requestedAt),
    decisionNote: state.decisionNote ?? "",
    decidedBy: idOrNull(state.decidedBy),
    decidedAt: stamp(state.decidedAt),
    history: (state.history ?? []).length,
  };
};

export const officeDocumentComplaintState = (context: any) => {
  const complaint = context?.management?.scoreComplaint ?? {};
  return {
    status: complaint.status ?? "NONE",
    requestedPoint: complaint.requestedPoint ?? null,
    requestedReworkCount: complaint.requestedReworkCount ?? null,
    approvedPoint: complaint.approvedPoint ?? null,
    approvedReworkCount: complaint.approvedReworkCount ?? null,
    reason: complaint.reason ?? "",
    decisionNote: complaint.decisionNote ?? "",
    requestedBy: idOrNull(complaint.requestedBy),
    requestedAt: stamp(complaint.requestedAt),
    decidedBy: idOrNull(complaint.decidedBy),
    decidedAt: stamp(complaint.decidedAt),
    history: (complaint.history ?? []).length,
  };
};

/** The value stored at a dotted path, `null` when absent. */
export const officeDocumentValueAt = (context: any, path: string): unknown => {
  const value = path.split(".").reduce((node: any, key) => (node == null ? undefined : node[key]), context);
  return value === undefined ? null : value;
};

/** AD-53: `canonicalHash` of the state an action reads or writes. */
export const officeDocumentFingerprint = (state: unknown) => canonicalHash(state);

/**
 * The conditional write (CAS, AD-53). Runs on the document read inside the
 * mutation's transaction: a change landing after that read makes the write
 * conflict and the transaction re-runs, so the comparison and the write are
 * atomic. Without an expected fingerprint (the web) nothing is compared.
 */
export const assertOfficeDocumentFingerprint = (expected: string | null | undefined, state: unknown) => {
  if (expected === undefined || expected === null) return;
  if (expected !== officeDocumentFingerprint(state)) {
    throw new HttpError(409, OFFICE_DOCUMENT_STALE_MESSAGE, undefined, OFFICE_DOCUMENT_STALE_CODE);
  }
};

/** One AuditLog row for an office document, in the mutation's session (AD-45). */
export const writeOfficeDocumentAudit = async (
  actor: AuthUser,
  action: string,
  context: any,
  metadata: Record<string, unknown>,
  session: MutationSession,
) => {
  const entry = {
    actor: actor.id,
    action,
    entityModel: OFFICE_DOCUMENT_AUDIT_ENTITY,
    entityId: context._id,
    organization: context.organizationId ?? null,
    department: actor.department ?? null,
    metadata,
  };
  if (session) {
    const [created] = await AuditLogModel.create([entry], { session });
    return created;
  }
  return AuditLogModel.create(entry);
};

/**
 * A step after the commit (notifications): the write already happened, so a
 * failure is logged and never thrown (an MCP call would end UNKNOWN_OUTCOME).
 */
export const afterOfficeDocumentCommit = async (step: string, work: () => unknown) => {
  try {
    await work();
  } catch (error) {
    console.error("Office document post-commit step failed:", { step, message: (error as Error)?.message });
  }
};
