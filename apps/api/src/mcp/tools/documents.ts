import { z } from 'zod';
import {
  getOfficeDocumentContext,
  listOfficeDocumentContexts,
} from '../../services/office-document-context.service';
import { officeDocumentProjection, parseOfficeDate } from '../../services/office-document-projection.service';
import { officeDocumentNotRequiredStatus } from '../../services/office-document-not-required-state.service';
import { cursorSchema, limitSchema } from '../cursor';
import { toVietnamIso } from '../dates';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, officeTextOrNull, untrusted, untrustedSchema } from '../untrusted';

/**
 * `search_documents` and `get_document` (tool-catalog "Đọc"): the office
 * document list and detail of the web, through `listOfficeDocumentContexts`
 * and `getOfficeDocumentContext` with the caller's `AuthUser`. Scope is the
 * services' (`actorCanReadOfficeDocument` / `actorCanOpenOfficeDocument`, the
 * same rule `officeDocumentScope` encodes for queries); MCP only narrows.
 */

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const PAGE_TYPES = ['incoming', 'outgoing', 'outgoing_c2'] as const;
const DEADLINE_STATUSES = ['DONE_ON_TIME', 'DONE_LATE', 'PENDING_IN_TIME', 'PENDING_OVERDUE'] as const;
const DATE_FIELDS = ['observed', 'due', 'received', 'created', 'synced', 'completed'] as const;
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày theo dạng YYYY-MM-DD (giờ Việt Nam).');
const idInput = z.string().trim().min(1).max(64);

const looksLikeObjectId = (value: unknown) => /^[a-f0-9]{24}$/i.test(String(value ?? ''));
const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const field = (context: any, name: string) => context?.management?.overrides?.[name] ?? context?.observation?.[name];
const textOrNull = (value: unknown) => (nonEmpty(value) ? String(value).trim() : null);
const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const officeIso = (value: unknown, endOfDay = false) =>
  toVietnamIso(value instanceof Date ? value : parseOfficeDate(value, endOfDay));

/**
 * Logins named anywhere on the record: eOffice usernames in the routing, the
 * track log and the recipients (whose `userId` is the eOffice login). They are
 * stripped from names and from every `untrusted` text of that record.
 */
export const usernamesOf = (context: any): string[] => {
  const names = new Set<string>();
  const add = (value: unknown) => {
    if (nonEmpty(value) && !looksLikeObjectId(value)) names.add(String(value).trim());
  };
  const person = (value: any) => {
    if (!value || typeof value !== 'object') return;
    add(value.username);
    add(value.externalUsername);
  };
  const processing = context?.statusSync?.processing ?? {};
  person(processing.currentAssignee);
  person(processing.primaryAssignee);
  (processing.assignees ?? []).forEach(person);
  for (const log of context?.statusSync?.trackLogs ?? []) {
    person(log?.sender);
    person(log?.receiver);
    (log?.recipients ?? []).forEach(person);
  }
  for (const recipient of [...(context?.observation?.recipients ?? []), ...(context?.management?.overrides?.recipients ?? [])]) {
    add(recipient?.userId);
  }
  for (const key of ['draftingUserId', 'senderUserId']) add(field(context, key));
  add(field(context, 'sender')?.userId);
  // Timeline rows written by the ingest label people "Họ tên (login)".
  const timeline = field(context, 'timeline');
  for (const row of Array.isArray(timeline) ? timeline : []) {
    for (const label of [row?.['Người gửi'], row?.['Người nhận']]) {
      for (const match of String(label ?? '').matchAll(/\(\s*([a-z0-9._-]*[a-z][a-z0-9._-]*)\s*\)/g)) add(match[1]);
    }
  }
  return [...names];
};

const assigneeRef = (assignee: any, usernames: string[]) =>
  assignee && nonEmpty(assignee.fullName)
    ? personRef({ userId: assignee.userId, fullName: assignee.fullName, departmentName: assignee.departmentName }, { usernames })
    : null;

