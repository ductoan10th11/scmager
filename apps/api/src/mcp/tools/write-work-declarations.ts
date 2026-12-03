import { z } from 'zod';
import {
  cancelWorkDeclarationPointAdjustmentService,
  cancelWorkDeclarationService,
  createWorkDeclarationService,
  getWorkDeclarationService,
  requestWorkDeclarationPointAdjustmentService,
  rescheduleWorkDeclarationService,
  submitWorkDeclarationCompletionService,
  submitWorkDeclarationService,
  updateWorkDeclarationService,
} from '../../services/work-declaration.service';
import { HttpError } from '../../utils/http-error';
import { IDEMPOTENCY_KEY_SCHEMA, defineDirectTool, type ToolContext } from '../tool-types';
import { UNTRUSTED_NOTE, untrustedText } from '../untrusted';
import { getWorkDeclarationTool, projectWorkDeclarationDetail } from './work-declarations';

/**
 * Story 8.14: wave-1 direct write tools on the caller's own work declarations
 * (tool-catalog "Ghi"). Each executor calls exactly the service function the
 * web controller calls for the same route, with the body the web sends
 * (`revision` included), so validation, state transitions, audit (inside
 * `runMutation`, AD-45) and notifications are the web's. The ownership guard
 * (AD-55) reads the declaration through `getWorkDeclarationService`: only
 * declarations whose owner (`createdBy`) is the caller are written directly;
 * anything else is 409 `CONFIRM_REQUIRED`, naming the confirm-mode sibling
 * where one exists (Story 8.15).
 */

export const WRITE_DIRECT_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

/** Suffix `toToolResult` appends to an `untrusted` string it cut (`mcp/result.ts`). */
export const TRUNCATED_SUFFIX = '…';

const idOf = (value: any) => String(value?._id ?? value ?? '');

const OBJECT_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).');
const DECLARATION_ID = OBJECT_ID.describe('Id khai báo (lấy từ list_work_declarations / get_work_declaration).');
const REVISION = z.number().int().positive()
  .describe('revision hiện tại của khai báo, lấy từ get_work_declaration. Khai báo đã đổi sau lần đọc đó thì thao tác bị từ chối (409) như trên web.');
/** Same date-time forms the web service reads; without an offset it is Vietnam time (+07:00). */
const DATE_TIME = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/, 'Thời điểm theo dạng YYYY-MM-DDTHH:mm[:ss], giờ Việt Nam nếu không ghi múi giờ.')
  .describe('YYYY-MM-DDTHH:mm (giờ Việt Nam nếu không ghi múi giờ).');
const POINT = z.number().finite().min(0).max(1_000_000);

/** Result of every declaration tool: the declaration after the write, projected like `get_work_declaration`. */
const DeclarationResultSchema = z.object({ declaration: getWorkDeclarationTool.outputSchema });
const UpdateResultSchema = z.object({
  declaration: getWorkDeclarationTool.outputSchema,
  changedFields: z.array(z.string()),
});

const resultOf = (serviceResult: any) => ({ declaration: projectWorkDeclarationDetail(serviceResult.data) });

const readDeclaration = async (ctx: ToolContext, id: string): Promise<any> => {
  const result: any = await getWorkDeclarationService(ctx.authUser, id);
  return result.data;
};

/** AD-55 guard shared by the tools acting on an existing declaration: the caller owns it. */
const ownsDeclaration = async (ctx: ToolContext, args: { id: string }) =>
  idOf((await readDeclaration(ctx, args.id))?.createdBy) === ctx.authUser.id;

const plainText = (value: unknown) => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));

/**
 * Refuses a value that is a cut copy of the current text as a previous read
 * showed it (`…` appended by the result envelope, AD-56): writing it back
 * would silently drop the rest of the text (security-rules, tool-catalog "Ghi").
 */
export const assertNotTruncatedCopy = (field: string, value: string | undefined, current: unknown) => {
  if (value === undefined) return;
  const trimmed = value.trim();
  if (!trimmed.endsWith(TRUNCATED_SUFFIX)) return;
  const prefix = trimmed.slice(0, -TRUNCATED_SUFFIX.length);
  const raw = plainText(current).trim();
  const shown = untrustedText(raw);
  const isCut = [raw, shown].some((text) => text.length > prefix.length && text.startsWith(prefix));
  if (isCut) {
    throw new HttpError(
      400,
      `Giá trị của trường ${field} trùng với văn bản đã bị cắt (kết thúc bằng "${TRUNCATED_SUFFIX}") ở lần đọc trước. `
        + 'Hãy gửi toàn văn hoặc bỏ trường này.',
      { field },
      'TRUNCATED_VALUE',
    );
  }
};

