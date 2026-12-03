import { z } from 'zod';
import { getOfficeDocumentContext } from '../../services/office-document-context.service';
import { OFFICE_DOCUMENT_STALE_CODE } from '../../services/office-document-mutation.service';
import { officeDocumentNotRequiredStatus } from '../../services/office-document-not-required-state.service';
import { effectiveOfficeDocumentOwnerId } from '../../services/office-document-owner.service';
import { officeDocumentProjection, parseOfficeDate } from '../../services/office-document-projection.service';
import type { AuthUser } from '../../types/auth';
import { HttpError } from '../../utils/http-error';
import { toVietnamIso } from '../dates';
import { REFUSED_FINGERPRINT_PREFIX, stalePreview } from '../pending-action';
import { PersonRefSchema, personRef, type PersonRef } from '../projection';
import type { ToolContext } from '../tool-types';
import { officeText, untrusted, untrustedSchema } from '../untrusted';
import { usernamesOf } from './documents';

/**
 * Shared parts of the wave-2 tools on office-document tasks (Stories 9.2, 9.3):
 * every hook reads and writes through the Story 9.1 services
 * (`office-document-{context,manual-completion,complaint,not-required}.service`),
 * which run the web's checks, audit inside `runMutation` and compare the
 * fingerprint (CAS) on the read inside their transaction.
 */

export const TASK_WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

export const TASK_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).')
  .describe('Id nhiệm vụ / văn bản (lấy từ search_documents hoặc get_document).');
export const TEXT_REQUIRED = z.string().trim().min(1).max(2000);
export const TEXT_OPTIONAL = z.string().trim().min(1).max(2000).optional();
export const POINT = z.number().finite().min(0).max(1_000_000);
export const REWORK_COUNT = z.number().int().min(0).max(10_000);

const field = (context: any, name: string) => context?.management?.overrides?.[name] ?? context?.observation?.[name];
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const iso = (value: unknown) => toVietnamIso(value instanceof Date ? value : value ? new Date(String(value)) : null);
const idOf = (value: any) => String(value?._id ?? value ?? '');

// ---------------------------------------------------------------------------
// Fingerprint and CAS (AD-53)
// ---------------------------------------------------------------------------

/**
 * Fingerprint of a confirm tool: the one the action's own preview service
 * computes (Story 9.1), so the executor can hand it back as
 * `expectedFingerprint`. A 409 from the action's state checks (e.g. the
 * complaint was decided meanwhile) becomes a marker that never equals a
 * fingerprint: at preview time the preview itself then answers the web's
 * error, at confirm time the change is `STALE_PREVIEW`. Other errors (access
 * lost, 404) stay the web's errors.
 */
export const fingerprintFrom = async (read: () => Promise<{ fingerprint: string }>, statuses: readonly number[] = [409]) => {
  try {
    return (await read()).fingerprint;
  } catch (error) {
    if (error instanceof HttpError && statuses.includes(error.statusCode)) return `${REFUSED_FINGERPRINT_PREFIX}${error.statusCode}:${error.code}`;
    throw error;
  }
};

/**
 * Review M2: refusals of a decision's preview service that mean "someone else
 * acted after your preview" — 409 (no longer pending: approved, returned,
 * reviewed) and 403 (forwarded to another approver, no longer yours). Used for
 * decisions whose preview could only have been created when the caller could
 * act, so at confirm both are STALE_PREVIEW; at preview time the preview
 * itself answers the web's error. 404 (deleted) stays the web's error.
 */
export const STATE_REFUSALS = [403, 409] as const;

