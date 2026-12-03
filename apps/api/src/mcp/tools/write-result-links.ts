import { z } from 'zod';
import {
  approveDocumentResultLinkService,
  createDocumentResultLinkService,
  forwardDocumentResultLinkService,
  previewDocumentResultLinkCreateService,
  previewDocumentResultLinkDecisionService,
  returnDocumentResultLinkService,
  type DocumentResultLinkDecision,
} from '../../services/document-result-link.service';
import { effectiveOfficeDocumentOwnerId } from '../../services/office-document-owner.service';
import type { AuthUser } from '../../types/auth';
import { HttpError } from '../../utils/http-error';
import { PersonRefSchema, personRef, type PersonRef } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, IDEMPOTENCY_KEY_SCHEMA, defineConfirmTool, defineDirectTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';
import { idOf, plain } from './common';
import { LEADER_ROLES } from './confirm-work-declarations';
import { STATE_REFUSALS, fingerprintFrom } from './office-task-common';
import { LinkedDocumentSchema, ResultLinkSchema, linkedDocument, projectResultLink } from './result-links';
import { WRITE_DIRECT_ANNOTATIONS } from './write-work-declarations';

/**
 * Story 9.4: result links through MCP (tool-catalog "Ghi", wave 2).
 * - `create_result_link` (direct): `createDocumentResultLinkService`, as
 *   `POST /document-result-links`. The ownership guard (AD-55) runs the
 *   service's own preview (same checks, nothing written): the product must be
 *   the caller's (its resolved performer, or assigned to the caller).
 * - `approve_result_link`, `return_result_link`, `forward_result_link`
 *   (confirm): preview through `previewDocumentResultLinkDecisionService`
 *   (the write's checks), fingerprint = the link `revision` (AD-53); the
 *   executor sends the stored revision as the web does.
 * Results are `projectResultLink` (as `list_result_links`): free text (notes,
 * subjects) only inside `untrusted`, where every URL — including one the user
 * just typed in `note` — is replaced; no `*Url` key is ever projected.
 */

const CONFIRM_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const OBJECT_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).');
const LINK_ID = OBJECT_ID.describe('Id liên kết kết quả (lấy từ list_result_links).');
/** The service keeps at most 2000 characters (it cuts silently); MCP refuses longer. */
const NOTE = z.string().trim().min(1).max(2000);

const ResultSchema = z.object({ resultLink: ResultLinkSchema });

// ---------------------------------------------------------------------------
// create_result_link — POST /document-result-links
// ---------------------------------------------------------------------------

const createInput = z.strictObject({
  outgoingDocumentId: OBJECT_ID.describe('Id sản phẩm (văn bản đi) do tôi thực hiện, lấy từ search_documents.'),
  incomingDocumentId: OBJECT_ID.optional().describe('Id nhiệm vụ (văn bản đến) mà sản phẩm trả lời. Cần incomingDocumentId hoặc soKyHieu.'),
  soKyHieu: z.string().trim().min(1).max(120).optional()
    .describe('Số ký hiệu nhiệm vụ (văn bản đến), khi không có id; xem resolve_result_link.'),
  approverId: OBJECT_ID.optional()
    .describe('Chỉ trưởng phòng: Chánh văn phòng hoặc Lãnh đạo xã sẽ duyệt (mặc định lãnh đạo đầu tiên như trên web).'),
  note: NOTE.optional().describe('Ghi chú gửi kèm (không bắt buộc).'),
  idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
});

type CreateArgs = Omit<z.output<typeof createInput>, 'idempotencyKey'>;

/** The body the web sends (only the fields given). */
const createBody = (args: CreateArgs) => Object.fromEntries(Object.entries({
  outgoingDocumentId: args.outgoingDocumentId,
  incomingDocumentId: args.incomingDocumentId,
  soKyHieu: args.soKyHieu,
  approverId: args.approverId,
  note: args.note,
}).filter(([, value]) => value !== undefined));

/**
 * Review L4: the service's "symbol matches several tasks" 409 lists each task
 * with its raw eOffice subject. Over MCP the subject goes inside `untrusted`
 * (AD-52) and the symbol through `officeText`, like every other office text.
 */
