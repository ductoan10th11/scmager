import { z } from 'zod';
import { listLeadershipAssessmentsService } from '../../services/leadership-assessment.service';
import { performanceOverviewService } from '../../services/performance.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, officeTextOrNull, untrusted, untrustedSchema } from '../untrusted';
import { PERIOD_INPUT, READ_ANNOTATIONS, idOf, iso, num, numberOrNull, officeIso, vietnamThisPeriod } from './common';

/**
 * `get_kpi_overview` and `list_leadership_assessments` (tool-catalog "Đọc"):
 * `performanceOverviewService` and `listLeadershipAssessmentsService` with
 * the caller's `AuthUser` and period, as the KPI page calls them. People are
 * `PersonRef` (no email, username or role); the document rows of the
 * overview are paged here.
 */

const LeadershipSchema = z.object({
  fieldResultScore: z.number().nullable(),
  executionScore: z.number().nullable(),
  cohesionScore: z.number().nullable(),
  ratedAt: z.string().nullable(),
  untrusted: untrustedSchema(['note'] as const),
  truncated: z.boolean().optional(),
});

const AssigneeSchema = z.object({
  person: PersonRefSchema,
  totalPoint: z.number(),
  monthlyKpi: z.number(),
  pendingPoint: z.number(),
  projectedPoint: z.number(),
  documentCount: z.number().int(),
  completedDocumentCount: z.number().int(),
  inProgressDocumentCount: z.number().int(),
  overdueDocumentCount: z.number().int(),
  lateWorkingDays: z.number(),
  reviewDocumentCount: z.number().int(),
  /** Department-leader rows add their department's totals; these are the leader's own figures. */
  ownMonthlyKpi: z.number().nullable(),
  ownDocumentCount: z.number().int().nullable(),
  departmentMemberCount: z.number().int().nullable(),
  leadership: LeadershipSchema.nullable(),
});

