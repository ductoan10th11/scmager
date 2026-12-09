import { z } from 'zod';
import {
  cancelOfficeDocumentComplaintService,
  decideOfficeDocumentComplaintService,
  previewOfficeDocumentComplaintDecisionService,
  requestOfficeDocumentComplaintService,
} from '../../services/office-document-complaint.service';
import {
  cancelOfficeDocumentNotRequiredService,
  decideOfficeDocumentNotRequiredService,
  discardOfficeDocumentService,
  previewOfficeDocumentDiscardService,
  previewOfficeDocumentNotRequiredDecisionService,
  previewOfficeDocumentNotRequiredRestoreService,
  requestOfficeDocumentNotRequiredService,
  restoreOfficeDocumentNotRequiredService,
} from '../../services/office-document-not-required.service';
import type { AuthUser } from '../../types/auth';
import { HttpError } from '../../utils/http-error';
import { PersonRefSchema, type PersonRef } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, IDEMPOTENCY_KEY_SCHEMA, defineConfirmTool, defineDirectTool } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { LEADER_ROLES } from './confirm-work-declarations';
import {
  ComplaintResultSchema,
  ComplaintSchema,
  NotRequiredResultSchema,
  NotRequiredSchema,
  OWNER,
  POINT,
  REWORK_COUNT,
  TASK_ID,
  TASK_WRITE_ANNOTATIONS,
  TEXT_OPTIONAL,
  TEXT_REQUIRED,
  TaskRefSchema,
  affected,
  complaintOf,
  complaintResultOf,
  fingerprintFrom,
  notRequiredOf,
  notRequiredResultOf,
  readTask,
  readTaskForDisplay,
  requesterRef,
  statusLabel,
  taskAssignedToCaller,
  taskRefOf,
  withStoredFingerprint,
} from './office-task-common';
import { assertNotTruncatedCopy } from './write-work-declarations';

/**
 * Story 9.3: wave-2 tools for complaints and "not required" requests on an
 * office-document task (tool-catalog "Ghi").
 * - Direct (AD-55): `request_complaint`, `cancel_complaint`,
 *   `request_not_required`, `cancel_not_required` write at once, only on a
 *   task assigned to the caller (`taskAssignedToCaller`, read through
 *   `getOfficeDocumentContext`); any other task is 409 `CONFIRM_REQUIRED`
 *   (these requests have no confirm-mode form: on someone else's task they
 *   stay on eWork).
 * - Confirm (AD-42): `decide_complaint`, `decide_not_required`,
 *   `discard_task`, `restore_task` preview through the Story 9.1 preview
 *   services and run through `confirm_action` with the stored fingerprint as
 *   CAS. Discarding is the "confirmed not required" state, never a delete.
 * Every executor calls the service the web controller calls, with the body
 * the web sends, so checks, audit (`runMutation`) and notifications are the web's.
 */

const CONFIRM_SUFFIX = 'Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action '
  + 'sau khi người dùng đồng ý. Nhiệm vụ đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). ';
const DIRECT_SUFFIX = 'Chỉ ghi trực tiếp trên nhiệm vụ được giao cho chính người dùng; nhiệm vụ của người khác trả CONFIRM_REQUIRED '
  + '(thực hiện trên eWork). ';

const withOptional = (body: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));

// ---------------------------------------------------------------------------
// request_complaint / cancel_complaint — /:id/complaint/{request,cancel}
// ---------------------------------------------------------------------------

