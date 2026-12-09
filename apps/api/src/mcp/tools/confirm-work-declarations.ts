import { z } from 'zod';
import {
  approveWorkDeclarationPointAdjustmentService,
  approveWorkDeclarationService,
  cancelWorkDeclarationService,
  confirmWorkDeclarationCompletionService,
  createWorkDeclarationService,
  forwardWorkDeclarationPointAdjustmentService,
  forwardWorkDeclarationService,
  getWorkDeclarationService,
  previewWorkDeclarationActionService,
  previewWorkDeclarationAssignmentService,
  readAssignmentRecipientStatesService,
  rejectWorkDeclarationPointAdjustmentService,
  rescheduleWorkDeclarationService,
  returnWorkDeclarationCompletionService,
  returnWorkDeclarationService,
  type WorkDeclarationPreviewAction,
} from '../../services/work-declaration.service';
import type { AuthUser } from '../../types/auth';
import { canonicalHash } from '../../utils/canonical-hash';
import { HttpError } from '../../utils/http-error';
import { toVietnamIso } from '../dates';
import { PersonRefSchema, personRef, type PersonRef } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, defineConfirmTool, type ToolContext } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { getWorkDeclarationTool, projectWorkDeclarationDetail } from './work-declarations';

/**
 * Story 8.15: wave-1 confirm-mode tools for leaders (tool-catalog "Ghi",
 * AD-42, AD-53). Calling a tool writes nothing but the pending action: the
 * dispatcher takes `fingerprint` (the declaration `revision`; for
 * `assign_work_declaration` the hash of the arguments and of each
 * recipient's status, organization and department), then `preview`, which
 * runs the exact checks of the web service through
 * `previewWorkDeclarationActionService` / `previewWorkDeclarationAssignmentService`
 * (reads only), so a role the web refuses gets the web's error and no pending
 * action. The preview is written by the server: a fixed sentence, the target
 * declaration, its state before and after, and the people affected as
 * `PersonRef`; text typed by anyone (title, the note being sent) is only
 * inside `untrusted`. `confirm_action` then calls exactly the service the web
 * controller calls, with the stored arguments and the stored revision.
 */

export const LEADER_ROLES = ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] as const;
export const MAX_ASSIGN_RECIPIENTS = 10;

const CONFIRM_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const plain = (value: any) => (value && typeof value.toObject === 'function' ? value.toObject() : value);
const iso = (value: unknown) => toVietnamIso((value ?? null) as Date | null);
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const nameOf = (value: any) => (value && typeof value === 'object' && typeof value.name === 'string' ? value.name : null);

const OBJECT_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).');
const DECLARATION_ID = OBJECT_ID.describe('Id khai báo (lấy từ list_work_declarations / get_work_declaration).');
/** Same date-time forms the web service reads; without an offset it is Vietnam time (+07:00). */
const DATE_TIME = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/, 'Thời điểm theo dạng YYYY-MM-DDTHH:mm[:ss], giờ Việt Nam nếu không ghi múi giờ.')
  .describe('YYYY-MM-DDTHH:mm (giờ Việt Nam nếu không ghi múi giờ).');
const POINT = z.number().finite().min(0).max(1_000_000);
const NOTE_REQUIRED = z.string().trim().min(1).max(1000);
const NOTE_OPTIONAL = z.string().trim().min(1).max(1000).optional();
const APPROVER_ID = OBJECT_ID.describe('Người duyệt cấp trên nhận chuyển tiếp (Chánh văn phòng / Lãnh đạo xã; lấy id từ get_work_declaration hoặc list_assignment_participants).');

export const STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Nháp',
  PENDING_APPROVAL: 'Chờ duyệt',
  RETURNED: 'Bị trả lại',
  APPROVED: 'Đã duyệt',
  PENDING_COMPLETION: 'Chờ xác nhận hoàn thành',
  COMPLETED: 'Hoàn thành',
  CANCELLED: 'Đã hủy',
};
const label = (status: string) => STATUS_LABELS[status] ?? status;

// ---------------------------------------------------------------------------
// Shared preview shape of the tools acting on one declaration
// ---------------------------------------------------------------------------

