import { z } from 'zod';
import { WORK_DECLARATION_SOURCES, WORK_DECLARATION_STATUSES } from '../../models/work-declaration.model';
import { getWorkDeclarationService, listWorkDeclarationsService } from '../../services/work-declaration.service';
import { cursorSchema, limitSchema } from '../cursor';
import { toVietnamIso } from '../dates';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';

/**
 * `list_work_declarations` and `get_work_declaration` (tool-catalog "Đọc"):
 * `listWorkDeclarationsService` / `getWorkDeclarationService` with the
 * caller's `AuthUser`, exactly as the web controller calls them.
 */

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const plain = (value: any) => (value && typeof value.toObject === 'function' ? value.toObject() : value);
const idOf = (value: any) => String(value?._id ?? value ?? '');
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const iso = (value: unknown) => toVietnamIso((value ?? null) as Date | null);
const nameOf = (value: any) => (value && typeof value === 'object' && typeof value.name === 'string' ? value.name : null);

const WorkDeclarationSummaryShape = {
  id: z.string(),
  status: z.enum(WORK_DECLARATION_STATUSES),
  workSource: z.enum(WORK_DECLARATION_SOURCES),
  revision: z.number().int(),
  workStartAt: z.string().nullable(),
  workEndAt: z.string().nullable(),
  durationMinutes: z.number(),
  declaredPoint: z.number(),
  departmentName: z.string().nullable(),
  owner: PersonRefSchema.nullable(),
  assignedBy: PersonRefSchema.nullable(),
  currentApprover: PersonRefSchema.nullable(),
  openToHigher: z.boolean(),
  pointAdjustmentStatus: z.string(),
  sourceDocument: z.object({ id: z.string(), soKyHieu: z.string() }).nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  truncated: z.boolean().optional(),
};

const WorkDeclarationSummarySchema = z.object({
  ...WorkDeclarationSummaryShape,
  untrusted: untrustedSchema(['title'] as const),
});

const summaryFields = (declaration: any) => {
  const departmentName = nameOf(declaration.department);
  const source = declaration.sourceDocument;
  return {
    id: idOf(declaration),
    status: declaration.status,
    workSource: declaration.workSource ?? 'SELF_REPORTED',
    revision: Number(declaration.revision ?? 1),
    workStartAt: iso(declaration.workStartAt),
    workEndAt: iso(declaration.workEndAt),
    durationMinutes: Number(declaration.durationMinutes ?? 0),
    declaredPoint: Number(declaration.declaredPoint ?? 0),
    departmentName,
    // The declaration's department is its owner's (set from the owner at creation).
    owner: personRef(declaration.createdBy, { departmentName }),
    assignedBy: personRef(declaration.assignedBy),
    currentApprover: personRef(declaration.approval?.currentApprover),
    openToHigher: declaration.approval?.openToHigher === true,
    pointAdjustmentStatus: String(declaration.pointAdjustment?.status ?? 'NONE'),
    sourceDocument: source && typeof source === 'object' && source._id
      ? { id: idOf(source), soKyHieu: officeText(source.management?.overrides?.soKyHieu ?? source.observation?.soKyHieu, [], { keepGroups: true }) }
      : null,
    createdAt: iso(declaration.createdAt),
    updatedAt: iso(declaration.updatedAt),
  };
};

/** Whitelist projection of one item of `listWorkDeclarationsService(...).data`. */
export const projectWorkDeclarationSummary = (value: any): z.infer<typeof WorkDeclarationSummarySchema> => {
  const declaration = plain(value);
  return { ...summaryFields(declaration), untrusted: untrusted({ title: declaration.title }) };
};

// ---------------------------------------------------------------------------
// list_work_declarations
// ---------------------------------------------------------------------------

