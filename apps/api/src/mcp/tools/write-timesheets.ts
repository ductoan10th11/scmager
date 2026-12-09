import { z } from 'zod';
import OfficeDocumentContextModel from '../../models/office-document-context.model';
import TimesheetModel from '../../models/timesheet.model';
import { officeDocumentStillRequiredClause } from '../../services/office-document-not-required-state.service';
import { effectiveOfficeDocumentOwnerId, officeDocumentOwnerCandidateClauses } from '../../services/office-document-owner.service';
import { officeDocumentProjection } from '../../services/office-document-projection.service';
import {
  TIMESHEET_STALE_CODE,
  addEntryService,
  previewTimesheetEntryService,
  previewTimesheetReviewService,
  previewTimesheetSubmitService,
  reviewTimesheetService,
  submitTimesheetService,
  upsertTimesheetService,
} from '../../services/timesheet.service';
import type { AuthUser } from '../../types/auth';
import { HttpError, notFound } from '../../utils/http-error';
import { stalePreview } from '../pending-action';
import { PersonRefSchema, personRef, type PersonRef } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, IDEMPOTENCY_KEY_SCHEMA, defineConfirmTool, defineDirectTool } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { DAY_INPUT, idOf, vietnamToday } from './common';
import { STATE_REFUSALS, fingerprintFrom } from './office-task-common';
import { TimesheetSchema, projectTimesheet } from './timesheets';
import { WRITE_DIRECT_ANNOTATIONS } from './write-work-declarations';

/**
 * Story 9.5: timesheets through MCP (tool-catalog "Ghi", wave 2). Each tool
 * calls the service the web controller calls for the same route
 * (`/timesheets`, `/:id/entries`, `/:id/submit`, `/:id/review`), so roles,
 * validation and audit (inside `runMutation`) are the web's. No tool deletes
 * an entry (tool-catalog "Chặn").
 * - Direct (own timesheet only, specialists as on the web): the ownership
 *   guard (AD-55) first requires the sheet to be the caller's (anything else is
 *   CONFIRM_REQUIRED, review L5), then runs the service preview of the same
 *   action (same checks, nothing written).
 * - `review_timesheet` (confirm, department leaders): fingerprint =
 *   `canonicalHash` of the fields the review reads and writes (AD-53, no
 *   `revision` on Timesheet), passed back to the service as
 *   `expectedFingerprint` (CAS); a change after the preview, including a
 *   review by someone else (review M2), is STALE_PREVIEW.
 */

const CONFIRM_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const OBJECT_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).');
const TIMESHEET_ID = OBJECT_ID.describe('Id bảng chấm công (lấy từ get_my_timesheet / upsert_my_timesheet / get_department_timesheets).');

const TimesheetResultSchema = z.object({ timesheet: TimesheetSchema });

// ---------------------------------------------------------------------------
// upsert_my_timesheet — POST /timesheets
// ---------------------------------------------------------------------------

