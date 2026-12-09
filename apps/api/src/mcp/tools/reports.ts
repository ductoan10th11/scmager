import { z } from 'zod';
import { lateAssignmentReportService } from '../../services/late-assignment-report.service';
import { overdueOfficeDocumentReportService } from '../../services/office-document-report.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, cleanPersonName, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';
import { DAY_INPUT, READ_ANNOTATIONS, idInput, iso, num, sourceLimitShape } from './common';

/**
 * `get_overdue_report` and `get_late_assignments` (tool-catalog "Đọc"): the
 * data of the two report pages, never the Excel export. Each call runs the
 * report service with the caller's `AuthUser` and the web query; the rows are
 * paged here (signed offset cursor bound to the filter), the summaries are
 * returned whole on every page. Specialists get the service's 403.
 */

const REPORT_ROLES = ['ADMIN', 'OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] as const;

/** `fetchOverdueOfficeDocumentRows` reads at most this many documents (`meta.truncated`). */
export const OVERDUE_REPORT_LIMIT = 5_000;

const pageOf = <T>(rows: T[], page: number, limit: number) => rows.slice((page - 1) * limit, page * limit);

const pageArgs = {
  limit: limitSchema.optional().describe(`Số dòng mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
  cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
};

// ---------------------------------------------------------------------------
// get_overdue_report
// ---------------------------------------------------------------------------

const DEADLINE_STATUSES = ['DONE_ON_TIME', 'DONE_LATE', 'PENDING_IN_TIME', 'PENDING_OVERDUE'] as const;
const DATE_FIELDS = ['observed', 'due', 'received', 'created', 'synced', 'completed'] as const;

const overdueInput = z.strictObject({
  pageType: z.enum(['incoming', 'outgoing', 'outgoing_c2']).optional().describe('incoming (mặc định) = văn bản đến; outgoing gồm cả outgoing_c2 như web.'),
  deadlineStatus: z.array(z.enum(DEADLINE_STATUSES)).min(1).max(4).optional()
    .describe('Mặc định PENDING_OVERDUE + DONE_LATE (đang quá hạn và hoàn thành trễ), như trang báo cáo.'),
  departmentId: idInput.optional().describe('Chỉ phòng này (trưởng phòng chỉ được chọn phòng mình).'),
  userId: idInput.optional().describe('Chỉ người được giao này.'),
  dateField: z.enum(DATE_FIELDS).optional().describe('Trường ngày để lọc (mặc định due = hạn xử lý).'),
  dateFrom: DAY_INPUT.optional().describe('Từ ngày (YYYY-MM-DD, giờ Việt Nam, tính cả ngày).'),
  dateTo: DAY_INPUT.optional().describe('Đến ngày (YYYY-MM-DD, giờ Việt Nam, tính cả ngày).'),
  ...pageArgs,
});

const OverdueRowSchema = z.object({
  id: z.string(),
  soKyHieu: z.string(),
  departmentName: z.string(),
  assignee: PersonRefSchema.nullable(),
  dueAt: z.string().nullable(),
  deadlineStatus: z.string(),
  statusLabel: z.string(),
  overdueDays: z.number(),
  daysRemaining: z.number(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

const CountsShape = { total: z.number().int(), pendingOverdue: z.number().int(), doneLate: z.number().int(), dueSoon: z.number().int() };

const overdueOutput = z.object({
  items: listItemsSchema(OverdueRowSchema),
  ...listMetaShape,
  departmentSummary: z.array(z.object({ departmentId: z.string().nullable(), departmentName: z.string(), ...CountsShape })),
  userSummary: z.array(z.object({ person: PersonRefSchema.nullable(), departmentName: z.string(), ...CountsShape })),
  generatedAt: z.string().nullable(),
  ...sourceLimitShape,
});

const UNKNOWN_ASSIGNEE = 'Chưa xác định';

const assigneeOf = (userId: unknown, fullName: unknown, departmentName: unknown) =>
  (!userId && (!fullName || fullName === UNKNOWN_ASSIGNEE))
    ? null
    : personRef({ userId, fullName, departmentName: typeof departmentName === 'string' ? departmentName : null });

const counts = (row: any) => ({
  total: num(row.total), pendingOverdue: num(row.pendingOverdue), doneLate: num(row.doneLate), dueSoon: num(row.dueSoon),
});

export const projectOverdueRow = (row: any): z.infer<typeof OverdueRowSchema> => ({
  id: String(row.id),
  soKyHieu: officeText(row.soKyHieu, [], { keepGroups: true }),
  departmentName: officeText(row.departmentName),
  assignee: assigneeOf(row.assigneeUserId, row.assigneeName, row.departmentName),
  dueAt: iso(row.dueAt),
  deadlineStatus: String(row.deadlineStatus ?? ''),
  statusLabel: String(row.statusLabel ?? ''),
  overdueDays: num(row.overdueDays),
  daysRemaining: num(row.daysRemaining),
  untrusted: untrusted({ subject: row.subject }),
});

export const getOverdueReportTool = defineTool({
  name: 'get_overdue_report',
  title: 'Báo cáo nhiệm vụ quá hạn',
  description:
    'Dữ liệu báo cáo nhiệm vụ quá hạn / hoàn thành trễ như trang Báo cáo của eWork (không xuất file): danh sách văn bản '
    + '(sắp theo số ngày quá hạn), tổng hợp theo phòng và theo người. Chỉ lãnh đạo và trưởng phòng (phòng mình). '
    + 'Lọc theo loại văn bản, trạng thái hạn, phòng, người, khoảng ngày. Phân trang bằng nextCursor; '
    + 'eWork đọc tối đa 5 000 văn bản (sourceLimitReached). ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  roles: REPORT_ROLES,
  annotations: READ_ANNOTATIONS,
  inputSchema: overdueInput,
  outputSchema: overdueOutput,
  async execute(args, principal) {
    let report: any = null;
    return offsetList({
      principal,
      tool: 'get_overdue_report',
      args,
      project: projectOverdueRow,
      async fetch(page, limit) {
        if (!report) {
          const query: Record<string, unknown> = {};
          if (args.pageType) query.pageType = args.pageType;
          if (args.deadlineStatus) query.deadlineStatus = [...new Set(args.deadlineStatus)].sort().join(',');
          if (args.departmentId) query.departmentId = args.departmentId;
          if (args.userId) query.userId = args.userId;
          if (args.dateField) query.dateField = args.dateField;
          if (args.dateFrom) query.dateFrom = args.dateFrom;
          if (args.dateTo) query.dateTo = args.dateTo;
          report = await overdueOfficeDocumentReportService(principal.authUser, query);
        }
        const data = report.data ?? {};
        const items: any[] = data.items ?? [];
        return {
          rows: pageOf(items, page, limit),
          total: items.length,
          extra: {
            departmentSummary: (data.departmentSummary ?? []).map((row: any) => ({
              departmentId: row.departmentId || null,
              departmentName: officeText(row.departmentName),
              ...counts(row),
            })),
            userSummary: (data.userSummary ?? []).map((row: any) => ({
              person: assigneeOf(row.userId, row.fullName, row.departmentName),
              departmentName: officeText(row.departmentName),
              ...counts(row),
            })),
            generatedAt: iso(report.meta?.generatedAt),
            sourceLimit: OVERDUE_REPORT_LIMIT,
            sourceLimitReached: report.meta?.truncated === true,
          },
        };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// get_late_assignments
// ---------------------------------------------------------------------------

const lateInput = z.strictObject({
  filterType: z.enum(['ALL_LATE', 'SLA_24', 'SLA_48', 'OVERDUE', 'ALL_PENDING']).optional()
    .describe('ALL_LATE (mặc định): giữ quá slaHours hoặc quá hạn; SLA_24/SLA_48: giữ từ 24/48 giờ; OVERDUE: đã quá hạn; ALL_PENDING: mọi văn bản đang nằm ở trưởng phòng.'),
  slaHours: z.number().int().min(0).max(720).optional().describe('Ngưỡng giờ giữ văn bản cho ALL_LATE (mặc định 24).'),
  departmentId: idInput.optional().describe('Chỉ phòng này (trưởng phòng chỉ được chọn phòng mình).'),
  search: z.string().trim().min(1).max(120).optional().describe('Từ khóa trong số ký hiệu, trích yếu, tên phòng hoặc tên trưởng phòng.'),
  sortOrder: z.enum(['asc', 'desc']).optional().describe('Theo thời điểm văn bản đến trưởng phòng; desc (mặc định) = mới nhất trước.'),
  ...pageArgs,
});

const LateRowSchema = z.object({
  id: z.string(),
  soKyHieu: z.string(),
  departmentName: z.string(),
  leader: PersonRefSchema.nullable(),
  receivedAt: z.string().nullable(),
  syncedAt: z.string().nullable(),
  holdingHours: z.number(),
  holdingDays: z.number(),
  dueAt: z.string().nullable(),
  deadlineStatus: z.string(),
  isOverdue: z.boolean(),
  priority: z.string(),
  documentForm: z.string(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

const lateOutput = z.object({
  items: listItemsSchema(LateRowSchema),
  ...listMetaShape,
  summary: z.object({
    totalLate: z.number().int(),
    overdueCount: z.number().int(),
    avgHoldingHours: z.number(),
    affectedDepartmentsCount: z.number().int(),
    unsyncedCount: z.number().int(),
    lastSyncedAt: z.string().nullable(),
  }),
  departmentSummary: z.array(z.object({
    departmentId: z.string().nullable(),
    departmentName: z.string(),
    leader: PersonRefSchema.nullable(),
    total: z.number().int(),
    overdueCount: z.number().int(),
    avgHoldingHours: z.number(),
  })),
  leaderSummary: z.array(z.object({
    leader: PersonRefSchema.nullable(),
    departmentName: z.string(),
    total: z.number().int(),
    overdueCount: z.number().int(),
    avgHoldingHours: z.number(),
  })),
  generatedAt: z.string().nullable(),
});

const leaderOf = (userId: unknown, fullName: unknown, departmentName: unknown) => {
  const name = cleanPersonName(fullName);
  return !userId && !name ? null : personRef({ userId, fullName: name, departmentName: typeof departmentName === 'string' ? departmentName : null });
};

export const projectLateRow = (row: any): z.infer<typeof LateRowSchema> => ({
  id: String(row.id),
  soKyHieu: officeText(row.soKyHieu, [], { keepGroups: true }),
  departmentName: officeText(row.departmentName),
  leader: leaderOf(row.leaderUserId, row.leaderName, row.departmentName),
  receivedAt: iso(row.receivedAt),
  syncedAt: iso(row.syncedAt),
  holdingHours: num(row.holdingHours),
  holdingDays: num(row.holdingDays),
  dueAt: iso(row.dueAt),
  deadlineStatus: String(row.deadlineStatus ?? ''),
  isOverdue: row.isOverdue === true,
  priority: officeText(row.priority),
  documentForm: officeText(row.documentForm),
  untrusted: untrusted({ subject: row.subject }),
});

export const getLateAssignmentsTool = defineTool({
  name: 'get_late_assignments',
  title: 'Báo cáo trưởng phòng chậm giao việc',
  description:
    'Dữ liệu báo cáo văn bản đang nằm ở trưởng phòng mà chưa giao cho chuyên viên (như trang Báo cáo chậm giao của eWork, '
    + 'không xuất file): từng văn bản với thời gian giữ, hạn, tổng hợp theo phòng và theo trưởng phòng, số văn bản chưa '
    + 'đồng bộ luồng eOffice. Chỉ lãnh đạo và trưởng phòng (phòng mình). Phân trang bằng nextCursor. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  roles: REPORT_ROLES,
  annotations: READ_ANNOTATIONS,
  inputSchema: lateInput,
  outputSchema: lateOutput,
  async execute(args, principal) {
    let report: any = null;
    return offsetList({
      principal,
      tool: 'get_late_assignments',
      args,
      project: projectLateRow,
      async fetch(page, limit) {
        if (!report) {
          const query: Record<string, unknown> = {};
          if (args.filterType) query.filterType = args.filterType;
          if (args.slaHours !== undefined) query.slaHours = String(args.slaHours);
          if (args.departmentId) query.departmentId = args.departmentId;
          if (args.search) query.search = args.search;
          if (args.sortOrder) query.sortOrder = args.sortOrder;
          report = await lateAssignmentReportService(principal.authUser, query);
        }
        const data = report.data ?? {};
        const items: any[] = data.items ?? [];
        const summary = data.summary ?? {};
        return {
          rows: pageOf(items, page, limit),
          total: items.length,
          extra: {
            summary: {
              totalLate: num(summary.totalLate),
              overdueCount: num(summary.overdueCount),
              avgHoldingHours: num(summary.avgHoldingHours),
              affectedDepartmentsCount: num(summary.affectedDepartmentsCount),
              unsyncedCount: num(summary.unsyncedCount),
              lastSyncedAt: iso(summary.lastSyncedAt),
            },
            departmentSummary: (data.departmentSummary ?? []).map((row: any) => ({
              departmentId: row.departmentId || null,
              departmentName: officeText(row.departmentName),
              leader: leaderOf(null, row.leaderName, row.departmentName),
              total: num(row.total),
              overdueCount: num(row.overdueCount),
              avgHoldingHours: num(row.avgHoldingHours),
            })),
            leaderSummary: (data.leaderSummary ?? []).map((row: any) => ({
              leader: leaderOf(row.leaderUserId, row.leaderName, row.departmentName),
              departmentName: officeText(row.departmentName),
              total: num(row.total),
              overdueCount: num(row.overdueCount),
              avgHoldingHours: num(row.avgHoldingHours),
            })),
            generatedAt: iso(report.meta?.generatedAt),
          },
        };
      },
    });
  },
});