const StateSchema = z.object({
  status: z.string(),
  workStartAt: z.string().nullable(),
  workEndAt: z.string().nullable(),
  currentApprover: PersonRefSchema.nullable(),
  pointAdjustment: z.object({
    status: z.string(),
    requestedPoint: z.number().nullable(),
    approvedPoint: z.number().nullable(),
    requestedReworkCount: z.number().nullable(),
    approvedReworkCount: z.number().nullable(),
    currentApprover: PersonRefSchema.nullable(),
  }),
});
type State = z.infer<typeof StateSchema>;

const DeclarationPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập): thao tác sẽ làm gì. '
    + 'Người liên quan xem ở declaration.owner, affectedPeople, after.'),
  declaration: z.object({
    id: z.string(),
    revision: z.number().int(),
    workSource: z.string(),
    declaredPoint: z.number(),
    departmentName: z.string().nullable(),
    owner: PersonRefSchema.nullable(),
    untrusted: untrustedSchema(['title'] as const),
  }),
  before: StateSchema,
  after: StateSchema,
  affectedPeople: z.array(PersonRefSchema).describe('Người bị tác động (người thực hiện, người nhận chuyển tiếp).'),
  untrusted: untrustedSchema(['note'] as const).describe('Ý kiến/lý do sẽ được ghi kèm, đúng như bạn gửi.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

const DeclarationResultSchema = z.object({ declaration: getWorkDeclarationTool.outputSchema });
const resultOf = (serviceResult: any) => ({ declaration: projectWorkDeclarationDetail(serviceResult.data) });

const stateOf = (declaration: any): State => {
  const adjustment = declaration.pointAdjustment ?? {};
  return {
    status: String(declaration.status),
    workStartAt: iso(declaration.workStartAt),
    workEndAt: iso(declaration.workEndAt),
    currentApprover: personRef(declaration.approval?.currentApprover),
    pointAdjustment: {
      status: String(adjustment.status ?? 'NONE'),
      requestedPoint: numberOrNull(adjustment.requestedPoint),
      approvedPoint: numberOrNull(adjustment.approvedPoint),
      requestedReworkCount: numberOrNull(adjustment.requestedReworkCount),
      approvedReworkCount: numberOrNull(adjustment.approvedReworkCount),
      currentApprover: personRef(adjustment.currentApprover),
    },
  };
};

/**
 * Review M2: `summary` is server-written and fixed. Names are chosen by users
 * (a profile's `fullName`), so they never enter it: the people stay in
 * `PersonRef` fields, which the sentence points to.
 */
const OWNER = 'người thực hiện (xem declaration.owner)';
const TARGET = 'người duyệt đã chọn (xem after.currentApprover)';

const actorRef = (actor: AuthUser): PersonRef =>
  personRef({ _id: actor.id, fullName: actor.fullName, position: actor.position ?? null }) ?? { id: actor.id, fullName: '', position: null, departmentName: null };

type View = {
  declaration: any;
  before: State;
  owner: PersonRef | null;
  actor: PersonRef;
  target: PersonRef | null;
  decision: { approvedPoint: number | null; approvedReworkCount: number | null } | null;
  /** Reschedule: the new times as the service parsed them. */
  schedule: { workStartAt: Date; workEndAt: Date } | null;
};

type DeclarationArgs = { id: string; note?: string; [key: string]: unknown };

type DeclarationToolSpec = {
  name: string;
  title: string;
  description: string;
  action: WorkDeclarationPreviewAction;
  inputSchema: z.ZodObject;
  service: string;
  /** The body the web sends for this route, without `revision`. */
  body(args: any): Record<string, unknown>;
  /** The web controller's service call. */
  run(actor: AuthUser, id: string, body: Record<string, unknown>): Promise<unknown>;
  summary(view: View): string;
  after(view: View): State;
  affected(view: View): Array<PersonRef | null>;
};

/** Fingerprint of every tool on one declaration (AD-53): its `revision`, read through the service (same access errors as the web). */
const declarationRevision = async (ctx: ToolContext, args: { id: string }) => {
  const result: any = await getWorkDeclarationService(ctx.authUser, args.id);
  return String(Number(result.data.revision ?? 1));
};

const defineDeclarationConfirmTool = (spec: DeclarationToolSpec) => defineConfirmTool({
  name: spec.name,
  title: spec.title,
  description: `${spec.description} Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action `
    + `sau khi người dùng đồng ý. Khai báo đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). ${UNTRUSTED_NOTE}`,
  mode: 'confirm',
  wave: 1,
  roles: LEADER_ROLES,
  annotations: CONFIRM_ANNOTATIONS,
  inputSchema: spec.inputSchema,
  outputSchema: DeclarationPreviewSchema,
  resultSchema: DeclarationResultSchema,
  redact: ['note'],
  services: [spec.service],
  fingerprint: (ctx, args: any) => declarationRevision(ctx, args),
  async preview(ctx, rawArgs) {
    const args = rawArgs as unknown as DeclarationArgs;
    const checked: any = await previewWorkDeclarationActionService(ctx.authUser, args.id, spec.action, spec.body(args));
    const declaration = plain(checked.data);
    const departmentName = nameOf(declaration.department);
    const owner = personRef(declaration.createdBy, { departmentName });
    const view: View = {
      declaration,
      before: stateOf(declaration),
      owner,
      actor: actorRef(ctx.authUser),
      target: checked.target ? personRef(plain(checked.target)) : null,
      decision: checked.decision ?? null,
      schedule: checked.schedule ?? null,
    };
    const affected = spec.affected(view).filter((person): person is PersonRef => Boolean(person));
    return {
      entityId: String(declaration._id),
      preview: {
        summary: spec.summary(view),
        declaration: {
          id: String(declaration._id),
          revision: Number(declaration.revision ?? 1),
          workSource: String(declaration.workSource ?? 'SELF_REPORTED'),
          declaredPoint: Number(declaration.declaredPoint ?? 0),
          departmentName,
          owner,
          untrusted: untrusted({ title: declaration.title }),
        },
        before: view.before,
        after: spec.after(view),
        affectedPeople: affected.filter((person, index) => affected.findIndex((other) => other.id === person.id) === index),
        untrusted: untrusted({ note: args.note ?? '' }),
      },
    };
  },
  async execute(ctx, rawArgs, stored) {
    const args = rawArgs as unknown as DeclarationArgs;
    return resultOf(await spec.run(ctx.authUser, args.id, { revision: Number(stored.fingerprint), ...spec.body(args) }));
  },
});

const withOptional = (body: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));

