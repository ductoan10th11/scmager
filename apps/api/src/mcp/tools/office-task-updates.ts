import { z } from 'zod';
import {
  previewManagedOfficeDocumentUpdate,
  updateManagedOfficeDocumentContext,
} from '../../services/office-document-context.service';
import {
  completeOfficeDocumentManuallyService,
  previewOfficeDocumentManualCompletionService,
  previewOfficeDocumentManualCompletionUndoService,
  undoOfficeDocumentManualCompletionService,
} from '../../services/office-document-manual-completion.service';
import { parseOfficeDate } from '../../services/office-document-projection.service';
import { vietnamDateKey } from '../../services/work-policy.service';
import type { AuthUser } from '../../types/auth';
import { HttpError } from '../../utils/http-error';
import { isSupervisor } from '../../utils/roles';
import { toVietnamIso } from '../dates';
import { PersonRefSchema } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, defineConfirmTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';
import { DAY_INPUT } from './common';
import { LEADER_ROLES } from './confirm-work-declarations';
import { usernamesOf } from './documents';
import {
  OWNER,
  POINT,
  REWORK_COUNT,
  TASK_ID,
  TASK_WRITE_ANNOTATIONS,
  TaskRefSchema,
  TaskStateSchema,
  affected,
  fingerprintFrom,
  readTask,
  readTaskForDisplay,
  taskRefOf,
  taskStateOf,
  withStoredFingerprint,
} from './office-task-common';
import { assertNotTruncatedCopy } from './write-work-declarations';

/**
 * Story 9.2: wave-2 confirm tools updating and completing an office-document
 * task (tool-catalog "Ghi": `update_task`, `complete_task_manually`,
 * `undo_manual_completion`). The preview runs the Story 9.1 preview service
 * of the action (the web's checks, read only) and the fingerprint is the one
 * that service computes; `confirm_action` calls the very service the web
 * controller calls, with the stored arguments and the stored fingerprint as
 * `expectedFingerprint` (CAS on the read inside its transaction;
 * `STALE_FINGERPRINT` → `STALE_PREVIEW`).
 */

const CONFIRM_SUFFIX = 'Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action '
  + 'sau khi người dùng đồng ý. Nhiệm vụ đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). ';

const withOptional = (body: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));

const field = (context: any, name: string) => context?.management?.overrides?.[name] ?? context?.observation?.[name];
const text = (value: unknown) => (value === null || value === undefined ? '' : String(value)).trim();
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const dayLabel = (value: unknown) => {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
};

// ---------------------------------------------------------------------------
// update_task — PATCH /office-document-contexts/:id (whitelisted fields)
// ---------------------------------------------------------------------------

/**
 * The `update_task` whitelist (Story 9.2, spine "update_task field whitelist"):
 * the fields of the web edit form a leader (or a specialist on their own
 * product) changes through `PATCH /office-document-contexts/:id`, minus
 *  - `management.assignment` — reassigning is giving work to someone else (and closes a not-required request);
 *  - `completed` — completion goes through `complete_task_manually` / `undo_manual_completion`;
 *  - `relatedIncomingSoKyHieu` — it creates a result link (Story 9.4, `create_result_link`);
 *  - `soKyHieu` — the symbol is the key result links and the eOffice sync match on;
 *  - `management.note` — the running trail the complaint, not-required and completion actions append to;
 *  - the eOffice-only fields the form never sends (title, people ids, sender, recipients, timeline, comment, point).
 * `score` is the web's `management.manualScore`; the others keep their web names.
 */
export const UPDATE_TASK_FIELDS = [
  'subject', 'receivedDate', 'dueDate', 'createdDate', 'documentForm', 'priority', 'draftingUnit', 'note', 'reworkCount', 'score',
] as const;
export type UpdateTaskField = (typeof UPDATE_TASK_FIELDS)[number];

export const UPDATE_TASK_LABELS: Record<UpdateTaskField, string> = {
  subject: 'Trích yếu',
  receivedDate: 'Ngày đến',
  dueDate: 'Hạn xử lý',
  createdDate: 'Ngày văn bản',
  documentForm: 'Hình thức văn bản',
  priority: 'Độ khẩn',
  draftingUnit: 'Đơn vị soạn thảo',
  note: 'Ghi chú văn bản',
  reworkCount: 'Số lần làm lại',
  score: 'Điểm',
};