/** Clearing a field is confirm-level (security-rules); no confirm tool updates a declaration, so it stays on eWork. */
const clearingRequiresConfirm = (fields: string[]) => new HttpError(
  409,
  `Đặt trường ${fields.join(', ')} về rỗng cần xem trước và xác nhận nên không ghi trực tiếp được; hãy thực hiện trên eWork.`,
  { fields },
  'CONFIRM_REQUIRED',
);

/** Instant of a date-time the way the web service reads it (no offset → +07:00). */
const instantOf = (value: string) => {
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return new Date(value).getTime();
  return new Date(/T\d{2}:\d{2}$/.test(value) ? `${value}:00+07:00` : `${value}+07:00`).getTime();
};

const isoOf = (value: unknown) => {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isNaN(date.getTime()) ? String(value ?? '') : date.toISOString();
};

// ---------------------------------------------------------------------------
// create_my_work_declaration — POST /work-declarations (recipient = caller)
// ---------------------------------------------------------------------------

const createInput = z.strictObject({
  title: z.string().trim().min(1).max(1000).describe('Tiêu đề công việc.'),
  description: z.string().trim().min(1).max(10_000).optional().describe('Mô tả (không bắt buộc).'),
  workStartAt: DATE_TIME,
  workEndAt: DATE_TIME,
  declaredPoint: POINT.describe('Điểm tự khai (≥ 0).'),
  sourceDocument: OBJECT_ID.optional().describe('Id nhiệm vụ (văn bản đến) được giao cho chính tôi mà công việc này thực hiện (không bắt buộc).'),
  idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
});

export const createMyWorkDeclarationTool = defineDirectTool({
  name: 'create_my_work_declaration',
  title: 'Tạo khai báo công việc của tôi',
  description:
    'Tạo một khai báo công việc cho chính người dùng (trạng thái Nháp), như nút "Thêm công việc" trên eWork: tiêu đề, mô tả, '
    + 'thời gian bắt đầu/kết thúc (giờ Việt Nam), điểm tự khai, có thể gắn nhiệm vụ nguồn được giao cho chính mình. '
    + 'Người thực hiện luôn là người dùng; giao việc cho người khác dùng assign_work_declaration (cần xem trước và xác nhận). '
    + 'Trùng giờ hoặc vượt định mức ngày bị từ chối như trên web. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: createInput,
  outputSchema: DeclarationResultSchema,
  redact: ['description'],
  services: ['workDeclarationService.create'],
  confirmTool: 'assign_work_declaration',
  // The strict schema cannot name another recipient; anything carrying one is not the caller's.
  async ownerOf(_ctx, args) {
    const raw = args as Record<string, unknown>;
    return !('assigneeId' in raw) && !('assigneeIds' in raw);
  },
  async execute(ctx, args) {
    const body: Record<string, unknown> = {
      title: args.title,
      description: args.description ?? '',
      workStartAt: args.workStartAt,
      workEndAt: args.workEndAt,
      declaredPoint: args.declaredPoint,
      assigneeIds: [ctx.authUser.id],
    };
    if (args.sourceDocument) body.sourceDocument = args.sourceDocument;
    return resultOf(await createWorkDeclarationService(ctx.authUser, body));
  },
});

// ---------------------------------------------------------------------------
// update_my_work_declaration — PATCH /work-declarations/:id
// ---------------------------------------------------------------------------

export const UPDATE_FIELDS = ['title', 'description', 'workStartAt', 'workEndAt', 'declaredPoint'] as const;

const updateInput = z.strictObject({
  id: DECLARATION_ID,
  revision: REVISION,
  title: z.string().max(1000).optional().describe('Tiêu đề mới.'),
  description: z.string().max(10_000).optional().describe('Mô tả mới.'),
  workStartAt: DATE_TIME.optional(),
  workEndAt: DATE_TIME.optional(),
  declaredPoint: POINT.optional().describe('Điểm tự khai mới (≥ 0).'),
  idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
});

