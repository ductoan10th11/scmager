import { z } from 'zod';
import {
  dashboardDeadlinesService,
  dashboardSummaryService,
  dashboardWorkloadService,
} from '../../services/dashboard.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, officeText, untrusted, untrustedSchema } from '../untrusted';
import { usernamesOf } from './documents';
import { READ_ANNOTATIONS, iso, num, objectIdOrNull, plain, sourceLimitShape } from './common';

/**
 * `get_dashboard_summary`, `get_workload`, `get_deadlines` (tool-catalog
 * "Đọc"): the three dashboard services with the caller's `AuthUser`, as the
 * web dashboard calls them (no arguments). Their hard caps are reported:
 * documents are read up to 2 000, workload up to 200 people, each deadline
 * list up to 10 rows.
 */

/** `documentsFor` in dashboard.service reads at most this many documents. */
export const DASHBOARD_DOCUMENT_LIMIT = 2_000;
/** `dashboardWorkloadService` reads at most this many people. */
export const WORKLOAD_USER_LIMIT = 200;
/** `dashboardDeadlinesService` returns at most this many rows per list. */
export const DEADLINE_LIST_LIMIT = 10;

// ---------------------------------------------------------------------------
// get_dashboard_summary
// ---------------------------------------------------------------------------

const summaryOutput = z.object({
  workDeclarations: z.object({
    total: z.number().int(),
    draft: z.number().int(),
    pendingApproval: z.number().int(),
    returned: z.number().int(),
    approved: z.number().int(),
    overdue: z.number().int(),
    dueSoon: z.number().int(),
    today: z.number().int(),
  }),
  documents: z.object({
    total: z.number().int(),
    monthly: z.number().int(),
    pending: z.number().int(),
    completed: z.number().int(),
    overdue: z.number().int(),
    unassigned: z.number().int(),
    ...sourceLimitShape,
  }),
});

/** Projection of `dashboardSummaryService(...).data`; the caller's role (already in whoami) is not repeated. */
export const projectDashboardSummary = (data: any): z.infer<typeof summaryOutput> => {
  const tasks = data?.tasks ?? {};
  const documents = data?.documents ?? {};
  return {
    workDeclarations: {
      total: num(tasks.total),
      draft: num(tasks.todo),
      pendingApproval: num(tasks.pendingReview),
      returned: num(tasks.revisionRequested),
      approved: num(tasks.done),
      overdue: num(tasks.overdue),
      dueSoon: num(tasks.dueSoon),
      today: num(tasks.today),
    },
    documents: {
      total: num(documents.total),
      monthly: num(documents.monthly),
      pending: num(documents.pending),
      completed: num(documents.completed),
      overdue: num(documents.overdue),
      unassigned: num(documents.unassigned),
      sourceLimit: DASHBOARD_DOCUMENT_LIMIT,
      sourceLimitReached: num(documents.total) >= DASHBOARD_DOCUMENT_LIMIT,
    },
  };
};

export const getDashboardSummaryTool = defineTool({
  name: 'get_dashboard_summary',
  title: 'Tổng quan điều hành',
  description:
    'Số liệu tổng quan như trang Tổng quan của eWork, trong phạm vi quyền của người dùng: khai báo công việc '
    + '(nháp, chờ duyệt, trả lại, đã duyệt, quá hạn, sắp đến hạn trong 24 giờ, trong hôm nay) và nhiệm vụ văn bản đến '
    + '(tổng, trong tháng, đang xử lý, đã hoàn thành, quá hạn, chưa giao). eWork chỉ đọc tối đa 2 000 văn bản; '
    + 'sourceLimitReached = true nghĩa là số liệu văn bản có thể thiếu.',
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({}),
  outputSchema: summaryOutput,
  async execute(_args, principal) {
    const result: any = await dashboardSummaryService(principal.authUser);
    return projectDashboardSummary(result.data);
  },
});

// ---------------------------------------------------------------------------
// Shared document item (documentItem of dashboard.service)
// ---------------------------------------------------------------------------

const DashboardDocumentSchema = z.object({
  id: z.string(),
  soKyHieu: z.string(),
  dueAt: z.string().nullable(),
  point: z.number().nullable(),
  status: z.string(),
  assignee: PersonRefSchema.nullable(),
  updatedAt: z.string().nullable(),
  untrusted: untrustedSchema(['subject'] as const),
  truncated: z.boolean().optional(),
});

