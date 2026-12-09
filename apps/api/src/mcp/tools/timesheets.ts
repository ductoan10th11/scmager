import { z } from 'zod';
import { TIMESHEET_STATUSES } from '../../models/enums';
import { getDepartmentTimesheetsService, getMyTimesheetService } from '../../services/timesheet.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { DAY_INPUT, READ_ANNOTATIONS, iso, num, objectIdOrNull, plain, vietnamToday } from './common';

/**
 * `get_my_timesheet` and `get_department_timesheets` (tool-catalog "Đọc"):
 * `getMyTimesheetService` (specialists only) and
 * `getDepartmentTimesheetsService` (department leaders only, their
 * department) with the caller's `AuthUser`, as the web controller calls them.
 * Timesheet dates are Vietnam calendar days (`YYYY-MM-DD`).
 */

const EntrySchema = z.object({
  id: z.string().nullable(),
  status: z.string(),
  startAt: z.string().nullable(),
  endAt: z.string().nullable(),
  estimatedMinutes: z.number(),
  actualMinutes: z.number(),
  taskId: z.string().nullable(),
  untrusted: untrustedSchema(['title', 'note'] as const),
  truncated: z.boolean().optional(),
});

export const TimesheetSchema = z.object({
  id: z.string(),
  date: z.string(),
  status: z.string(),
  person: PersonRefSchema.nullable(),
  capacityMinutes: z.number(),
  totalEstimatedMinutes: z.number(),
  totalActualMinutes: z.number(),
  submittedAt: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  reviewedBy: PersonRefSchema.nullable(),
  entries: z.array(EntrySchema),
  untrusted: untrustedSchema(['reviewNote'] as const),
  truncated: z.boolean().optional(),
});

/** Whitelist projection of one populated timesheet. */
export const projectTimesheet = (value: any): z.infer<typeof TimesheetSchema> => {
  const sheet = plain(value);
  const departmentName = sheet.department && typeof sheet.department === 'object' && typeof sheet.department.name === 'string'
    ? sheet.department.name
    : null;
  return {
    id: String(sheet._id),
    date: String(sheet.date ?? ''),
    status: String(sheet.status ?? ''),
    person: personRef(sheet.user, { departmentName }),
    capacityMinutes: num(sheet.capacityMinutes),
    totalEstimatedMinutes: num(sheet.totalEstimatedMinutes),
    totalActualMinutes: num(sheet.totalActualMinutes),
    submittedAt: iso(sheet.submittedAt),
    reviewedAt: iso(sheet.reviewedAt),
    reviewedBy: personRef(sheet.reviewedBy),
    entries: (sheet.entries ?? []).map((entry: any) => ({
      id: objectIdOrNull(entry?._id),
      status: String(entry?.status ?? ''),
      startAt: iso(entry?.startAt),
      endAt: iso(entry?.endAt),
      estimatedMinutes: num(entry?.estimatedMinutes),
      actualMinutes: num(entry?.actualMinutes),
      taskId: objectIdOrNull(entry?.task),
      untrusted: untrusted({ title: entry?.title, note: entry?.note }),
    })),
    untrusted: untrusted({ reviewNote: sheet.reviewNote }),
  };
};

export const getMyTimesheetTool = defineTool({
  name: 'get_my_timesheet',
  title: 'Chấm công của tôi',
  description:
    'Bảng chấm công một ngày của chính người dùng (chỉ chuyên viên, như trên web): trạng thái, thời lượng dự kiến/thực tế, '
    + 'các dòng công việc. Không truyền ngày thì lấy hôm nay theo giờ Việt Nam; chưa có bảng thì "timesheet": null. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  roles: ['SPECIALIST', 'SUPERVISOR'],
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    date: DAY_INPUT.optional().describe('Ngày chấm công YYYY-MM-DD (giờ Việt Nam); mặc định hôm nay.'),
  }),
  outputSchema: z.object({ date: z.string(), timesheet: TimesheetSchema.nullable() }),
  async execute(args, principal) {
    const date = args.date ?? vietnamToday();
    const result: any = await getMyTimesheetService(principal.authUser, { date });
    return { date, timesheet: result.data ? projectTimesheet(result.data) : null };
  },
});

export const getDepartmentTimesheetsTool = defineTool({
  name: 'get_department_timesheets',
  title: 'Chấm công của phòng',
  description:
    'Bảng chấm công của các thành viên trong phòng của trưởng phòng (chỉ trưởng phòng, như trên web), mới nhất trước; '
    + 'lọc theo ngày (YYYY-MM-DD, giờ Việt Nam) và trạng thái. Phân trang bằng nextCursor. ' + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  roles: ['DEPARTMENT_LEADER'],
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    date: DAY_INPUT.optional().describe('Chỉ ngày này (YYYY-MM-DD, giờ Việt Nam).'),
    status: z.enum(TIMESHEET_STATUSES).optional(),
    limit: limitSchema.optional().describe(`Số bảng mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
    cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
  }),
  outputSchema: z.object({ items: listItemsSchema(TimesheetSchema), ...listMetaShape }),
  async execute(args, principal) {
    return offsetList({
      principal,
      tool: 'get_department_timesheets',
      args,
      project: projectTimesheet,
      async fetch(page, limit) {
        const query: Record<string, unknown> = { page: String(page), limit: String(limit) };
        if (args.date) query.date = args.date;
        if (args.status) query.status = args.status;
        const result: any = await getDepartmentTimesheetsService(principal.authUser, query);
        return { rows: result.data, total: result.pagination.total };
      },
    });
  },
});