export const updateMyWorkDeclarationTool = defineDirectTool({
  name: 'update_my_work_declaration',
  title: 'Sửa khai báo công việc của tôi',
  description:
    'Sửa khai báo công việc Nháp hoặc Bị trả lại của chính người dùng, như nút "Sửa" trên eWork. Chỉ gửi các trường cần đổi '
    + '(tiêu đề, mô tả, thời gian, điểm); trường giữ nguyên giá trị cũ không được ghi lại. Không xóa trống được trường nào qua công cụ này. '
    + 'Không gửi lại văn bản đã bị cắt (kết thúc bằng "…", có "truncated": true) — sẽ bị từ chối. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: updateInput,
  outputSchema: UpdateResultSchema,
  redact: ['description'],
  services: ['workDeclarationService.update'],
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    const current = await readDeclaration(ctx, args.id);
    assertNotTruncatedCopy('title', args.title, current.title);
    assertNotTruncatedCopy('description', args.description, current.description);

    const cleared = (['title', 'description'] as const).filter((field) =>
      args[field] !== undefined && !args[field]!.trim() && plainText(current[field]).trim() !== '');
    if (cleared.length) throw clearingRequiresConfirm(cleared);

    const changed: string[] = [];
    if (args.title !== undefined && args.title.trim() !== plainText(current.title).trim()) changed.push('title');
    if (args.description !== undefined && args.description.trim() !== plainText(current.description).trim()) changed.push('description');
    for (const field of ['workStartAt', 'workEndAt'] as const) {
      if (args[field] !== undefined && instantOf(args[field]!) !== new Date(current[field]).getTime()) changed.push(field);
    }
    if (args.declaredPoint !== undefined && args.declaredPoint !== Number(current.declaredPoint)) changed.push('declaredPoint');
    if (!changed.length) {
      throw new HttpError(400, 'Không có trường nào khác với khai báo hiện tại nên không có gì để ghi.', undefined, 'NO_CHANGES');
    }

    // The web form sends every field; unchanged ones keep the stored value.
    const pick = <K extends (typeof UPDATE_FIELDS)[number]>(field: K, fallback: unknown) =>
      (changed.includes(field) ? args[field] : fallback);
    const body: Record<string, unknown> = {
      revision: args.revision,
      title: pick('title', current.title),
      description: pick('description', current.description ?? ''),
      workStartAt: pick('workStartAt', isoOf(current.workStartAt)),
      workEndAt: pick('workEndAt', isoOf(current.workEndAt)),
      declaredPoint: pick('declaredPoint', current.declaredPoint),
    };
    return { ...resultOf(await updateWorkDeclarationService(ctx.authUser, args.id, body)), changedFields: changed };
  },
});

// ---------------------------------------------------------------------------
// reschedule_my_work_declaration — PATCH /work-declarations/:id/schedule
// ---------------------------------------------------------------------------

export const rescheduleMyWorkDeclarationTool = defineDirectTool({
  name: 'reschedule_my_work_declaration',
  title: 'Đổi thời gian công việc của tôi',
  description:
    'Đổi thời gian bắt đầu/kết thúc của khai báo công việc của chính người dùng, như thao tác kéo lịch trên eWork '
    + '(trừ khai báo đang chờ duyệt hoặc đã hủy; chuyên viên không đổi được việc đã hoàn thành). '
    + 'Khai báo của người khác cần reschedule_work_declaration (xem trước và xác nhận). ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: DECLARATION_ID,
    revision: REVISION,
    workStartAt: DATE_TIME,
    workEndAt: DATE_TIME,
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: DeclarationResultSchema,
  services: ['workDeclarationService.reschedule'],
  confirmTool: 'reschedule_work_declaration',
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    return resultOf(await rescheduleWorkDeclarationService(ctx.authUser, args.id, {
      revision: args.revision, workStartAt: args.workStartAt, workEndAt: args.workEndAt,
    }));
  },
});

// ---------------------------------------------------------------------------
// submit_my_work_declaration — POST /work-declarations/:id/submit
// ---------------------------------------------------------------------------

export const submitMyWorkDeclarationTool = defineDirectTool({
  name: 'submit_my_work_declaration',
  title: 'Gửi duyệt khai báo của tôi',
  description:
    'Gửi duyệt khai báo Nháp hoặc Bị trả lại của chính người dùng, như nút "Gửi duyệt" trên eWork. Người duyệt do eWork xác định theo vai trò '
    + '(chuyên viên: mọi cấp trên đủ điều kiện; trưởng phòng: approverId là Chánh văn phòng/Lãnh đạo xã, bỏ trống thì eWork chọn; '
    + 'Chánh văn phòng/Lãnh đạo xã: tự duyệt). Lấy approverId từ list_assignment_participants. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: DECLARATION_ID,
    revision: REVISION,
    approverId: OBJECT_ID.optional().describe('Người duyệt (chỉ dùng khi vai trò cần chọn).'),
    note: z.string().trim().min(1).max(1000).optional().describe('Ghi chú gửi kèm.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: DeclarationResultSchema,
  redact: ['note'],
  services: ['workDeclarationService.submit'],
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    const body: Record<string, unknown> = { revision: args.revision };
    if (args.approverId) body.approverId = args.approverId;
    if (args.note) body.note = args.note;
    return resultOf(await submitWorkDeclarationService(ctx.authUser, args.id, body));
  },
});

// ---------------------------------------------------------------------------
// cancel_my_work_declaration — POST /work-declarations/:id/cancel
// ---------------------------------------------------------------------------