/** eOffice logins on the document's routing, stripped from names and `untrusted` text. */
const usernamesOfProcessing = (processing: unknown) => usernamesOf({ statusSync: { processing } });

const projectDashboardDocument = (item: any): z.infer<typeof DashboardDocumentSchema> => {
  const owner = item?.currentAssignee ?? {};
  const usernames = usernamesOfProcessing(item?.processing);
  return {
    id: String(item?._id ?? ''),
    soKyHieu: officeText(item?.soKyHieu, usernames, { keepGroups: true }),
    dueAt: iso(item?.deadline),
    point: typeof item?.point === 'number' && Number.isFinite(item.point) ? item.point : null,
    status: String(item?.status ?? ''),
    assignee: owner.fullName || owner.id
      ? personRef({ userId: owner.id, fullName: owner.fullName, departmentName: owner.departmentName || null }, { usernames })
      : null,
    updatedAt: iso(item?.updatedAt),
    untrusted: untrusted({ subject: item?.trichYeu }, usernames),
  };
};

// ---------------------------------------------------------------------------
// get_workload
// ---------------------------------------------------------------------------

const WorkloadRowSchema = z.object({
  person: PersonRefSchema,
  workDeclarations: z.object({
    total: z.number().int(),
    draft: z.number().int(),
    returned: z.number().int(),
    pendingApproval: z.number().int(),
    approved: z.number().int(),
    overdue: z.number().int(),
  }),
  documents: z.object({
    total: z.number().int(),
    current: z.number().int(),
    processed: z.number().int(),
    overdue: z.number().int(),
  }),
  /** Up to 3 open documents of this person (service rule). */
  currentDocuments: z.array(DashboardDocumentSchema),
});

const projectWorkloadRow = (row: any): z.infer<typeof WorkloadRowSchema> => {
  const user = row?.user ?? {};
  return {
    person: personRef({ _id: user._id, fullName: user.fullName, department: user.department })
      ?? { id: objectIdOrNull(user._id), fullName: '', position: null, departmentName: null },
    workDeclarations: {
      total: num(row.total),
      draft: num(row.todo),
      returned: num(row.inProgress),
      pendingApproval: num(row.pendingReview),
      approved: num(row.done),
      overdue: num(row.overdue),
    },
    documents: {
      total: num(row.documentTotal),
      current: num(row.documentsCurrent),
      processed: num(row.documentsProcessed),
      overdue: num(row.documentsOverdue),
    },
    currentDocuments: (row.currentDocuments ?? []).map(projectDashboardDocument),
  };
};

