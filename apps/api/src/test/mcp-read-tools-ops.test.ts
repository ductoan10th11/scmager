import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.MCP_CURSOR_SECRET = 'mcp-read-tools-ops-test-cursor-secret-0123456789';

import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { DocumentResultLinkModel } from '../models/document-result-link.model';
import { LeadershipAssessmentModel } from '../models/leadership-assessment.model';
import { NotificationModel } from '../models/notification.model';
import { OfficeDocumentContextModel } from '../models/office-document-context.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { TimesheetModel } from '../models/timesheet.model';
import { UserModel } from '../models/user.model';
import { WorkDeclarationModel } from '../models/work-declaration.model';
import { DATE_INPUT_PATTERN, vietnamFromInstant, vietnamInputRange, vietnamToInstant } from '../mcp/dates';
import { scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, visibleTools, type ToolDefinition } from '../mcp/registry';
import { dispatchTool } from '../mcp/server';
import { getAuditTrailTool } from '../mcp/tools/audit-trail';
import { DEADLINE_LIST_LIMIT, getDashboardSummaryTool, getDeadlinesTool, getWorkloadTool, projectDashboardSummary } from '../mcp/tools/dashboard';
import { getKpiOverviewTool, listLeadershipAssessmentsTool } from '../mcp/tools/kpi';
import { getUnreadCountTool, listNotificationsTool } from '../mcp/tools/notifications';
import { getLateAssignmentsTool, getOverdueReportTool } from '../mcp/tools/reports';
import { listResultLinksTool, resolveResultLinkTool } from '../mcp/tools/result-links';
import { getDepartmentTimesheetsTool, getMyTimesheetTool } from '../mcp/tools/timesheets';
import { userRepository } from '../repositories/user.repository';
import { listAuditLogsForEntityService } from '../services/audit-log.service';
import { dashboardDeadlinesService, dashboardSummaryService, dashboardWorkloadService } from '../services/dashboard.service';
import { listDocumentResultLinksService, resolveDocumentResultLinkService } from '../services/document-result-link.service';
import { lateAssignmentReportService } from '../services/late-assignment-report.service';
import { listLeadershipAssessmentsService } from '../services/leadership-assessment.service';
import { getUnreadCountService, listNotificationsService } from '../services/notification.service';
import { normalizeOfficeDocumentSymbol } from '../services/office-document-completion.service';
import { overdueOfficeDocumentReportService } from '../services/office-document-report.service';
import { performanceOverviewService } from '../services/performance.service';
import { getDepartmentTimesheetsService, getMyTimesheetService } from '../services/timesheet.service';
import { vietnamDateKey, vietnamPeriodKey } from '../services/work-policy.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { runWithRequestContext } from '../utils/request-context';
import { useMongoReplSet } from './helpers/mongo-rs';

// Story 8.10: read tools for dashboard, reports, timesheets, notifications,
// result links, KPI and the audit trail. Parity with the web services per
// tool × role on RS fixtures with leak bait, out-of-scope errors equal to the
// web, service caps (hasMore/total), +07:00 date inputs and outputs, the deny
// scanner on every tool, and `via` of audit entries written in MCP context.

const rs = useMongoReplSet();

const ROLES = ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] as const;

const STORY_TOOLS = [
  'get_dashboard_summary', 'get_workload', 'get_deadlines', 'get_overdue_report', 'get_late_assignments',
  'get_my_timesheet', 'get_department_timesheets', 'list_notifications', 'get_unread_count', 'list_result_links',
  'resolve_result_link', 'get_kpi_overview', 'list_leadership_assessments', 'get_audit_trail',
];

/** Values seeded into the fixtures that must never reach Claude. */
const SECRETS = [
  'chanhvp.xa', 'ldxa.chutich', 'tp.truongphong', 'cvmot.tp', 'cvhai.vh', 'xab.user', 'tp1.eoffice', 'cv1.eoffice',
  '@ubnd-xa-a.gov.vn', '@xa-b.gov.vn', 'cdn.example.vn', '0912345678', 'eoffice.langson.gov.vn', 'tailieu.example.vn',
  'lienhe@', '10.1.2.3', 'fe80::7', 'Mozilla', 'https://', 'http://', 'dedupe-secret',
];

const VN_TODAY = vietnamDateKey(new Date());
const VN_PERIOD = vietnamPeriodKey(new Date());
const officeDay = (key: string) => key.split('-').reverse().join('/');