const SCORE_PROPOSAL_LABEL = 'Điểm đề xuất (chờ lãnh đạo duyệt)';

const TEXT_FIELDS = ['subject', 'receivedDate', 'dueDate', 'createdDate', 'documentForm', 'priority', 'draftingUnit', 'note'] as const;

const OFFICE_DAY = z.string().trim()
  .regex(/^(?:\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2})$/, 'Ngày theo dạng dd/mm/yyyy hoặc yyyy-mm-dd.');

const updateInput = z.strictObject({
  id: TASK_ID,
  subject: z.string().trim().min(1).max(4000).optional().describe('Trích yếu mới.'),
  receivedDate: OFFICE_DAY.optional().describe('Ngày đến (dd/mm/yyyy).'),
  dueDate: OFFICE_DAY.optional().describe('Hạn xử lý (dd/mm/yyyy); nhiệm vụ luôn phải có hạn.'),
  createdDate: OFFICE_DAY.optional().describe('Ngày văn bản (dd/mm/yyyy).'),
  documentForm: z.string().trim().max(300).optional().describe('Hình thức văn bản ("" để xóa).'),
  priority: z.string().trim().max(200).optional().describe('Độ khẩn ("" để xóa).'),
  draftingUnit: z.string().trim().max(500).optional().describe('Đơn vị soạn thảo ("" để xóa).'),
  note: z.string().trim().max(12_000).optional().describe('Ghi chú của văn bản ("" để xóa).'),
  reworkCount: REWORK_COUNT.optional().describe('Số lần làm lại.'),
  score: POINT.nullable().optional().describe('Điểm nhiệm vụ do lãnh đạo chấm; null để bỏ điểm đã chấm (dùng lại điểm từ eOffice). '
    + 'Chuyên viên sửa điểm sản phẩm của mình thì đó là điểm đề xuất chờ lãnh đạo duyệt (xem scoreProposal của bản xem trước).'),
});
type UpdateArgs = z.output<typeof updateInput>;

/** The current value of a whitelisted field as the web form shows it. */
const currentValueOf = (task: any, name: UpdateTaskField): string | number | null => {
  if (name === 'score') return numberOrNull(task?.management?.manualScore);
  if (name === 'reworkCount') return Number(field(task, 'reworkCount') ?? 0);
  return text(field(task, name));
};

/**
 * Review M4. On a product (not an incoming task) a specialist's score is a
 * proposal, exactly as the web writes it (`planManagedOfficeDocumentUpdate`):
 * `product.proposedPoint = score`, `product.scoreStatus = PENDING` and the
 * counted `manualScore` cleared until a leader approves. The preview compares
 * against and shows that state, not `manualScore`.
 */
// A specialist only proposes a product's score; so does a supervisor on its own product (I3).
const isScoreProposal = (actor: AuthUser, task: any) => task?.pageType !== 'incoming'
  && (actor.role.code === 'SPECIALIST'
    || (isSupervisor(actor.role) && String(task?.management?.assignment?.userId ?? '') === actor.id));

type ProposalState = { proposedPoint: number | null; scoreStatus: string; countedScore: number | null };
const proposalStateOf = (task: any): ProposalState => ({
  proposedPoint: numberOrNull(task?.management?.product?.proposedPoint),
  scoreStatus: String(task?.management?.product?.scoreStatus || 'NONE'),
  countedScore: numberOrNull(task?.management?.manualScore),
});
const proposalAfter = (score: number | null): ProposalState => ({ proposedPoint: score, scoreStatus: 'PENDING', countedScore: null });
const sameProposal = (left: ProposalState, right: ProposalState) =>
  left.proposedPoint === right.proposedPoint && left.scoreStatus === right.scoreStatus && left.countedScore === right.countedScore;

export const SCORE_PROPOSAL_SENTENCE = 'Điểm bạn nhập là điểm đề xuất, chờ lãnh đạo duyệt; điểm đang được tính cho sản phẩm bị bỏ '
  + 'cho tới khi lãnh đạo duyệt (xem scoreProposal).';