// ---------------------------------------------------------------------------
// reschedule_work_declaration / cancel_work_declaration — /:id/schedule, /:id/cancel
// ---------------------------------------------------------------------------

export const rescheduleWorkDeclarationTool = defineDeclarationConfirmTool({
  name: 'reschedule_work_declaration',
  title: 'Đổi thời gian công việc của cán bộ',
  description:
    'Lãnh đạo đổi thời gian bắt đầu/kết thúc khai báo công việc của người khác (kể cả việc đã hoàn thành), như kéo lịch trên eWork; '
    + 'người thực hiện nhận thông báo. Trùng giờ hoặc vượt định mức ngày bị từ chối như trên web.',
  action: 'reschedule',
  inputSchema: z.strictObject({ id: DECLARATION_ID, workStartAt: DATE_TIME, workEndAt: DATE_TIME }),
  service: 'workDeclarationService.reschedule',
  body: (args) => ({ workStartAt: args.workStartAt, workEndAt: args.workEndAt }),
  run: rescheduleWorkDeclarationService,
  summary: (view) => `Bạn sắp đổi thời gian khai báo công việc của ${OWNER} (trạng thái "${label(view.before.status)}") `
    + `từ ${view.before.workStartAt} – ${view.before.workEndAt} sang thời gian mới bên dưới.`,
  after: (view) => ({ ...view.before, workStartAt: iso(view.schedule?.workStartAt), workEndAt: iso(view.schedule?.workEndAt) }),
  affected: (view) => [view.owner],
});

export const cancelWorkDeclarationTool = defineDeclarationConfirmTool({
  name: 'cancel_work_declaration',
  title: 'Hủy khai báo công việc của cán bộ',
  description:
    'Lãnh đạo đã giao việc hủy khai báo Nháp, Bị trả lại hoặc Chờ duyệt của người khác, như nút "Hủy" trên eWork; khai báo đã duyệt không hủy được.',
  action: 'cancel',
  inputSchema: z.strictObject({ id: DECLARATION_ID }),
  service: 'workDeclarationService.cancel',
  body: () => ({}),
  run: cancelWorkDeclarationService,
  summary: (view) => `Bạn sắp hủy khai báo công việc của ${OWNER}. Trạng thái sẽ chuyển từ "${label(view.before.status)}" sang "Đã hủy".`,
  after: (view) => ({ ...view.before, status: 'CANCELLED', currentApprover: null }),
  affected: (view) => [view.owner],
});