export const requestComplaintTool = defineDirectTool({
  name: 'request_complaint',
  title: 'Khiếu nại điểm sản phẩm của tôi',
  description:
    'Khiếu nại điểm và/hoặc số lần làm lại của sản phẩm (văn bản đi) do chính người dùng soạn, như nút "Khiếu nại" trên eWork; '
    + 'văn bản đến không có điểm nên không khiếu nại được. '
    + 'lãnh đạo nhận thông báo để quyết định. Cần ít nhất một trong hai giá trị đề xuất và lý do; đang có khiếu nại chờ quyết định thì bị từ chối. '
    + DIRECT_SUFFIX + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: TASK_ID,
    requestedPoint: POINT.optional().describe('Điểm đề xuất.'),
    requestedReworkCount: REWORK_COUNT.optional().describe('Số lần làm lại đề xuất.'),
    reason: TEXT_REQUIRED.describe('Lý do khiếu nại.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: ComplaintResultSchema,
  redact: ['reason'],
  services: ['officeDocumentComplaintService.request'],
  ownerOf: taskAssignedToCaller,
  async execute(ctx, args) {
    const task = await readTask(ctx.authUser, args.id);
    assertNotTruncatedCopy('reason', args.reason, task.management?.scoreComplaint?.reason);
    const body = withOptional({ requestedPoint: args.requestedPoint, requestedReworkCount: args.requestedReworkCount, reason: args.reason });
    return complaintResultOf(await requestOfficeDocumentComplaintService(ctx.authUser, args.id, body));
  },
});

export const cancelComplaintTool = defineDirectTool({
  name: 'cancel_complaint',
  title: 'Rút khiếu nại điểm của tôi',
  description: 'Rút khiếu nại điểm đang chờ quyết định do chính người dùng gửi trên nhiệm vụ được giao cho mình, như nút "Hủy khiếu nại" trên eWork. '
    + DIRECT_SUFFIX + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: z.strictObject({ id: TASK_ID, idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: ComplaintResultSchema,
  services: ['officeDocumentComplaintService.cancel'],
  ownerOf: taskAssignedToCaller,
  async execute(ctx, args) {
    return complaintResultOf(await cancelOfficeDocumentComplaintService(ctx.authUser, args.id));
  },
});

// ---------------------------------------------------------------------------
// request_not_required / cancel_not_required — /:id/not-required/{request,cancel}
// ---------------------------------------------------------------------------

export const requestNotRequiredTool = defineDirectTool({
  name: 'request_not_required',
  title: 'Đề nghị nhiệm vụ không cần làm',
  description:
    'Chuyên viên đang phụ trách một nhiệm vụ (văn bản đến) chuyển lại lãnh đạo vì là việc không cần làm (ví dụ giao nhầm), như nút '
    + '"Chuyển lại lãnh đạo" trên eWork; cần lý do. Lãnh đạo phòng và lãnh đạo cơ quan nhận thông báo để xem xét. Nhiệm vụ đã có kết quả bị từ chối. '
    + DIRECT_SUFFIX + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  roles: ['SPECIALIST', 'SUPERVISOR'],
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: z.strictObject({ id: TASK_ID, reason: TEXT_REQUIRED.describe('Lý do chuyển lại.'), idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: NotRequiredResultSchema,
  redact: ['reason'],
  services: ['officeDocumentNotRequiredService.request'],
  ownerOf: taskAssignedToCaller,
  async execute(ctx, args) {
    const task = await readTask(ctx.authUser, args.id);
    assertNotTruncatedCopy('reason', args.reason, task.management?.notRequired?.reason);
    return notRequiredResultOf(await requestOfficeDocumentNotRequiredService(ctx.authUser, args.id, { reason: args.reason }));
  },
});

export const cancelNotRequiredTool = defineDirectTool({
  name: 'cancel_not_required',
  title: 'Rút đề nghị không cần làm của tôi',
  description: 'Rút đề nghị "việc không cần làm" đang chờ lãnh đạo xem xét do chính người dùng gửi, như nút "Hủy đề nghị" trên eWork. '
    + DIRECT_SUFFIX + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: z.strictObject({ id: TASK_ID, idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: NotRequiredResultSchema,
  services: ['officeDocumentNotRequiredService.cancel'],
  ownerOf: taskAssignedToCaller,
  async execute(ctx, args) {
    return notRequiredResultOf(await cancelOfficeDocumentNotRequiredService(ctx.authUser, args.id));
  },
});

// ---------------------------------------------------------------------------
// decide_complaint — /:id/complaint/decide
// ---------------------------------------------------------------------------

const NumbersSchema = z.object({ point: z.number().nullable(), reworkCount: z.number().nullable() });
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const ComplaintDecisionPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập).'),
  task: TaskRefSchema,
  complaint: ComplaintSchema.describe('Khiếu nại đang chờ quyết định.'),
  requester: PersonRefSchema.nullable().describe('Người gửi khiếu nại (nhận thông báo kết quả).'),
  decision: z.object({
    status: z.enum(['APPROVED', 'REJECTED']),
    approvedPoint: z.number().nullable(),
    approvedReworkCount: z.number().nullable(),
  }),
  before: NumbersSchema,
  after: NumbersSchema,
  affectedPeople: z.array(PersonRefSchema),
  untrusted: untrustedSchema(['note'] as const).describe('Lý do quyết định sẽ được ghi kèm, đúng như bạn gửi.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

const decideComplaintInput = z.strictObject({
  id: TASK_ID,
  accept: z.boolean().describe('true = chấp nhận khiếu nại, false = không chấp nhận.'),
  approvedPoint: POINT.optional().describe('Khi chấp nhận: điểm được duyệt (bỏ trống = điểm đề xuất).'),
  approvedReworkCount: REWORK_COUNT.optional().describe('Khi chấp nhận: số lần làm lại được duyệt (bỏ trống = số đề xuất).'),
  note: TEXT_REQUIRED.describe('Lý do quyết định (bắt buộc cả khi chấp nhận lẫn không chấp nhận).'),
});

const decideComplaintBody = (args: z.output<typeof decideComplaintInput>) => withOptional({
  accept: args.accept,
  approvedPoint: args.approvedPoint,
  approvedReworkCount: args.approvedReworkCount,
  note: args.note,
});

export const COMPLAINT_SELF_DECISION_CODE = 'COMPLAINT_SELF_DECISION';

/**
 * Review M3. The web lets any department leader decide any complaint of the
 * organization, their own included (recorded in deferred-work as a web issue
 * for the owner); MCP only narrows: the caller must be able to open the task
 * (`readTask`, the read rule of `get_document`: same 404/403 as an unreadable
 * task) and must not be the one who filed the complaint.
 */
const checkComplaintDecision = async (actor: AuthUser, args: z.output<typeof decideComplaintInput>) => {
  const task = await readTask(actor, args.id);
  const checked: any = await previewOfficeDocumentComplaintDecisionService(actor, args.id, decideComplaintBody(args));
  if (String(checked.data.complaint?.requestedBy ?? '') === actor.id) {
    throw new HttpError(
      403,
      'Bạn không thể tự quyết định khiếu nại do chính mình gửi; khiếu nại này cần một lãnh đạo khác quyết định.',
      undefined,
      COMPLAINT_SELF_DECISION_CODE,
    );
  }
  return { task, checked };
};

export const decideComplaintTool = defineConfirmTool({
  name: 'decide_complaint',
  title: 'Quyết định khiếu nại điểm nhiệm vụ',
  description:
    'Lãnh đạo chấp nhận hoặc không chấp nhận khiếu nại điểm/số lần làm lại đang chờ trên một nhiệm vụ, như nút "Duyệt khiếu nại" trên eWork; '
    + 'cần lý do. Chấp nhận thì điểm/số lần làm lại của nhiệm vụ đổi theo giá trị được duyệt; người khiếu nại nhận thông báo. '
    + 'Chỉ với nhiệm vụ bạn mở được trên eWork, và không với khiếu nại do chính bạn gửi (COMPLAINT_SELF_DECISION). '
    + CONFIRM_SUFFIX + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 2,
  roles: LEADER_ROLES,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: decideComplaintInput,
  outputSchema: ComplaintDecisionPreviewSchema,
  resultSchema: ComplaintResultSchema,
  redact: ['note'],
  services: ['officeDocumentComplaintService.decide'],
  fingerprint: (ctx, args) => fingerprintFrom(async () => (await checkComplaintDecision(ctx.authUser, args)).checked),
  async preview(ctx, args) {
    const { task, checked } = await checkComplaintDecision(ctx.authUser, args);
    const ref = taskRefOf(task, checked.data);
    const before = { point: numberOrNull(checked.data.current?.point), reworkCount: numberOrNull(checked.data.current?.reworkCount) };
    const after = { point: numberOrNull(checked.change.after?.point), reworkCount: numberOrNull(checked.change.after?.reworkCount) };
    const requester = requesterRef(checked.data.complaint?.requestedBy, ref.owner);
    const accept = checked.change.accept === true;
    return {
      entityId: ref.id,
      preview: {
        summary: accept
          ? `Bạn sắp chấp nhận khiếu nại điểm của nhiệm vụ do ${OWNER} phụ trách: điểm ${before.point ?? 0} → ${after.point ?? 0}; `
            + `số lần làm lại ${before.reworkCount ?? 0} → ${after.reworkCount ?? 0}. Người khiếu nại nhận thông báo.`
          : `Bạn sắp không chấp nhận khiếu nại điểm của nhiệm vụ do ${OWNER} phụ trách; điểm (${before.point ?? 0}) và số lần làm lại `
            + `(${before.reworkCount ?? 0}) giữ nguyên. Người khiếu nại nhận thông báo kèm lý do.`,
        task: ref,
        complaint: complaintOf(checked.data.complaint),
        requester,
        decision: {
          status: accept ? 'APPROVED' as const : 'REJECTED' as const,
          approvedPoint: numberOrNull(checked.change.approvedPoint),
          approvedReworkCount: numberOrNull(checked.change.approvedReworkCount),
        },
        before,
        after,
        affectedPeople: affected(ref.owner, requester),
        untrusted: untrusted({ note: args.note }),
      },
    };
  },
  async execute(ctx, args, stored) {
    return complaintResultOf(await withStoredFingerprint(
      (options) => decideOfficeDocumentComplaintService(ctx.authUser, args.id, decideComplaintBody(args), options),
      stored.fingerprint,
    ));
  },
});

// ---------------------------------------------------------------------------
// decide_not_required / discard_task / restore_task — /:id/not-required/{decide,discard,restore}
// ---------------------------------------------------------------------------

const NotRequiredPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập).'),
  task: TaskRefSchema,
  before: NotRequiredSchema.describe('Trạng thái "không cần làm" hiện tại.'),
  after: z.object({ status: z.string() }),
  requester: PersonRefSchema.nullable().describe('Người gửi đề nghị (nếu có).'),
  affectedPeople: z.array(PersonRefSchema),
  untrusted: untrustedSchema(['note'] as const).describe('Lý do/ý kiến sẽ được ghi kèm, đúng như bạn gửi.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

type NotRequiredView = { ref: ReturnType<typeof taskRefOf>; before: string; after: string; requester: PersonRef | null };

type NotRequiredSpec<Input extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  inputSchema: Input;
  service: string;
  body(args: z.output<Input>): Record<string, unknown>;
  note(args: z.output<Input>): string;
  previewRead(actor: AuthUser, id: string, body: Record<string, unknown>): Promise<any>;
  run(actor: AuthUser, id: string, body: Record<string, unknown>, options: { expectedFingerprint: string }): Promise<unknown>;
  summary(view: NotRequiredView): string;
};

const defineNotRequiredConfirmTool = <Input extends z.ZodObject>(spec: NotRequiredSpec<Input>) => defineConfirmTool({
  name: spec.name,
  title: spec.title,
  description: `${spec.description} ${CONFIRM_SUFFIX}${UNTRUSTED_NOTE}`,
  mode: 'confirm',
  wave: 2,
  roles: LEADER_ROLES,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: spec.inputSchema,
  outputSchema: NotRequiredPreviewSchema,
  resultSchema: NotRequiredResultSchema,
  redact: ['note', 'reason'],
  services: [spec.service],
  fingerprint: (ctx, args: any) => fingerprintFrom(() => spec.previewRead(ctx.authUser, args.id, spec.body(args))),
  async preview(ctx, args: any) {
    const checked: any = await spec.previewRead(ctx.authUser, args.id, spec.body(args));
    const ref = taskRefOf(await readTaskForDisplay(ctx.authUser, args.id), checked.data);
    const state = checked.data.notRequired ?? {};
    const requester = requesterRef(state.requestedBy, ref.owner, state.requestedByName);
    const view: NotRequiredView = {
      ref,
      before: String(state.status ?? 'NONE'),
      after: String(checked.change.notRequired?.status ?? ''),
      requester,
    };
    return {
      entityId: ref.id,
      preview: {
        summary: spec.summary(view),
        task: ref,
        before: notRequiredOf(state),
        after: { status: view.after },
        requester,
        affectedPeople: affected(ref.owner, requester),
        untrusted: untrusted({ note: spec.note(args) }),
      },
    };
  },
  async execute(ctx, args: any, stored) {
    return notRequiredResultOf(await withStoredFingerprint(
      (options) => spec.run(ctx.authUser, args.id, spec.body(args), options),
      stored.fingerprint,
    ));
  },
});

const decideNotRequiredInput = z.strictObject({
  id: TASK_ID,
  accept: z.boolean().describe('true = xác nhận không cần làm (nhiệm vụ không tính KPI), false = từ chối đề nghị.'),
  note: TEXT_OPTIONAL.describe('Ý kiến; bắt buộc khi từ chối.'),
});

export const decideNotRequiredTool = defineNotRequiredConfirmTool({
  name: 'decide_not_required',
  title: 'Xem xét đề nghị không cần làm',
  description:
    'Lãnh đạo xác nhận hoặc từ chối đề nghị "việc không cần làm" đang chờ trên một nhiệm vụ, như nút "Xem xét" trên eWork. Xác nhận: nhiệm vụ '
    + 'không tính KPI (vẫn được lưu); từ chối (cần lý do): nhiệm vụ tính KPI lại theo hạn cũ. Trưởng phòng chỉ với nhiệm vụ của phòng mình. '
    + 'Người đề nghị nhận thông báo.',
  inputSchema: decideNotRequiredInput,
  service: 'officeDocumentNotRequiredService.decide',
  body: (args) => withOptional({ accept: args.accept, note: args.note }),
  note: (args) => args.note ?? '',
  previewRead: previewOfficeDocumentNotRequiredDecisionService,
  run: decideOfficeDocumentNotRequiredService,
  summary: (view) => (view.after === 'CONFIRMED'
    ? `Bạn sắp xác nhận nhiệm vụ do ${OWNER} phụ trách là việc không cần làm: trạng thái chuyển từ "${statusLabel(view.before)}" sang `
      + `"${statusLabel('CONFIRMED')}", nhiệm vụ không tính vào KPI (không bị xóa). Người đề nghị nhận thông báo.`
    : `Bạn sắp từ chối đề nghị việc không cần làm trên nhiệm vụ do ${OWNER} phụ trách: trạng thái chuyển từ "${statusLabel(view.before)}" `
      + `sang "${statusLabel('REJECTED')}", nhiệm vụ tính KPI lại theo hạn cũ. Người đề nghị nhận thông báo kèm lý do.`),
});

export const discardTaskTool = defineNotRequiredConfirmTool({
  name: 'discard_task',
  title: 'Loại bỏ nhiệm vụ khỏi KPI',
  description:
    'Lãnh đạo loại bỏ một nhiệm vụ khỏi KPI mà không cần đề nghị, như nút "Loại bỏ" trên eWork; cần lý do. Đây là cập nhật trạng thái '
    + '(đã xác nhận không cần làm), không xóa nhiệm vụ; khôi phục bằng restore_task. Nhiệm vụ đã có kết quả, đang có đề nghị hoặc khiếu nại chờ '
    + 'xử lý bị từ chối như trên web. Người phụ trách nhận thông báo.',
  inputSchema: z.strictObject({ id: TASK_ID, reason: TEXT_REQUIRED.describe('Lý do loại bỏ.') }),
  service: 'officeDocumentNotRequiredService.discard',
  body: (args) => ({ reason: args.reason }),
  note: (args) => args.reason,
  previewRead: previewOfficeDocumentDiscardService,
  run: discardOfficeDocumentService,
  summary: (view) => `Bạn sắp loại bỏ nhiệm vụ do ${OWNER} phụ trách khỏi KPI: trạng thái chuyển từ "${statusLabel(view.before)}" sang `
    + `"${statusLabel('CONFIRMED')}". Nhiệm vụ không bị xóa và có thể khôi phục bằng restore_task; người phụ trách nhận thông báo.`,
});

export const restoreTaskTool = defineNotRequiredConfirmTool({
  name: 'restore_task',
  title: 'Khôi phục nhiệm vụ vào KPI',
  description:
    'Lãnh đạo khôi phục một nhiệm vụ đã xác nhận không cần làm (hoặc đã loại bỏ), như nút "Khôi phục" trên eWork: nhiệm vụ tính KPI lại theo '
    + 'hạn xử lý ban đầu; lịch sử đề nghị được giữ. Có thể kèm ý kiến. Người đề nghị (hoặc người phụ trách) nhận thông báo.',
  inputSchema: z.strictObject({ id: TASK_ID, note: TEXT_OPTIONAL.describe('Ý kiến (không bắt buộc).') }),
  service: 'officeDocumentNotRequiredService.restore',
  body: (args) => withOptional({ note: args.note }),
  note: (args) => args.note ?? '',
  previewRead: previewOfficeDocumentNotRequiredRestoreService,
  run: restoreOfficeDocumentNotRequiredService,
  summary: (view) => `Bạn sắp khôi phục nhiệm vụ do ${OWNER} phụ trách vào KPI: trạng thái chuyển từ "${statusLabel(view.before)}" sang `
    + `"${statusLabel('NONE')}", nhiệm vụ tính KPI lại theo hạn xử lý ban đầu.`,
});

/** Story 9.3 tools, in `tools/list` order. */
export const OFFICE_TASK_REQUEST_TOOLS = [
  requestComplaintTool,
  cancelComplaintTool,
  requestNotRequiredTool,
  cancelNotRequiredTool,
  decideComplaintTool,
  decideNotRequiredTool,
  discardTaskTool,
  restoreTaskTool,
] as const;