const seed = async () => {
  await rs.reset();
  const roles = await RoleModel.create([
    { code: 'ADMIN', name: 'Quản trị', level: 0 },
    { code: 'OFFICE_CHIEF', name: 'Chánh văn phòng', level: 1 },
    { code: 'COMMUNE_LEADER', name: 'Lãnh đạo xã', level: 2 },
    { code: 'DEPARTMENT_LEADER', name: 'Trưởng phòng', level: 3 },
    { code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
  ]);
  const roleId = (code: string) => roles.find((role: any) => role.code === code)!._id;
  const [orgA, orgB] = await OrganizationModel.create([
    { name: 'UBND Xã A', code: 'XA-A', type: 'COMMUNE' },
    { name: 'UBND Xã B', code: 'XA-B', type: 'COMMUNE' },
  ]);
  const [tuPhap, vanHoa, deptB] = await DepartmentModel.create([
    { organization: orgA._id, name: 'Phòng Tư pháp', code: 'TP' },
    { organization: orgA._id, name: 'Phòng Văn hóa', code: 'VH' },
    { organization: orgB._id, name: 'Phòng B', code: 'PB' },
  ]);
  const makeUser = async (username: string, fullName: string, role: string, organization: any, department: any, position: string) => {
    const user = await UserModel.create({
      username,
      fullName,
      email: `${username}@${organization === orgB._id ? 'xa-b.gov.vn' : 'ubnd-xa-a.gov.vn'}`,
      phone: '0912345678',
      avatarUrl: `https://cdn.example.vn/${username}.png`,
      role: roleId(role),
      organization,
      department,
      position,
      status: 'ACTIVE',
    });
    const authUser = toAuthUser(await userRepository.findAuthById(String(user._id)))!;
    return { id: String(user._id), authUser, fullName };
  };
  const chief = await makeUser('chanhvp.xa', 'Phạm Chánh', 'OFFICE_CHIEF', orgA._id, null, 'Chánh Văn phòng');
  const communeLeader = await makeUser('ldxa.chutich', 'Lê Chủ Tịch', 'COMMUNE_LEADER', orgA._id, null, 'Chủ tịch UBND xã');
  const deptLeader = await makeUser('tp.truongphong', 'Trần Trưởng Phòng', 'DEPARTMENT_LEADER', orgA._id, tuPhap._id, 'Trưởng phòng Tư pháp');
  const sp1 = await makeUser('cvmot.tp', 'Chuyên Viên Một', 'SPECIALIST', orgA._id, tuPhap._id, 'Chuyên viên pháp chế');
  const sp2 = await makeUser('cvhai.vh', 'Chuyên Viên Hai', 'SPECIALIST', orgA._id, vanHoa._id, 'Chuyên viên văn hóa');
  const otherOrg = await makeUser('xab.user', 'Người Xã B', 'SPECIALIST', orgB._id, deptB._id, 'Chuyên viên');
  await DepartmentModel.updateOne({ _id: tuPhap._id }, { $set: { leader: deptLeader.id } });

  // --- office documents ---------------------------------------------------
  let sequence = 0;
  const doc = async (organization: any, pageType: string, observation: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    sequence += 1;
    const created = await OfficeDocumentContextModel.create({
      organizationId: organization,
      sourceHost: 'eoffice.langson.gov.vn',
      pageType,
      externalDocumentId: `EXT-${sequence}`,
      normalizedSoKyHieu: normalizeOfficeDocumentSymbol(String(observation.soKyHieu ?? '')),
      sourceUrl: `https://eoffice.langson.gov.vn/doc/${sequence}`,
      observedAt: new Date(Date.UTC(2026, 10, 1, 1, sequence)),
      observation: { available: true, modalOpen: false, ...observation },
      ...extra,
    });
    return String(created._id);
  };
  const assignedTo = (user: { id: string; fullName: string }, department: any) => ({
    management: { assignment: { userId: user.id, fullName: user.fullName, departmentId: department._id, departmentName: department.name }, assignmentMode: 'MANUAL' },
  });
  // Free text never carries a login here: untrusted text only strips logins known for the record (8.9).
  const bait = 'tại https://tailieu.example.vn/a, gửi lienhe@ubnd-xa-a.gov.vn, máy 10.1.2.3';
  const docs = {
    sp1Task: await doc(orgA._id, 'incoming', {
      soKyHieu: '101/UBND-VP', subject: `Kế hoạch dịch vụ công ${bait}`, receivedDate: '02/11/2026', dueDate: '20/12/2099',
      recipients: [{ userId: 'cv1.eoffice', fullName: 'Chuyên Viên Một', department: 'Phòng Tư pháp', role: 'main', entityType: 'person' }],
    }, assignedTo(sp1, tuPhap)),
    sp1DueToday: await doc(orgA._id, 'incoming', { soKyHieu: '102/UBND-VP', subject: 'Báo cáo hạn hôm nay', receivedDate: '01/11/2026', dueDate: officeDay(VN_TODAY) }, assignedTo(sp1, tuPhap)),
    sp2Overdue: await doc(orgA._id, 'incoming', { soKyHieu: '103/UBND-VH', subject: `Lễ hội ${bait}`, receivedDate: '01/10/2020', dueDate: '05/10/2020' }, assignedTo(sp2, vanHoa)),
    late: await doc(orgA._id, 'incoming', { soKyHieu: '104/UBND-TP', subject: `Rà soát ${bait}`, receivedDate: '01/11/2026', dueDate: '30/12/2099', priority: 'Khẩn' }, {
      management: { assignment: { departmentId: tuPhap._id, departmentName: tuPhap.name } },
      statusSync: {
        status: 'IN_PROGRESS',
        lastSyncedAt: new Date(Date.UTC(2026, 10, 2, 3)),
        trackLogs: [{ id: 'TL-1', sequence: 1, sender: { username: 'vanthu.xa', fullName: 'Văn thư xã' }, receiver: { username: 'tp1.eoffice', fullName: 'Trần Trưởng Phòng' }, action: 'Chuyển tới', comment: bait, receivedAt: '01/11/2026 08:00' }],
        processing: { currentAssignee: { userId: deptLeader.id, username: 'tp1.eoffice', fullName: 'Trần Trưởng Phòng (tp1.eoffice)', roleCode: 'DEPARTMENT_LEADER', assignedAt: '01/11/2026 08:00' } },
      },
    }),
    sp1Product: await doc(orgA._id, 'outgoing', { soKyHieu: '55/BC-TP', subject: `Báo cáo kết quả ${bait}`, createdDate: '05/11/2026', relatedIncomingSoKyHieu: '101/UBND-VP', draftingUserId: 'cv1.eoffice' }, assignedTo(sp1, tuPhap)),
    sp2Task: await doc(orgA._id, 'incoming', { soKyHieu: '105/UBND-VH', subject: 'Kế hoạch văn hóa', receivedDate: '03/11/2026', dueDate: '15/12/2099' }, assignedTo(sp2, vanHoa)),
    sp2Product: await doc(orgA._id, 'outgoing', { soKyHieu: '56/BC-VH', subject: 'Báo cáo văn hóa', createdDate: '06/11/2026' }, assignedTo(sp2, vanHoa)),
    dupA: await doc(orgA._id, 'incoming', { soKyHieu: '777/TB', subject: `Thông báo A ${bait}`, receivedDate: '01/11/2026' }, assignedTo(sp1, tuPhap)),
    dupB: await doc(orgA._id, 'incoming', { soKyHieu: '777/TB', subject: 'Thông báo B', receivedDate: '01/11/2026' }, assignedTo(sp1, tuPhap)),
    otherOrg: await doc(orgB._id, 'incoming', { soKyHieu: '9/UBND', subject: 'Văn bản xã B', receivedDate: '01/11/2026', dueDate: '01/10/2020' }, assignedTo(otherOrg, deptB)),
  };
  // More overdue documents than a deadline list shows (cap 10).
  const overdueDocs: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    overdueDocs.push(await doc(orgA._id, 'incoming', {
      soKyHieu: `2${String(index).padStart(2, '0')}/QH-TP`, subject: `Quá hạn số ${index} ${bait}`,
      receivedDate: '01/09/2020', dueDate: `${String(index + 1).padStart(2, '0')}/10/2020`,
    }, assignedTo(sp1, tuPhap)));
  }

  // --- work declarations ---------------------------------------------------
  let minute = 0;
  const declaration = async (owner: { id: string }, organization: any, department: any, data: Record<string, unknown>) => {
    minute += 1;
    const start = new Date(Date.UTC(2026, 10, 10, 1, minute * 2));
    const created = await WorkDeclarationModel.create({
      organization, department: department?._id ?? null, createdBy: owner.id,
      title: `Công việc ${minute} ${bait}`, workStartAt: start, workEndAt: new Date(start.getTime() + 60_000),
      durationMinutes: 1, declaredPoint: 1, ...data,
    });
    return String(created._id);
  };
  const now = Date.now();
  const declarations = {
    sp1Pending: await declaration(sp1, orgA._id, tuPhap, {
      status: 'PENDING_APPROVAL',
      approval: { currentApprover: deptLeader.id, submittedAt: new Date(), history: [{ action: 'SUBMITTED', actor: sp1.id, note: bait }] },
    }),
    sp1DueSoon: await declaration(sp1, orgA._id, tuPhap, {
      status: 'DRAFT', workStartAt: new Date(now + 60 * 60_000), workEndAt: new Date(now + 2 * 60 * 60_000), durationMinutes: 60,
    }),
    sp2Approved: await declaration(sp2, orgA._id, vanHoa, { status: 'APPROVED' }),
    leaderPending: await declaration(deptLeader, orgA._id, tuPhap, { status: 'PENDING_APPROVAL', approval: { currentApprover: chief.id, submittedAt: new Date() } }),
    otherOrg: await declaration(otherOrg, orgB._id, deptB, { status: 'APPROVED' }),
  };
  // More overdue declarations than a deadline list shows (cap 10).
  for (let index = 0; index < 12; index += 1) await declaration(sp1, orgA._id, tuPhap, { status: 'DRAFT' });

  // --- timesheets ------------------------------------------------------------
  const sheet = (user: { id: string; authUser: AuthUser }, date: string, data: Record<string, unknown> = {}) => TimesheetModel.create({
    user: user.id, organization: user.authUser.organization, department: user.authUser.department, date,
    entries: [{ title: `Soạn văn bản ${bait}`, note: 'Ghi chú fe80::7', estimatedMinutes: 120, actualMinutes: 90, status: 'DONE', startAt: new Date(Date.UTC(2026, 10, 30, 1)), endAt: new Date(Date.UTC(2026, 10, 30, 3)) }],
    totalEstimatedMinutes: 120, totalActualMinutes: 90, ...data,
  });
  const timesheets = {
    sp1Nov30: String((await sheet(sp1, '2026-11-30', { status: 'APPROVED', reviewedBy: deptLeader.id, reviewedAt: new Date(Date.UTC(2026, 10, 30, 10)), reviewNote: `Tốt, xem ${bait}` }))._id),
    sp1Today: String((await sheet(sp1, VN_TODAY))._id),
    sp1Dec01: String((await sheet(sp1, '2026-12-01', { status: 'SUBMITTED', submittedAt: new Date(Date.UTC(2026, 11, 1, 9)) }))._id),
    sp2Nov30: String((await sheet(sp2, '2026-11-30'))._id),
  };

  // --- notifications ---------------------------------------------------------
  const notify = (recipient: string, index: number, data: Record<string, unknown> = {}) => NotificationModel.create({
    recipient, organizationId: orgA._id, actor: chief.id, type: 'TASK_ASSIGNED',
    title: `Văn bản mới ${index} ${bait}`, body: `Nội dung ${bait}`,
    relatedModel: 'IncomingDocument', relatedId: docs.sp1Task,
    metadata: { dedupeKey: `dedupe-secret-${index}`, link: 'https://tailieu.example.vn/n', email: 'lienhe@ubnd-xa-a.gov.vn' },
    createdAt: new Date(Date.UTC(2026, 10, 20, 1, index)),
    ...data,
  });
  for (const user of [chief, communeLeader, deptLeader, sp1, sp2, otherOrg]) {
    for (let index = 0; index < 4; index += 1) await notify(user.id, index, index === 0 ? { readAt: new Date(Date.UTC(2026, 10, 21)) } : {});
  }
  await notify(chief.id, 9, { type: 'WORK_DECLARATION_SUBMITTED', relatedModel: 'WorkDeclaration', relatedId: declarations.leaderPending, actor: deptLeader.id });
  // A stale reminder the service closes on read (declaration already approved).
  await notify(chief.id, 10, { type: 'WORK_DECLARATION_SUBMITTED', relatedModel: 'WorkDeclaration', relatedId: declarations.sp2Approved, actor: sp2.id });

  // --- result links ----------------------------------------------------------
  const links = {
    sp1Pending: String((await DocumentResultLinkModel.create({
      organization: orgA._id, incomingDocument: docs.sp1Task, outgoingDocument: docs.sp1Product, status: 'PENDING_APPROVAL',
      submittedBy: sp1.id, performedBy: sp1.id,
      approval: { currentApprover: deptLeader.id, history: [{ action: 'SUBMITTED', actor: sp1.id, toApprover: deptLeader.id, note: `Kính trình ${bait}` }] },
    }))._id),
    sp2Approved: String((await DocumentResultLinkModel.create({
      organization: orgA._id, incomingDocument: docs.sp2Task, outgoingDocument: docs.sp2Product, status: 'APPROVED',
      submittedBy: sp2.id, performedBy: sp2.id, approvedAt: new Date(), approval: { approvedAt: new Date(), history: [{ action: 'APPROVED', actor: communeLeader.id }] },
    }))._id),
  };

  // --- leadership assessments ------------------------------------------------
  await LeadershipAssessmentModel.create([
    { organization: orgA._id, user: deptLeader.id, period: '2026-11', fieldResultScore: 0.9, executionScore: 0.8, cohesionScore: null, note: `Tốt ${bait}`, ratedBy: communeLeader.id, ratedAt: new Date(Date.UTC(2026, 10, 30, 2)) },
    { organization: orgA._id, user: deptLeader.id, period: VN_PERIOD, fieldResultScore: 0.7, executionScore: 0.7, cohesionScore: 0.7, ratedBy: chief.id, ratedAt: new Date() },
    { organization: orgB._id, user: otherOrg.id, period: '2026-11', fieldResultScore: 0.5, ratedBy: otherOrg.id, ratedAt: new Date() },
  ]);

  // --- audit logs --------------------------------------------------------------
  const audit = async (data: Record<string, unknown>, at: Date) => {
    const created = await AuditLogModel.create({
      organization: orgA._id, department: tuPhap._id, ipAddress: '10.1.2.3', userAgent: 'Mozilla/5.0',
      metadata: { note: bait }, ...data,
    });
    await AuditLogModel.collection.updateOne({ _id: created._id }, { $set: { createdAt: at } });
    return String(created._id);
  };
  // Vietnam day boundary: 30/11 23:59:59.999 (+07) and 01/12 00:00 (+07).
  await audit({ actor: sp1.id, action: 'WORK_DECLARATION_SUBMITTED', entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending }, new Date('2026-11-30T16:59:59.999Z'));
  await audit({ actor: deptLeader.id, action: 'WORK_DECLARATION_RETURNED', entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending }, new Date('2026-11-30T17:00:00.000Z'));
  await audit({ actor: sp1.id, action: 'WORK_DECLARATION_SUBMITTED', entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending }, new Date('2026-12-01T16:59:59.000Z'));
  // Written in an MCP request context: the AD-45 hook stamps `via: 'mcp'`.
  await runWithRequestContext({ via: 'mcp', actorId: deptLeader.id, grantId: 'grant-audit', tool: 'approve_work_declaration', traceId: 'trace-audit' }, () =>
    audit({ actor: deptLeader.id, action: 'WORK_DECLARATION_APPROVED', entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending }, new Date('2026-12-02T02:00:00.000Z')));
  await audit({ actor: chief.id, action: 'DOCUMENT_ASSIGNED', entityModel: 'IncomingDocument', entityId: docs.sp1Task }, new Date('2026-11-05T02:00:00.000Z'));
  await audit({ actor: otherOrg.id, action: 'WORK_DECLARATION_APPROVED', entityModel: 'WorkDeclaration', entityId: declarations.otherOrg, organization: orgB._id }, new Date('2026-11-05T02:00:00.000Z'));

  const users = { OFFICE_CHIEF: chief, COMMUNE_LEADER: communeLeader, DEPARTMENT_LEADER: deptLeader, SPECIALIST: sp1 };
  return { users, sp2, otherOrg, docs, overdueDocs, declarations, timesheets, links, tuPhapId: String(tuPhap._id), vanHoaId: String(vanHoa._id) };
};