const workloadInput = z.strictObject({
  limit: limitSchema.optional().describe(`Số người mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
  cursor: cursorSchema.optional().describe('nextCursor của trang trước.'),
});

const workloadOutput = z.object({
  items: listItemsSchema(WorkloadRowSchema),
  ...listMetaShape,
  ...sourceLimitShape,
});

export const getWorkloadTool = defineTool({
  name: 'get_workload',
  title: 'Khối lượng công việc theo người',
  description:
    'Khối lượng công việc của từng người trong phạm vi quyền (như bảng khối lượng trên trang Tổng quan): '
    + 'khai báo công việc theo trạng thái, nhiệm vụ văn bản đang xử lý/đã xử lý/quá hạn và tối đa 3 văn bản đang mở. '
    + 'Chuyên viên chỉ thấy chính mình, trưởng phòng thấy phòng mình. eWork đọc tối đa 200 người '
    + '(sourceLimitReached = true nghĩa là có thể còn người chưa được liệt kê). Phân trang bằng nextCursor. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: workloadInput,
  outputSchema: workloadOutput,
  async execute(args, principal) {
    let rows: any[] | null = null;
    return offsetList({
      principal,
      tool: 'get_workload',
      args,
      project: projectWorkloadRow,
      async fetch(page, limit) {
        rows ??= ((await dashboardWorkloadService(principal.authUser)) as any).data as any[];
        return {
          rows: rows.slice((page - 1) * limit, page * limit),
          total: rows.length,
          extra: { sourceLimit: WORKLOAD_USER_LIMIT, sourceLimitReached: rows.length >= WORKLOAD_USER_LIMIT },
        };
      },
    });
  },
});

// ---------------------------------------------------------------------------
// get_deadlines
// ---------------------------------------------------------------------------

const DeadlineWorkSchema = z.object({
  id: z.string(),
  status: z.string(),
  workStartAt: z.string().nullable(),
  dueAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
  owner: PersonRefSchema.nullable(),
  departmentName: z.string().nullable(),
  currentApprover: PersonRefSchema.nullable(),
  untrusted: untrustedSchema(['title'] as const),
  truncated: z.boolean().optional(),
});

const projectDeadlineWork = (value: any): z.infer<typeof DeadlineWorkSchema> => {
  const work = plain(value);
  const departmentName = work?.department && typeof work.department === 'object' && typeof work.department.name === 'string'
    ? work.department.name
    : null;
  return {
    id: String(work?._id ?? ''),
    status: String(work?.status ?? ''),
    workStartAt: iso(work?.workStartAt),
    dueAt: iso(work?.workEndAt),
    submittedAt: iso(work?.approval?.submittedAt),
    owner: personRef(work?.createdBy, { departmentName }),
    departmentName,
    currentApprover: personRef(work?.approval?.currentApprover),
    untrusted: untrusted({ title: work?.title }),
  };
};

/** A capped list: `total` when the same count exists in the summary service, else null; `hasMore` when rows were cut. */
const cappedList = <T extends z.ZodTypeAny>(item: T) => z.object({
  items: z.array(item),
  total: z.number().int().nullable(),
  hasMore: z.boolean(),
});

const capped = <T>(items: T[], total: number | null) => ({
  items,
  total,
  hasMore: total === null ? items.length >= DEADLINE_LIST_LIMIT : total > items.length,
});

const deadlinesOutput = z.object({
  listLimit: z.number().int(),
  workDeclarations: z.object({
    overdue: cappedList(DeadlineWorkSchema),
    dueSoon: cappedList(DeadlineWorkSchema),
    today: cappedList(DeadlineWorkSchema),
    pendingApproval: cappedList(DeadlineWorkSchema),
  }),
  documents: z.object({
    overdue: cappedList(DashboardDocumentSchema),
    dueSoon: cappedList(DashboardDocumentSchema),
    current: cappedList(DashboardDocumentSchema),
  }),
});

export const getDeadlinesTool = defineTool({
  name: 'get_deadlines',
  title: 'Hạn xử lý sắp tới và quá hạn',
  description:
    'Các danh sách hạn như trang Tổng quan của eWork, trong phạm vi quyền: khai báo công việc quá hạn, sắp đến hạn '
    + 'trong 24 giờ, đến hạn hôm nay, đang chờ duyệt; nhiệm vụ văn bản quá hạn, sắp đến hạn, đang mở (theo hạn gần nhất). '
    + 'Mỗi danh sách eWork chỉ lấy tối đa 10 dòng: "total" là tổng số thật khi biết (null nếu không có), '
    + '"hasMore" = true nghĩa là còn dòng không hiện ra. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({}),
  outputSchema: deadlinesOutput,
  async execute(_args, principal) {
    // The summary service counts the same filters, which gives the real totals of four lists.
    const [deadlines, summary]: any[] = await Promise.all([
      dashboardDeadlinesService(principal.authUser),
      dashboardSummaryService(principal.authUser),
    ]);
    const data = deadlines.data ?? {};
    const tasks = summary.data?.tasks ?? {};
    const documents = summary.data?.documents ?? {};
    const work = (rows: any[]) => (rows ?? []).map(projectDeadlineWork);
    const docs = (rows: any[]) => (rows ?? []).map(projectDashboardDocument);
    return {
      listLimit: DEADLINE_LIST_LIMIT,
      workDeclarations: {
        overdue: capped(work(data.overdueTasks), num(tasks.overdue)),
        dueSoon: capped(work(data.dueSoonTasks), num(tasks.dueSoon)),
        today: capped(work(data.todayTasks), null),
        pendingApproval: capped(work(data.pendingReviewTasks), num(tasks.pendingReview)),
      },
      documents: {
        overdue: capped(docs(data.overdueDocuments), num(documents.overdue)),
        dueSoon: capped(docs(data.dueSoonDocuments), null),
        current: capped(docs(data.currentDocuments), null),
      },
    };
  },
});
