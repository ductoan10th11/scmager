import type { ClientSession } from "mongoose";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import { getLatestTrackLog } from "./langson-dwr.service";
import { officeDocumentCompletionSource } from "./office-document-owner.service";
import {
  isOfficeDocumentNotRequired,
  isOfficeDocumentUnderNotRequiredReview,
} from "./office-document-not-required-state.service";

export const normalizeOfficeDocumentSymbol = (value: unknown) => String(value ?? "")
  .normalize("NFC")
  .trim()
  .replace(/\s+/g, " ")
  .toLocaleUpperCase("vi-VN");

const parseOfficeDate = (value: unknown): Date | null => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  const match = raw.match(
    /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?/,
  );
  if (match) {
    const [, day, month, year, hour = "23", minute = "59"] = match;
    return new Date(`${year}-${month}-${day}T${hour}:${minute}:00+07:00`);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export type BusinessCompletionInput = {
  incomingDocumentId: string;
  organizationId: string;
  evidenceType: "DOCUMENT_RESULT" | "WORK_DECLARATION" | "PUBLICATION";
  evidenceId: string;
  submittedBy: string | null;
  submittedAt: Date;
  approvedBy: string | null;
  approvedAt: Date;
  point: number | null;
  reworkCount: number;
  /**
   * The outgoing product this evidence is about. A task the clerk's publication
   * of this very product already completed counts as satisfied, not as
   * completed elsewhere.
   */
  answeringProductId?: string;
};

export const effectiveOfficeDocumentCompletion = (context: any) => {
  const sync = context?.statusSync ?? {};
  const business = context?.management?.businessCompletion ?? {};
  const official = sync.completed === true;
  const businessCompleted = business.completed === true;
  const latestTrackLog: any = official
    ? getLatestTrackLog(sync.trackLogs ?? [])
    : null;
  const officialAt = official
    ? parseOfficeDate(
        latestTrackLog?.completedAt
          ?? latestTrackLog?.processingAt
          ?? latestTrackLog?.updatedAt
          ?? sync.completedAt,
      )
    : null;
  const businessAt = businessCompleted
    ? parseOfficeDate(business.submittedAt)
    : null;
  // The clerk's publication outranks what the track log implies (decision F2).
  const published = businessCompleted && business.evidenceType === "PUBLICATION";

  return {
    completed: official || businessCompleted,
    completedAt: official && !published ? officialAt : businessAt,
    source: officeDocumentCompletionSource(context),
    evidenceId: businessCompleted ? String(business.evidenceId ?? "") : null,
    approvedAt: businessCompleted ? parseOfficeDate(business.approvedAt) : null,
  };
};

/**
 * A6 (09/12/2026): an incoming document is a task with a deadline and carries
 * no point. Points live on outgoing documents (products) only, so completion
 * evidence never records one and nothing reads one back from a task.
 */
const isIncoming = (context: any) => context?.pageType === "incoming";

/** Kept for callers of the old rule; a completion no longer records a point. */
export const businessCompletionPointWins = (_context: any) => false;

// Returns null when no source has supplied a point at all, which
// effectiveOfficeDocumentPoint deliberately flattens to 0 for display and KPI
// maths. Callers that must tell "not scored yet" from "scored zero" use this.
export const rawOfficeDocumentPoint = (context: any): number | null => {
  if (isIncoming(context)) return null;
  const point = context?.management?.manualScore
    ?? context?.management?.overrides?.point
    ?? context?.observation?.point
    ?? null;
  if (point === null || point === undefined || point === "") return null;
  const numeric = Number(point);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
};

export const effectiveOfficeDocumentPoint = (context: any) => rawOfficeDocumentPoint(context) ?? 0;

/** A task carries no point (A6), so a score edit has nothing else to reach. */
export const incomingScoreSourceWrites = (_context: any, _score: unknown) => ({});

/** A task carries no point (A6): no edit of it is a score change. */
export const incomingScoreChanges = (_context: any, _score: unknown) => false;

/**
 * The score a person set by hand, or null if the document only has what an
 * import wrote. Rows from before scoreEditedAt existed still reveal it: an import
 * leaves manualScore equal to kpiImport.point, and with no import at all nothing
 * but a person sets manualScore.
 */
export const handSetOfficeDocumentScore = (context: any): number | null => {
  const management = context?.management ?? {};
  const score = management.manualScore;
  if (score === null || score === undefined) return null;
  if (management.scoreEditedAt) return score;
  if (!management.kpiImport?.importKey) return score;
  return score === management.kpiImport.point ? null : score;
};

/**
 * Nothing waits for a leader's score any more: tasks carry none (A6) and every
 * product is scored when it is received (A4, A5).
 */
export const isOfficeDocumentAwaitingScore = (context: any) =>
  !isIncoming(context)
  && !isOfficeDocumentNotRequired(context)
  && !isOfficeDocumentUnderNotRequiredReview(context)
  && effectiveOfficeDocumentCompletion(context).completed === true
  && rawOfficeDocumentPoint(context) === null;

/** A product's own point (D1): it no longer inherits the point of the task it answers. */
export const effectiveOfficeProductPoint = (
  context: any,
  _relatedPoint?: unknown,
) => effectiveOfficeDocumentPoint(context);

export const effectiveOfficeDocumentReworkCount = (context: any) => {
  const business = context?.management?.businessCompletion ?? {};
  const value = business.completed === true
    ? business.reworkCount
    : context?.management?.overrides?.reworkCount
      ?? context?.observation?.reworkCount
      ?? 0;
  return Math.max(0, Number(value) || 0);
};

export const applyOfficeDocumentBusinessCompletion = async (
  input: BusinessCompletionInput,
  session: ClientSession | null = null,
) => {
  // A6: a task carries no point, whatever evidence completes it.
  const point = null;
  const reworkCount = Math.max(0, Math.trunc(Number(input.reworkCount) || 0));
  const update = await OfficeDocumentContextModel.findOneAndUpdate(
    {
      _id: input.incomingDocumentId,
      organizationId: input.organizationId,
      pageType: "incoming",
      // Real evidence replaces a leader's manual confirmation, or approving a
      // product on a manually completed task would have nowhere to land.
      $or: [
        { "management.businessCompletion.completed": { $ne: true } },
        { "management.businessCompletion.evidenceType": "MANUAL" },
      ],
    },
    {
      $set: {
        "management.businessCompletion.completed": true,
        "management.businessCompletion.evidenceType": input.evidenceType,
        "management.businessCompletion.evidenceId": input.evidenceId,
        "management.businessCompletion.submittedBy": input.submittedBy,
        "management.businessCompletion.submittedAt": input.submittedAt,
        "management.businessCompletion.approvedBy": input.approvedBy,
        "management.businessCompletion.approvedAt": input.approvedAt,
        "management.businessCompletion.point": point,
        "management.businessCompletion.reworkCount": reworkCount,
      },
    },
    { new: true, runValidators: true, session: session ?? undefined },
  ).lean();

  if (update) return update;
  const existing = await OfficeDocumentContextModel.findOne({
    _id: input.incomingDocumentId,
    organizationId: input.organizationId,
    pageType: "incoming",
    "management.businessCompletion.completed": true,
    $or: [
      {
        "management.businessCompletion.evidenceType": input.evidenceType,
        "management.businessCompletion.evidenceId": input.evidenceId,
      },
      ...(input.answeringProductId
        ? [{
            "management.businessCompletion.evidenceType": "PUBLICATION",
            "management.businessCompletion.evidenceId": input.answeringProductId,
          }]
        : []),
    ],
  })
    .session(session ?? null)
    .lean();
  return existing ?? null;
};

// Free-text note shared across purposes on the document, so decisions are
// appended (timestamped) rather than overwriting whatever manager note is
// already there.
export const appendOfficeDocumentManagementNote = async (
  input: { contextId: string; organizationId: string; entry: string },
  session: ClientSession | null = null,
) => {
  const existing = await OfficeDocumentContextModel.findOne(
    { _id: input.contextId, organizationId: input.organizationId },
    { "management.note": 1 },
  )
    .session(session ?? null)
    .lean();
  if (!existing) return null;
  const stampedEntry = `[${new Date().toISOString()}] ${input.entry}`;
  const nextNote = (existing as any).management?.note
    ? `${(existing as any).management.note}\n${stampedEntry}`
    : stampedEntry;
  return OfficeDocumentContextModel.findByIdAndUpdate(
    input.contextId,
    { $set: { "management.note": nextNote } },
    { new: true, runValidators: true, session: session ?? undefined },
  ).lean();
};

// applyOfficeDocumentBusinessCompletion only writes on first completion
// (its filter requires completed !== true). A complaint decided after the
// document is already completed needs to revise the recorded point/rework
// count in place instead, without disturbing the field that wasn't disputed.
export const updateOfficeDocumentBusinessCompletionValues = async (
  input: {
    incomingDocumentId: string;
    organizationId: string;
    evidenceType: "WORK_DECLARATION";
    evidenceId: string;
    point?: number | null;
    reworkCount?: number | null;
  },
  session: ClientSession | null = null,
) => {
  const set: Record<string, unknown> = {};
  if (input.point !== undefined && input.point !== null) {
    set["management.businessCompletion.point"] = Math.max(0, Number(input.point) || 0);
  }
  if (input.reworkCount !== undefined && input.reworkCount !== null) {
    set["management.businessCompletion.reworkCount"] = Math.max(0, Math.trunc(Number(input.reworkCount) || 0));
  }
  if (Object.keys(set).length === 0) return null;
  return OfficeDocumentContextModel.findOneAndUpdate(
    {
      _id: input.incomingDocumentId,
      organizationId: input.organizationId,
      pageType: "incoming",
      "management.businessCompletion.completed": true,
      "management.businessCompletion.evidenceType": input.evidenceType,
      "management.businessCompletion.evidenceId": input.evidenceId,
    },
    { $set: set },
    { new: true, runValidators: true, session: session ?? undefined },
  ).lean();
};

export const clearOfficeDocumentBusinessCompletion = async (
  input: Pick<
    BusinessCompletionInput,
    "incomingDocumentId" | "organizationId" | "evidenceType" | "evidenceId"
  >,
  session: ClientSession | null = null,
) => OfficeDocumentContextModel.findOneAndUpdate(
  {
    _id: input.incomingDocumentId,
    organizationId: input.organizationId,
    pageType: "incoming",
    "management.businessCompletion.completed": true,
    "management.businessCompletion.evidenceType": input.evidenceType,
    "management.businessCompletion.evidenceId": input.evidenceId,
  },
  {
    $set: {
      "management.businessCompletion.completed": false,
      "management.businessCompletion.evidenceType": null,
      "management.businessCompletion.evidenceId": null,
      "management.businessCompletion.submittedBy": null,
      "management.businessCompletion.submittedAt": null,
      "management.businessCompletion.approvedBy": null,
      "management.businessCompletion.approvedAt": null,
      "management.businessCompletion.point": null,
      "management.businessCompletion.reworkCount": 0,
    },
  },
  { new: true, runValidators: true, session: session ?? undefined },
).lean();

const PRODUCT_PAGE_TYPES = ["outgoing", "outgoing_c2"];

/**
 * "Văn thư ban hành": a published outgoing document completes the incoming task
 * it answers (B4). The first publication wins (D5): an existing completion is
 * kept unless it was a leader's bare MANUAL confirmation. The task carries no
 * point (A6), so none is recorded.
 */
export const completeIncomingFromPublication = async (incoming: any, product: any) => {
  if (!incoming?._id || !incoming.organizationId || !product?._id) return null;
  if (
    product.organizationId
    && String(product.organizationId) !== String(incoming.organizationId)
  ) return null;
  const publication = product.management?.publication ?? {};
  if (publication.published !== true) return null;
  const receivedAt = publication.receivedAt ?? new Date();
  const performer = product.management?.assignment?.userId;
  return applyOfficeDocumentBusinessCompletion({
    incomingDocumentId: String(incoming._id),
    organizationId: String(incoming.organizationId),
    evidenceType: "PUBLICATION",
    evidenceId: String(product._id),
    submittedBy: performer ? String(performer) : null,
    submittedAt: publication.publishedAt ?? receivedAt,
    approvedBy: null,
    approvedAt: receivedAt,
    point: null,
    reworkCount: 0,
  });
};

/** An incoming task that reaches the server after its answer was published. */
export const completeIncomingFromPublishedProducts = async (incoming: any) => {
  if (incoming?.pageType !== "incoming" || !incoming.externalDocumentId) return null;
  const business = incoming.management?.businessCompletion ?? {};
  if (business.completed === true && business.evidenceType !== "MANUAL") return null;
  const product = await OfficeDocumentContextModel.findOne({
    sourceHost: incoming.sourceHost,
    pageType: { $in: PRODUCT_PAGE_TYPES },
    "observation.relatedIncomingDocumentId": String(incoming.externalDocumentId),
    "management.publication.published": true,
  })
    .sort({ "management.publication.publishedAt": 1, _id: 1 })
    .lean();
  return product ? completeIncomingFromPublication(incoming, product) : null;
};