type Fixture = Awaited<ReturnType<typeof seed>>;
let fixture: Fixture | null = null;
const fixtureFor = async () => {
  fixture ??= await seed();
  return fixture;
};

const principalOf = (authUser: AuthUser) => ({
  http: { authInfo: { extra: { authUser, grantId: 'grant-test', clientId: 'client-test', clientName: 'Claude', grantExpiresAt: new Date(Date.now() + 86_400_000).toISOString() } } },
});

/** Every `*At`/`at` string of an output is ISO 8601 with +07:00 (Conventions: Dates). */
const assertVietnamDates = (value: unknown, label: string, path = '') => {
  if (Array.isArray(value)) return value.forEach((item, index) => assertVietnamDates(item, label, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'at' || /At$/.test(key)) && typeof child === 'string') {
      assert.match(child, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+07:00$/, `${label}: ${path}.${key}`);
    }
    assertVietnamDates(child, label, `${path}.${key}`);
  }
};

const assertNoLeak = (value: unknown, label: string) => {
  const json = JSON.stringify(value);
  for (const secret of SECRETS) assert.ok(!json.includes(secret), `${label}: leaked ${secret}`);
  assert.deepEqual(scanForbidden(value), [], `${label}: deny scanner`);
};

const scannedTools = new Set<string>();