/**
 * Review L3: a day sent as yyyy-mm-dd is written as the dd/mm/yyyy the web
 * form writes, so the same day in either form is no change.
 */
const DATE_FIELDS = new Set<string>(['receivedDate', 'dueDate', 'createdDate']);
const toOfficeDay = (value: string) => {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : value;
};

const noChanges = () => new HttpError(400, 'Không có trường nào khác với nhiệm vụ hiện tại nên không có gì để ghi.', undefined, 'NO_CHANGES');

/**
 * Only the fields that differ from the task are sent (tool-catalog "Tool cập
 * nhật chỉ nhận trường thay đổi"), in the body the web sends for them.
 */
const planUpdate = async (actor: AuthUser, args: UpdateArgs) => {
  const task = await readTask(actor, args.id);
  assertNotTruncatedCopy('subject', args.subject, field(task, 'subject'));
  assertNotTruncatedCopy('note', args.note, field(task, 'note'));
  const body: Record<string, unknown> = {};
  const full: Record<string, unknown> = {};
  const changed: UpdateTaskField[] = [];
  for (const name of TEXT_FIELDS) {
    if (args[name] === undefined) continue;
    const value = DATE_FIELDS.has(name) ? toOfficeDay(String(args[name])) : args[name];
    full[name] = value;
    if (value !== currentValueOf(task, name)) {
      body[name] = value;
      changed.push(name);
    }
  }
  if (args.reworkCount !== undefined) {
    full.reworkCount = args.reworkCount;
    if (args.reworkCount !== currentValueOf(task, 'reworkCount')) {
      body.reworkCount = args.reworkCount;
      changed.push('reworkCount');
    }
  }
  // A6: a task (văn bản đến) carries no point; scores live on outgoing documents.
  if (args.score !== undefined && task?.pageType === 'incoming') {
    throw new HttpError(400, 'Văn bản đến không có điểm. Điểm được chấm trên văn bản đi.', undefined, 'TASK_HAS_NO_SCORE');
  }
  const proposal = args.score !== undefined && isScoreProposal(actor, task);
  if (args.score !== undefined) {
    full.management = { manualScore: args.score };
    const differs = proposal
      ? !sameProposal(proposalStateOf(task), proposalAfter(args.score))
      : args.score !== currentValueOf(task, 'score');
    if (differs) {
      body.management = { manualScore: args.score };
      changed.push('score');
    }
  }
  if (!changed.length) {
    // The web's permission and validation errors first; only then "nothing to write".
    if (Object.keys(full).length) await previewManagedOfficeDocumentUpdate(actor, args.id, full);
    throw noChanges();
  }
  return { task, body, changed, proposal: proposal && changed.includes('score') };
};

const ChangeSchema = z.object({
  field: z.enum(UPDATE_TASK_FIELDS),
  label: z.string(),
  untrusted: untrustedSchema(['before', 'after'] as const),
});

const ProposalStateSchema = z.object({
  proposedPoint: z.number().nullable().describe('Điểm đề xuất.'),
  scoreStatus: z.string().describe('PENDING = chờ lãnh đạo duyệt, APPROVED = đã duyệt, NONE = chưa có.'),
  countedScore: z.number().nullable().describe('Điểm đang được tính cho sản phẩm (null = không có điểm chấm tay).'),
});

const UpdatePreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập).'),
  task: TaskRefSchema,
  changes: z.array(ChangeSchema).describe('Chỉ các trường khác giá trị hiện tại; trường giữ nguyên không được ghi lại.'),
  lockedProductNote: z.boolean().describe('Sản phẩm đã gửi duyệt/đã duyệt: eWork ghi chú lần sửa này vào nhiệm vụ.'),
  scoreProposal: z.object({
    before: ProposalStateSchema,
    after: ProposalStateSchema,
  }).nullable().describe('Chỉ khi chuyên viên sửa điểm sản phẩm: điểm đề xuất chờ lãnh đạo duyệt và điểm đang được tính, trước/sau.'),
  affectedPeople: z.array(PersonRefSchema),
  ...CONFIRM_PREVIEW_SHAPE,
});