const withProjectedMatches = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const matches = (error as HttpError | null)?.details && (error as any).details.matches;
    if (!(error instanceof HttpError) || !Array.isArray(matches)) throw error;
    throw new HttpError(error.statusCode, error.message, {
      ...(error.details as Record<string, unknown>),
      matches: matches.map((match: any) => ({
        id: idOf(match?.id),
        soKyHieu: officeText(match?.soKyHieu, [], { keepGroups: true }),
        untrusted: untrusted({ subject: match?.subject ?? '' }),
      })),
    }, error.code);
  }
};

export const createResultLinkTool = defineDirectTool({
  name: 'create_result_link',
  title: 'Gửi liên kết kết quả của tôi',
  description:
    'Liên kết sản phẩm (văn bản đi) do chính người dùng thực hiện với nhiệm vụ (văn bản đến) mà nó trả lời, như ô "liên kết kết quả" '
    + 'trên eWork: chuyên viên gửi lãnh đạo duyệt, trưởng phòng gửi Chánh văn phòng/Lãnh đạo xã, Chánh văn phòng và Lãnh đạo xã tự duyệt '
    + '(nhiệm vụ được ghi nhận hoàn thành ngay). Liên kết bị trả lại thì gửi lại bằng chính công cụ này. Sản phẩm của người khác không '
    + 'gửi được qua công cụ này; khi bạn tự duyệt mà nhiệm vụ do người khác phụ trách, công cụ này từ chối (CONFIRM_REQUIRED) và thao tác '
    + 'làm trên eWork. Kết quả không chứa đường dẫn nào. ' + UNTRUSTED_NOTE,
  mode: 'direct',
  wave: 2,
  annotations: WRITE_DIRECT_ANNOTATIONS,
  inputSchema: createInput,
  outputSchema: ResultSchema,
  redact: ['note'],
  services: ['documentResultLinkService.create'],
  // AD-55, read through the service preview (same checks and errors as the web).
  async ownerOf(ctx, args) {
    const checked: any = await withProjectedMatches(() => previewDocumentResultLinkCreateService(ctx.authUser, createBody(args)));
    const assignee = idOf(checked.data.outgoing?.management?.assignment?.userId);
    const ownProduct = checked.change.performedBy === ctx.authUser.id || assignee === ctx.authUser.id;
    // Review M1: a self-approved link completes the source task at once and moves its KPI owner to the
    // caller; on a task someone else owns that is acting on another person's record, so not direct.
    const othersTask = checked.change.selfApproved === true
      && Boolean(checked.data.incoming)
      && effectiveOfficeDocumentOwnerId(checked.data.incoming) !== ctx.authUser.id;
    return ownProduct && !othersTask;
  },
  async execute(ctx, args) {
    const result: any = await withProjectedMatches(() => createDocumentResultLinkService(ctx.authUser, createBody(args)));
    return { resultLink: projectResultLink(result.data) };
  },
});

// ---------------------------------------------------------------------------
// approve / return / forward — /:id/{approve,return,forward}
// ---------------------------------------------------------------------------

export const RESULT_LINK_STATUS_LABELS: Record<string, string> = {
  PENDING_APPROVAL: 'Chờ duyệt',
  APPROVED: 'Đã duyệt',
  RETURNED: 'Bị trả lại',
  SUPERSEDED: 'Đã thay thế',
};
const label = (status: string) => RESULT_LINK_STATUS_LABELS[status] ?? status;

const StateSchema = z.object({
  status: z.string(),
  currentApprover: PersonRefSchema.nullable(),
  openToHigher: z.boolean(),
});
type State = z.infer<typeof StateSchema>;

const LinkPreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập). '
    + 'Người liên quan xem ở resultLink, after.currentApprover, affectedPeople.'),
  resultLink: z.object({
    id: z.string(),
    revision: z.number().int(),
    incomingDocument: LinkedDocumentSchema.nullable(),
    outgoingDocument: LinkedDocumentSchema.nullable(),
    submittedBy: PersonRefSchema.nullable(),
    performedBy: PersonRefSchema.nullable(),
  }),
  before: StateSchema,
  after: StateSchema,
  sourceTaskCompleted: z.boolean().describe('true: nhiệm vụ nguồn sẽ được ghi nhận hoàn thành bằng sản phẩm này.'),
  affectedPeople: z.array(PersonRefSchema).describe('Người nhận thông báo (người gửi, người thực hiện, người duyệt mới).'),
  untrusted: untrustedSchema(['note'] as const).describe('Ý kiến sẽ được ghi kèm, đúng như bạn gửi.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

const actorRef = (actor: AuthUser): PersonRef =>
  personRef({ _id: actor.id, fullName: actor.fullName, position: actor.position ?? null })
  ?? { id: actor.id, fullName: '', position: null, departmentName: null };

const stateOf = (link: any): State => ({
  status: String(link.status),
  currentApprover: personRef(link.approval?.currentApprover),
  openToHigher: link.approval?.openToHigher === true,
});

type DecisionArgs = { id: string; note?: string; approverId?: string };

type DecisionSpec = {
  name: string;
  title: string;
  description: string;
  action: DocumentResultLinkDecision;
  inputSchema: z.ZodObject;
  service: string;
  run(actor: AuthUser, id: string, body: Record<string, unknown>): Promise<unknown>;
  summary(before: State): string;
};

const decisionBody = (args: DecisionArgs) => Object.fromEntries(Object.entries({ note: args.note, approverId: args.approverId })
  .filter(([, value]) => value !== undefined));

const defineDecisionTool = (spec: DecisionSpec) => defineConfirmTool({
  name: spec.name,
  title: spec.title,
  description: `${spec.description} Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi `
    + `confirm_action sau khi người dùng đồng ý. Liên kết đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). ${UNTRUSTED_NOTE}`,
  mode: 'confirm',
  wave: 2,
  roles: LEADER_ROLES,
  annotations: CONFIRM_ANNOTATIONS,
  inputSchema: spec.inputSchema,
  outputSchema: LinkPreviewSchema,
  resultSchema: ResultSchema,
  redact: ['note'],
  services: [spec.service],
  // AD-53: the link revision, read through the preview (same access errors as the web). Review M2: a link
  // decided (409) or forwarded away from the caller (403) after the preview is STALE_PREVIEW at confirm.
  async fingerprint(ctx, rawArgs) {
    const args = rawArgs as unknown as DecisionArgs;
    return fingerprintFrom(() => previewDocumentResultLinkDecisionService(ctx.authUser, args.id, spec.action, decisionBody(args)), STATE_REFUSALS);
  },
  async preview(ctx, rawArgs) {
    const args = rawArgs as unknown as DecisionArgs;
    const checked: any = await previewDocumentResultLinkDecisionService(ctx.authUser, args.id, spec.action, decisionBody(args));
    const link = plain(checked.data);
    const before = stateOf(link);
    const target = checked.target ? personRef(plain(checked.target)) : null;
    const after: State = spec.action === 'approve'
      ? { status: 'APPROVED', currentApprover: actorRef(ctx.authUser), openToHigher: false }
      : spec.action === 'return'
        ? { status: 'RETURNED', currentApprover: null, openToHigher: false }
        : { status: 'PENDING_APPROVAL', currentApprover: target, openToHigher: false };
    const submittedBy = personRef(link.submittedBy);
    const performedBy = personRef(link.performedBy);
    const affected = (spec.action === 'forward' ? [target] : [submittedBy, performedBy])
      .filter((person): person is PersonRef => Boolean(person));
    return {
      entityId: idOf(link),
      preview: {
        summary: spec.summary(before),
        resultLink: {
          id: idOf(link),
          revision: Number(link.revision ?? 1),
          incomingDocument: linkedDocument(link.incomingDocument),
          outgoingDocument: linkedDocument(link.outgoingDocument),
          submittedBy,
          performedBy,
        },
        before,
        after,
        sourceTaskCompleted: checked.change.sourceCompleted === true,
        affectedPeople: affected.filter((person, index) => affected.findIndex((other) => other.id === person.id) === index),
        untrusted: untrusted({ note: args.note ?? '' }),
      },
    };
  },
  async execute(ctx, rawArgs, stored) {
    const args = rawArgs as unknown as DecisionArgs;
    const result: any = await spec.run(ctx.authUser, args.id, { revision: Number(stored.fingerprint), ...decisionBody(args) });
    return { resultLink: projectResultLink(result.data) };
  },
});

export const approveResultLinkTool = defineDecisionTool({
  name: 'approve_result_link',
  title: 'Duyệt liên kết kết quả',
  description:
    'Duyệt liên kết "nhiệm vụ → sản phẩm" đang chờ bạn duyệt (hoặc chờ lãnh đạo duyệt chung), như nút "Duyệt" trên eWork: nhiệm vụ nguồn '
    + 'được ghi nhận hoàn thành bằng sản phẩm; người gửi và người thực hiện nhận thông báo. Có thể kèm ý kiến.',
  action: 'approve',
  inputSchema: z.strictObject({ id: LINK_ID, note: NOTE.optional().describe('Ý kiến kèm theo (không bắt buộc).') }),
  service: 'documentResultLinkService.approve',
  run: approveDocumentResultLinkService,
  summary: (before) => `Bạn sắp duyệt liên kết kết quả của người thực hiện (xem resultLink.performedBy). Trạng thái sẽ chuyển từ `
    + `"${label(before.status)}" sang "Đã duyệt" và nhiệm vụ nguồn (xem resultLink.incomingDocument) được ghi nhận hoàn thành; `
    + 'người gửi và người thực hiện nhận thông báo.',
});

export const returnResultLinkTool = defineDecisionTool({
  name: 'return_result_link',
  title: 'Trả lại liên kết kết quả',
  description: 'Trả lại liên kết kết quả đang chờ bạn duyệt để người gửi bổ sung, như nút "Trả lại" trên eWork; cần nêu lý do.',
  action: 'return',
  inputSchema: z.strictObject({ id: LINK_ID, note: NOTE.describe('Lý do trả lại.') }),
  service: 'documentResultLinkService.return',
  run: returnDocumentResultLinkService,
  summary: (before) => `Bạn sắp trả lại liên kết kết quả của người thực hiện (xem resultLink.performedBy). Trạng thái sẽ chuyển từ `
    + `"${label(before.status)}" sang "Bị trả lại"; người gửi và người thực hiện nhận thông báo kèm lý do.`,
});

export const forwardResultLinkTool = defineDecisionTool({
  name: 'forward_result_link',
  title: 'Chuyển duyệt liên kết kết quả lên cấp trên',
  description:
    'Chuyển liên kết kết quả đang chờ bạn duyệt cho lãnh đạo cấp trên duyệt thay, như nút "Chuyển duyệt" trên eWork: trưởng phòng chuyển '
    + 'cho Chánh văn phòng/Lãnh đạo xã, Chánh văn phòng chuyển cho Lãnh đạo xã. Cần nêu ý kiến.',
  action: 'forward',
  inputSchema: z.strictObject({
    id: LINK_ID,
    approverId: OBJECT_ID.describe('Người duyệt cấp trên nhận chuyển tiếp (Chánh văn phòng / Lãnh đạo xã).'),
    note: NOTE.describe('Ý kiến khi chuyển.'),
  }),
  service: 'documentResultLinkService.forward',
  run: forwardDocumentResultLinkService,
  summary: (before) => `Bạn sắp chuyển liên kết kết quả đang "${label(before.status)}" cho người duyệt đã chọn (xem after.currentApprover); `
    + 'người đó nhận thông báo.',
});

/** Story 9.4 tools in `tools/list` order: the direct tool, then the confirm tools. */
export const RESULT_LINK_WRITE_TOOLS = [createResultLinkTool] as const;
export const RESULT_LINK_CONFIRM_TOOLS = [approveResultLinkTool, returnResultLinkTool, forwardResultLinkTool] as const;