export const upsertMyTimesheetTool = defineDirectTool({
  name: 'upsert_my_timesheet',
  title: 'Mở bảng chấm công của tôi',
  description:
    'Mở bảng chấm công một ngày của chính người dùng (chỉ chuyên viên, như nút "Tạo bảng chấm công" trên eWork): đã có thì trả bảng hiện có, '
    + 'chưa có thì tạo bảng Nháp trống (định mức 480 phút). Không truyền ngày thì lấy hôm nay theo giờ Việt Nam. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  roles: ['SPECIALIST', 'SUPERVISOR'],
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({
    date: DAY_INPUT.optional().describe('Ngày chấm công YYYY-MM-DD (giờ Việt Nam); mặc định hôm nay.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: z.object({ timesheet: TimesheetSchema, created: z.boolean() }),
  services: ['timesheetService.upsert'],
  // The sheet is always the caller's: the schema names no user.
  async ownerOf() {
    return true;
  },
  async execute(ctx, args) {
    const result: any = await upsertTimesheetService(ctx.authUser, { date: args.date ?? vietnamToday() });
    return { timesheet: projectTimesheet(result.data), created: result.created === true };
  },
});

// ---------------------------------------------------------------------------
// add_my_timesheet_entry — POST /timesheets/:id/entries
// ---------------------------------------------------------------------------

const entryInput = z.strictObject({
  id: TIMESHEET_ID,
  estimatedMinutes: z.number().int().min(15).max(480).describe('Thời lượng dự kiến (phút, số nguyên ≥ 15); tổng trong ngày không vượt định mức.'),
  title: z.string().trim().min(1).max(500).optional().describe('Tên công việc (mặc định "Công việc").'),
  note: z.string().trim().min(1).max(1000).optional().describe('Ghi chú (không bắt buộc).'),
  taskId: OBJECT_ID.optional().describe(
    'Id công việc mà dòng này thực hiện (không bắt buộc): chỉ một công việc trong danh sách "công việc đang làm của tôi" mà màn chấm công '
    + 'eWork cho chọn, tức nhiệm vụ (văn bản đến) giao cho chính tôi, còn hạn và chưa hoàn thành (lấy id từ search_documents).',
  ),
  idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
});

type EntryArgs = Omit<z.output<typeof entryInput>, 'idempotencyKey'>;

const entryBody = (args: EntryArgs) => Object.fromEntries(Object.entries({
  estimatedMinutes: args.estimatedMinutes,
  title: args.title,
  note: args.note,
  taskId: args.taskId,
}).filter(([, value]) => value !== undefined));

/**
 * AD-55 guard of the direct timesheet tools (review L5): the sheet is the caller's,
 * read before any service check, so another person's sheet, another
 * organization's and an unknown id all answer the same CONFIRM_REQUIRED (no
 * 403-vs-404 telling an existing id from an unknown one). Only on the caller's
 * own sheet does the service preview then answer the web's errors.
 */
const ownsSheet = async (actor: AuthUser, id: string) => {
  const sheet: any = await TimesheetModel.findById(id).select('user').lean();
  return Boolean(sheet) && idOf(sheet.user) === actor.id;
};

const NOT_OFFERED_TASK = 'Không tìm thấy công việc này trong danh sách công việc đang làm của bạn (màn chấm công chỉ cho chọn các công việc đó).';

/**
 * Review H1: the task a timesheet line may name is one the web timesheet form
 * offers. That form lists `GET /tasks?assignedToMe=true&status=IN_PROGRESS`
 * (`listCompatibilityTasksService`), i.e. office-document tasks: incoming
 * `OfficeDocumentContext` rows of the caller's organization whose KPI owner is
 * the caller, still required, with a deadline, neither completed nor overdue.
 * Its ids are what the web stores in `entries.task`. Any other id (another
 * person's or organization's task, an outgoing product, a legacy `Task`, an
 * unknown id) is the same 404: MCP narrows the web API, which accepts any id.
 */
export const assertTimesheetTaskOffered = async (actor: AuthUser, taskId: string) => {
  if (!actor.organization) throw notFound(NOT_OFFERED_TASK);
  const context: any = await OfficeDocumentContextModel.findOne({
    _id: taskId,
    pageType: 'incoming',
    organizationId: actor.organization,
    $or: officeDocumentOwnerCandidateClauses([actor.id]),
    ...officeDocumentStillRequiredClause,
  }).select('-observation.recipients -statusSync.processing.assignees').lean();
  if (!context || effectiveOfficeDocumentOwnerId(context) !== actor.id) throw notFound(NOT_OFFERED_TASK);
  const projected = officeDocumentProjection(context);
  if (!projected.deadline || projected.status !== 'IN_PROGRESS') throw notFound(NOT_OFFERED_TASK);
};

export const addMyTimesheetEntryTool = defineDirectTool({
  name: 'add_my_timesheet_entry',
  title: 'Thêm dòng chấm công của tôi',
  description:
    'Thêm một dòng công việc vào bảng chấm công Nháp của chính người dùng (chỉ chuyên viên), như nút "Thêm" trên màn chấm công: '
    + 'thời lượng dự kiến (≥ 15 phút), tên, ghi chú, có thể gắn một công việc đang làm của mình (như ô "Chọn task" trên web). '
    + 'Vượt định mức ngày bị từ chối như trên web. '
    + 'Không có công cụ xóa dòng chấm công. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  roles: ['SPECIALIST', 'SUPERVISOR'],
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: entryInput,
  outputSchema: TimesheetResultSchema,
  redact: ['note'],
  services: ['timesheetService.addEntry'],
  async ownerOf(ctx, args) {
    if (!(await ownsSheet(ctx.authUser, args.id))) return false;
    await previewTimesheetEntryService(ctx.authUser, args.id, entryBody(args));
    return true;
  },
  async execute(ctx, args) {
    // MCP narrows the web (8.W2-INT-003, review H1): only a task the web timesheet form offers the caller.
    if (args.taskId) await assertTimesheetTaskOffered(ctx.authUser, args.taskId);
    const result: any = await addEntryService(ctx.authUser, args.id, entryBody(args));
    return { timesheet: projectTimesheet(result.data) };
  },
});

// ---------------------------------------------------------------------------
// submit_my_timesheet — POST /timesheets/:id/submit
// ---------------------------------------------------------------------------

export const submitMyTimesheetTool = defineDirectTool({
  name: 'submit_my_timesheet',
  title: 'Gửi duyệt bảng chấm công của tôi',
  description: 'Gửi bảng chấm công Nháp (có ít nhất một dòng) của chính người dùng cho trưởng phòng duyệt, như nút "Gửi duyệt" trên eWork. '
    + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  roles: ['SPECIALIST', 'SUPERVISOR'],
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({ id: TIMESHEET_ID, idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: TimesheetResultSchema,
  services: ['timesheetService.submit'],
  async ownerOf(ctx, args) {
    if (!(await ownsSheet(ctx.authUser, args.id))) return false;
    await previewTimesheetSubmitService(ctx.authUser, args.id);
    return true;
  },
  async execute(ctx, args) {
    const result: any = await submitTimesheetService(ctx.authUser, args.id);
    return { timesheet: projectTimesheet(result.data) };
  },
});

// ---------------------------------------------------------------------------
// review_timesheet — POST /timesheets/:id/review (confirm)
// ---------------------------------------------------------------------------

const STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Nháp', SUBMITTED: 'Chờ duyệt', APPROVED: 'Đã duyệt', RETURNED: 'Bị trả lại',
};
const label = (status: string) => STATUS_LABELS[status] ?? status;

const reviewInput = z.strictObject({
  id: TIMESHEET_ID,
  result: z.enum(['APPROVED', 'RETURNED']).describe('APPROVED = duyệt, RETURNED = trả lại.'),
  note: z.string().trim().min(1).max(1000).optional().describe('Ý kiến (không bắt buộc).'),
});
type ReviewArgs = z.output<typeof reviewInput>;

const reviewBody = (args: ReviewArgs) => (args.note === undefined ? { result: args.result } : { result: args.result, note: args.note });

/** STALE_FINGERPRINT from the service CAS (a change after confirm_action rechecked) is the preview going stale. */
const asStalePreview = (error: unknown) =>
  (error instanceof HttpError && error.code === TIMESHEET_STALE_CODE ? stalePreview() : error);

export const reviewTimesheetTool = defineConfirmTool({
  name: 'review_timesheet',
  title: 'Duyệt bảng chấm công',
  description:
    'Trưởng phòng duyệt hoặc trả lại bảng chấm công đã gửi của một thành viên trong phòng, như nút "Duyệt" trên màn chấm công; có thể kèm ý kiến. '
    + 'Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action sau khi người dùng đồng ý. '
    + `Bảng chấm công đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). ${UNTRUSTED_NOTE}`,
  mode: 'confirm',
  wave: 2,
  roles: ['DEPARTMENT_LEADER'],
  annotations: CONFIRM_ANNOTATIONS,
  inputSchema: reviewInput,
  outputSchema: z.object({
    summary: z.string().describe('Câu mô tả cố định do eWork viết; người có bảng chấm công xem ở timesheet.person.'),
    timesheet: TimesheetSchema,
    before: z.object({ status: z.string() }),
    after: z.object({ status: z.string(), reviewedBy: PersonRefSchema.nullable() }),
    affectedPeople: z.array(PersonRefSchema),
    untrusted: untrustedSchema(['note'] as const).describe('Ý kiến sẽ được ghi kèm, đúng như bạn gửi.'),
    ...CONFIRM_PREVIEW_SHAPE,
  }),
  resultSchema: TimesheetResultSchema,
  redact: ['note'],
  services: ['timesheetService.review'],
  // Review M2: a sheet reviewed (409) or moved out of the caller's reach (403) after the preview is STALE_PREVIEW at confirm.
  fingerprint: (ctx, args) => fingerprintFrom(() => previewTimesheetReviewService(ctx.authUser, args.id, reviewBody(args)), STATE_REFUSALS),
  async preview(ctx, args) {
    const checked: any = await previewTimesheetReviewService(ctx.authUser, args.id, reviewBody(args));
    const timesheet = projectTimesheet(checked.data);
    const reviewer = personRef({ _id: ctx.authUser.id, fullName: ctx.authUser.fullName, position: ctx.authUser.position ?? null });
    const after = String(checked.change.status);
    return {
      entityId: timesheet.id,
      preview: {
        summary: `Bạn sắp ${args.result === 'APPROVED' ? 'duyệt' : 'trả lại'} bảng chấm công ngày ${timesheet.date} của người chấm công `
          + `(xem timesheet.person). Trạng thái sẽ chuyển từ "${label(timesheet.status)}" sang "${label(after)}".`,
        timesheet,
        before: { status: timesheet.status },
        after: { status: after, reviewedBy: reviewer },
        affectedPeople: [timesheet.person].filter((person): person is PersonRef => Boolean(person)),
        untrusted: untrusted({ note: args.note ?? '' }),
      },
    };
  },
  async execute(ctx, args, stored) {
    try {
      const result: any = await reviewTimesheetService(ctx.authUser, args.id, reviewBody(args), { expectedFingerprint: stored.fingerprint });
      return { timesheet: projectTimesheet(result.data) };
    } catch (error) {
      throw asStalePreview(error);
    }
  },
});

/** Story 9.5 tools in `tools/list` order. No tool deletes a timesheet entry. */
export const TIMESHEET_WRITE_TOOLS = [upsertMyTimesheetTool, addMyTimesheetEntryTool, submitMyTimesheetTool] as const;
export const TIMESHEET_CONFIRM_TOOLS = [reviewTimesheetTool] as const;