/** Runs the write with the stored fingerprint as its CAS; the service's `STALE_FINGERPRINT` is `STALE_PREVIEW`. */
export const withStoredFingerprint = async <T>(run: (options: { expectedFingerprint: string }) => Promise<T>, fingerprint: string) => {
  try {
    return await run({ expectedFingerprint: fingerprint });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === OFFICE_DOCUMENT_STALE_CODE) throw stalePreview();
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Reads for previews and the ownership guard
// ---------------------------------------------------------------------------

/** The task as `get_document` reads it (web read rule: another organization or unreadable is 404). */
export const readTask = async (actor: AuthUser, id: string): Promise<any> => (await getOfficeDocumentContext(actor, id) as any).data;

/**
 * The same read for display only: where the action's own service decides who
 * may act, a 4xx here only leaves the preview without the owner.
 * (`decide_complaint` reads with `readTask` instead: review M3.)
 */
export const readTaskForDisplay = async (actor: AuthUser, id: string): Promise<any | null> => {
  try {
    return await readTask(actor, id);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return null;
    throw error;
  }
};

/** Who the task is assigned to (KPI owner of an incoming task; the declared performer of an outgoing product). */
export const taskOwnerId = (context: any) => (context?.pageType === 'incoming'
  ? effectiveOfficeDocumentOwnerId(context)
  : idOf(context?.management?.assignment?.userId));

/** AD-55 guard of the direct tools: the task is assigned to the caller, read through `getOfficeDocumentContext`. */
/**
 * `ownerOf` of the direct tools: the task is assigned to the caller. A task the
 * caller cannot read (another person's, another organization's, unknown) is
 * simply not theirs, so the pipeline answers CONFIRM_REQUIRED, never a 404 that
 * would tell an existing id from an unknown one.
 */
export const taskAssignedToCaller = async (ctx: ToolContext, args: { id: string }) => {
  const task = await readTaskForDisplay(ctx.authUser, args.id);
  return Boolean(task) && taskOwnerId(task!) === ctx.authUser.id;
};

// ---------------------------------------------------------------------------
// Shared projections
// ---------------------------------------------------------------------------

export const TaskRefSchema = z.object({
  id: z.string(),
  pageType: z.string().nullable(),
  soKyHieu: z.string(),
  dueAt: z.string().nullable(),
  owner: PersonRefSchema.nullable().describe('Người phụ trách nhiệm vụ (null nếu bạn không mở được nhiệm vụ trên eWork).'),
  untrusted: untrustedSchema(['subject'] as const),
});
export type TaskRef = z.infer<typeof TaskRefSchema>;

/** The task a preview acts on: from the readable task, else from the service's own summary (no owner). */
export const taskRefOf = (task: any | null, summary: { id?: unknown; soKyHieu?: unknown; subject?: unknown } = {}): TaskRef => {
  if (task) {
    const usernames = usernamesOf(task);
    const assignee = task.tracking?.assignee;
    return {
      id: String(task._id),
      pageType: task.pageType ?? null,
      soKyHieu: officeText(field(task, 'soKyHieu'), usernames, { keepGroups: true }),
      dueAt: toVietnamIso(parseOfficeDate(field(task, 'dueDate'), true)),
      owner: assignee?.fullName
        ? personRef({ userId: assignee.userId, fullName: assignee.fullName, departmentName: assignee.departmentName }, { usernames })
        : null,
      untrusted: untrusted({ subject: field(task, 'subject') }, usernames),
    };
  }
  return {
    id: idOf(summary.id),
    pageType: null,
    soKyHieu: officeText(summary.soKyHieu, [], { keepGroups: true }),
    dueAt: null,
    owner: null,
    untrusted: untrusted({ subject: summary.subject }),
  };
};

export const affected = (...people: Array<PersonRef | null | undefined>) => {
  const list = people.filter((person): person is PersonRef => Boolean(person));
  return list.filter((person, index) => !person.id || list.findIndex((other) => other.id === person.id) === index);
};

/** The person who filed a request, as a PersonRef (the owner's ref when it is them). */
export const requesterRef = (requesterId: unknown, owner: PersonRef | null, fullName?: unknown): PersonRef | null => {
  const id = idOf(requesterId);
  if (!id) return null;
  if (owner?.id === id) return owner;
  return personRef({ _id: id, fullName: typeof fullName === 'string' ? fullName : '' });
};

/** State of a task as the KPI reads it (projection of the stored document). */
export const TaskStateSchema = z.object({
  completed: z.boolean(),
  completionSource: z.string().nullable(),
  completedAt: z.string().nullable(),
  point: z.number().nullable(),
  reworkCount: z.number().nullable(),
  notRequiredStatus: z.string(),
  complaintStatus: z.string(),
});
export type TaskState = z.infer<typeof TaskStateSchema>;

export const taskStateOf = (context: any): TaskState => {
  const projected = officeDocumentProjection(context);
  return {
    completed: projected.completed === true,
    completionSource: projected.completionSource ?? null,
    completedAt: toVietnamIso(projected.completedAt ?? null),
    point: numberOrNull(projected.point),
    reworkCount: numberOrNull(projected.reworkCount),
    notRequiredStatus: officeDocumentNotRequiredStatus(context),
    complaintStatus: String(context?.management?.scoreComplaint?.status ?? 'NONE'),
  };
};

/** Complaint as the complaint services summarise it. */
export const ComplaintSchema = z.object({
  status: z.string(),
  requestedPoint: z.number().nullable(),
  requestedReworkCount: z.number().nullable(),
  approvedPoint: z.number().nullable(),
  approvedReworkCount: z.number().nullable(),
  requestedAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  untrusted: untrustedSchema(['reason', 'decisionNote'] as const),
});

export const complaintOf = (complaint: any = {}) => ({
  status: String(complaint.status ?? 'NONE'),
  requestedPoint: numberOrNull(complaint.requestedPoint),
  requestedReworkCount: numberOrNull(complaint.requestedReworkCount),
  approvedPoint: numberOrNull(complaint.approvedPoint),
  approvedReworkCount: numberOrNull(complaint.approvedReworkCount),
  requestedAt: iso(complaint.requestedAt),
  decidedAt: iso(complaint.decidedAt),
  untrusted: untrusted({ reason: complaint.reason, decisionNote: complaint.decisionNote }),
});

/** Not-required review as the not-required services summarise it. */
export const NotRequiredSchema = z.object({
  status: z.string(),
  requestedAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  untrusted: untrustedSchema(['reason', 'decisionNote'] as const),
});

export const notRequiredOf = (state: any = {}) => ({
  status: String(state.status ?? 'NONE'),
  requestedAt: iso(state.requestedAt),
  decidedAt: iso(state.decidedAt),
  untrusted: untrusted({ reason: state.reason, decisionNote: state.decisionNote }),
});

/** Result of the complaint tools: the task's numbers and the complaint after the write. */
export const ComplaintResultSchema = z.object({
  task: z.object({ id: z.string(), soKyHieu: z.string(), point: z.number().nullable(), reworkCount: z.number().nullable() }),
  complaint: ComplaintSchema,
});

export const complaintResultOf = (serviceResult: any) => {
  const data = serviceResult?.data ?? {};
  return {
    task: {
      id: idOf(data.id),
      soKyHieu: officeText(data.soKyHieu, [], { keepGroups: true }),
      point: numberOrNull(data.current?.point),
      reworkCount: numberOrNull(data.current?.reworkCount),
    },
    complaint: complaintOf(data.complaint),
  };
};

/** Result of the not-required tools: the review state after the write. */
export const NotRequiredResultSchema = z.object({
  task: z.object({ id: z.string(), soKyHieu: z.string() }),
  notRequired: NotRequiredSchema,
});

export const notRequiredResultOf = (serviceResult: any) => {
  const data = serviceResult?.data ?? {};
  return {
    task: { id: idOf(data.id), soKyHieu: officeText(data.soKyHieu, [], { keepGroups: true }) },
    notRequired: notRequiredOf(data.notRequired),
  };
};

export const STATUS_LABELS: Record<string, string> = {
  NONE: 'Bình thường (tính KPI)',
  PENDING: 'Chờ lãnh đạo xem xét',
  CONFIRMED: 'Đã xác nhận không cần làm',
  REJECTED: 'Bị từ chối',
  CANCELLED: 'Đã hủy',
  APPROVED: 'Được chấp nhận',
};
export const statusLabel = (status: string) => STATUS_LABELS[status] ?? status;

/** Fixed pointer to the owner in every summary (review M2: names never enter a summary). */
export const OWNER = 'người phụ trách (xem task.owner)';
