import { isValidObjectId } from 'mongoose';
import { timesheetRepository } from '../repositories/timesheet.repository';
import { AuditLogModel } from '../models';
import { AuthUser } from '../types/auth';
import { canonicalHash } from '../utils/canonical-hash';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../utils/http-error';
import { runMutation, type MutationSession } from '../utils/run-mutation';
import { worksAsSpecialist } from '../utils/roles';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const assertDate = (value: unknown): string => {
  if (!value || typeof value !== 'string' || !DATE_RE.test(value)) {
    throw badRequest('date must be a valid YYYY-MM-DD string.');
  }
  return value;
};

const assertObjectId = (value: unknown, field: string) => {
  if (!value || typeof value !== 'string' || !isValidObjectId(value)) {
    throw badRequest(`${field} must be a valid ObjectId.`);
  }
  return value;
};

// A supervisor keeps its own timesheet like the specialist it is (I3).
const isSpecialist  = (a: AuthUser) => worksAsSpecialist(a.role);
const isDeptLeader  = (a: AuthUser) => a.role.code === 'DEPARTMENT_LEADER';

const CAPACITY = 480; // minutes (8h default)

// ─── GET /my ─────────────────────────────────────────────────────────────────

export const getMyTimesheetService = async (actor: AuthUser, query: Record<string, unknown>) => {
  if (!isSpecialist(actor)) throw forbidden('Only specialists can view their own timesheet.');
  const date = assertDate(query.date);

  const ts = await timesheetRepository.findOne({ user: actor.id, date });
  return { data: ts ?? null };
};

// ─── GET /department ─────────────────────────────────────────────────────────