// ---------------------------------------------------------------------------
// search_documents
// ---------------------------------------------------------------------------

const DocumentSummarySchema = z.object({
  id: z.string(),
  pageType: z.enum(PAGE_TYPES),
  soKyHieu: z.string(),
  documentForm: z.string().nullable(),
  priority: z.string().nullable(),
  receivedAt: z.string().nullable(),
  issuedAt: z.string().nullable(),
  dueAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  observedAt: z.string().nullable(),
  status: z.string(),
  deadlineStatus: z.string(),
  score: z.number().nullable(),
  awaitingScore: z.boolean(),
  completionSource: z.string().nullable(),
  notRequiredStatus: z.string(),
  complaintStatus: z.string(),
  assignee: PersonRefSchema.nullable(),
  holder: PersonRefSchema.nullable(),
  holdingDays: z.number().nullable(),
  relatedIncoming: z.object({ id: z.string().nullable(), soKyHieu: z.string() }).nullable(),
  relatedProduct: z.object({ id: z.string(), soKyHieu: z.string() }).nullable(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

/** Whitelist projection of one row of `listOfficeDocumentContexts`. */
export const projectDocumentSummary = (row: any): z.infer<typeof DocumentSummarySchema> => {
  const usernames = usernamesOf(row);
  const tracking = row.tracking ?? {};
  const related = tracking.relatedIncoming;
  const product = tracking.relatedProduct;
  return {
    id: String(row._id),
    pageType: row.pageType,
    soKyHieu: officeText(field(row, 'soKyHieu'), usernames, { keepGroups: true }),
    documentForm: officeTextOrNull(field(row, 'documentForm'), usernames),
    priority: officeTextOrNull(field(row, 'priority'), usernames),
    receivedAt: officeIso(field(row, 'receivedDate')),
    issuedAt: officeIso(field(row, 'createdDate')),
    dueAt: toVietnamIso(tracking.dueAt ?? null),
    completedAt: toVietnamIso(tracking.completedAt ?? null),
    observedAt: toVietnamIso(row.observedAt ?? null),
    status: String(tracking.status ?? ''),
    deadlineStatus: String(tracking.deadlineStatus ?? 'NO_DEADLINE'),
    score: numberOrNull(tracking.score),
    awaitingScore: tracking.awaitingScore === true,
    completionSource: textOrNull(tracking.completionSource),
    notRequiredStatus: officeDocumentNotRequiredStatus(row),
    complaintStatus: String(row.management?.scoreComplaint?.status ?? 'NONE'),
    assignee: assigneeRef(tracking.assignee, usernames),
    holder: tracking.holder?.fullName ? personRef({ fullName: tracking.holder.fullName }, { usernames }) : null,
    holdingDays: numberOrNull(tracking.holder?.holdingDays),
    relatedIncoming: related ? { id: related.id ? String(related.id) : null, soKyHieu: officeText(related.soKyHieu, usernames, { keepGroups: true }) } : null,
    relatedProduct: product ? { id: String(product.id), soKyHieu: officeText(product.soKyHieu, usernames, { keepGroups: true }) } : null,
    untrusted: untrusted({ subject: field(row, 'subject') }, usernames),
  };
};

const searchInput = z.strictObject({
  pageType: z.enum(PAGE_TYPES).default('incoming')
    .describe('incoming = văn bản đến (nhiệm vụ); outgoing = văn bản đi (cả outgoing_c2); outgoing_c2 = chỉ văn bản đi cấp 2.'),
  search: z.string().trim().min(1).max(120).optional().describe('Từ khóa trong số ký hiệu, trích yếu, đơn vị soạn.'),
  deadlineStatus: z.array(z.enum(DEADLINE_STATUSES)).min(1).max(4).optional()
    .describe('Lọc theo hạn: DONE_ON_TIME, DONE_LATE, PENDING_IN_TIME, PENDING_OVERDUE.'),
  scoreState: z.enum(['AWAITING_SCORE', 'SCORED']).optional(),
  complaintState: z.enum(['PENDING']).optional().describe('PENDING = đang có khiếu nại điểm chờ quyết định.'),
  notRequiredState: z.enum(['PENDING', 'CONFIRMED']).optional()
    .describe('Đề nghị "không phải xử lý": PENDING chờ duyệt, CONFIRMED đã loại (chỉ hiện khi chọn).'),
  departmentId: idInput.optional(),
  userId: idInput.optional().describe('Id người làm (eWork).'),
  dateField: z.enum(DATE_FIELDS).optional().describe('Ngày dùng cho dateFrom/dateTo; mặc định observed (ngày ghi nhận).'),
  dateFrom: DAY.optional(),
  dateTo: DAY.optional(),
  limit: limitSchema.optional().describe(`Số bản ghi mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
  cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
});

const searchOutput = z.object({ items: listItemsSchema(DocumentSummarySchema), ...listMetaShape });

export const searchDocumentsTool = defineTool({
  name: 'search_documents',
  title: 'Tìm văn bản',
  description:
    'Tìm văn bản đến/đi trong phạm vi quyền của người dùng, như danh sách văn bản trên eWork: lọc theo loại, từ khóa, '
    + 'trạng thái hạn, điểm, khiếu nại, phòng, người làm và khoảng ngày (giờ Việt Nam). Có phân trang bằng nextCursor. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: searchInput,
  outputSchema: searchOutput,
  async execute(rawArgs, principal) {
    const args = {
      ...rawArgs,
      ...(rawArgs.deadlineStatus ? { deadlineStatus: [...new Set(rawArgs.deadlineStatus)].sort() } : {}),
    };
    return offsetList({
      principal,
      tool: 'search_documents',
      args,
      project: projectDocumentSummary,
      async fetch(page, limit) {
        const query: Record<string, unknown> = { pageType: args.pageType, page: String(page), limit: String(limit) };
        if (args.search) query.search = args.search;
        if (args.deadlineStatus) query.deadlineStatus = args.deadlineStatus.join(',');
        for (const key of ['scoreState', 'complaintState', 'notRequiredState', 'departmentId', 'userId', 'dateField', 'dateFrom', 'dateTo'] as const) {
          if (args[key] !== undefined) query[key] = args[key];
        }
        const result: any = await listOfficeDocumentContexts(principal.authUser, query);
        return { rows: result.data, total: result.pagination.total };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// get_document
// ---------------------------------------------------------------------------

const TIMELINE_LIMIT = 200;

const TimelineEntrySchema = z.object({
  sequence: z.number().nullable(),
  at: z.string().nullable(),
  sender: PersonRefSchema.nullable(),
  receivers: z.array(PersonRefSchema),
  untrusted: untrustedSchema(['action', 'content'] as const),
  truncated: z.boolean().optional(),
});

const RecipientSchema = z.object({
  recipientRole: z.string(),
  entityType: z.string(),
  person: PersonRefSchema.nullable(),
  unitName: z.string().nullable(),
});

const DocumentDetailSchema = z.object({
  id: z.string(),
  pageType: z.enum(PAGE_TYPES),
  soKyHieu: z.string(),
  documentForm: z.string().nullable(),
  priority: z.string().nullable(),
  receivedAt: z.string().nullable(),
  issuedAt: z.string().nullable(),
  dueAt: z.string().nullable(),
  observedAt: z.string().nullable(),
  status: z.string(),
  completed: z.boolean(),
  completedAt: z.string().nullable(),
  completionSource: z.string().nullable(),
  point: z.number().nullable(),
  reworkCount: z.number().nullable(),
  notRequired: z.object({
    status: z.string(),
    requestedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    untrusted: untrustedSchema(['reason', 'decisionNote'] as const),
    truncated: z.boolean().optional(),
  }),
  scoreComplaint: z.object({
    status: z.string(),
    requestedPoint: z.number().nullable(),
    requestedReworkCount: z.number().nullable(),
    approvedPoint: z.number().nullable(),
    approvedReworkCount: z.number().nullable(),
    requestedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    untrusted: untrustedSchema(['reason', 'decisionNote'] as const),
    truncated: z.boolean().optional(),
  }),
  assignee: PersonRefSchema.nullable(),
  recipients: z.array(RecipientSchema),
  timeline: z.array(TimelineEntrySchema),
  timelineTotal: z.number().int(),
  relatedIncomingSoKyHieu: z.string().nullable(),
  resultLinks: z.array(z.object({
    id: z.string(),
    status: z.string(),
    revision: z.number().nullable(),
    incomingDocumentId: z.string().nullable(),
    outgoingDocumentId: z.string().nullable(),
  })),
  untrusted: untrustedSchema(['subject', 'title', 'comment', 'draftingUnit', 'sourceNote', 'managementNote'] as const),
  truncated: z.boolean().optional(),
});

const idString = (value: any): string | null => {
  const raw = value?._id ?? value;
  return raw ? String(raw) : null;
};

/** People of a free-text routing cell ("A (a1), B (b1)") as PersonRefs without ids. */
const peopleFromLabel = (value: unknown, usernames: string[]) =>
  String(value ?? '')
    .split(',')
    .map((part) => personRef({ fullName: part }, { usernames }))
    .filter((person): person is NonNullable<typeof person> => Boolean(person?.fullName));

const timelineOf = (context: any, usernames: string[]) => {
  const logs: any[] = Array.isArray(context.statusSync?.trackLogs) ? context.statusSync.trackLogs : [];
  const entries = logs.length
    ? logs.map((log) => ({
        sequence: numberOrNull(Number(log?.sequence ?? NaN)),
        at: officeIso(log?.completedAt ?? log?.processingAt ?? log?.receivedAt),
        sender: personRef({ fullName: log?.sender?.fullName }, { usernames }),
        receivers: ((log?.recipients?.length ? log.recipients : [log?.receiver]) as any[])
          .map((person) => personRef({ fullName: person?.fullName }, { usernames }))
          .filter((person): person is NonNullable<typeof person> => Boolean(person?.fullName)),
        untrusted: untrusted({ action: log?.action, content: log?.comment || log?.content }, usernames),
      }))
    : (Array.isArray(field(context, 'timeline')) ? field(context, 'timeline') : []).map((row: any) => ({
        sequence: numberOrNull(Number(row?.TT ?? NaN)),
        at: officeIso(row?.['Thời gian']),
        sender: peopleFromLabel(row?.['Người gửi'], usernames)[0] ?? null,
        receivers: peopleFromLabel(row?.['Người nhận'], usernames),
        untrusted: untrusted({ action: row?.['Thao tác'], content: row?.['Nội dung'] }, usernames),
      }));
  // Newest first, then keep the latest entries only.
  entries.sort((left: any, right: any) => (right.sequence ?? 0) - (left.sequence ?? 0));
  return { timeline: entries.slice(0, TIMELINE_LIMIT), total: entries.length };
};

/** Whitelist projection of `getOfficeDocumentContext(...).data`. */
export const projectDocumentDetail = (context: any): z.infer<typeof DocumentDetailSchema> => {
  const usernames = usernamesOf(context);
  const projected = officeDocumentProjection(context);
  const complaint = context.management?.scoreComplaint ?? {};
  const notRequired = context.management?.notRequired ?? {};
  const recipients: any[] = field(context, 'recipients') ?? [];
  const { timeline, total } = timelineOf(context, usernames);
  return {
    id: String(context._id),
    pageType: context.pageType,
    soKyHieu: officeText(field(context, 'soKyHieu'), usernames, { keepGroups: true }),
    documentForm: officeTextOrNull(field(context, 'documentForm'), usernames),
    priority: officeTextOrNull(field(context, 'priority'), usernames),
    receivedAt: officeIso(field(context, 'receivedDate')),
    issuedAt: officeIso(field(context, 'createdDate')),
    dueAt: toVietnamIso(projected.deadline),
    observedAt: toVietnamIso(context.observedAt ?? null),
    status: projected.status,
    completed: projected.completed === true,
    completedAt: toVietnamIso(projected.completedAt ?? null),
    completionSource: textOrNull(projected.completionSource),
    point: numberOrNull(projected.point),
    reworkCount: numberOrNull(projected.reworkCount),
    notRequired: {
      status: officeDocumentNotRequiredStatus(context),
      requestedAt: toVietnamIso(notRequired.requestedAt ?? null),
      decidedAt: toVietnamIso(notRequired.decidedAt ?? null),
      untrusted: untrusted({ reason: notRequired.reason, decisionNote: notRequired.decisionNote }, usernames),
    },
    scoreComplaint: {
      status: String(complaint.status ?? 'NONE'),
      requestedPoint: numberOrNull(complaint.requestedPoint),
      requestedReworkCount: numberOrNull(complaint.requestedReworkCount),
      approvedPoint: numberOrNull(complaint.approvedPoint),
      approvedReworkCount: numberOrNull(complaint.approvedReworkCount),
      requestedAt: toVietnamIso(complaint.requestedAt ?? null),
      decidedAt: toVietnamIso(complaint.decidedAt ?? null),
      untrusted: untrusted({ reason: complaint.reason, decisionNote: complaint.decisionNote }, usernames),
    },
    assignee: assigneeRef(context.tracking?.assignee, usernames),
    recipients: recipients.map((recipient) => {
      const isPerson = recipient?.entityType === 'person';
      return {
        recipientRole: String(recipient?.role ?? ''),
        entityType: String(recipient?.entityType ?? ''),
        // `userId` here is the eOffice login, never an eWork id: not returned.
        person: isPerson ? personRef({ fullName: recipient?.fullName, departmentName: recipient?.department }, { usernames }) : null,
        unitName: isPerson ? null : officeTextOrNull(recipient?.fullName || recipient?.department || '', usernames),
      };
    }),
    timeline,
    timelineTotal: total,
    relatedIncomingSoKyHieu: officeTextOrNull(field(context, 'relatedIncomingSoKyHieu'), usernames, { keepGroups: true }),
    resultLinks: (context.resultLinks ?? []).map((link: any) => ({
      id: String(link._id),
      status: String(link.status ?? ''),
      revision: numberOrNull(link.revision),
      incomingDocumentId: idString(link.incomingDocument),
      outgoingDocumentId: idString(link.outgoingDocument),
    })),
    untrusted: untrusted({
      subject: field(context, 'subject'),
      title: field(context, 'title'),
      comment: field(context, 'comment'),
      draftingUnit: field(context, 'draftingUnit'),
      sourceNote: field(context, 'note'),
      managementNote: context.management?.note,
    }, usernames),
  };
};

export const getDocumentTool = defineTool({
  name: 'get_document',
  title: 'Xem văn bản',
  description:
    'Chi tiết một văn bản đến/đi theo id (lấy từ search_documents): số ký hiệu, ngày, hạn, trạng thái, người làm, '
    + 'người nhận, nhật ký xử lý (mới nhất trước, tối đa 200 dòng), khiếu nại điểm, đề nghị không phải xử lý, liên kết kết quả. '
    + 'Văn bản ngoài phạm vi quyền trả lỗi 404 như trên web. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({ id: idInput.describe('Id văn bản (24 ký tự hex).') }),
  outputSchema: DocumentDetailSchema,
  async execute(args, principal) {
    const result: any = await getOfficeDocumentContext(principal.authUser, args.id);
    return projectDocumentDetail(result.data);
  },
});