const KpiDocumentSchema = z.object({
  id: z.string(),
  source: z.string(),
  soKyHieu: z.string(),
  product: z.string().nullable(),
  priority: z.string().nullable(),
  receivedAt: z.string().nullable(),
  dueAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  completed: z.boolean(),
  status: z.string(),
  point: z.number(),
  reworkCount: z.number(),
  creditedPoint: z.number(),
  lateWorkingDays: z.number(),
  kpiEligible: z.boolean().nullable(),
  reviewSection: z.boolean(),
  notRequiredStatus: z.string().nullable(),
  owner: PersonRefSchema.nullable(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

const SummarySchema = z.object({
  totalDocuments: z.number().int(),
  completedDocuments: z.number().int(),
  inProgressDocuments: z.number().int(),
  overdueDocuments: z.number().int(),
  totalPoint: z.number(),
  pendingPoint: z.number(),
  projectedPoint: z.number(),
  lateWorkingDays: z.number(),
  unmappedDocuments: z.number().int(),
  reviewDocumentCount: z.number().int(),
});

const userRef = (user: any) => personRef({
  _id: user?.id ?? user?._id,
  fullName: user?.fullName,
  position: user?.position,
  department: user?.department,
});

export const projectKpiAssignee = (row: any): z.infer<typeof AssigneeSchema> => ({
  person: userRef(row.user) ?? { id: null, fullName: '', position: null, departmentName: null },
  totalPoint: num(row.totalPoint),
  monthlyKpi: num(row.monthlyKpi),
  pendingPoint: num(row.pendingPoint),
  projectedPoint: num(row.projectedPoint),
  documentCount: num(row.documentCount),
  completedDocumentCount: num(row.completedDocumentCount),
  inProgressDocumentCount: num(row.inProgressDocumentCount),
  overdueDocumentCount: num(row.overdueDocumentCount),
  lateWorkingDays: num(row.lateWorkingDays),
  reviewDocumentCount: num(row.reviewDocumentCount),
  ownMonthlyKpi: numberOrNull(row.ownMonthlyKpi),
  ownDocumentCount: numberOrNull(row.ownDocumentCount),
  departmentMemberCount: numberOrNull(row.departmentMemberCount),
  leadership: row.leadership
    ? {
        fieldResultScore: numberOrNull(row.leadership.fieldResultScore),
        executionScore: numberOrNull(row.leadership.executionScore),
        cohesionScore: numberOrNull(row.leadership.cohesionScore),
        ratedAt: iso(row.leadership.ratedAt),
        untrusted: untrusted({ note: row.leadership.note }),
      }
    : null,
});

export const projectKpiDocument = (row: any): z.infer<typeof KpiDocumentSchema> => ({
  id: String(row.id),
  source: String(row.source ?? ''),
  soKyHieu: officeText(row.soKyHieu, [], { keepGroups: true }),
  product: typeof row.product === 'string' ? row.product : null,
  priority: typeof row.doKhan === 'string' ? officeTextOrNull(row.doKhan) : null,
  receivedAt: officeIso(row.ngayDen),
  dueAt: iso(row.deadline),
  completedAt: iso(row.completedAt),
  completed: row.completed === true,
  status: String(row.status ?? ''),
  point: num(row.point),
  reworkCount: num(row.reworkCount),
  creditedPoint: num(row.creditedPoint),
  lateWorkingDays: num(row.lateWorkingDays),
  kpiEligible: typeof row.kpiEligible === 'boolean' ? row.kpiEligible : null,
  reviewSection: row.reviewSection === true,
  notRequiredStatus: typeof row.notRequired?.status === 'string' ? row.notRequired.status : null,
  owner: row.owner ? userRef(row.owner) : null,
  untrusted: untrusted({ subject: row.trichYeu }),
});

export const getKpiOverviewTool = defineTool({
  name: 'get_kpi_overview',
  title: 'Tổng quan KPI',
  description:
    'KPI theo tháng như trang Hiệu suất của eWork, trong phạm vi quyền (chuyên viên: của mình; trưởng phòng: phòng mình; '
    + 'lãnh đạo: cả tổ chức): tổng hợp điểm, từng người (điểm đã tính, điểm chờ, số nhiệm vụ, quá hạn, ngày trễ, '
    + 'điểm lãnh đạo cho trưởng phòng) và danh sách nhiệm vụ/sản phẩm tính KPI (items, phân trang bằng nextCursor). '
    + 'Không xuất file. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    period: PERIOD_INPUT.optional().describe('Tháng YYYY-MM (giờ Việt Nam); mặc định tháng hiện tại.'),
    limit: limitSchema.optional().describe(`Số nhiệm vụ mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
    cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên period.'),
  }),
  outputSchema: z.object({
    period: z.string(),
    summary: SummarySchema,
    assignees: z.array(AssigneeSchema),
    items: listItemsSchema(KpiDocumentSchema),
    ...listMetaShape,
  }),
  async execute(args, principal) {
    let overview: any = null;
    return offsetList({
      principal,
      tool: 'get_kpi_overview',
      args,
      project: projectKpiDocument,
      async fetch(page, limit) {
        overview ??= (await performanceOverviewService(principal.authUser, args.period ? { period: args.period } : {}) as any).data;
        const documents: any[] = overview.documents ?? [];
        const summary = overview.summary ?? {};
        return {
          rows: documents.slice((page - 1) * limit, page * limit),
          total: documents.length,
          extra: {
            period: String(overview.period),
            summary: {
              totalDocuments: num(summary.totalDocuments),
              completedDocuments: num(summary.completedDocuments),
              inProgressDocuments: num(summary.inProgressDocuments),
              overdueDocuments: num(summary.overdueDocuments),
              totalPoint: num(summary.totalPoint),
              pendingPoint: num(summary.pendingPoint),
              projectedPoint: num(summary.projectedPoint),
              lateWorkingDays: num(summary.lateWorkingDays),
              unmappedDocuments: num(summary.unmappedDocuments),
              reviewDocumentCount: num(summary.reviewDocumentCount),
            },
            assignees: (overview.assignees ?? []).map(projectKpiAssignee),
          },
        };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// list_leadership_assessments
// ---------------------------------------------------------------------------

export const AssessmentSchema = z.object({
  id: z.string(),
  period: z.string(),
  person: PersonRefSchema.nullable(),
  fieldResultScore: z.number().nullable(),
  executionScore: z.number().nullable(),
  cohesionScore: z.number().nullable(),
  ratedBy: PersonRefSchema.nullable(),
  ratedAt: z.string().nullable(),
  untrusted: untrustedSchema(['note'] as const),
  truncated: z.boolean().optional(),
});

export const projectAssessment = (item: any): z.infer<typeof AssessmentSchema> => ({
  id: idOf(item),
  period: String(item.period ?? ''),
  person: personRef(item.user),
  fieldResultScore: numberOrNull(item.fieldResultScore),
  executionScore: numberOrNull(item.executionScore),
  cohesionScore: numberOrNull(item.cohesionScore),
  ratedBy: personRef(item.ratedBy),
  ratedAt: iso(item.ratedAt),
  untrusted: untrusted({ note: item.note }),
});

export const listLeadershipAssessmentsTool = defineTool({
  name: 'list_leadership_assessments',
  title: 'Đánh giá tiêu chí lãnh đạo',
  description:
    'Điểm ba tiêu chí lãnh đạo (kết quả lĩnh vực, tổ chức thực hiện, đoàn kết; thang 0–1) của trưởng phòng trong một tháng, '
    + 'như trang Hiệu suất: lãnh đạo xã/chánh văn phòng thấy cả tổ chức, trưởng phòng chỉ thấy của mình. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  roles: ['ADMIN', 'OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'],
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    period: PERIOD_INPUT.optional().describe('Tháng YYYY-MM (giờ Việt Nam); mặc định tháng hiện tại.'),
  }),
  outputSchema: z.object({ period: z.string(), items: z.array(AssessmentSchema), total: z.number().int() }),
  async execute(args, principal) {
    const period = args.period ?? vietnamThisPeriod();
    const result: any = await listLeadershipAssessmentsService(principal.authUser, { period });
    const items = (result.data ?? []).map(projectAssessment);
    return { period, items, total: items.length };
  },
});