export const getDepartmentTimesheetsService = async (actor: AuthUser, query: Record<string, unknown>) => {
  if (!isDeptLeader(actor)) throw forbidden('Only department leaders can view department timesheets.');
  if (!actor.department) throw forbidden('No department assigned.');

  const filter: Record<string, unknown> = { department: actor.department };
  if (query.date) filter.date = assertDate(query.date);
  if (query.status) filter.status = query.status;

  const page  = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  const skip  = (page - 1) * limit;

  const [items, total] = await Promise.all([
    timesheetRepository.findMany(filter, skip, limit),
    timesheetRepository.count(filter),
  ]);

  return { data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

// ─── Write foundation (Story 9.5) ────────────────────────────────────────────
//
// Every write runs with its AuditLog in one `runMutation` (AD-45), reading the
// timesheet inside the transaction. Each write has a preview sharing its checks
// (nothing written) that returns `{data, change, fingerprint}`; `fingerprint` is
// `canonicalHash` of exactly the fields the action reads or writes (no
// `revision` on Timesheet, never `updatedAt`, AD-53). With
// `options.expectedFingerprint` (MCP confirm) the write compares it on the
// in-transaction read: a change landing after that read makes the transaction
// conflict and re-run, so comparison and write are atomic (CAS). The web passes
// none and is unchanged.

export type TimesheetMutationOptions = { expectedFingerprint?: string | null };

export const TIMESHEET_STALE_CODE = 'STALE_FINGERPRINT';
export const TIMESHEET_STALE_MESSAGE = 'Bảng chấm công đã thay đổi sau khi xem trước. Hãy tải lại rồi thử lại.';

export const TIMESHEET_AUDIT_ACTIONS = {
  created: 'TIMESHEET_CREATED',
  entryAdded: 'TIMESHEET_ENTRY_ADDED',
  entryDeleted: 'TIMESHEET_ENTRY_DELETED',
  submitted: 'TIMESHEET_SUBMITTED',
  reviewed: 'TIMESHEET_REVIEWED',
} as const;

const idOf = (value: any) => String(value?._id ?? value ?? '');
const idOrNull = (value: unknown) => idOf(value) || null;
const stamp = (value: unknown) => (value instanceof Date ? value.toISOString() : value ?? null);

const ownerState = (ts: any) => ({
  id: idOf(ts._id),
  user: idOrNull(ts.user),
  organization: idOrNull(ts.organization),
  department: idOrNull(ts.department),
  date: ts.date ?? null,
  status: ts.status ?? null,
});

/** Add entry: reads owner, status and capacity; writes the entries and their total. */
const entryState = (ts: any) => ({
  ...ownerState(ts),
  capacityMinutes: Number(ts.capacityMinutes ?? 0),
  totalEstimatedMinutes: Number(ts.totalEstimatedMinutes ?? 0),
  entries: (ts.entries ?? []).map((entry: any) => ({ id: idOf(entry._id), estimatedMinutes: Number(entry.estimatedMinutes ?? 0) })),
});

/** Submit: reads owner, status and the entries' presence and total; writes status and submittedAt. */
const submitState = (ts: any) => ({
  ...ownerState(ts),
  totalEstimatedMinutes: Number(ts.totalEstimatedMinutes ?? 0),
  entries: (ts.entries ?? []).map((entry: any) => idOf(entry._id)),
  submittedAt: stamp(ts.submittedAt),
});

/** Review: the submitted sheet the leader decides on (entries as shown) and the review fields it writes. */
const reviewState = (ts: any) => ({
  ...ownerState(ts),
  capacityMinutes: Number(ts.capacityMinutes ?? 0),
  totalEstimatedMinutes: Number(ts.totalEstimatedMinutes ?? 0),
  entries: (ts.entries ?? []).map((entry: any) => ({
    id: idOf(entry._id),
    task: idOrNull(entry.task),
    title: entry.title ?? '',
    note: entry.note ?? null,
    estimatedMinutes: Number(entry.estimatedMinutes ?? 0),
    status: entry.status ?? null,
  })),
  submittedAt: stamp(ts.submittedAt),
  reviewedBy: idOrNull(ts.reviewedBy),
  reviewedAt: stamp(ts.reviewedAt),
  reviewNote: ts.reviewNote ?? null,
});

export const timesheetFingerprint = (state: unknown) => canonicalHash(state);

const assertTimesheetFingerprint = (expected: string | null | undefined, state: unknown) => {
  if (expected === undefined || expected === null) return;
  if (expected !== timesheetFingerprint(state)) {
    throw new HttpError(409, TIMESHEET_STALE_MESSAGE, undefined, TIMESHEET_STALE_CODE);
  }
};

/** One AuditLog row of a timesheet in the mutation's session (same fields as before Story 9.5). */
const writeTimesheetAudit = async (
  actor: AuthUser,
  action: string,
  ts: any,
  metadata: Record<string, unknown>,
  session: MutationSession,
) => {
  const entry = {
    actor: actor.id,
    action,
    entityModel: 'Timesheet',
    entityId: ts._id,
    organization: ts.organization,
    department: ts.department,
    metadata,
  };
  if (session) {
    const [created] = await AuditLogModel.create([entry], { session });
    return created;
  }
  return AuditLogModel.create(entry);
};

// ─── POST / (upsert by date) ──────────────────────────────────────────────────

const checkUpsert = (actor: AuthUser, body: Record<string, unknown>) => {
  if (!isSpecialist(actor)) throw forbidden('Only specialists can create timesheets.');
  if (!actor.organization) throw forbidden('No organization assigned.');
  return assertDate(body.date);
};

/** Preview of the upsert: the existing sheet of that day, or the empty draft that would be created. */
export const previewTimesheetUpsertService = async (actor: AuthUser, body: Record<string, unknown>) => {
  const date = checkUpsert(actor, body);
  const existing = await timesheetRepository.findOne({ user: actor.id, date });
  return {
    data: existing ?? null,
    change: existing
      ? { created: false }
      : { created: true, date, status: 'DRAFT', capacityMinutes: CAPACITY, totalEstimatedMinutes: 0, entries: [] },
    fingerprint: timesheetFingerprint({ user: actor.id, date, existing: existing ? idOf(existing._id) : null }),
  };
};

export const upsertTimesheetService = async (actor: AuthUser, body: Record<string, unknown>) => {
  const date = checkUpsert(actor, body);

  // Upsert: nếu đã có thì trả về bản hiện tại
  const outcome = await runMutation(async (session) => {
    const existing = await timesheetRepository.findRawOne({ user: actor.id, date }, session);
    if (existing) return { id: idOf(existing._id), created: false };
    const ts: any = await timesheetRepository.create({
      user: actor.id,
      organization: actor.organization,
      department: actor.department ?? undefined,
      date,
      status: 'DRAFT',
      capacityMinutes: CAPACITY,
      totalEstimatedMinutes: 0,
      entries: [],
    }, session);
    await writeTimesheetAudit(actor, TIMESHEET_AUDIT_ACTIONS.created, ts, { date }, session);
    return { id: idOf(ts._id), created: true };
  });

  return { data: await timesheetRepository.findById(outcome.id), created: outcome.created };
};

// ─── Own draft (add / delete entry, submit) ──────────────────────────────────

const loadOwnDraft = async (
  actor: AuthUser,
  id: unknown,
  messages: { role: string; status: string },
  session: MutationSession,
) => {
  if (!isSpecialist(actor)) throw forbidden(messages.role);

  const tsId = assertObjectId(id, 'id');
  const ts: any = await timesheetRepository.findRawById(tsId, session);
  if (!ts) throw notFound('Timesheet not found.');
  if (String(ts.user) !== actor.id) throw forbidden('This is not your timesheet.');
  if (ts.status !== 'DRAFT') throw conflict(messages.status);
  return ts;
};

const ENTRY_MESSAGES = { role: 'Only specialists can add entries.', status: 'Cannot edit a submitted or approved timesheet.' };

const planEntry = (ts: any, body: Record<string, unknown>) => {
  const estimatedMinutes = Number(body.estimatedMinutes);
  if (!Number.isInteger(estimatedMinutes) || estimatedMinutes < 15) {
    throw badRequest('estimatedMinutes must be an integer >= 15.');
  }

  const newTotal = ts.totalEstimatedMinutes + estimatedMinutes;
  if (newTotal > ts.capacityMinutes) {
    throw badRequest(
      `Adding ${estimatedMinutes}m would exceed daily capacity of ${ts.capacityMinutes}m. ` +
      `Currently used: ${ts.totalEstimatedMinutes}m.`,
    );
  }

  const entry = {
    task: body.taskId && isValidObjectId(String(body.taskId)) ? body.taskId : undefined,
    title: String(body.title ?? '').trim() || 'Công việc',
    note: body.note ? String(body.note).trim() : undefined,
    estimatedMinutes,
    status: 'PLANNED',
  };
  return { entry, newTotal };
};

// ─── POST /:id/entries ────────────────────────────────────────────────────────

export const previewTimesheetEntryService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const ts = await loadOwnDraft(actor, id, ENTRY_MESSAGES, null);
  const { entry, newTotal } = planEntry(ts, body);
  return {
    data: await timesheetRepository.findById(idOf(ts._id)),
    change: { entry, totalEstimatedMinutes: newTotal },
    fingerprint: timesheetFingerprint(entryState(ts)),
  };
};

export const addEntryService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
  options: TimesheetMutationOptions = {},
) => {
  const tsId = await runMutation(async (session) => {
    const ts = await loadOwnDraft(actor, id, ENTRY_MESSAGES, session);
    const { entry, newTotal } = planEntry(ts, body);
    assertTimesheetFingerprint(options.expectedFingerprint, entryState(ts));

    ts.entries.push(entry);
    ts.totalEstimatedMinutes = newTotal;
    await timesheetRepository.save(ts);

    await writeTimesheetAudit(actor, TIMESHEET_AUDIT_ACTIONS.entryAdded, ts, {
      estimatedMinutes: entry.estimatedMinutes, title: entry.title,
    }, session);
    return idOf(ts._id);
  });

  const updated = await timesheetRepository.findById(tsId);
  return { data: updated };
};