const UpdateResultSchema = z.object({
  task: z.object({
    id: z.string(),
    soKyHieu: z.string(),
    dueAt: z.string().nullable(),
    state: TaskStateSchema,
    untrusted: untrustedSchema(['subject'] as const),
  }),
  changedFields: z.array(z.enum(UPDATE_TASK_FIELDS)),
});

const display = (value: unknown) => (value === null || value === undefined ? '' : String(value));

export const updateTaskTool = defineConfirmTool({
  name: 'update_task',
  title: 'Cập nhật nhiệm vụ',
  description:
    'Sửa thông tin một nhiệm vụ (văn bản đến) hoặc sản phẩm (văn bản đi) như nút "Sửa" trên eWork, chỉ với các trường: '
    + 'trích yếu, ngày đến, hạn xử lý, ngày văn bản, hình thức, độ khẩn, đơn vị soạn thảo, ghi chú văn bản, số lần làm lại, điểm. '
    + 'Chỉ gửi các trường cần đổi; trường trùng giá trị hiện tại không được ghi lại. Không giao lại người làm, không đánh dấu hoàn thành '
    + '(dùng complete_task_manually), không đổi số ký hiệu hay liên kết văn bản đến qua công cụ này. Quyền như trên web: lãnh đạo sửa nhiệm vụ '
    + 'trong phạm vi của mình, chuyên viên chỉ sửa sản phẩm do chính mình khai báo. Không gửi lại văn bản đã bị cắt (kết thúc bằng "…"). '
    + CONFIRM_SUFFIX + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 2,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: updateInput,
  outputSchema: UpdatePreviewSchema,
  resultSchema: UpdateResultSchema,
  redact: ['subject', 'note'],
  services: ['officeDocumentService.updateManaged'],
  fingerprint: (ctx, args) => fingerprintFrom(async () => {
    const { body } = await planUpdate(ctx.authUser, args);
    return previewManagedOfficeDocumentUpdate(ctx.authUser, args.id, body);
  }),
  async preview(ctx, args) {
    const { task, body, changed, proposal } = await planUpdate(ctx.authUser, args);
    const checked: any = await previewManagedOfficeDocumentUpdate(ctx.authUser, args.id, body);
    const ref = taskRefOf(task);
    const usernames = usernamesOf(task);
    const labelOf = (name: UpdateTaskField) => (name === 'score' && proposal ? SCORE_PROPOSAL_LABEL : UPDATE_TASK_LABELS[name]);
    const labels = changed.map(labelOf);
    const beforeOf = (name: UpdateTaskField) => (name === 'score' && proposal ? proposalStateOf(task).proposedPoint : currentValueOf(task, name));
    return {
      entityId: ref.id,
      preview: {
        summary: `Bạn sắp sửa ${changed.length} trường của nhiệm vụ do ${OWNER} phụ trách: ${labels.join(', ')}. Các trường khác giữ nguyên.`
          + (proposal ? ` ${SCORE_PROPOSAL_SENTENCE}` : ''),
        task: ref,
        changes: changed.map((name) => ({
          field: name,
          label: labelOf(name),
          untrusted: untrusted({ before: display(beforeOf(name)), after: display(body[name] ?? args[name]) }, usernames),
        })),
        lockedProductNote: checked.change?.notesLockedProductEdit === true,
        scoreProposal: proposal ? { before: proposalStateOf(task), after: proposalAfter(args.score ?? null) } : null,
        affectedPeople: affected(ref.owner),
      },
    };
  },
  async execute(ctx, args, stored) {
    const { body, changed } = await planUpdate(ctx.authUser, args);
    const result: any = await withStoredFingerprint(
      (options) => updateManagedOfficeDocumentContext(ctx.authUser, args.id, body, options),
      stored.fingerprint,
    );
    const updated = result.data;
    const usernames = usernamesOf(updated);
    return {
      task: {
        id: String(updated._id),
        soKyHieu: officeText(field(updated, 'soKyHieu'), usernames, { keepGroups: true }),
        dueAt: toVietnamIso(parseOfficeDate(field(updated, 'dueDate'), true)),
        state: taskStateOf(updated),
        untrusted: untrusted({ subject: field(updated, 'subject') }, usernames),
      },
      changedFields: changed,
    };
  },
});