export const cancelMyWorkDeclarationTool = defineDirectTool({
  name: 'cancel_my_work_declaration',
  title: 'Hủy khai báo của tôi',
  description:
    'Hủy khai báo Nháp, Bị trả lại hoặc Chờ duyệt của chính người dùng, như nút "Hủy" trên eWork; khai báo đã duyệt không hủy được. '
    + 'Khai báo của người khác cần cancel_work_declaration (xem trước và xác nhận). ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({ id: DECLARATION_ID, revision: REVISION, idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: DeclarationResultSchema,
  services: ['workDeclarationService.cancel'],
  confirmTool: 'cancel_work_declaration',
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    return resultOf(await cancelWorkDeclarationService(ctx.authUser, args.id, { revision: args.revision }));
  },
});

// ---------------------------------------------------------------------------
// submit_my_completion — POST /work-declarations/:id/completion/submit
// ---------------------------------------------------------------------------

export const submitMyCompletionTool = defineDirectTool({
  name: 'submit_my_completion',
  title: 'Báo cáo hoàn thành công việc của tôi',
  description:
    'Gửi kết quả của công việc đã duyệt mà người dùng là người thực hiện, để người duyệt xác nhận hoàn thành, '
    + 'như nút "Báo cáo hoàn thành" trên eWork. Không gửi lại văn bản đã bị cắt (kết thúc bằng "…"). ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: DECLARATION_ID,
    revision: REVISION,
    result: z.string().trim().min(1).max(1000).describe('Kết quả đã làm.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: DeclarationResultSchema,
  redact: ['result'],
  services: ['workDeclarationService.submitCompletion'],
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    const current = await readDeclaration(ctx, args.id);
    assertNotTruncatedCopy('result', args.result, current.completion?.submittedResult);
    return resultOf(await submitWorkDeclarationCompletionService(ctx.authUser, args.id, { revision: args.revision, result: args.result }));
  },
});

// ---------------------------------------------------------------------------
// request_point_adjustment / cancel_point_adjustment — /:id/point-adjustment/{request,cancel}
// ---------------------------------------------------------------------------

export const requestPointAdjustmentTool = defineDirectTool({
  name: 'request_point_adjustment',
  title: 'Khiếu nại điểm / số lần làm lại',
  description:
    'Đề nghị điều chỉnh điểm và/hoặc số lần làm lại của công việc đã duyệt hoặc đã hoàn thành mà người dùng là người thực hiện, '
    + 'như nút "Khiếu nại điểm" trên eWork. Đề nghị được gửi tới người giao việc hoặc người duyệt. Cần ít nhất một trong hai giá trị và lý do. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: DECLARATION_ID,
    revision: REVISION,
    requestedPoint: POINT.optional().describe('Điểm đề nghị.'),
    requestedReworkCount: z.number().int().min(0).optional().describe('Số lần làm lại đề nghị.'),
    reason: z.string().trim().min(1).max(1000).describe('Lý do.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: DeclarationResultSchema,
  redact: ['reason'],
  services: ['workDeclarationService.requestPointAdjustment'],
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    const current = await readDeclaration(ctx, args.id);
    assertNotTruncatedCopy('reason', args.reason, current.pointAdjustment?.reason);
    const body: Record<string, unknown> = { revision: args.revision, reason: args.reason };
    if (args.requestedPoint !== undefined) body.requestedPoint = args.requestedPoint;
    if (args.requestedReworkCount !== undefined) body.requestedReworkCount = args.requestedReworkCount;
    return resultOf(await requestWorkDeclarationPointAdjustmentService(ctx.authUser, args.id, body));
  },
});

export const cancelPointAdjustmentTool = defineDirectTool({
  name: 'cancel_point_adjustment',
  title: 'Rút khiếu nại điểm của tôi',
  description: 'Rút đề nghị điều chỉnh điểm đang chờ duyệt do chính người dùng gửi, như nút "Hủy khiếu nại" trên eWork. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 1,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: z.strictObject({ id: DECLARATION_ID, revision: REVISION, idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: DeclarationResultSchema,
  services: ['workDeclarationService.cancelPointAdjustment'],
  ownerOf: ownsDeclaration,
  async execute(ctx, args) {
    return resultOf(await cancelWorkDeclarationPointAdjustmentService(ctx.authUser, args.id, { revision: args.revision }));
  },
});

/** Story 8.14 work-declaration tools, in `tools/list` order. */
export const WORK_DECLARATION_WRITE_TOOLS = [
  createMyWorkDeclarationTool,
  updateMyWorkDeclarationTool,
  rescheduleMyWorkDeclarationTool,
  submitMyWorkDeclarationTool,
  cancelMyWorkDeclarationTool,
  submitMyCompletionTool,
  requestPointAdjustmentTool,
  cancelPointAdjustmentTool,
] as const;