// ─── DELETE /:id/entries/:entryId ─────────────────────────────────────────────

export const deleteEntryService = async (actor: AuthUser, id: unknown, entryId: unknown) => {
  const tsId = await runMutation(async (session) => {
    const ts = await loadOwnDraft(actor, id, {
      role: 'Only specialists can delete entries.',
      status: 'Cannot edit a submitted or approved timesheet.',
    }, session);

    const entryIdStr = String(entryId);
    const entryIndex = ts.entries.findIndex((e: any) => String(e._id) === entryIdStr);
    if (entryIndex === -1) throw notFound('Entry not found.');

    const removed = ts.entries[entryIndex];
    const removedMinutes = removed.estimatedMinutes;
    ts.entries.splice(entryIndex, 1);
    ts.totalEstimatedMinutes = Math.max(ts.totalEstimatedMinutes - removedMinutes, 0);
    await timesheetRepository.save(ts);

    await writeTimesheetAudit(actor, TIMESHEET_AUDIT_ACTIONS.entryDeleted, ts, {
      entryId: entryIdStr, estimatedMinutes: removedMinutes, title: removed.title,
    }, session);
    return idOf(ts._id);
  });

  const updated = await timesheetRepository.findById(tsId);
  return { data: updated };
};

// ─── POST /:id/submit ─────────────────────────────────────────────────────────