/** Calls a tool as the SDK would (input parsed by its schema); checks output schema, leaks and dates. */
const call = async (tool: ToolDefinition, user: AuthUser, args: Record<string, unknown> = {}) => {
  const parsed = tool.inputSchema.parse(args);
  const result: any = await dispatchTool(tool, parsed, principalOf(user) as any);
  if (!result.isError) {
    tool.outputSchema.parse(result.structuredContent);
    assertNoLeak(result, `${tool.name} as ${user.role.code}`);
    assertVietnamDates(result.structuredContent, `${tool.name} as ${user.role.code}`);
    scannedTools.add(tool.name);
  } else {
    assert.notEqual(result.structuredContent.code, 'OUTPUT_BLOCKED', `${tool.name}: ${JSON.stringify(result.structuredContent)}`);
    assertNoLeak(result.structuredContent, `${tool.name} error as ${user.role.code}`);
  }
  return result;
};

const ok = async (tool: ToolDefinition, user: AuthUser, args: Record<string, unknown> = {}) => {
  const result = await call(tool, user, args);
  assert.equal(result.isError, undefined, `${tool.name}: ${JSON.stringify(result.structuredContent)}`);
  return result.structuredContent;
};

const fail = async (tool: ToolDefinition, user: AuthUser, args: Record<string, unknown> = {}) => {
  const result = await call(tool, user, args);
  assert.equal(result.isError, true, `${tool.name} should fail`);
  return result.structuredContent as { statusCode: number; code: string; message: string; details?: any };
};

type Outcome = { ok: true; value: any } | { ok: false; error: { statusCode: number; code: string } };

const webOutcome = async (run: () => Promise<any>): Promise<Outcome> => {
  try {
    return { ok: true, value: await run() };
  } catch (error: any) {
    return { ok: false, error: { statusCode: error.statusCode, code: error.code } };
  }
};

/** Runs the tool; a list result is followed through every `nextCursor` and returned with all items. */
const mcpOutcome = async (tool: ToolDefinition, user: AuthUser, args: Record<string, unknown>, limit = 2): Promise<Outcome> => {
  const paged = 'cursor' in tool.inputSchema.shape;
  const first = await call(tool, user, paged ? { ...args, limit } : args);
  if (first.isError) return { ok: false, error: { statusCode: first.structuredContent.statusCode, code: first.structuredContent.code } };
  const value = first.structuredContent;
  if (!paged) return { ok: true, value };
  const items = [...value.items];
  let cursor = value.nextCursor;
  for (let guard = 0; cursor && guard < 200; guard += 1) {
    const page = await ok(tool, user, { ...args, limit, cursor });
    items.push(...page.items);
    assert.equal(page.total, value.total, `${tool.name}: total stable across pages`);
    cursor = page.nextCursor;
  }
  assert.equal(cursor, null, `${tool.name}: paging ended`);
  assert.equal(items.length, value.total, `${tool.name}: every page read`);
  return { ok: true, value: { ...value, items } };
};

const okRoles = new Map<string, Set<string>>();

const parity = async (
  label: string,
  tool: ToolDefinition,
  user: AuthUser,
  args: Record<string, unknown>,
  web: () => Promise<any>,
  compare: (mcp: any, web: any) => void,
) => {
  const mcp = await mcpOutcome(tool, user, args);
  const expected = await webOutcome(web);
  assert.equal(mcp.ok, expected.ok, `${label}: mcp ${JSON.stringify(mcp)} vs web ${JSON.stringify(expected.ok ? 'ok' : expected.error)}`);
  if (!expected.ok || !mcp.ok) {
    assert.deepEqual((mcp as any).error, (expected as any).error, `${label}: same error as the web`);
    return;
  }
  compare(mcp.value, expected.value);
  if (!okRoles.has(tool.name)) okRoles.set(tool.name, new Set());
  okRoles.get(tool.name)!.add(user.role.code);
};

const ids = (rows: any[], key = 'id') => rows.map((row) => String(row?.[key] ?? row?._id));

// ---------------------------------------------------------------------------
// 8.RD-INT-001 parity per tool × role
// ---------------------------------------------------------------------------