// ---------------------------------------------------------------------------
// complete_task_manually / undo_manual_completion — /:id/manual-completion[/undo]
// ---------------------------------------------------------------------------

const CompletionStateSchema = z.object({
  completed: z.boolean(),
  completionSource: z.string().nullable(),
  completedAt: z.string().nullable(),
  point: z.number().nullable(),
  reworkCount: z.number().nullable(),
  notRequiredStatus: z.string(),
});
type CompletionState = z.infer<typeof CompletionStateSchema>;

const completionStateOf = (data: any): CompletionState => ({
  completed: data?.completed === true,
  completionSource: data?.completionSource ?? null,
  completedAt: toVietnamIso(data?.completedAt ? new Date(data.completedAt) : null),
  point: numberOrNull(data?.point),
  reworkCount: numberOrNull(data?.reworkCount),
  notRequiredStatus: String(data?.notRequiredStatus ?? 'NONE'),
});

const CompletionPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập).'),
  task: TaskRefSchema,
  before: CompletionStateSchema,
  after: CompletionStateSchema,
  affectedPeople: z.array(PersonRefSchema),
  ...CONFIRM_PREVIEW_SHAPE,
});

const CompletionResultSchema = z.object({
  task: z.object({ id: z.string(), completed: z.boolean(), completedAt: z.string().nullable() }),
});

const completionResultOf = (serviceResult: any) => ({
  task: {
    id: String(serviceResult?.data?.id ?? ''),
    completed: serviceResult?.data?.completed === true,
    completedAt: toVietnamIso(serviceResult?.data?.completedAt ? new Date(serviceResult.data.completedAt) : null),
  },
});

const completeInput = z.strictObject({
  id: TASK_ID,
  completedDate: DAY_INPUT.optional().describe('Ngày hoàn thành YYYY-MM-DD (giờ Việt Nam), không sau hôm nay; bỏ trống = hôm nay.'),
  score: POINT.optional().describe('Không dùng nữa: văn bản đến không có điểm, giá trị gửi lên bị bỏ qua.'),
  reworkCount: REWORK_COUNT.optional().describe('Số lần làm lại (bỏ trống = giữ số hiện có).'),
});

const completeBody = (args: z.output<typeof completeInput>) =>
  withOptional({ completedDate: args.completedDate, score: args.score, reworkCount: args.reworkCount });

/**
 * Review L1: without `completedDate` the service takes "today" when it runs, so
 * a preview shown before midnight and confirmed after would complete on
 * another day than the one shown. The day the preview resolved is part of the
 * fingerprint (then a new day is STALE_PREVIEW); the executor hands the
 * service its own fingerprint back.
 */
const DAY_MARK = '#day:';
const withCompletionDay = (fingerprint: string, args: { completedDate?: string }, completedAt: unknown) =>
  (args.completedDate ? fingerprint : `${fingerprint}${DAY_MARK}${vietnamDateKey(new Date(completedAt as Date | string))}`);
const serviceFingerprintOf = (stored: string) => stored.split(DAY_MARK)[0];

