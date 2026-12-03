import { z } from 'zod';
import { DOCUMENT_RESULT_LINK_STATUSES } from '../../models/document-result-link.model';
import {
  listDocumentResultLinksService,
  resolveDocumentResultLinkService,
} from '../../services/document-result-link.service';
import { HttpError } from '../../utils/http-error';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';
import { usernamesOf } from './documents';
import { READ_ANNOTATIONS, idInput, idOf, iso, numberOrNull, objectIdOrNull, officeIso, plain } from './common';

/**
 * `list_result_links` and `resolve_result_link` (tool-catalog "Đọc"):
 * `listDocumentResultLinksService` / `resolveDocumentResultLinkService` with
 * the caller's `AuthUser` and the web query. The populated documents are
 * reduced to id, number and subject; the approver candidates of `meta`
 * (with roles) are not returned.
 */

const field = (context: any, name: string) => context?.management?.overrides?.[name] ?? context?.observation?.[name];

export const LinkedDocumentSchema = z.object({
  id: z.string(),
  pageType: z.string(),
  soKyHieu: z.string(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

export const linkedDocument = (context: any): z.infer<typeof LinkedDocumentSchema> | null => {
  if (!context || typeof context !== 'object' || !context._id) return null;
  return {
    id: idOf(context),
    pageType: String(context.pageType ?? ''),
    soKyHieu: officeText(field(context, 'soKyHieu'), [], { keepGroups: true }),
    untrusted: untrusted({ subject: field(context, 'subject') }, usernamesOf(context)),
  };
};

const HistorySchema = z.object({
  action: z.string(),
  actor: PersonRefSchema.nullable(),
  fromApprover: PersonRefSchema.nullable(),
  toApprover: PersonRefSchema.nullable(),
  at: z.string().nullable(),
  untrusted: untrustedSchema(['note'] as const),
  truncated: z.boolean().optional(),
});

export const ResultLinkSchema = z.object({
  id: z.string(),
  status: z.enum(DOCUMENT_RESULT_LINK_STATUSES),
  revision: z.number().int(),
  incomingDocument: LinkedDocumentSchema.nullable(),
  outgoingDocument: LinkedDocumentSchema.nullable(),
  submittedBy: PersonRefSchema.nullable(),
  performedBy: PersonRefSchema.nullable(),
  currentApprover: PersonRefSchema.nullable(),
  openToHigher: z.boolean(),
  submittedAt: z.string().nullable(),
  approvedAt: z.string().nullable(),
  returnedAt: z.string().nullable(),
  history: z.array(HistorySchema),
  updatedAt: z.string().nullable(),
});

export const projectResultLink = (value: any): z.infer<typeof ResultLinkSchema> => {
  const link = plain(value);
  const approval = link.approval ?? {};
  return {
    id: idOf(link),
    status: link.status,
    revision: Number(link.revision ?? 1),
    incomingDocument: linkedDocument(link.incomingDocument),
    outgoingDocument: linkedDocument(link.outgoingDocument),
    submittedBy: personRef(link.submittedBy),
    performedBy: personRef(link.performedBy),
    currentApprover: personRef(approval.currentApprover),
    openToHigher: approval.openToHigher === true,
    submittedAt: iso(link.submittedAt),
    approvedAt: iso(link.approvedAt ?? approval.approvedAt),
    returnedAt: iso(approval.returnedAt),
    history: (approval.history ?? []).map((entry: any) => ({
      action: String(entry?.action ?? ''),
      actor: personRef(entry?.actor),
      fromApprover: personRef(entry?.fromApprover),
      toApprover: personRef(entry?.toApprover),
      at: iso(entry?.actedAt),
      untrusted: untrusted({ note: entry?.note }),
    })),
    updatedAt: iso(link.updatedAt),
  };
};

export const listResultLinksTool = defineTool({
  name: 'list_result_links',
  title: 'Liên kết kết quả xử lý',
  description:
    'Các liên kết "văn bản đến → sản phẩm (văn bản đi) trả lời" trong phạm vi quyền, như trên web, mới cập nhật trước: '
    + 'trạng thái duyệt, revision, người gửi, người thực hiện, người duyệt hiện tại và lịch sử duyệt. Lọc theo văn bản đến, '
    + 'văn bản đi, trạng thái, hoặc chỉ liên kết đang chờ tôi duyệt. Phân trang bằng nextCursor. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    incomingDocumentId: idInput.optional().describe('Id văn bản đến (từ search_documents).'),
    outgoingDocumentId: idInput.optional().describe('Id văn bản đi / sản phẩm.'),
    status: z.array(z.enum(DOCUMENT_RESULT_LINK_STATUSES)).min(1).max(4).optional(),
    pendingForMe: z.boolean().optional().describe('true = chỉ liên kết đang chờ tôi duyệt.'),
    limit: limitSchema.optional().describe(`Số liên kết mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
    cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
  }),
  outputSchema: z.object({ items: listItemsSchema(ResultLinkSchema), ...listMetaShape }),
  async execute(args, principal) {
    return offsetList({
      principal,
      tool: 'list_result_links',
      args,
      project: projectResultLink,
      async fetch(page, limit) {
        const query: Record<string, unknown> = { page: String(page), limit: String(limit) };
        if (args.incomingDocumentId) query.incomingDocumentId = args.incomingDocumentId;
        if (args.outgoingDocumentId) query.outgoingDocumentId = args.outgoingDocumentId;
        if (args.status) query.status = [...new Set(args.status)].sort().join(',');
        if (args.pendingForMe) query.pendingForMe = 'true';
        const result: any = await listDocumentResultLinksService(principal.authUser, query);
        return { rows: result.data, total: result.meta.total };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// resolve_result_link
// ---------------------------------------------------------------------------

const resolveOutput = z.object({
  id: z.string(),
  soKyHieu: z.string(),
  dueAt: z.string().nullable(),
  assignee: PersonRefSchema.nullable(),
  point: z.number().nullable(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

/** The 409 "several matches" error carries subjects: they are cleaned like any untrusted text. */
const sanitizedConflict = (error: unknown) => {
  const matches = (error as HttpError)?.details && (error as any).details.matches;
  if (!(error instanceof HttpError) || error.statusCode !== 409 || !Array.isArray(matches)) return error;
  return new HttpError(409, error.message, {
    matches: matches.map((item: any) => ({
      id: objectIdOrNull(item?.id),
      soKyHieu: officeText(item?.soKyHieu, [], { keepGroups: true }),
      untrusted: untrusted({ subject: item?.subject }),
    })),
  }, error.code);
};

export const resolveResultLinkTool = defineTool({
  name: 'resolve_result_link',
  title: 'Tìm nhiệm vụ theo số ký hiệu',
  description:
    'Tìm văn bản đến (nhiệm vụ) trong phạm vi quyền theo số ký hiệu, như ô "liên kết kết quả" trên web: trả id, số ký hiệu, '
    + 'hạn, người xử lý và điểm. Không thấy → 404; nhiều văn bản trùng số → 409 kèm danh sách để chọn. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    soKyHieu: z.string().trim().min(1).max(120).describe('Số ký hiệu văn bản đến, ví dụ "101/UBND-VP".'),
  }),
  outputSchema: resolveOutput,
  async execute(args, principal) {
    let result: any;
    try {
      result = await resolveDocumentResultLinkService(principal.authUser, { soKyHieu: args.soKyHieu });
    } catch (error) {
      throw sanitizedConflict(error);
    }
    const data = result.data ?? {};
    const assignee = data.assignee ?? {};
    return {
      id: String(data.id),
      soKyHieu: officeText(data.soKyHieu, [], { keepGroups: true }),
      dueAt: officeIso(data.dueDate, true),
      assignee: assignee.fullName || assignee.userId
        ? personRef({ userId: assignee.userId, fullName: assignee.fullName, departmentName: assignee.departmentName || null })
        : null,
      point: numberOrNull(data.point),
      untrusted: untrusted({ subject: data.subject }),
    };
  },
});