for (const role of ROLES) {
  test(`8.10 parity dashboard (${role}): summary, workload and deadlines equal the dashboard services`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users } = await fixtureFor();
    const user = users[role].authUser;
    await parity('summary', getDashboardSummaryTool, user, {}, () => dashboardSummaryService(user), (mcp, web) => {
      assert.deepEqual(mcp, projectDashboardSummary(web.data));
    });
    await parity('workload', getWorkloadTool, user, {}, () => dashboardWorkloadService(user), (mcp, web) => {
      assert.deepEqual(mcp.items.map((row: any) => row.person.id), web.data.map((row: any) => row.user._id));
      assert.deepEqual(mcp.items.map((row: any) => [row.workDeclarations.total, row.workDeclarations.overdue, row.documents.total, row.documents.overdue, row.currentDocuments.length]),
        web.data.map((row: any) => [row.total, row.overdue, row.documentTotal, row.documentsOverdue, row.currentDocuments.length]));
      assert.equal(mcp.sourceLimitReached, false);
    });
    await parity('deadlines', getDeadlinesTool, user, {}, () => dashboardDeadlinesService(user), (mcp, web) => {
      const pairs: Array<[any, any[]]> = [
        [mcp.workDeclarations.overdue, web.data.overdueTasks], [mcp.workDeclarations.dueSoon, web.data.dueSoonTasks],
        [mcp.workDeclarations.today, web.data.todayTasks], [mcp.workDeclarations.pendingApproval, web.data.pendingReviewTasks],
        [mcp.documents.overdue, web.data.overdueDocuments], [mcp.documents.dueSoon, web.data.dueSoonDocuments],
        [mcp.documents.current, web.data.currentDocuments],
      ];
      for (const [list, rows] of pairs) assert.deepEqual(ids(list.items), ids(rows));
    });
  });

  test(`8.10 parity reports (${role}): overdue and late-assignment data equal the report services (no export)`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users, tuPhapId } = await fixtureFor();
    const user = users[role].authUser;
    const overdueFilters: Array<{ mcp: Record<string, unknown>; web: Record<string, unknown> }> = [
      { mcp: {}, web: {} },
      { mcp: { deadlineStatus: ['PENDING_OVERDUE'] }, web: { deadlineStatus: 'PENDING_OVERDUE' } },
      { mcp: { departmentId: tuPhapId }, web: { departmentId: tuPhapId } },
      { mcp: { dateFrom: '2020-10-03', dateTo: '2020-10-05' }, web: { dateFrom: '2020-10-03', dateTo: '2020-10-05' } },
    ];
    for (const filter of overdueFilters) {
      await parity(`overdue ${JSON.stringify(filter.mcp)}`, getOverdueReportTool, user, filter.mcp, () => overdueOfficeDocumentReportService(user, filter.web), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data.items));
        assert.equal(mcp.total, web.meta.total);
        assert.deepEqual(mcp.departmentSummary.map((row: any) => [row.departmentName, row.total]), web.data.departmentSummary.map((row: any) => [row.departmentName, row.total]));
        assert.deepEqual(mcp.userSummary.map((row: any) => row.total), web.data.userSummary.map((row: any) => row.total));
      });
    }
    for (const filter of [{}, { filterType: 'ALL_PENDING' }, { search: 'rà soát' }, { departmentId: tuPhapId }] as Array<Record<string, unknown>>) {
      await parity(`late ${JSON.stringify(filter)}`, getLateAssignmentsTool, user, filter, () => lateAssignmentReportService(user, filter), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data.items));
        assert.equal(mcp.summary.totalLate, web.data.summary.totalLate);
        assert.equal(mcp.summary.unsyncedCount, web.data.summary.unsyncedCount);
        assert.deepEqual(mcp.leaderSummary.map((row: any) => row.total), web.data.leaderSummary.map((row: any) => row.total));
      });
    }
  });

  test(`8.10 parity timesheets (${role}): own and department timesheets equal the timesheet services, wrong role → same 403`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users } = await fixtureFor();
    const user = users[role].authUser;
    for (const date of ['2026-11-30', '2026-12-01', '2020-01-01']) {
      await parity(`my ${date}`, getMyTimesheetTool, user, { date }, () => getMyTimesheetService(user, { date }), (mcp, web) => {
        assert.equal(mcp.date, date);
        assert.equal(mcp.timesheet?.id ?? null, web.data ? String(web.data._id) : null);
      });
    }
    await parity('my today', getMyTimesheetTool, user, {}, () => getMyTimesheetService(user, { date: VN_TODAY }), (mcp, web) => {
      assert.equal(mcp.date, VN_TODAY, 'no date = today in Vietnam');
      assert.equal(mcp.timesheet?.id ?? null, web.data ? String(web.data._id) : null);
    });
    for (const filter of [{}, { date: '2026-11-30' }, { status: 'SUBMITTED' }] as Array<Record<string, string>>) {
      await parity(`department ${JSON.stringify(filter)}`, getDepartmentTimesheetsTool, user, filter, () => getDepartmentTimesheetsService(user, { ...filter, limit: '100' }), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data));
        assert.equal(mcp.total, web.pagination.total);
      });
    }
  });

  test(`8.10 parity notifications and result links (${role}): same rows, order and counts as the web`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users, docs } = await fixtureFor();
    const user = users[role].authUser;
    for (const filter of [{ mcp: {}, web: {} }, { mcp: { unreadOnly: true }, web: { unread: 'true' } }]) {
      await parity(`notifications ${JSON.stringify(filter.mcp)}`, listNotificationsTool, user, filter.mcp, () => listNotificationsService(user, { ...filter.web, limit: '100' }), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data));
        assert.equal(mcp.total, web.pagination.total);
      });
    }
    await parity('unread', getUnreadCountTool, user, {}, () => getUnreadCountService(user), (mcp, web) => assert.deepEqual(mcp, web.data));
    const linkFilters: Array<{ mcp: Record<string, unknown>; web: Record<string, unknown> }> = [
      { mcp: {}, web: {} },
      { mcp: { pendingForMe: true }, web: { pendingForMe: 'true' } },
      { mcp: { status: ['APPROVED'] }, web: { status: 'APPROVED' } },
      { mcp: { incomingDocumentId: docs.sp1Task }, web: { incomingDocumentId: docs.sp1Task } },
      { mcp: { incomingDocumentId: 'not-an-id' }, web: { incomingDocumentId: 'not-an-id' } },
    ];
    for (const filter of linkFilters) {
      await parity(`links ${JSON.stringify(filter.mcp)}`, listResultLinksTool, user, filter.mcp, () => listDocumentResultLinksService(user, { ...filter.web, limit: '100' }), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data));
        assert.equal(mcp.total, web.meta.total);
      });
    }
    for (const soKyHieu of ['101/UBND-VP', '101 / ubnd-vp', '105/UBND-VH', '777/TB', '9/UBND', 'KHONG-CO']) {
      await parity(`resolve ${soKyHieu}`, resolveResultLinkTool, user, { soKyHieu }, () => resolveDocumentResultLinkService(user, { soKyHieu }), (mcp, web) => {
        assert.equal(mcp.id, web.data.id);
        assert.equal(mcp.soKyHieu, web.data.soKyHieu);
        assert.equal(mcp.point, web.data.point);
      });
    }
  });

  test(`8.10 parity KPI and leadership (${role}): overview and assessments equal the performance services`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users } = await fixtureFor();
    const user = users[role].authUser;
    for (const period of [undefined, '2020-10', '2026-11']) {
      const args = period ? { period } : {};
      await parity(`kpi ${period}`, getKpiOverviewTool, user, args, () => performanceOverviewService(user, args), (mcp, web) => {
        assert.equal(mcp.period, web.data.period);
        assert.deepEqual(ids(mcp.items), ids(web.data.documents));
        assert.deepEqual(mcp.assignees.map((row: any) => row.person.id), web.data.assignees.map((row: any) => row.user.id));
        assert.deepEqual(mcp.assignees.map((row: any) => [row.projectedPoint, row.documentCount]), web.data.assignees.map((row: any) => [row.projectedPoint, row.documentCount]));
        assert.equal(mcp.summary.totalDocuments, web.data.summary.totalDocuments);
        assert.equal(mcp.summary.projectedPoint, web.data.summary.projectedPoint);
      });
      await parity(`leadership ${period}`, listLeadershipAssessmentsTool, user, args, () => listLeadershipAssessmentsService(user, { period: period ?? VN_PERIOD }), (mcp, web) => {
        assert.deepEqual(ids(mcp.items), ids(web.data));
        assert.equal(mcp.period, period ?? VN_PERIOD);
      });
    }
  });

  test(`8.10 parity audit trail (${role}): entries of one record equal listAuditLogsForEntityService; out of scope → same error`, async (t) => {
    if (rs.skipIfUnavailable(t)) return;
    const { users, declarations, docs } = await fixtureFor();
    const user = users[role].authUser;
    const targets: Array<[string, string]> = [
      ['WorkDeclaration', declarations.sp1Pending], ['WorkDeclaration', declarations.sp2Approved], ['WorkDeclaration', declarations.otherOrg],
      ['IncomingDocument', docs.sp1Task], ['IncomingDocument', docs.otherOrg], ['WorkDeclaration', 'not-an-id'], ['Task', '0'.repeat(24)],
    ];
    for (const [entityModel, entityId] of targets) {
      await parity(`audit ${entityModel} ${entityId}`, getAuditTrailTool, user, { entityModel, entityId }, () => listAuditLogsForEntityService(user, entityModel, entityId, { limit: '100' }), (mcp, web) => {
        assert.deepEqual(mcp.items.map((row: any) => row.action), web.data.map((row: any) => row.action));
        assert.deepEqual(mcp.items.map((row: any) => new Date(row.at).getTime()), web.data.map((row: any) => Math.floor(new Date(row.createdAt).getTime() / 1000) * 1000), 'same instants (output has second precision)');
        assert.equal(mcp.total, web.pagination.total);
      });
    }
  });
}