// ---------------------------------------------------------------------------
// approve / return / forward — /:id/approve, /:id/return, /:id/forward
// ---------------------------------------------------------------------------

export const approveWorkDeclarationTool = defineDeclarationConfirmTool({
  name: 'approve_work_declaration',
  title: 'Duyệt khai báo công việc',
  description:
    'Duyệt khai báo công việc đang chờ bạn duyệt, như nút "Duyệt" trên eWork (không sửa nội dung khai báo); có thể kèm ý kiến. '
    + 'Người thực hiện nhận thông báo.',
  action: 'approve',
  inputSchema: z.strictObject({ id: DECLARATION_ID, note: NOTE_OPTIONAL.describe('Ý kiến kèm theo (không bắt buộc).') }),
  service: 'workDeclarationService.approve',
  body: (args) => withOptional({ note: args.note }),
  run: approveWorkDeclarationService,
  summary: (view) => `Bạn sắp duyệt khai báo công việc của ${OWNER}. Trạng thái sẽ chuyển từ "${label(view.before.status)}" sang "Đã duyệt"; `
    + 'người thực hiện nhận thông báo.',
  after: (view) => ({ ...view.before, status: 'APPROVED', currentApprover: view.actor }),
  affected: (view) => [view.owner],
});

export const returnWorkDeclarationTool = defineDeclarationConfirmTool({
  name: 'return_work_declaration',
  title: 'Trả lại khai báo công việc',
  description: 'Trả lại khai báo công việc đang chờ bạn duyệt để người thực hiện bổ sung, như nút "Trả lại" trên eWork; cần nêu lý do.',
  action: 'return',
  inputSchema: z.strictObject({ id: DECLARATION_ID, note: NOTE_REQUIRED.describe('Lý do trả lại.') }),
  service: 'workDeclarationService.return',
  body: (args) => ({ note: args.note }),
  run: returnWorkDeclarationService,
  summary: (view) => `Bạn sắp trả lại khai báo công việc của ${OWNER}. Trạng thái sẽ chuyển từ "${label(view.before.status)}" sang "Bị trả lại"; `
    + 'người thực hiện nhận thông báo kèm lý do.',
  after: (view) => ({ ...view.before, status: 'RETURNED', currentApprover: null }),
  affected: (view) => [view.owner],
});

export const forwardWorkDeclarationTool = defineDeclarationConfirmTool({
  name: 'forward_work_declaration',
  title: 'Chuyển duyệt khai báo lên cấp trên',
  description:
    'Chuyển khai báo đang chờ bạn duyệt (hoặc chờ xác nhận hoàn thành) cho lãnh đạo cấp trên duyệt thay, như nút "Chuyển duyệt" trên eWork: '
    + 'trưởng phòng chuyển cho Chánh văn phòng/Lãnh đạo xã, Chánh văn phòng chuyển cho Lãnh đạo xã. Cần nêu ý kiến.',
  action: 'forward',
  inputSchema: z.strictObject({ id: DECLARATION_ID, approverId: APPROVER_ID, note: NOTE_REQUIRED.describe('Ý kiến chuyển duyệt.') }),
  service: 'workDeclarationService.forward',
  body: (args) => ({ approverId: args.approverId, note: args.note }),
  run: forwardWorkDeclarationService,
  summary: (view) => `Bạn sắp chuyển khai báo công việc của ${OWNER} (trạng thái "${label(view.before.status)}") `
    + `cho ${TARGET} duyệt; người nhận chuyển duyệt nhận thông báo.`,
  after: (view) => ({ ...view.before, currentApprover: view.target }),
  affected: (view) => [view.target, view.owner],
});

// ---------------------------------------------------------------------------
// confirm_completion / return_completion — /:id/completion/{confirm,return}
// ---------------------------------------------------------------------------

export const confirmCompletionTool = defineDeclarationConfirmTool({
  name: 'confirm_completion',
  title: 'Xác nhận hoàn thành công việc',
  description: 'Xác nhận kết quả công việc đang chờ bạn xác nhận hoàn thành, như nút "Xác nhận hoàn thành" trên eWork; có thể kèm ý kiến.',
  action: 'confirmCompletion',
  inputSchema: z.strictObject({ id: DECLARATION_ID, note: NOTE_OPTIONAL.describe('Ý kiến kèm theo (không bắt buộc).') }),
  service: 'workDeclarationService.confirmCompletion',
  body: (args) => withOptional({ note: args.note }),
  run: confirmWorkDeclarationCompletionService,
  summary: (view) => `Bạn sắp xác nhận hoàn thành công việc của ${OWNER}. Trạng thái sẽ chuyển từ "${label(view.before.status)}" sang "Hoàn thành"; `
    + 'người thực hiện nhận thông báo.',
  after: (view) => ({ ...view.before, status: 'COMPLETED' }),
  affected: (view) => [view.owner],
});