const listInput = z.strictObject({
  status: z.enum(WORK_DECLARATION_STATUSES).optional(),
  mine: z.boolean().optional().describe('true = chỉ khai báo của chính tôi.'),
  pendingForMe: z.boolean().optional().describe('true = khai báo đang chờ tôi duyệt hoặc xác nhận hoàn thành.'),
  approvalActionByMe: z.enum(['APPROVED', 'RETURNED']).optional().describe('Khai báo tôi đã duyệt / trả lại.'),
  search: z.string().trim().min(1).max(200).optional().describe('Từ khóa trong tiêu đề hoặc mô tả.'),
  limit: limitSchema.optional().describe(`Số bản ghi mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
  cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
});

const listOutput = z.object({
  items: listItemsSchema(WorkDeclarationSummarySchema),
  ...listMetaShape,
  summary: z.object({
    total: z.number().int(),
    draft: z.number().int(),
    pendingApproval: z.number().int(),
    returned: z.number().int(),
    approved: z.number().int(),
  }),
});

export const listWorkDeclarationsTool = defineTool({
  name: 'list_work_declarations',
  title: 'Danh sách khai báo công việc',
  description:
    'Khai báo công việc trong phạm vi quyền của người dùng, như trang Khai báo công việc trên eWork (mới tạo trước): '
    + 'lọc theo trạng thái, của tôi, chờ tôi duyệt, tôi đã duyệt/trả lại, từ khóa. Có phân trang bằng nextCursor và số liệu tổng hợp. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: listInput,
  outputSchema: listOutput,
  async execute(args, principal) {
    return offsetList({
      principal,
      tool: 'list_work_declarations',
      args,
      project: projectWorkDeclarationSummary,
      async fetch(page, limit) {
        const query: Record<string, unknown> = { page: String(page), limit: String(limit) };
        if (args.status) query.status = args.status;
        if (args.mine) query.mine = 'true';
        if (args.pendingForMe) query.pendingForMe = 'true';
        if (args.approvalActionByMe) query.approvalActionByMe = args.approvalActionByMe;
        if (args.search) query.search = args.search;
        const result: any = await listWorkDeclarationsService(principal.authUser, query);
        const summary = result.summary ?? {};
        return {
          rows: result.data,
          total: result.meta.total,
          extra: {
            summary: {
              total: Number(summary.total ?? 0),
              draft: Number(summary.draft ?? 0),
              pendingApproval: Number(summary.pendingApproval ?? 0),
              returned: Number(summary.returned ?? 0),
              approved: Number(summary.approved ?? 0),
            },
          },
        };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// get_work_declaration
// ---------------------------------------------------------------------------

const ApprovalHistorySchema = z.object({
  action: z.string(),
  actor: PersonRefSchema.nullable(),
  fromApprover: PersonRefSchema.nullable(),
  toApprover: PersonRefSchema.nullable(),
  at: z.string().nullable(),
  untrusted: untrustedSchema(['note'] as const),
  truncated: z.boolean().optional(),
});

const PointHistorySchema = ApprovalHistorySchema.extend({
  requestedPoint: z.number().nullable(),
  approvedPoint: z.number().nullable(),
  requestedReworkCount: z.number().nullable(),
  approvedReworkCount: z.number().nullable(),
});

const WorkDeclarationDetailSchema = z.object({
  ...WorkDeclarationSummaryShape,
  approval: z.object({
    submittedAt: z.string().nullable(),
    approvedAt: z.string().nullable(),
    returnedAt: z.string().nullable(),
    history: z.array(ApprovalHistorySchema),
  }),
  completion: z.object({
    submittedAt: z.string().nullable(),
    confirmedAt: z.string().nullable(),
    returnedAt: z.string().nullable(),
    untrusted: untrustedSchema(['submittedResult', 'confirmationNote'] as const),
    truncated: z.boolean().optional(),
  }),
  pointAdjustment: z.object({
    status: z.string(),
    requestedPoint: z.number().nullable(),
    approvedPoint: z.number().nullable(),
    requestedReworkCount: z.number().nullable(),
    approvedReworkCount: z.number().nullable(),
    requestedBy: PersonRefSchema.nullable(),
    currentApprover: PersonRefSchema.nullable(),
    decidedBy: PersonRefSchema.nullable(),
    requestedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    history: z.array(PointHistorySchema),
    untrusted: untrustedSchema(['reason', 'decisionNote'] as const),
    truncated: z.boolean().optional(),
  }),
  kpiImport: z.object({
    assignedQuantity: z.number().nullable(),
    completedQuantity: z.number().nullable(),
    reworkCount: z.number().nullable(),
    untrusted: untrustedSchema(['product'] as const),
    truncated: z.boolean().optional(),
  }).nullable(),
  untrusted: untrustedSchema(['title', 'description'] as const),
});

const historyEntry = (entry: any) => ({
  action: String(entry?.action ?? ''),
  actor: personRef(entry?.actor),
  fromApprover: personRef(entry?.fromApprover),
  toApprover: personRef(entry?.toApprover),
  at: iso(entry?.actedAt),
  untrusted: untrusted({ note: entry?.note }),
});

/** Whitelist projection of `getWorkDeclarationService(...).data`. */
export const projectWorkDeclarationDetail = (value: any): z.infer<typeof WorkDeclarationDetailSchema> => {
  const declaration = plain(value);
  const approval = declaration.approval ?? {};
  const completion = declaration.completion ?? {};
  const adjustment = declaration.pointAdjustment ?? {};
  const kpi = declaration.kpiImport ?? {};
  return {
    ...summaryFields(declaration),
    approval: {
      submittedAt: iso(approval.submittedAt),
      approvedAt: iso(approval.approvedAt),
      returnedAt: iso(approval.returnedAt),
      history: (approval.history ?? []).map(historyEntry),
    },
    completion: {
      submittedAt: iso(completion.submittedAt),
      confirmedAt: iso(completion.confirmedAt),
      returnedAt: iso(completion.returnedAt),
      untrusted: untrusted({ submittedResult: completion.submittedResult, confirmationNote: completion.confirmationNote }),
    },
    pointAdjustment: {
      status: String(adjustment.status ?? 'NONE'),
      requestedPoint: numberOrNull(adjustment.requestedPoint),
      approvedPoint: numberOrNull(adjustment.approvedPoint),
      requestedReworkCount: numberOrNull(adjustment.requestedReworkCount),
      approvedReworkCount: numberOrNull(adjustment.approvedReworkCount),
      requestedBy: personRef(adjustment.requestedBy),
      currentApprover: personRef(adjustment.currentApprover),
      decidedBy: personRef(adjustment.decidedBy),
      requestedAt: iso(adjustment.requestedAt),
      decidedAt: iso(adjustment.decidedAt),
      history: (adjustment.history ?? []).map((entry: any) => ({
        ...historyEntry(entry),
        requestedPoint: numberOrNull(entry?.requestedPoint),
        approvedPoint: numberOrNull(entry?.approvedPoint),
        requestedReworkCount: numberOrNull(entry?.requestedReworkCount),
        approvedReworkCount: numberOrNull(entry?.approvedReworkCount),
      })),
      untrusted: untrusted({ reason: adjustment.reason, decisionNote: adjustment.decisionNote }),
    },
    kpiImport: declaration.workSource === 'KPI_IMPORT'
      ? {
          assignedQuantity: numberOrNull(kpi.assignedQuantity),
          completedQuantity: numberOrNull(kpi.completedQuantity),
          reworkCount: numberOrNull(kpi.reworkCount),
          untrusted: untrusted({ product: kpi.product }),
        }
      : null,
    untrusted: untrusted({ title: declaration.title, description: declaration.description }),
  };
};

export const getWorkDeclarationTool = defineTool({
  name: 'get_work_declaration',
  title: 'Xem khai báo công việc',
  description:
    'Chi tiết một khai báo công việc theo id (lấy từ list_work_declarations): thời gian, điểm, người làm, người giao, '
    + 'người duyệt, lịch sử duyệt, hoàn thành, điều chỉnh điểm và revision. Khai báo ngoài phạm vi quyền trả lỗi như trên web. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({ id: z.string().trim().min(1).max(64).describe('Id khai báo (24 ký tự hex).') }),
  outputSchema: WorkDeclarationDetailSchema,
  async execute(args, principal) {
    const result: any = await getWorkDeclarationService(principal.authUser, args.id);
    return projectWorkDeclarationDetail(result.data);
  },
});