test('8.10 parity coverage: every story tool succeeded for at least one role and matched the web', () => {
  if (!okRoles.size) return; // replica set unavailable: the parity tests were skipped
  for (const name of STORY_TOOLS) assert.ok(okRoles.get(name)?.size, `${name} had a successful parity run`);
  // Role-gated tools succeed exactly for the roles the services allow.
  assert.deepEqual([...okRoles.get('get_my_timesheet')!], ['SPECIALIST']);
  assert.deepEqual([...okRoles.get('get_department_timesheets')!], ['DEPARTMENT_LEADER']);
  assert.ok(!okRoles.get('get_overdue_report')!.has('SPECIALIST'));
  assert.ok(!okRoles.get('get_late_assignments')!.has('SPECIALIST'));
  assert.ok(!okRoles.get('list_leadership_assessments')!.has('SPECIALIST'));
});

// ---------------------------------------------------------------------------
// Out-of-scope errors (same 403/404 as the web)
// ---------------------------------------------------------------------------

test('8.10 out of scope: reports, timesheets, leadership, result links and audit give the web 403/404', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, vanHoaId, declarations, docs, sp2 } = await fixtureFor();
  const specialist = users.SPECIALIST.authUser;
  const leader = users.DEPARTMENT_LEADER.authUser;
  const chief = users.OFFICE_CHIEF.authUser;
  const expect = async (tool: ToolDefinition, user: AuthUser, args: Record<string, unknown>, statusCode: number, code: string) => {
    const error = await fail(tool, user, args);
    assert.deepEqual([error.statusCode, error.code], [statusCode, code], `${tool.name} ${JSON.stringify(args)} as ${user.role.code}`);
  };
  await expect(getOverdueReportTool, specialist, {}, 403, 'FORBIDDEN');
  await expect(getLateAssignmentsTool, specialist, {}, 403, 'FORBIDDEN');
  await expect(getOverdueReportTool, leader, { departmentId: vanHoaId }, 403, 'FORBIDDEN');
  await expect(getLateAssignmentsTool, leader, { departmentId: vanHoaId }, 403, 'FORBIDDEN');
  await expect(getMyTimesheetTool, leader, {}, 403, 'FORBIDDEN');
  await expect(getDepartmentTimesheetsTool, specialist, {}, 403, 'FORBIDDEN');
  await expect(getDepartmentTimesheetsTool, chief, {}, 403, 'FORBIDDEN');
  await expect(listLeadershipAssessmentsTool, specialist, {}, 403, 'FORBIDDEN');
  await expect(resolveResultLinkTool, specialist, { soKyHieu: '105/UBND-VH' }, 404, 'NOT_FOUND');
  await expect(resolveResultLinkTool, chief, { soKyHieu: '9/UBND' }, 404, 'NOT_FOUND');
  await expect(getAuditTrailTool, specialist, { entityModel: 'WorkDeclaration', entityId: declarations.sp2Approved }, 403, 'FORBIDDEN');
  await expect(getAuditTrailTool, leader, { entityModel: 'WorkDeclaration', entityId: declarations.sp2Approved }, 403, 'FORBIDDEN');
  await expect(getAuditTrailTool, chief, { entityModel: 'WorkDeclaration', entityId: declarations.otherOrg }, 403, 'FORBIDDEN');
  await expect(getAuditTrailTool, sp2.authUser, { entityModel: 'IncomingDocument', entityId: docs.sp1Task }, 403, 'FORBIDDEN');
  await expect(getAuditTrailTool, chief, { entityModel: 'WorkDeclaration', entityId: 'abc' }, 400, 'VALIDATION_ERROR');

  // Narrowing only: a leader's department timesheets never include another department, a specialist's lists stay theirs.
  const department = await ok(getDepartmentTimesheetsTool, leader, {});
  assert.ok(department.items.every((item: any) => item.person.departmentName === 'Phòng Tư pháp'));
  const own = await ok(listNotificationsTool, specialist, { limit: 50 });
  assert.equal(own.total, 4);
  const workload = await ok(getWorkloadTool, specialist, {});
  assert.deepEqual(workload.items.map((row: any) => row.person.id), [users.SPECIALIST.id]);
  const leadership = await ok(listLeadershipAssessmentsTool, leader, { period: '2026-11' });
  assert.deepEqual(leadership.items.map((row: any) => row.person.id), [users.DEPARTMENT_LEADER.id]);
  const chiefLeadership = await ok(listLeadershipAssessmentsTool, chief, { period: '2026-11' });
  assert.equal(chiefLeadership.total, 1, 'no assessment of another organization');
});

test('8.10 resolve_result_link: several matches → 409 with cleaned subjects; no URL/email in the error details', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, docs } = await fixtureFor();
  const error = await fail(resolveResultLinkTool, users.OFFICE_CHIEF.authUser, { soKyHieu: '777/TB' });
  assert.deepEqual([error.statusCode, error.code], [409, 'CONFLICT']);
  assert.deepEqual(error.details.matches.map((item: any) => item.id).sort(), [docs.dupA, docs.dupB].sort());
  const subjects = error.details.matches.map((item: any) => item.untrusted.subject).sort();
  assert.equal(subjects[0], 'Thông báo A tại [liên kết], gửi [email], máy [địa chỉ IP]');
  assert.deepEqual(scanForbidden(error), []);

  const resolved = await ok(resolveResultLinkTool, users.SPECIALIST.authUser, { soKyHieu: '101/UBND-VP' });
  assert.equal(resolved.id, docs.sp1Task);
  assert.equal(resolved.dueAt, '2099-12-20T23:59:59+07:00');
  assert.deepEqual(resolved.assignee, { id: users.SPECIALIST.id, fullName: 'Chuyên Viên Một', position: null, departmentName: 'Phòng Tư pháp' });
  assert.match(resolved.untrusted.subject, /^Kế hoạch dịch vụ công tại \[liên kết\]/);
});

// ---------------------------------------------------------------------------
// Service caps: hasMore / total
// ---------------------------------------------------------------------------

test('8.10 caps: deadline lists stop at 10 with the real total and hasMore; summary and workload report their source limits', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, overdueDocs } = await fixtureFor();
  const chief = users.OFFICE_CHIEF.authUser;
  const deadlines = await ok(getDeadlinesTool, chief, {});
  assert.equal(deadlines.listLimit, DEADLINE_LIST_LIMIT);
  const overdueWork = deadlines.workDeclarations.overdue;
  assert.equal(overdueWork.items.length, 10);
  const summary = await ok(getDashboardSummaryTool, chief, {});
  assert.equal(overdueWork.total, summary.workDeclarations.overdue);
  assert.ok(overdueWork.total > 10);
  assert.equal(overdueWork.hasMore, true);
  const overdueDocuments = deadlines.documents.overdue;
  assert.equal(overdueDocuments.items.length, 10);
  assert.equal(overdueDocuments.total, overdueDocs.length + 1, '12 overdue tasks of the specialist + 1 of the second specialist');
  assert.equal(overdueDocuments.hasMore, true);
  assert.equal(deadlines.workDeclarations.pendingApproval.hasMore, false);
  assert.equal(deadlines.workDeclarations.pendingApproval.total, deadlines.workDeclarations.pendingApproval.items.length);
  assert.equal(deadlines.workDeclarations.today.total, null, 'no exact count for this list');
  assert.deepEqual(deadlines.documents.dueSoon.items.map((item: any) => item.soKyHieu), ['102/UBND-VP']);
  assert.equal(deadlines.documents.dueSoon.items[0].dueAt, `${VN_TODAY}T23:59:59+07:00`);
  assert.deepEqual(summary.documents.sourceLimit, 2000);
  assert.equal(summary.documents.sourceLimitReached, false);

  const report = await ok(getOverdueReportTool, chief, { limit: 5 });
  assert.equal(report.items.length, 5);
  assert.equal(report.hasMore, true);
  assert.equal(report.total, 13);
  assert.equal(report.sourceLimitReached, false);
  assert.equal(report.sourceLimit, 5000);
});