export const returnCompletionTool = defineDeclarationConfirmTool({
  name: 'return_completion',
  title: 'Trả lại kết quả công việc',
  description: 'Trả lại kết quả công việc đang chờ bạn xác nhận để người thực hiện làm lại, như nút "Trả lại kết quả" trên eWork; cần nêu lý do.',
  action: 'returnCompletion',
  inputSchema: z.strictObject({ id: DECLARATION_ID, note: NOTE_REQUIRED.describe('Lý do trả lại.') }),
  service: 'workDeclarationService.returnCompletion',
  body: (args) => ({ note: args.note }),
  run: returnWorkDeclarationCompletionService,
  summary: (view) => `Bạn sắp trả lại kết quả công việc của ${OWNER}. Trạng thái sẽ chuyển từ "${label(view.before.status)}" về "Đã duyệt" `
    + 'để làm lại; người thực hiện nhận thông báo kèm lý do.',
  after: (view) => ({ ...view.before, status: 'APPROVED' }),
  affected: (view) => [view.owner],
});

// ---------------------------------------------------------------------------
// approve / reject / forward point adjustment — /:id/point-adjustment/{approve,reject,forward}
// ---------------------------------------------------------------------------

export const approvePointAdjustmentTool = defineDeclarationConfirmTool({
  name: 'approve_point_adjustment',
  title: 'Duyệt khiếu nại điểm',
  description:
    'Chấp nhận đề nghị điều chỉnh điểm / số lần làm lại đang chờ bạn duyệt, như nút "Duyệt khiếu nại" trên eWork. '
    + 'Bỏ trống approvedPoint/approvedReworkCount thì lấy đúng giá trị được đề nghị.',
  action: 'approvePointAdjustment',
  inputSchema: z.strictObject({
    id: DECLARATION_ID,
    approvedPoint: POINT.optional().describe('Điểm được duyệt (mặc định = điểm đề nghị).'),
    approvedReworkCount: z.number().int().min(0).optional().describe('Số lần làm lại được duyệt (mặc định = số đề nghị).'),
    note: NOTE_OPTIONAL.describe('Ý kiến kèm theo (không bắt buộc).'),
  }),
  service: 'workDeclarationService.approvePointAdjustment',
  body: (args) => withOptional({ approvedPoint: args.approvedPoint, approvedReworkCount: args.approvedReworkCount, note: args.note }),
  run: approveWorkDeclarationPointAdjustmentService,
  summary: (view) => {
    const parts: string[] = [];
    const adjustment = view.before.pointAdjustment;
    if (view.decision?.approvedPoint !== null && view.decision?.approvedPoint !== undefined) {
      parts.push(`điểm ${view.declaration.declaredPoint} → ${view.decision.approvedPoint} (đề nghị ${adjustment.requestedPoint})`);
    }
    if (view.decision?.approvedReworkCount !== null && view.decision?.approvedReworkCount !== undefined) {
      parts.push(`số lần làm lại ${view.decision.approvedReworkCount} (đề nghị ${adjustment.requestedReworkCount})`);
    }
    return `Bạn sắp chấp nhận khiếu nại điểm của ${OWNER}: ${parts.join('; ') || 'không có giá trị nào'}. Người thực hiện nhận thông báo.`;
  },
  after: (view) => ({
    ...view.before,
    pointAdjustment: {
      ...view.before.pointAdjustment,
      status: 'APPROVED',
      approvedPoint: view.decision?.approvedPoint ?? null,
      approvedReworkCount: view.decision?.approvedReworkCount ?? null,
      currentApprover: view.actor,
    },
  }),
  affected: (view) => [view.owner],
});