const SUBMIT_MESSAGES = { role: 'Only specialists can submit timesheets.', status: 'Timesheet is already submitted or approved.' };

const checkSubmit = async (actor: AuthUser, id: unknown, session: MutationSession) => {
  const ts = await loadOwnDraft(actor, id, SUBMIT_MESSAGES, session);
  if (ts.entries.length === 0) throw badRequest('Cannot submit an empty timesheet.');
  return ts;
};

export const previewTimesheetSubmitService = async (actor: AuthUser, id: unknown) => {
  const ts = await checkSubmit(actor, id, null);
  return {
    data: await timesheetRepository.findById(idOf(ts._id)),
    change: { status: 'SUBMITTED' },
    fingerprint: timesheetFingerprint(submitState(ts)),
  };
};

export const submitTimesheetService = async (actor: AuthUser, id: unknown, options: TimesheetMutationOptions = {}) => {
  const tsId = await runMutation(async (session) => {
    const ts = await checkSubmit(actor, id, session);
    assertTimesheetFingerprint(options.expectedFingerprint, submitState(ts));

    ts.status = 'SUBMITTED';
    ts.submittedAt = new Date();
    await timesheetRepository.save(ts);

    await writeTimesheetAudit(actor, TIMESHEET_AUDIT_ACTIONS.submitted, ts, {
      date: ts.date, totalEstimatedMinutes: ts.totalEstimatedMinutes,
    }, session);
    return idOf(ts._id);
  });

  return { data: await timesheetRepository.findById(tsId) };
};

// ─── POST /:id/review ─────────────────────────────────────────────────────────

const checkReview = async (actor: AuthUser, id: unknown, body: Record<string, unknown>, session: MutationSession) => {
  if (!isDeptLeader(actor)) throw forbidden('Only department leaders can review timesheets.');

  const tsId = assertObjectId(id, 'id');
  const ts: any = await timesheetRepository.findRawById(tsId, session);
  if (!ts) throw notFound('Timesheet not found.');

  // Story 9.5: tổ chức trước, kể cả trưởng phòng chưa gán phòng.
  if (!actor.organization || String(ts.organization) !== actor.organization) {
    throw forbidden('Bảng chấm công không thuộc tổ chức của bạn.');
  }
  // Chỉ duyệt timesheet của phòng mình
  if (actor.department && String(ts.department) !== actor.department) {
    throw forbidden('This timesheet is not from your department.');
  }
  if (ts.status !== 'SUBMITTED') {
    throw conflict('Can only review SUBMITTED timesheets.');
  }

  const result = String(body.result ?? '');
  if (!['APPROVED', 'RETURNED'].includes(result)) {
    throw badRequest('result must be APPROVED or RETURNED.');
  }
  const reviewNote = body.note ? String(body.note).trim() : undefined;
  return { ts, result, reviewNote };
};

export const previewTimesheetReviewService = async (actor: AuthUser, id: unknown, body: Record<string, unknown>) => {
  const { ts, result, reviewNote } = await checkReview(actor, id, body, null);
  return {
    data: await timesheetRepository.findById(idOf(ts._id)),
    change: { status: result === 'APPROVED' ? 'APPROVED' : 'RETURNED', reviewedBy: actor.id, reviewNote: reviewNote ?? null },
    fingerprint: timesheetFingerprint(reviewState(ts)),
  };
};

export const reviewTimesheetService = async (
  actor: AuthUser,
  id: unknown,
  body: Record<string, unknown>,
  options: TimesheetMutationOptions = {},
) => {
  const tsId = await runMutation(async (session) => {
    const { ts, result, reviewNote } = await checkReview(actor, id, body, session);
    assertTimesheetFingerprint(options.expectedFingerprint, reviewState(ts));

    ts.status = result === 'APPROVED' ? 'APPROVED' : 'RETURNED';
    ts.reviewedBy = actor.id;
    ts.reviewedAt = new Date();
    ts.reviewNote = reviewNote;
    await timesheetRepository.save(ts);

    await writeTimesheetAudit(actor, TIMESHEET_AUDIT_ACTIONS.reviewed, ts, { result }, session);
    return idOf(ts._id);
  });

  return { data: await timesheetRepository.findById(tsId) };
};