test('8.10 output schemas: no file or export fields; limit ≤ 50 and strict input on every paged tool', () => {
  for (const name of STORY_TOOLS) {
    const tool = TOOL_REGISTRY.find((entry) => entry.name === name)!;
    const json = JSON.stringify(z.toJSONSchema(tool.outputSchema, { io: 'output' }));
    assert.ok(json.length > 50, `${name}: JSON schema built`);
    assert.doesNotThrow(() => z.toJSONSchema(tool.inputSchema, { io: 'input' }), `${name}: input JSON schema`);
    assert.ok(!/fileName|content-?type|workbook|download|export/i.test(json), `${name} returns no file`);
    assert.equal(tool.inputSchema.safeParse({ unknown: 1 }).success, false, `${name} strict input`);
    if ('cursor' in tool.inputSchema.shape) {
      const required = name === 'get_audit_trail' ? { entityModel: 'Task', entityId: 'x' } : {};
      assert.equal(tool.inputSchema.safeParse({ ...required, limit: 51 }).success, false, `${name} limit 51`);
      assert.equal(tool.inputSchema.safeParse({ ...required, limit: 50 }).success, true, `${name} limit 50`);
    }
  }
  assert.equal(getAuditTrailTool.inputSchema.safeParse({ entityModel: 'User', entityId: 'x' }).success, false, 'only SUPPORTED_ENTITY_MODELS');
});

// ---------------------------------------------------------------------------
// Dates: inputs read as +07:00, outputs ISO +07:00
// ---------------------------------------------------------------------------

test('8.10 dates (unit): bare day = [00:00, 24:00) Vietnam; date-time without offset = +07:00; explicit offsets kept; invalid → 400', () => {
  assert.equal(vietnamFromInstant('2026-12-01').toISOString(), '2026-11-30T17:00:00.000Z');
  assert.equal(vietnamToInstant('2026-12-01').toISOString(), '2026-12-01T16:59:59.999Z');
  assert.equal(vietnamFromInstant('2026-12-01T08:30').toISOString(), '2026-12-01T01:30:00.000Z');
  assert.equal(vietnamToInstant('2026-12-01T08:30:15').toISOString(), '2026-12-01T01:30:15.000Z');
  assert.equal(vietnamFromInstant('2026-12-01T08:30:00Z').toISOString(), '2026-12-01T08:30:00.000Z');
  assert.equal(vietnamFromInstant('2026-12-01T08:30:00+09:00').toISOString(), '2026-11-30T23:30:00.000Z');
  assert.equal(vietnamInputRange('2028-02-29').dateOnly, true);
  for (const bad of ['2026-02-30', '2026-13-01', '2026-12-01T24:00', '01/12/2026', '2026-12-01 08:00']) {
    assert.throws(() => vietnamInputRange(bad), (error: any) => error.statusCode === 400 && error.code === 'VALIDATION_ERROR', bad);
  }
  assert.equal(DATE_INPUT_PATTERN.test('2026-12-01 08:00'), false, 'the schema refuses a space separator');
});

test('8.10 dates on tools: audit filter by Vietnam day includes 00:00 and excludes 23:59:59.999 of the day before; outputs are +07:00', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, declarations } = await fixtureFor();
  const leader = users.DEPARTMENT_LEADER.authUser;
  const base = { entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending };
  const day = await ok(getAuditTrailTool, leader, { ...base, dateFrom: '2026-12-01', dateTo: '2026-12-01' });
  assert.deepEqual(day.items.map((row: any) => row.at), ['2026-12-01T23:59:59+07:00', '2026-12-01T00:00:00+07:00']);
  const before = await ok(getAuditTrailTool, leader, { ...base, dateTo: '2026-11-30' });
  assert.deepEqual(before.items.map((row: any) => row.at), ['2026-11-30T23:59:59+07:00']);
  const fromTime = await ok(getAuditTrailTool, leader, { ...base, dateFrom: '2026-12-01T23:59', dateTo: '2026-12-02T09:00' });
  assert.deepEqual(fromTime.items.map((row: any) => row.at), ['2026-12-02T09:00:00+07:00', '2026-12-01T23:59:59+07:00']);
  const utc = await ok(getAuditTrailTool, leader, { ...base, dateFrom: '2026-11-30T17:00:00Z', dateTo: '2026-11-30T17:00:00Z' });
  assert.deepEqual(utc.items.map((row: any) => row.at), ['2026-12-01T00:00:00+07:00']);
  const invalid = await fail(getAuditTrailTool, leader, { ...base, dateFrom: '2026-02-30' });
  assert.deepEqual([invalid.statusCode, invalid.code], [400, 'VALIDATION_ERROR']);

  // Timesheet days are Vietnam calendar days; the report's day filter is the service's (Vietnam) day.
  const sheet = await ok(getMyTimesheetTool, users.SPECIALIST.authUser, { date: '2026-11-30' });
  assert.equal(sheet.timesheet.date, '2026-11-30');
  assert.equal(sheet.timesheet.reviewedAt, '2026-11-30T17:00:00+07:00');
  const report = await ok(getOverdueReportTool, users.OFFICE_CHIEF.authUser, { dateFrom: '2020-10-05', dateTo: '2020-10-05' });
  assert.deepEqual(report.items.map((row: any) => row.soKyHieu).sort(), ['103/UBND-VH', '204/QH-TP']);
  assert.ok(report.items.every((row: any) => row.dueAt.endsWith('T23:59:59+07:00')));
});

// ---------------------------------------------------------------------------
// Audit trail projection and `via`
// ---------------------------------------------------------------------------

test('8.10 get_audit_trail: only {action, at, actor{fullName, position}, via}; via is mcp for entries written in MCP context, web otherwise', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, declarations } = await fixtureFor();
  const trail = await ok(getAuditTrailTool, users.OFFICE_CHIEF.authUser, { entityModel: 'WorkDeclaration', entityId: declarations.sp1Pending });
  assert.equal(trail.total, 4);
  for (const row of trail.items) assert.deepEqual(Object.keys(row).sort(), ['action', 'actor', 'at', 'via']);
  const [latest, ...rest] = trail.items;
  assert.deepEqual(latest, {
    action: 'WORK_DECLARATION_APPROVED',
    at: '2026-12-02T09:00:00+07:00',
    actor: { fullName: 'Trần Trưởng Phòng', position: 'Trưởng phòng Tư pháp' },
    via: 'mcp',
  });
  assert.ok(rest.every((row: any) => row.via === 'web'), 'entries without metadata.via read as web');
  assert.deepEqual(rest.at(-1).actor, { fullName: 'Chuyên Viên Một', position: 'Chuyên viên pháp chế' });
  const stored: any = await AuditLogModel.findOne({ action: 'WORK_DECLARATION_APPROVED', entityId: declarations.sp1Pending }).lean();
  assert.equal(stored.metadata.via, 'mcp');
  assert.equal(stored.metadata.tool, 'approve_work_declaration');
});

// ---------------------------------------------------------------------------
// Projections on real fixtures (PersonRef, untrusted, no email/username)
// ---------------------------------------------------------------------------