export const rejectPointAdjustmentTool = defineDeclarationConfirmTool({
  name: 'reject_point_adjustment',
  title: 'Không duyệt khiếu nại điểm',
  description: 'Từ chối đề nghị điều chỉnh điểm / số lần làm lại đang chờ bạn duyệt, như nút "Không duyệt" trên eWork; cần nêu lý do.',
  action: 'rejectPointAdjustment',
  inputSchema: z.strictObject({ id: DECLARATION_ID, note: NOTE_REQUIRED.describe('Lý do không duyệt.') }),
  service: 'workDeclarationService.rejectPointAdjustment',
  body: (args) => ({ note: args.note }),
  run: rejectWorkDeclarationPointAdjustmentService,
  summary: (view) => `Bạn sắp không duyệt khiếu nại điểm của ${OWNER}; điểm giữ nguyên ${view.declaration.declaredPoint}. `
    + 'Người thực hiện nhận thông báo kèm lý do.',
  after: (view) => ({
    ...view.before,
    pointAdjustment: { ...view.before.pointAdjustment, status: 'REJECTED', currentApprover: view.actor },
  }),
  affected: (view) => [view.owner],
});

export const forwardPointAdjustmentTool = defineDeclarationConfirmTool({
  name: 'forward_point_adjustment',
  title: 'Chuyển duyệt khiếu nại điểm lên cấp trên',
  description:
    'Chuyển đề nghị điều chỉnh điểm đang chờ bạn duyệt cho lãnh đạo cấp trên, như nút "Chuyển duyệt" ở khiếu nại điểm trên eWork; cần nêu ý kiến.',
  action: 'forwardPointAdjustment',
  inputSchema: z.strictObject({ id: DECLARATION_ID, approverId: APPROVER_ID, note: NOTE_REQUIRED.describe('Ý kiến chuyển duyệt.') }),
  service: 'workDeclarationService.forwardPointAdjustment',
  body: (args) => ({ approverId: args.approverId, note: args.note }),
  run: forwardWorkDeclarationPointAdjustmentService,
  summary: (view) => `Bạn sắp chuyển khiếu nại điểm của ${OWNER} cho ${TARGET} duyệt; `
    + 'người nhận chuyển duyệt nhận thông báo.',
  after: (view) => ({
    ...view.before,
    pointAdjustment: { ...view.before.pointAdjustment, currentApprover: view.target },
  }),
  affected: (view) => [view.target, view.owner],
});

// ---------------------------------------------------------------------------
// assign_work_declaration — POST /work-declarations with other recipients
// ---------------------------------------------------------------------------

const assignInput = z.strictObject({
  title: z.string().trim().min(1).max(1000).describe('Tiêu đề công việc.'),
  description: z.string().trim().min(1).max(10_000).optional().describe('Mô tả (không bắt buộc).'),
  workStartAt: DATE_TIME,
  workEndAt: DATE_TIME,
  declaredPoint: POINT.describe('Điểm của công việc (≥ 0).'),
  assigneeIds: z.array(OBJECT_ID)
    .min(1)
    .max(MAX_ASSIGN_RECIPIENTS, `Tối đa ${MAX_ASSIGN_RECIPIENTS} người nhận mỗi lần giao việc.`)
    .describe(`Người nhận (1–${MAX_ASSIGN_RECIPIENTS}, không gồm chính bạn), lấy id từ list_assignment_participants.`),
  sourceDocument: OBJECT_ID.optional().describe('Id nhiệm vụ (văn bản đến) được giao cho đúng một người nhận (không bắt buộc).'),
});
type AssignArgs = z.output<typeof assignInput>;

const uniqueIds = (ids: readonly string[]) => [...new Set(ids.map((id) => id.toLowerCase()))];

const assertAssignRecipients = (ctx: ToolContext, args: Pick<AssignArgs, 'assigneeIds'>) => {
  const ids = Array.isArray(args.assigneeIds) ? args.assigneeIds : [];
  if (ids.length > MAX_ASSIGN_RECIPIENTS) {
    throw new HttpError(400, `Tối đa ${MAX_ASSIGN_RECIPIENTS} người nhận mỗi lần giao việc qua kết nối.`, { max: MAX_ASSIGN_RECIPIENTS }, 'TOO_MANY_RECIPIENTS');
  }
  if (ids.some((id) => id.toLowerCase() === ctx.authUser.id.toLowerCase())) {
    throw new HttpError(400, 'Danh sách người nhận có chính bạn; công việc của chính mình hãy dùng create_my_work_declaration.', undefined, 'SELF_ASSIGNMENT');
  }
};

const assignBody = (args: AssignArgs) => withOptional({
  title: args.title,
  description: args.description ?? '',
  workStartAt: args.workStartAt,
  workEndAt: args.workEndAt,
  declaredPoint: args.declaredPoint,
  assigneeIds: args.assigneeIds,
  sourceDocument: args.sourceDocument,
});

const assignPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập); người nhận xem ở recipients.'),
  work: z.object({
    workStartAt: z.string().nullable(),
    workEndAt: z.string().nullable(),
    durationMinutes: z.number(),
    declaredPoint: z.number(),
    sourceDocumentId: z.string().nullable(),
    statusAfter: z.string(),
    untrusted: untrustedSchema(['title', 'description'] as const),
  }),
  recipients: z.array(PersonRefSchema).describe('Mỗi người nhận một khai báo riêng và một thông báo.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

const assignResultSchema = z.object({
  created: z.number().int(),
  declarations: z.array(getWorkDeclarationTool.outputSchema),
});

export const assignWorkDeclarationTool = defineConfirmTool({
  name: 'assign_work_declaration',
  title: 'Giao việc cho cán bộ',
  description:
    `Lãnh đạo giao một công việc cho 1–${MAX_ASSIGN_RECIPIENTS} người (mỗi người nhận một khai báo ở trạng thái Đã duyệt và một thông báo), `
    + 'như "Giao việc" trên eWork: trưởng phòng giao trong phòng mình, Chánh văn phòng/Lãnh đạo xã giao trong tổ chức. '
    + 'Lấy id người nhận từ list_assignment_participants. Bản xem trước liệt kê người nhận; nếu người nhận bị khóa hoặc đổi phòng trước khi xác nhận '
    + 'thì confirm_action bị từ chối (STALE_PREVIEW). Gọi công cụ này chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action sau khi người dùng đồng ý. '
    + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 1,
  roles: LEADER_ROLES,
  annotations: CONFIRM_ANNOTATIONS,
  inputSchema: assignInput,
  outputSchema: assignPreviewSchema,
  resultSchema: assignResultSchema,
  redact: ['description'],
  services: ['workDeclarationService.assign'],
  // AD-53: the arguments plus each recipient's status, organization and department.
  async fingerprint(ctx, args) {
    assertAssignRecipients(ctx, args);
    const recipients = await readAssignmentRecipientStatesService(uniqueIds(args.assigneeIds));
    return canonicalHash({ canonicalArgs: args, recipients });
  },
  async preview(ctx, args) {
    assertAssignRecipients(ctx, args);
    const checked: any = await previewWorkDeclarationAssignmentService(ctx.authUser, assignBody(args));
    const recipients = (checked.recipients as any[])
      .map((user) => personRef(plain(user)))
      .filter((person): person is PersonRef => Boolean(person));
    return {
      entityId: null,
      preview: {
        summary: `Bạn sắp giao một công việc cho ${recipients.length} người (xem recipients). Mỗi người nhận một khai báo ở trạng thái "Đã duyệt" `
          + 'và một thông báo "Công việc được giao".',
        work: {
          workStartAt: iso(checked.payload.workStartAt),
          workEndAt: iso(checked.payload.workEndAt),
          durationMinutes: Number(checked.payload.durationMinutes),
          declaredPoint: Number(checked.payload.declaredPoint),
          sourceDocumentId: checked.sourceDocument ?? null,
          statusAfter: 'APPROVED',
          untrusted: untrusted({ title: args.title, description: args.description ?? '' }),
        },
        recipients,
      },
    };
  },
  async execute(ctx, args) {
    assertAssignRecipients(ctx, args);
    const created: any = await createWorkDeclarationService(ctx.authUser, assignBody(args));
    const ids: string[] = created.meta?.ids ?? [];
    const declarations = await Promise.all(ids.map(async (id) => {
      const read: any = await getWorkDeclarationService(ctx.authUser, id);
      return projectWorkDeclarationDetail(read.data);
    }));
    return { created: Number(created.meta?.created ?? ids.length), declarations };
  },
});

/** Story 8.15 confirm-mode tools, in `tools/list` order (catalog order). */
export const WORK_DECLARATION_CONFIRM_TOOLS = [
  assignWorkDeclarationTool,
  rescheduleWorkDeclarationTool,
  cancelWorkDeclarationTool,
  approveWorkDeclarationTool,
  returnWorkDeclarationTool,
  forwardWorkDeclarationTool,
  confirmCompletionTool,
  returnCompletionTool,
  approvePointAdjustmentTool,
  rejectPointAdjustmentTool,
  forwardPointAdjustmentTool,
] as const;