export const completeTaskManuallyTool = defineConfirmTool({
  name: 'complete_task_manually',
  title: 'Xác nhận hoàn thành nhiệm vụ',
  description:
    'Lãnh đạo xác nhận một nhiệm vụ (văn bản đến) đã hoàn thành mà không chờ eOffice, như nút "Xác nhận hoàn thành" trên eWork: '
    + 'ngày hoàn thành (mặc định hôm nay). Văn bản đến không có điểm. Trưởng phòng chỉ với nhiệm vụ của chuyên viên trong phòng mình; '
    + 'nhiệm vụ đang trong quy trình "không cần làm" hoặc đã hoàn thành bị từ chối như trên web. Hoàn tác bằng undo_manual_completion. '
    + CONFIRM_SUFFIX + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 2,
  roles: LEADER_ROLES,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: completeInput,
  outputSchema: CompletionPreviewSchema,
  resultSchema: CompletionResultSchema,
  services: ['officeDocumentManualCompletionService.complete'],
  fingerprint: (ctx, args) => fingerprintFrom(async () => {
    const checked: any = await previewOfficeDocumentManualCompletionService(ctx.authUser, args.id, completeBody(args));
    return { fingerprint: withCompletionDay(checked.fingerprint, args, checked.change.completedAt) };
  }),
  async preview(ctx, args) {
    const checked: any = await previewOfficeDocumentManualCompletionService(ctx.authUser, args.id, completeBody(args));
    const ref = taskRefOf(await readTaskForDisplay(ctx.authUser, args.id), checked.data);
    const before = completionStateOf(checked.data);
    const after: CompletionState = {
      ...before,
      completed: true,
      completionSource: 'MANUAL',
      completedAt: toVietnamIso(new Date(checked.change.completedAt)),
      point: null,
      reworkCount: numberOrNull(checked.change.reworkCount),
    };
    const extras = [
      ...(args.reworkCount === undefined ? [] : [`số lần làm lại ${args.reworkCount}`]),
    ];
    return {
      entityId: ref.id,
      preview: {
        summary: `Bạn sắp xác nhận hoàn thành nhiệm vụ do ${OWNER} phụ trách, ngày hoàn thành ${dayLabel(checked.change.completedAt)}`
          + `${extras.length ? `, ${extras.join(', ')}` : ''}. Nhiệm vụ được tính là hoàn thành thủ công; eOffice không ghi đè được trạng thái này.`,
        task: ref,
        before,
        after,
        affectedPeople: affected(ref.owner),
      },
    };
  },
  async execute(ctx, args, stored) {
    return completionResultOf(await withStoredFingerprint(
      (options) => completeOfficeDocumentManuallyService(ctx.authUser, args.id, completeBody(args), options),
      serviceFingerprintOf(stored.fingerprint),
    ));
  },
});

export const undoManualCompletionTool = defineConfirmTool({
  name: 'undo_manual_completion',
  title: 'Bỏ xác nhận hoàn thành nhiệm vụ',
  description:
    'Lãnh đạo bỏ xác nhận hoàn thành thủ công của một nhiệm vụ, như nút "Bỏ xác nhận hoàn thành" trên eWork; nhiệm vụ trở lại chưa hoàn thành '
    + 'và eOffice đồng bộ lại trạng thái. Điểm và số lần làm lại đã chấm được giữ. ' + CONFIRM_SUFFIX + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 2,
  roles: LEADER_ROLES,
  annotations: TASK_WRITE_ANNOTATIONS,
  inputSchema: z.strictObject({ id: TASK_ID }),
  outputSchema: CompletionPreviewSchema,
  resultSchema: CompletionResultSchema,
  services: ['officeDocumentManualCompletionService.undo'],
  fingerprint: (ctx, args) => fingerprintFrom(() => previewOfficeDocumentManualCompletionUndoService(ctx.authUser, args.id)),
  async preview(ctx, args) {
    const checked: any = await previewOfficeDocumentManualCompletionUndoService(ctx.authUser, args.id);
    const ref = taskRefOf(await readTaskForDisplay(ctx.authUser, args.id), checked.data);
    const before = completionStateOf(checked.data);
    return {
      entityId: ref.id,
      preview: {
        summary: `Bạn sắp bỏ xác nhận hoàn thành thủ công của nhiệm vụ do ${OWNER} phụ trách. Nhiệm vụ trở lại chưa hoàn thành; `
          + 'điểm và số lần làm lại giữ nguyên.',
        task: ref,
        before,
        after: { ...before, completed: false, completionSource: null, completedAt: null },
        affectedPeople: affected(ref.owner),
      },
    };
  },
  async execute(ctx, args, stored) {
    return completionResultOf(await withStoredFingerprint(
      (options) => undoOfficeDocumentManualCompletionService(ctx.authUser, args.id, options),
      stored.fingerprint,
    ));
  },
});

/** Story 9.2 tools, in `tools/list` order. */
export const OFFICE_TASK_UPDATE_TOOLS = [updateTaskTool, completeTaskManuallyTool, undoManualCompletionTool] as const;