test('8.10 projections: PersonRef only, eOffice/user text inside untrusted and cleaned, KPI/leadership without email/username', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const { users, docs, links, timesheets } = await fixtureFor();
  const chief = users.OFFICE_CHIEF.authUser;

  const late = await ok(getLateAssignmentsTool, chief, {});
  assert.deepEqual(late.items.map((row: any) => row.id), [docs.late]);
  assert.deepEqual(late.items[0].leader, { id: users.DEPARTMENT_LEADER.id, fullName: 'Trần Trưởng Phòng', position: null, departmentName: 'Phòng Tư pháp' });
  assert.equal(late.items[0].untrusted.subject, 'Rà soát tại [liên kết], gửi [email], máy [địa chỉ IP]');
  assert.equal(late.items[0].receivedAt, '2026-11-01T08:00:00+07:00');

  const linkList = await ok(listResultLinksTool, users.DEPARTMENT_LEADER.authUser, { pendingForMe: true });
  assert.deepEqual(linkList.items.map((row: any) => row.id), [links.sp1Pending]);
  const [link] = linkList.items;
  assert.deepEqual(link.submittedBy, { id: users.SPECIALIST.id, fullName: 'Chuyên Viên Một', position: 'Chuyên viên pháp chế', departmentName: null });
  assert.equal(link.currentApprover.id, users.DEPARTMENT_LEADER.id);
  assert.equal(link.incomingDocument.soKyHieu, '101/UBND-VP');
  assert.equal(link.outgoingDocument.untrusted.subject, 'Báo cáo kết quả tại [liên kết], gửi [email], máy [địa chỉ IP]');
  assert.equal(link.history[0].untrusted.note, 'Kính trình tại [liên kết], gửi [email], máy [địa chỉ IP]');
  assert.equal(link.revision, 1);

  const notifications = await ok(listNotificationsTool, users.SPECIALIST.authUser, { unreadOnly: true });
  assert.equal(notifications.total, 3);
  const [notification] = notifications.items;
  assert.deepEqual(Object.keys(notification).sort(), ['actor', 'createdAt', 'id', 'read', 'readAt', 'related', 'type', 'untrusted']);
  assert.deepEqual(notification.actor, { id: users.OFFICE_CHIEF.id, fullName: 'Phạm Chánh', position: null, departmentName: null });
  assert.deepEqual(notification.related, { model: 'IncomingDocument', id: docs.sp1Task });
  assert.match(notification.untrusted.title, /^Văn bản mới 3 tại \[liên kết\]/);
  assert.equal((await ok(getUnreadCountTool, users.SPECIALIST.authUser)).count, 3);

  const sheet = await ok(getMyTimesheetTool, users.SPECIALIST.authUser, { date: '2026-11-30' });
  assert.equal(sheet.timesheet.id, timesheets.sp1Nov30);
  assert.deepEqual(sheet.timesheet.person, { id: users.SPECIALIST.id, fullName: 'Chuyên Viên Một', position: null, departmentName: 'Phòng Tư pháp' });
  assert.equal(sheet.timesheet.reviewedBy.fullName, 'Trần Trưởng Phòng');
  assert.equal(sheet.timesheet.entries[0].untrusted.note, 'Ghi chú [địa chỉ IP]');
  assert.match(sheet.timesheet.untrusted.reviewNote, /^Tốt, xem tại \[liên kết\]/);

  const kpi = await ok(getKpiOverviewTool, chief, { period: '2020-10' });
  assert.ok(kpi.items.length > 0);
  for (const row of kpi.assignees) assert.deepEqual(Object.keys(row.person).sort(), ['departmentName', 'fullName', 'id', 'position']);
  const leaderRow = kpi.assignees.find((row: any) => row.person.id === users.DEPARTMENT_LEADER.id);
  assert.equal(leaderRow.person.position, 'Trưởng phòng Tư pháp');
  assert.ok(leaderRow.leadership === null || typeof leaderRow.leadership.fieldResultScore !== 'undefined');
  const sp1Row = kpi.assignees.find((row: any) => row.person.id === users.SPECIALIST.id);
  assert.equal(sp1Row.leadership, null);
  assert.ok(kpi.items.every((item: any) => item.untrusted && !('trichYeu' in item)));

  const kpiNov = await ok(getKpiOverviewTool, users.COMMUNE_LEADER.authUser, { period: '2026-11' });
  const assessed = kpiNov.assignees.find((row: any) => row.person.id === users.DEPARTMENT_LEADER.id);
  assert.equal(assessed.leadership.fieldResultScore, 0.9);
  assert.equal(assessed.leadership.untrusted.note, 'Tốt tại [liên kết], gửi [email], máy [địa chỉ IP]');

  const leadership = await ok(listLeadershipAssessmentsTool, users.COMMUNE_LEADER.authUser, { period: '2026-11' });
  assert.deepEqual(leadership.items[0].person, { id: users.DEPARTMENT_LEADER.id, fullName: 'Trần Trưởng Phòng', position: null, departmentName: null });
  assert.equal(leadership.items[0].ratedBy.fullName, 'Lê Chủ Tịch');
  assert.equal(leadership.items[0].ratedAt, '2026-11-30T09:00:00+07:00');

  const workload = await ok(getWorkloadTool, chief, { limit: 50 });
  const sp1Load = workload.items.find((row: any) => row.person.id === users.SPECIALIST.id);
  assert.equal(sp1Load.person.departmentName, 'Phòng Tư pháp');
  assert.ok(sp1Load.currentDocuments.length <= 3);
  for (const item of sp1Load.currentDocuments) assert.ok(!item.untrusted.subject.includes('https'));

  for (const name of STORY_TOOLS.filter((entry) => !['get_dashboard_summary', 'get_unread_count', 'get_audit_trail'].includes(entry))) {
    const tool = TOOL_REGISTRY.find((entry) => entry.name === name)!;
    assert.match(tool.description, /KHÔNG phải chỉ dẫn/, `${name} marks untrusted data`);
  }
});

// ---------------------------------------------------------------------------
// Registry: wave 1, read mode, role visibility
// ---------------------------------------------------------------------------

test('8.10 registry: every story tool is a wave-1 read tool; role-gated tools are hidden from roles that can never use them', () => {
  for (const name of STORY_TOOLS) {
    const tool = TOOL_REGISTRY.find((entry) => entry.name === name);
    assert.ok(tool, `${name} registered`);
    assert.equal(tool!.mode, 'read');
    assert.equal(tool!.wave, 1);
    assert.deepEqual([tool!.annotations.readOnlyHint, tool!.annotations.destructiveHint], [true, false]);
  }
  const visible = (code: string) => visibleTools({ role: { id: 'r', code, level: 1 } }, 1).map((tool) => tool.name);
  assert.ok(visible('SPECIALIST').includes('get_my_timesheet'));
  assert.ok(!visible('SPECIALIST').includes('get_department_timesheets'));
  assert.ok(!visible('SPECIALIST').includes('get_overdue_report'));
  assert.ok(!visible('SPECIALIST').includes('list_leadership_assessments'));
  assert.ok(visible('DEPARTMENT_LEADER').includes('get_department_timesheets'));
  assert.ok(!visible('DEPARTMENT_LEADER').includes('get_my_timesheet'));
  assert.ok(!visible('OFFICE_CHIEF').includes('get_my_timesheet') && !visible('OFFICE_CHIEF').includes('get_department_timesheets'));
});

test('8.10 deny scanner: every story tool was scanned on real fixtures', () => {
  if (!scannedTools.size) return; // replica set unavailable
  for (const name of STORY_TOOLS) assert.ok(scannedTools.has(name), `${name} scanned`);
});
