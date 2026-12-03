/**
 * Story 9.5: timesheets through MCP, on a real replica set (transactions) and
 * against the real web routes (cookie session). Proves:
 * - `reviewTimesheetService` refuses a reviewer of another organization (403),
 *   on the web and over MCP, and still lets a same-organization review through;
 * - the timesheet writes commit with their AuditLog in one `runMutation` (a failing
 *   audit rolls the write back), previews share the writes' checks, the fingerprint
 *   is `canonicalHash` of the fields an action reads or writes, with CAS in the
 *   service (`expectedFingerprint` → 409 STALE_FINGERPRINT, STALE_PREVIEW over MCP);
 * - `upsert_my_timesheet`, `add_my_timesheet_entry`, `submit_my_timesheet` (direct,
 *   own sheet only, idempotent) and `review_timesheet` (preview → confirm_action)
 *   equal the web per role; no tool deletes an entry;
 * - the tools are wave 2: absent at MCP_WAVE=1, present at 2, gate open.
 * The titles named by `SERVICE_READINESS` (AD-57) are in `TIMESHEET_PROOFS`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mongoose, { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpPendingActionModel } from '../models/mcp-pending-action.model';
import OfficeDocumentContextModel from '../models/office-document-context.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import TaskModel from '../models/task.model';
import TimesheetModel from '../models/timesheet.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { setMcpClock } from '../mcp/clock';
import { MCP_MODELS } from '../mcp/indexes';
import { scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { setToolTimeoutMs } from '../mcp/result';
import { dispatchTool } from '../mcp/server';
import {
  SERVICE_READINESS,
  TIMESHEET_PROOFS,
  TIMESHEET_TEST_FILE,
  checkWaveGate,
  defaultTestExists,
} from '../mcp/service-readiness';
import { confirmActionTool } from '../mcp/tools/confirm-action';
import {
  TIMESHEET_CONFIRM_TOOLS,
  TIMESHEET_WRITE_TOOLS,
  addMyTimesheetEntryTool,
  reviewTimesheetTool,
  submitMyTimesheetTool,
  upsertMyTimesheetTool,
} from '../mcp/tools/write-timesheets';
import type { ConfirmToolDefinition } from '../mcp/tool-types';
import { setOAuthClock } from '../oauth/clock';
import { userRepository } from '../repositories/user.repository';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
import {
  TIMESHEET_STALE_CODE,
  addEntryService,
  deleteEntryService,
  previewTimesheetEntryService,
  previewTimesheetReviewService,
  previewTimesheetSubmitService,
  previewTimesheetUpsertService,
  reviewTimesheetService,
  submitTimesheetService,
  upsertTimesheetService,
} from '../services/timesheet.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { toErrorShape } from '../utils/http-error';
import { signJwt } from '../utils/jwt';
import { hashPassword } from '../utils/password';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { useMongoReplSet } from './helpers/mongo-rs';
import { PASSWORD } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const ROLES = ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] as const;
type Role = (typeof ROLES)[number];
type Actor = { id: string; role: string; department: string | null; organization: string; fullName: string; authUser: AuthUser; grantId: string; cookie: string };
type Extra = 'SPECIALIST_2' | 'LEADER_NO_DEPT' | 'OTHER_DEPT_LEADER' | 'OTHER_ORG_LEADER' | 'OTHER_ORG_LEADER_NO_DEPT' | 'OTHER_ORG_SPECIALIST';

const PASSWORD_HASH = hashPassword(PASSWORD);
const URL_IN_TEXT = 'https://evil.example/cham-cong';

let orgA = '';
let deptA = '';
let users: Record<Role | Extra, Actor>;
let slot = 0;

const sessionCookie = (id: string) => `${AUTH_COOKIE_NAME}=${signJwt({ id, email: `${id}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

const seed = async () => {
  setMcpClock();
  setOAuthClock();
  setToolTimeoutMs();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  for (const model of MCP_MODELS) await model.syncIndexes();
  await AuditLogModel.createCollection().catch(() => undefined);
  await TimesheetModel.syncIndexes();
  await OfficeDocumentContextModel.syncIndexes();
  clearMcpOrgSettingCache();
  slot = 0;

  const roles = await RoleModel.create([
    { code: 'ADMIN', name: 'Quản trị', level: 0 },
    { code: 'OFFICE_CHIEF', name: 'Chánh văn phòng', level: 1 },
    { code: 'COMMUNE_LEADER', name: 'Lãnh đạo xã', level: 2 },
    { code: 'DEPARTMENT_LEADER', name: 'Trưởng phòng', level: 3 },
    { code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
  ]);
  const roleId = (code: string) => roles.find((role: any) => role.code === code)!._id;
  const [a, b] = await OrganizationModel.create([
    { name: 'UBND Xã A', code: 'XA-A', type: 'COMMUNE' },
    { name: 'UBND Xã B', code: 'XA-B', type: 'COMMUNE' },
  ]);
  orgA = String(a._id);
  const [tuPhap, vanHoa, deptB] = await DepartmentModel.create([
    { organization: a._id, name: 'Phòng Tư pháp', code: 'TP' },
    { organization: a._id, name: 'Phòng Văn hóa', code: 'VH' },
    { organization: b._id, name: 'Phòng B', code: 'PB' },
  ]);
  deptA = String(tuPhap._id);
  const make = async (username: string, fullName: string, role: string, organization: any, department: any): Promise<Actor> => {
    const user = await UserModel.create({
      username, fullName, email: `${username}@example.test`, passwordHash: PASSWORD_HASH,
      role: roleId(role), organization, department, status: 'ACTIVE', position: role === 'SPECIALIST' ? 'Chuyên viên' : 'Lãnh đạo',
    });
    const id = String(user._id);
    return {
      id, role, department: department ? String(department) : null, organization: String(organization), fullName,
      authUser: toAuthUser(await userRepository.findAuthById(id))!,
      grantId: String(new Types.ObjectId()),
      cookie: sessionCookie(id),
    };
  };
  users = {
    OFFICE_CHIEF: await make('chanhvp', 'Phạm Chánh', 'OFFICE_CHIEF', a._id, null),
    COMMUNE_LEADER: await make('ldxa', 'Lê Chủ Tịch', 'COMMUNE_LEADER', a._id, null),
    DEPARTMENT_LEADER: await make('truongphong', 'Trần Trưởng Phòng', 'DEPARTMENT_LEADER', a._id, tuPhap._id),
    SPECIALIST: await make('chuyenvien', 'Chuyên Viên Một', 'SPECIALIST', a._id, tuPhap._id),
    SPECIALIST_2: await make('chuyenvienhai', 'Chuyên Viên Hai', 'SPECIALIST', a._id, tuPhap._id),
    LEADER_NO_DEPT: await make('truongchuagan', 'Trưởng Chưa Gán', 'DEPARTMENT_LEADER', a._id, null),
    OTHER_DEPT_LEADER: await make('truongvanhoa', 'Trưởng Văn Hóa', 'DEPARTMENT_LEADER', a._id, vanHoa._id),
    OTHER_ORG_LEADER: await make('truongxab', 'Trưởng Xã B', 'DEPARTMENT_LEADER', b._id, deptB._id),
    OTHER_ORG_LEADER_NO_DEPT: await make('truongxabchuagan', 'Trưởng Xã B Chưa Gán', 'DEPARTMENT_LEADER', b._id, null),
    OTHER_ORG_SPECIALIST: await make('chuyenvienxab', 'Chuyên Viên Xã B', 'SPECIALIST', b._id, deptB._id),
  };
  await McpOrgSettingModel.create([{ organization: a._id, enabled: true }, { organization: b._id, enabled: true }]);
};

// ---------------------------------------------------------------------------
// Fixtures and calls
// ---------------------------------------------------------------------------

const nextDate = () => {
  slot += 1;
  return new Date(Date.UTC(2027, 0, slot)).toISOString().slice(0, 10);
};

const ENTRY = { title: 'Soạn báo cáo', note: 'Theo kế hoạch', estimatedMinutes: 60, status: 'PLANNED' };

/** A timesheet of `owner` in `status` with `entries` (one by default unless DRAFT and empty is asked). */
const sheet = async (owner: Actor, status = 'DRAFT', entries: Array<Record<string, unknown>> = [ENTRY]) => {
  const created = await TimesheetModel.create({
    user: owner.id, organization: owner.organization, department: owner.department, date: nextDate(), status,
    capacityMinutes: 480, totalEstimatedMinutes: entries.reduce((sum, entry) => sum + Number(entry.estimatedMinutes), 0), entries,
    ...(status === 'SUBMITTED' ? { submittedAt: new Date('2027-01-01T03:00:00Z') } : {}),
  });
  return String(created._id);
};

const ctxOf = (caller: Actor) => ({
  http: {
    authInfo: {
      extra: {
        authUser: caller.authUser, grantId: caller.grantId, clientId: 'client-test', clientName: 'Claude',
        grantExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    },
  },
});

const newKey = () => `key-${randomUUID()}`;

const call = async (tool: ToolDefinition, caller: Actor, args: Record<string, unknown>) => {
  const parsed = tool.inputSchema.parse(args);
  const context: RequestContext = { via: 'mcp', actorId: caller.authUser.id, grantId: caller.grantId, traceId: randomUUID() };
  const result: any = await runWithRequestContext(context, () => dispatchTool(tool, parsed, ctxOf(caller) as any, { wave: 2 }));
  assert.deepEqual(scanForbidden(result.structuredContent), [], `${tool.name}: deny scanner`);
  if (!result.isError) tool.outputSchema.parse(result.structuredContent);
  return result;
};

const confirm = (caller: Actor, confirmToken: string, idempotencyKey = newKey()) =>
  call(confirmActionTool, caller, { confirmToken, idempotencyKey });

const previewAndConfirm = async (tool: ToolDefinition, actor: Actor, args: Record<string, unknown>) => {
  const shown = await call(tool, actor, args);
  if (shown.isError) return shown;
  return confirm(actor, shown.structuredContent.confirmToken);
};

const failWith = (result: any, statusCode: number, code: string, label = '') => {
  assert.equal(result.isError, true, `${label}: expected ${code}, got ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.code, code, `${label}: ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.statusCode, statusCode, label);
  return result.structuredContent;
};

const web = (actor: Actor, path: string, body: Record<string, unknown>) => server.json('POST', path, body, { cookie: actor.cookie });

type Outcome = { ok: true } | { ok: false; statusCode: number; code: string; message: string };
const webOutcome = (response: RawResponse): Outcome => (response.status < 300
  ? { ok: true }
  : { ok: false, statusCode: response.status, code: response.json?.error?.code, message: response.json?.error?.message });
const mcpOutcome = (result: any): Outcome => (result.isError
  ? { ok: false, statusCode: result.structuredContent.statusCode, code: result.structuredContent.code, message: result.structuredContent.message }
  : { ok: true });

type Settled = { ok: true; value: any } | { ok: false; error: ReturnType<typeof toErrorShape> };
const settle = async (run: () => Promise<any>): Promise<Settled> => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: toErrorShape(error) };
  }
};
const shapeOf = (settled: Settled): any => (settled.ok ? 'ok' : { statusCode: settled.error.statusCode, code: settled.error.code, message: settled.error.message });

const idOrNull = (value: unknown) => (value ? String(value) : null);

const sheetState = async (id: string) => {
  const ts: any = await TimesheetModel.findById(id).lean();
  if (!ts) return null;
  return {
    status: ts.status,
    user: idOrNull(ts.user),
    organization: idOrNull(ts.organization),
    department: idOrNull(ts.department),
    capacityMinutes: ts.capacityMinutes,
    totalEstimatedMinutes: ts.totalEstimatedMinutes,
    entries: (ts.entries ?? []).map((entry: any) => [entry.title, entry.note ?? null, entry.estimatedMinutes, entry.status, idOrNull(entry.task)]),
    submitted: Boolean(ts.submittedAt),
    reviewedBy: idOrNull(ts.reviewedBy),
    reviewed: Boolean(ts.reviewedAt),
    reviewNote: ts.reviewNote ?? null,
  };
};

const CONTEXT_KEYS = ['via', 'grantId', 'tool', 'date'];
const rawAuditsOf = async (id: string): Promise<any[]> => AuditLogModel.find({ entityId: id }).sort({ createdAt: 1, _id: 1 }).lean();
const auditsOf = async (id: string) => (await rawAuditsOf(id)).map((entry) => ({
  action: entry.action,
  actor: String(entry.actor),
  entityModel: entry.entityModel,
  organization: idOrNull(entry.organization),
  department: idOrNull(entry.department),
  metadata: Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(entry.metadata ?? {}))).filter(([key]) => !CONTEXT_KEYS.includes(key))),
}));

const assertMcpAudits = async (id: string, caller: Actor, tool: string, label = tool) => {
  const entries = await rawAuditsOf(id);
  assert.ok(entries.length > 0, `${label}: audited`);
  for (const entry of entries) {
    assert.equal(entry.entityModel, 'Timesheet', label);
    assert.deepEqual({ via: entry.metadata?.via, grantId: entry.metadata?.grantId, tool: entry.metadata?.tool }, { via: 'mcp', grantId: caller.grantId, tool }, label);
  }
};

const snapshot = async () => {
  const out: Record<string, unknown> = {};
  for (const collection of await mongoose.connection.db!.collections()) {
    if (['mcppendingactions', 'mcpcalllogs', 'mcpratebuckets'].includes(collection.collectionName)) continue;
    out[collection.collectionName] = await collection.find().sort({ _id: 1 }).toArray();
  }
  return JSON.stringify(out);
};

/** An incoming task of organization A that SPECIALIST works (as in the Story 9.1 fixtures). */
/** A deadline that keeps a fixture task "in progress" whatever the run date. */
const FAR_DUE = { 'observation.dueDate': '31/12/2099' };

/** The task ids the web timesheet form offers `actor` (TimesheetFeature.vue: GET /api/tasks?assignedToMe=true&status=IN_PROGRESS&limit=50). */
const offeredTaskIds = async (actor: Actor) => {
  const response = await server.send({ method: 'GET', path: '/api/tasks?assignedToMe=true&status=IN_PROGRESS&limit=50', headers: { cookie: actor.cookie } });
  assert.equal(response.status, 200, response.text);
  return (response.json.data as any[]).map((row) => String(row._id));
};

const officeTask = async (organization: string, assignee: Actor, set: Record<string, unknown> = {}) => {
  const id = await createOfficeTask(organization, assignee);
  if (Object.keys(set).length) await OfficeDocumentContextModel.collection.updateOne({ _id: new Types.ObjectId(id) }, { $set: set });
  return id;
};

const createOfficeTask = async (organization: string, assignee: Actor) => {
  slot += 1;
  const created = await OfficeDocumentContextModel.create({
    organizationId: organization,
    origin: 'EXTENSION',
    sourceHost: 'vanphongdientu.example.vn',
    pageType: 'incoming',
    externalDocumentId: `95-${slot}`,
    sourceUrl: 'https://vanphongdientu.example.vn/main',
    observedAt: new Date('2026-12-01T00:00:00Z'),
    observation: { available: true, modalOpen: false, subject: 'Văn bản kiểm thử', soKyHieu: `${slot}/TEST`, dueDate: '25/12/2026' },
    statusSync: {
      completed: false,
      processing: { primaryAssignee: { userId: new Types.ObjectId(assignee.id), fullName: assignee.fullName, departmentId: assignee.department }, assignees: [] },
    },
    management: {
      assignment: { userId: assignee.id, fullName: assignee.fullName, departmentId: assignee.department, departmentName: 'Phòng' },
      assignmentMode: 'AUTO',
    },
  });
  return String(created._id);
};

// ---------------------------------------------------------------------------
// Matrix: each tool × 4 roles against the web
// ---------------------------------------------------------------------------

type Scenario = {
  tool: ToolDefinition;
  /** Web route (after /api/timesheets) and body; MCP args are `{id?, ...body}`. */
  route: (id: string | null) => string;
  body: () => Record<string, unknown>;
  /** Fixture the actor acts on (null for upsert). */
  target: (actor: Actor) => Promise<string | null>;
};

const SCENARIOS: Scenario[] = [
  { tool: upsertMyTimesheetTool, route: () => '', body: () => ({ date: nextDate() }), target: async () => null },
  { tool: addMyTimesheetEntryTool, route: (id) => `/${id}/entries`, body: () => ({ estimatedMinutes: 90, title: 'Tiếp dân', note: 'Buổi sáng' }), target: (actor) => sheet(actor) },
  { tool: submitMyTimesheetTool, route: (id) => `/${id}/submit`, body: () => ({}), target: (actor) => sheet(actor) },
  {
    tool: reviewTimesheetTool,
    route: (id) => `/${id}/review`,
    body: () => ({ result: 'APPROVED', note: 'Đạt' }),
    target: () => sheet(users.SPECIALIST, 'SUBMITTED'),
  },
];

test('9.5 matrix: the four timesheet tools × 4 roles equal the web (result, sheet, validation, audit)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const outcomes: Record<string, Outcome> = {};
  for (const role of ROLES) {
    const actor = users[role];
    for (const scenario of SCENARIOS) {
      const label = `${scenario.tool.name} × ${role}`;
      const webTarget = await scenario.target(actor);
      const mcpTarget = await scenario.target(actor);
      const webBody = scenario.body();
      const mcpBody = scenario.body();
      const response = await web(actor, `/api/timesheets${scenario.route(webTarget)}`, webBody);
      const args = { ...(mcpTarget ? { id: mcpTarget } : {}), ...mcpBody };
      const result = scenario.tool.mode === 'direct'
        ? await call(scenario.tool, actor, { ...args, idempotencyKey: newKey() })
        : await previewAndConfirm(scenario.tool, actor, args);
      const outcome = mcpOutcome(result);
      outcomes[label] = outcome;
      assert.deepEqual(outcome, webOutcome(response), label);
      const webId = webTarget ?? (response.json?.data?._id ? String(response.json.data._id) : null);
      const mcpId = mcpTarget ?? (outcome.ok ? (result.structuredContent.timesheet ?? result.structuredContent.result.timesheet).id : null);
      if (webId && mcpId) {
        assert.deepEqual(await sheetState(mcpId), await sheetState(webId), label);
        assert.deepEqual(await auditsOf(mcpId), await auditsOf(webId), label);
      } else {
        assert.equal(webId, mcpId, `${label}: neither side created a sheet`);
        assert.equal(await TimesheetModel.countDocuments({ user: actor.id, date: { $in: [webBody.date, mcpBody.date] } }), 0, label);
      }
      if (outcome.ok) {
        await assertMcpAudits(mcpId!, actor, scenario.tool.name, label);
        assert.equal((await rawAuditsOf(webId!))[0].metadata.via, 'web', label);
      } else if (mcpId) {
        assert.equal((await rawAuditsOf(mcpId)).length, 0, `${label}: no audit`);
      }
    }
  }
  for (const role of ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] as const) {
    assert.deepEqual(outcomes[`upsert_my_timesheet × ${role}`], { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only specialists can create timesheets.' });
    assert.deepEqual(outcomes[`add_my_timesheet_entry × ${role}`], { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only specialists can add entries.' });
    assert.deepEqual(outcomes[`submit_my_timesheet × ${role}`], { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only specialists can submit timesheets.' });
  }
  for (const role of ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'SPECIALIST'] as const) {
    assert.deepEqual(outcomes[`review_timesheet × ${role}`], { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only department leaders can review timesheets.' });
  }
  for (const scenario of SCENARIOS.slice(0, 3)) assert.ok(outcomes[`${scenario.tool.name} × SPECIALIST`].ok, scenario.tool.name);
  assert.ok(outcomes['review_timesheet × DEPARTMENT_LEADER'].ok);
});

// ---------------------------------------------------------------------------
// AD-57 proofs and Story 9.5 AC
// ---------------------------------------------------------------------------

test('9.5 audit: upsert, add entry, submit and review commit with their AuditLog in one runMutation (via mcp, grantId, tool); a failing audit rolls the write back', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const leader = users.DEPARTMENT_LEADER;

  // Over MCP: the whole day, one audit per write.
  const date = nextDate();
  const opened = await call(upsertMyTimesheetTool, specialist, { date, idempotencyKey: newKey() });
  assert.equal(opened.isError, undefined, JSON.stringify(opened.structuredContent));
  assert.equal(opened.structuredContent.created, true);
  const id = opened.structuredContent.timesheet.id;
  assert.equal((await call(addMyTimesheetEntryTool, specialist, { id, estimatedMinutes: 120, title: 'Họp', idempotencyKey: newKey() })).isError, undefined);
  assert.equal((await call(submitMyTimesheetTool, specialist, { id, idempotencyKey: newKey() })).isError, undefined);
  const reviewed = await previewAndConfirm(reviewTimesheetTool, leader, { id, result: 'RETURNED', note: 'Thiếu việc buổi chiều' });
  assert.equal(reviewed.isError, undefined, JSON.stringify(reviewed.structuredContent));
  const entries = await rawAuditsOf(id);
  assert.deepEqual(entries.map((entry) => [entry.action, entry.metadata.tool, String(entry.actor)]), [
    ['TIMESHEET_CREATED', 'upsert_my_timesheet', specialist.id],
    ['TIMESHEET_ENTRY_ADDED', 'add_my_timesheet_entry', specialist.id],
    ['TIMESHEET_SUBMITTED', 'submit_my_timesheet', specialist.id],
    ['TIMESHEET_REVIEWED', 'review_timesheet', leader.id],
  ]);
  for (const entry of entries) {
    assert.deepEqual([entry.entityModel, entry.metadata.via, String(entry.organization), String(entry.department)], ['Timesheet', 'mcp', orgA, deptA]);
  }
  assert.equal(entries[0].metadata.grantId, specialist.grantId);
  assert.equal(entries[3].metadata.grantId, leader.grantId);

  // A failing audit rolls each write back (web path), delete-entry included.
  const failAudit = () => t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
  const cases: Array<[string, () => Promise<string | null>, (id: string | null) => Promise<unknown>]> = [
    ['upsert', async () => null, () => upsertTimesheetService(specialist.authUser, { date: '2027-06-01' })],
    ['add entry', () => sheet(specialist), (sheetId) => addEntryService(specialist.authUser, sheetId, { estimatedMinutes: 30 })],
    ['delete entry', () => sheet(specialist), async (sheetId) => {
      const current: any = await TimesheetModel.findById(sheetId).lean();
      return deleteEntryService(specialist.authUser, sheetId, String(current.entries[0]._id));
    }],
    ['submit', () => sheet(specialist), (sheetId) => submitTimesheetService(specialist.authUser, sheetId)],
    ['review', () => sheet(specialist, 'SUBMITTED'), (sheetId) => reviewTimesheetService(leader.authUser, sheetId, { result: 'APPROVED' })],
  ];
  for (const [label, prepare, run] of cases) {
    const sheetId = await prepare();
    const before = sheetId ? await sheetState(sheetId) : await TimesheetModel.countDocuments();
    const injected = failAudit();
    const refused = await settle(() => run(sheetId));
    injected.mock.restore();
    assert.equal(refused.ok, false, label);
    assert.deepEqual(sheetId ? await sheetState(sheetId) : await TimesheetModel.countDocuments(), before, `${label}: rolled back`);
    if (sheetId) assert.equal((await rawAuditsOf(sheetId)).length, 0, label);
  }

  // The web delete keeps working and is now audited.
  const deletable = await sheet(specialist);
  const current: any = await TimesheetModel.findById(deletable).lean();
  const response = await server.json('DELETE', `/api/timesheets/${deletable}/entries/${current.entries[0]._id}`, {}, { cookie: specialist.cookie });
  assert.equal(response.status, 200, response.text);
  assert.equal((await sheetState(deletable))!.entries.length, 0);
  assert.deepEqual((await rawAuditsOf(deletable)).map((entry) => [entry.action, entry.metadata.via]), [['TIMESHEET_ENTRY_DELETED', 'web']]);

  // Over MCP: the claim is released and the same key then writes once.
  const retry = await sheet(specialist);
  const key = newKey();
  const injected = failAudit();
  failWith(await call(addMyTimesheetEntryTool, specialist, { id: retry, estimatedMinutes: 45, idempotencyKey: key }), 500, 'INTERNAL_ERROR');
  injected.mock.restore();
  assert.equal(await McpIdempotencyModel.countDocuments({ idempotencyKey: key }), 0, 'claim released');
  assert.equal((await call(addMyTimesheetEntryTool, specialist, { id: retry, estimatedMinutes: 45, idempotencyKey: key })).isError, undefined);
  assert.equal((await sheetState(retry))!.entries.length, 2);
});

test('9.5 preview: every timesheet preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const leader = users.DEPARTMENT_LEADER;
  type Case = { label: string; prepare: () => Promise<string | null>; preview: (id: string | null) => Promise<any>; write: (id: string | null) => Promise<any> };
  const asUpsert = (actor: Actor, date: () => string): Case => ({
    label: `upsert ${actor.role}`,
    prepare: async () => null,
    preview: () => previewTimesheetUpsertService(actor.authUser, { date: date() }),
    write: () => upsertTimesheetService(actor.authUser, { date: date() }),
  });
  const entry = (label: string, actor: Actor, prepare: () => Promise<string | null>, body: Record<string, unknown>): Case => ({
    label: `entry ${label}`, prepare,
    preview: (id) => previewTimesheetEntryService(actor.authUser, id, body),
    write: (id) => addEntryService(actor.authUser, id, body),
  });
  const submit = (label: string, actor: Actor, prepare: () => Promise<string | null>): Case => ({
    label: `submit ${label}`, prepare,
    preview: (id) => previewTimesheetSubmitService(actor.authUser, id),
    write: (id) => submitTimesheetService(actor.authUser, id),
  });
  const review = (label: string, actor: Actor, prepare: () => Promise<string | null>, body: Record<string, unknown> = { result: 'APPROVED' }): Case => ({
    label: `review ${label}`, prepare,
    preview: (id) => previewTimesheetReviewService(actor.authUser, id, body),
    write: (id) => reviewTimesheetService(actor.authUser, id, body),
  });
  const own = () => sheet(specialist);
  const unknown = async () => String(new Types.ObjectId());
  const cases: Case[] = [
    asUpsert(specialist, () => nextDate()),
    asUpsert(leader, () => nextDate()),
    asUpsert(specialist, () => '2027/01/01'),
    { label: 'upsert existing', prepare: own, preview: async (id) => previewTimesheetUpsertService(specialist.authUser, { date: (await TimesheetModel.findById(id).lean() as any).date }), write: async (id) => upsertTimesheetService(specialist.authUser, { date: (await TimesheetModel.findById(id).lean() as any).date }) },
    entry('ok', specialist, own, { estimatedMinutes: 60, title: 'Việc' }),
    entry('leader', leader, own, { estimatedMinutes: 60 }),
    entry('another specialist', users.SPECIALIST_2, own, { estimatedMinutes: 60 }),
    entry('submitted', specialist, () => sheet(specialist, 'SUBMITTED'), { estimatedMinutes: 60 }),
    entry('too short', specialist, own, { estimatedMinutes: 10 }),
    entry('over capacity', specialist, () => sheet(specialist, 'DRAFT', [{ ...ENTRY, estimatedMinutes: 450 }]), { estimatedMinutes: 60 }),
    entry('unknown', specialist, unknown, { estimatedMinutes: 60 }),
    submit('ok', specialist, own),
    submit('empty', specialist, () => sheet(specialist, 'DRAFT', [])),
    submit('already submitted', specialist, () => sheet(specialist, 'SUBMITTED')),
    submit('another specialist', users.SPECIALIST_2, own),
    review('approve', leader, () => sheet(specialist, 'SUBMITTED')),
    review('return', leader, () => sheet(specialist, 'SUBMITTED'), { result: 'RETURNED', note: 'Bổ sung' }),
    review('draft', leader, own),
    review('bad result', leader, () => sheet(specialist, 'SUBMITTED'), { result: 'OK' }),
    review('specialist', users.SPECIALIST_2, () => sheet(specialist, 'SUBMITTED')),
    review('other department', users.OTHER_DEPT_LEADER, () => sheet(specialist, 'SUBMITTED')),
    review('other organization', users.OTHER_ORG_LEADER_NO_DEPT, () => sheet(specialist, 'SUBMITTED')),
    review('leader without department', users.LEADER_NO_DEPT, () => sheet(specialist, 'SUBMITTED')),
    review('unknown', leader, unknown),
  ];
  for (const item of cases) {
    const previewed = await item.prepare();
    const before = await snapshot();
    const preview = await settle(() => item.preview(previewed));
    assert.equal(await snapshot(), before, `${item.label}: the preview writes nothing`);
    const written = await item.prepare();
    const write = await settle(() => item.write(written));
    assert.deepEqual(shapeOf(preview), shapeOf(write), item.label);
    if (preview.ok) {
      assert.match(preview.value.fingerprint, /^[a-f0-9]{64}$/, item.label);
      if (previewed && !item.label.startsWith('upsert')) {
        assert.equal(String(preview.value.data._id), previewed, item.label);
        if (item.label.startsWith('entry')) assert.equal(preview.value.change.totalEstimatedMinutes, write.ok ? write.value.data.totalEstimatedMinutes : null, item.label);
        else assert.equal(preview.value.change.status, write.ok ? write.value.data.status : null, item.label);
      }
      if (item.label.startsWith('upsert')) assert.equal(preview.value.change.created, write.ok ? write.value.created : null, item.label);
    }
  }

  // The review preview shows the sheet, the change and the person; typed text only inside untrusted.
  const id = await sheet(specialist, 'SUBMITTED', [{ ...ENTRY, note: `xem ${URL_IN_TEXT}` }]);
  const shown = await call(reviewTimesheetTool, leader, { id, result: 'RETURNED', note: `Bổ sung ${URL_IN_TEXT}` });
  assert.equal(shown.isError, undefined, JSON.stringify(shown.structuredContent));
  const preview = shown.structuredContent;
  assert.deepEqual([preview.before.status, preview.after.status, preview.after.reviewedBy.id], ['SUBMITTED', 'RETURNED', leader.id]);
  assert.deepEqual(preview.affectedPeople.map((person: any) => person.id), [specialist.id]);
  assert.equal(preview.timesheet.person.id, specialist.id);
  assert.equal(preview.timesheet.entries[0].untrusted.note, 'xem [liên kết]');
  assert.equal(preview.untrusted.note, 'Bổ sung [liên kết]');
  assert.doesNotMatch(preview.summary, /Chuyên Viên|liên kết\]/);
  assert.ok(!JSON.stringify(preview).includes('https://'));
});

test('9.5 fingerprint: a change to a field the action reads or writes after the preview is STALE_PREVIEW for review_timesheet; the service CAS refuses a stale expectedFingerprint with 409 STALE_FINGERPRINT and writes nothing', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const leader = users.DEPARTMENT_LEADER;

  // review_timesheet: an entry changed after the preview → STALE_PREVIEW, nothing written.
  const id = await sheet(specialist, 'SUBMITTED');
  const shown = await call(reviewTimesheetTool, leader, { id, result: 'APPROVED' });
  assert.equal(shown.isError, undefined);
  await TimesheetModel.updateOne({ _id: id }, { $set: { 'entries.0.note': 'đã sửa' } });
  const changed = await sheetState(id);
  failWith(await confirm(leader, shown.structuredContent.confirmToken), 409, 'STALE_PREVIEW');
  assert.deepEqual(await sheetState(id), changed);
  assert.equal((await rawAuditsOf(id)).length, 0);

  // updatedAt and fields the review neither reads nor writes do not conflict.
  const calm = await sheet(specialist, 'SUBMITTED');
  const calmShown = await call(reviewTimesheetTool, leader, { id: calm, result: 'APPROVED' });
  await TimesheetModel.collection.updateOne({ _id: new Types.ObjectId(calm) }, { $set: { updatedAt: new Date(), totalActualMinutes: 30 } });
  const done = await confirm(leader, calmShown.structuredContent.confirmToken);
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
  assert.equal(done.structuredContent.result.timesheet.status, 'APPROVED');

  // The executor passes the stored fingerprint to the service CAS; a stale one maps to STALE_PREVIEW.
  const raced = await sheet(specialist, 'SUBMITTED');
  const context: RequestContext = { via: 'mcp', actorId: leader.id, grantId: leader.grantId, traceId: randomUUID() };
  const stale = await settle(() => runWithRequestContext(context, () => (reviewTimesheetTool as unknown as ConfirmToolDefinition).execute(
    ctxOf(leader).http.authInfo.extra as any, { id: raced, result: 'APPROVED' } as any,
    { actionId: 'x', entityId: raced, fingerprint: 'f'.repeat(64), roleCode: 'DEPARTMENT_LEADER' },
  )));
  assert.equal(shapeOf(stale).code, 'STALE_PREVIEW');
  assert.equal((await sheetState(raced))!.status, 'SUBMITTED');

  // Service CAS for each write that takes expectedFingerprint: a change after the preview is refused, nothing written.
  const writes: Array<[string, () => Promise<string>, (sheetId: string) => Promise<any>, (sheetId: string, fp: string) => Promise<any>, Record<string, unknown>]> = [
    ['add entry', () => sheet(specialist), (sheetId) => previewTimesheetEntryService(specialist.authUser, sheetId, { estimatedMinutes: 30 }),
      (sheetId, fp) => addEntryService(specialist.authUser, sheetId, { estimatedMinutes: 30 }, { expectedFingerprint: fp }), { $push: { entries: { title: 'Chen', estimatedMinutes: 15 } }, $inc: { totalEstimatedMinutes: 15 } }],
    ['submit', () => sheet(specialist), (sheetId) => previewTimesheetSubmitService(specialist.authUser, sheetId),
      (sheetId, fp) => submitTimesheetService(specialist.authUser, sheetId, { expectedFingerprint: fp }), { $push: { entries: { title: 'Chen', estimatedMinutes: 15 } } }],
    ['review', () => sheet(specialist, 'SUBMITTED'), (sheetId) => previewTimesheetReviewService(leader.authUser, sheetId, { result: 'APPROVED' }),
      (sheetId, fp) => reviewTimesheetService(leader.authUser, sheetId, { result: 'APPROVED' }, { expectedFingerprint: fp }), { $set: { 'entries.0.estimatedMinutes': 90 } }],
  ];
  for (const [label, prepare, preview, write, change] of writes) {
    const sheetId = await prepare();
    const { fingerprint } = await preview(sheetId);
    await TimesheetModel.updateOne({ _id: sheetId }, change);
    const before = await sheetState(sheetId);
    const refused = await settle(() => write(sheetId, fingerprint));
    assert.deepEqual(shapeOf(refused), { statusCode: 409, code: TIMESHEET_STALE_CODE, message: 'Bảng chấm công đã thay đổi sau khi xem trước. Hãy tải lại rồi thử lại.' }, label);
    assert.deepEqual(await sheetState(sheetId), before, `${label}: nothing written`);
    // With the current fingerprint the same write goes through.
    const fresh = await preview(sheetId);
    assert.equal((await settle(() => write(sheetId, fresh.fingerprint))).ok, true, `${label}: fresh fingerprint`);
  }
});

test('9 review M2: review_timesheet previewed, then reviewed by someone else on the web (approved or returned), is STALE_PREVIEW at confirm_action, the action FAILED and nothing more written', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  for (const [label, otherResult] of [['approved meanwhile', 'APPROVED'], ['returned meanwhile', 'RETURNED']] as const) {
    const id = await sheet(specialist, 'SUBMITTED');
    const shown = await call(reviewTimesheetTool, users.DEPARTMENT_LEADER, { id, result: 'APPROVED', note: 'Đạt' });
    assert.equal(shown.isError, undefined, JSON.stringify(shown.structuredContent));
    // Another leader of the organization (no department, allowed on the web) reviews it first.
    const response = await web(users.LEADER_NO_DEPT, `/api/timesheets/${id}/review`, { result: otherResult, note: 'Đã xem' });
    assert.equal(response.status, 200, response.text);
    const after = await sheetState(id);
    const audits = (await rawAuditsOf(id)).length;
    failWith(await confirm(users.DEPARTMENT_LEADER, shown.structuredContent.confirmToken), 409, 'STALE_PREVIEW', label);
    const action: any = await McpPendingActionModel.findById(shown.structuredContent.confirmToken).lean();
    assert.equal(action.status, 'FAILED', label);
    assert.deepEqual(await sheetState(id), after, `${label}: nothing more written`);
    assert.equal((await rawAuditsOf(id)).length, audits, `${label}: no audit`);
    // A fresh preview answers the web's own refusal.
    failWith(await call(reviewTimesheetTool, users.DEPARTMENT_LEADER, { id, result: 'APPROVED' }), 409, 'CONFLICT', `${label}: fresh preview`);
  }
});

test('9.5 org check: reviewTimesheetService refuses a reviewer of another organization (or none) with 403 on the web and over MCP; the same-organization review succeeds', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const ORG_MESSAGE = 'Bảng chấm công không thuộc tổ chức của bạn.';

  // Web: a leader of organization B without a department (passed every check before Story 9.5) and one with a department.
  for (const outsider of [users.OTHER_ORG_LEADER_NO_DEPT, users.OTHER_ORG_LEADER]) {
    const id = await sheet(specialist, 'SUBMITTED');
    const response = await web(outsider, `/api/timesheets/${id}/review`, { result: 'APPROVED' });
    assert.deepEqual(webOutcome(response), { ok: false, statusCode: 403, code: 'FORBIDDEN', message: ORG_MESSAGE }, outsider.fullName);
    assert.equal((await sheetState(id))!.status, 'SUBMITTED');
    // MCP: refused at preview, no pending action.
    const before = await McpPendingActionModel.countDocuments();
    const refused = failWith(await call(reviewTimesheetTool, outsider, { id, result: 'APPROVED' }), 403, 'FORBIDDEN', outsider.fullName);
    assert.equal(refused.message, ORG_MESSAGE);
    assert.equal(await McpPendingActionModel.countDocuments(), before);
    assert.equal((await rawAuditsOf(id)).length, 0);
  }
  // A reviewer without organization.
  const homeless = { ...users.DEPARTMENT_LEADER.authUser, organization: '' } as AuthUser;
  const id = await sheet(specialist, 'SUBMITTED');
  assert.deepEqual(shapeOf(await settle(() => reviewTimesheetService(homeless, id, { result: 'APPROVED' }))), { statusCode: 403, code: 'FORBIDDEN', message: ORG_MESSAGE });

  // Success on the web: the department leader, and (unchanged) a same-organization leader without a department.
  for (const reviewer of [users.DEPARTMENT_LEADER, users.LEADER_NO_DEPT]) {
    const ok = await sheet(specialist, 'SUBMITTED');
    const response = await web(reviewer, `/api/timesheets/${ok}/review`, { result: 'APPROVED', note: 'Tốt' });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual([(await sheetState(ok))!.status, (await sheetState(ok))!.reviewedBy], ['APPROVED', reviewer.id]);
  }
  // Success over MCP.
  const viaMcp = await sheet(specialist, 'SUBMITTED');
  const done = await previewAndConfirm(reviewTimesheetTool, users.DEPARTMENT_LEADER, { id: viaMcp, result: 'APPROVED' });
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));

  // Own-sheet writes: another organization's specialist (not their sheet: CONFIRM_REQUIRED, review L5), a specialist without organization.
  const foreign = await call(addMyTimesheetEntryTool, users.OTHER_ORG_SPECIALIST, { id: await sheet(specialist), estimatedMinutes: 30, idempotencyKey: newKey() });
  failWith(foreign, 409, 'CONFIRM_REQUIRED', 'another organization');
  const noOrg = { ...specialist.authUser, organization: '' } as AuthUser;
  assert.deepEqual(shapeOf(await settle(() => upsertTimesheetService(noOrg, { date: nextDate() }))), { statusCode: 403, code: 'FORBIDDEN', message: 'No organization assigned.' });

  // 8.W2-INT-003 (review H1): the task id is one the web timesheet form offers (GET /api/tasks?assignedToMe=true&status=IN_PROGRESS);
  // a task of another organization is refused over MCP with 404 and nothing is written.
  const own = await officeTask(orgA, specialist, FAR_DUE);
  const offered = await offeredTaskIds(specialist);
  assert.deepEqual(offered, [own], 'the web form offers the task');
  const otherOrgTask = await officeTask(users.OTHER_ORG_SPECIALIST.organization, users.OTHER_ORG_SPECIALIST);
  const target = await sheet(specialist);
  failWith(await call(addMyTimesheetEntryTool, specialist, { id: target, estimatedMinutes: 30, taskId: otherOrgTask, idempotencyKey: newKey() }), 404, 'NOT_FOUND', 'task of another organization');
  assert.equal((await sheetState(target))!.entries.length, 1, 'nothing written');
  const linked = await call(addMyTimesheetEntryTool, specialist, { id: target, estimatedMinutes: 30, taskId: offered[0], idempotencyKey: newKey() });
  assert.equal(linked.isError, undefined, JSON.stringify(linked.structuredContent));
  assert.equal((await sheetState(target))!.entries[1][4], offered[0], 'the task id is stored as the web stores it');
});

test('9 review H1: add_my_timesheet_entry accepts exactly the task ids the web timesheet form offers; any other id (another person, another organization, completed, overdue, product, legacy Task, unknown) is the same 404 and nothing is written', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const own = await officeTask(orgA, specialist, FAR_DUE);
  // The web: the form lists the caller's in-progress tasks; the web API itself stores whatever id it is sent.
  assert.deepEqual(await offeredTaskIds(specialist), [own]);
  const webSheet = await sheet(specialist);
  const webResponse = await web(specialist, `/api/timesheets/${webSheet}/entries`, { estimatedMinutes: 30, title: 'Soạn báo cáo', taskId: own });
  assert.equal(webResponse.status, 200, webResponse.text);
  const mcpSheet = await sheet(specialist);
  const linked = await call(addMyTimesheetEntryTool, specialist, { id: mcpSheet, estimatedMinutes: 30, title: 'Soạn báo cáo', taskId: own, idempotencyKey: newKey() });
  assert.equal(linked.isError, undefined, JSON.stringify(linked.structuredContent));
  assert.deepEqual((await sheetState(mcpSheet))!.entries, (await sheetState(webSheet))!.entries, 'stored as the web stores it');
  assert.equal(linked.structuredContent.timesheet.entries.length, 2);

  const legacy = await TaskModel.create({
    organization: orgA, type: 'DEADLINE', title: 'Công việc cũ', assignedBy: users.DEPARTMENT_LEADER.id, assignedTo: specialist.id, status: 'IN_PROGRESS',
  });
  const refused: Record<string, string> = {
    'another specialist of the organization': await officeTask(orgA, users.SPECIALIST_2, FAR_DUE),
    'another organization': await officeTask(users.OTHER_ORG_SPECIALIST.organization, users.OTHER_ORG_SPECIALIST, FAR_DUE),
    completed: await officeTask(orgA, specialist, { ...FAR_DUE, 'statusSync.completed': true, 'statusSync.completedAt': new Date('2026-12-01T03:00:00Z') }),
    overdue: await officeTask(orgA, specialist, { 'observation.dueDate': '01/01/2026' }),
    'not required': await officeTask(orgA, specialist, { ...FAR_DUE, 'management.notRequired': { status: 'CONFIRMED' } }),
    'outgoing product': await officeTask(orgA, specialist, { ...FAR_DUE, pageType: 'outgoing' }),
    'legacy Task': String(legacy._id),
    unknown: String(new Types.ObjectId()),
  };
  assert.deepEqual(await offeredTaskIds(specialist), [own], 'the web form offers none of them');
  const target = await sheet(specialist);
  const before = await sheetState(target);
  for (const [label, taskId] of Object.entries(refused)) {
    const result = failWith(await call(addMyTimesheetEntryTool, specialist, { id: target, estimatedMinutes: 30, taskId, idempotencyKey: newKey() }), 404, 'NOT_FOUND', label);
    assert.equal(result.message, 'Không tìm thấy công việc này trong danh sách công việc đang làm của bạn (màn chấm công chỉ cho chọn các công việc đó).', label);
  }
  assert.deepEqual(await sheetState(target), before, 'nothing written');
  assert.equal((await rawAuditsOf(target)).length, 0);
  assert.match(String((addMyTimesheetEntryTool.inputSchema.shape.taskId as any).description), /công việc đang làm của tôi/);
});

test("9.5 ownership: the direct timesheet tools write only the caller's own sheet; another person's sheet is refused through the service preview and nothing is written", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const id = await sheet(users.SPECIALIST);
  const before = await sheetState(id);
  const unknown = String(new Types.ObjectId());
  const otherOrgSheet = await sheet(users.OTHER_ORG_SPECIALIST);
  for (const [tool, args] of [
    [addMyTimesheetEntryTool, { estimatedMinutes: 30 }],
    [submitMyTimesheetTool, {}],
  ] as const) {
    const result = await call(tool, users.SPECIALIST_2, { id, ...args, idempotencyKey: newKey() });
    const response = await web(users.SPECIALIST_2, tool === submitMyTimesheetTool ? `/api/timesheets/${id}/submit` : `/api/timesheets/${id}/entries`, { estimatedMinutes: 30 });
    // The web answers 403; MCP (AD-55, review L5) answers CONFIRM_REQUIRED, the same for another organization's sheet and an unknown id.
    assert.deepEqual(webOutcome(response), { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'This is not your timesheet.' }, tool.name);
    const refusal = mcpOutcome(result);
    assert.deepEqual({ ...refusal, message: undefined }, { ok: false, statusCode: 409, code: 'CONFIRM_REQUIRED', message: undefined }, tool.name);
    for (const other of [otherOrgSheet, unknown]) {
      assert.deepEqual(mcpOutcome(await call(tool, users.SPECIALIST_2, { id: other, ...args, idempotencyKey: newKey() })), refusal, `${tool.name}: no existence leak`);
    }
  }
  // The guard runs before the executor: a foreign task id on someone else's sheet is the ownership refusal, not the task check.
  const foreignTask = await officeTask(users.OTHER_ORG_SPECIALIST.organization, users.OTHER_ORG_SPECIALIST);
  failWith(await call(addMyTimesheetEntryTool, users.SPECIALIST_2, { id, estimatedMinutes: 30, taskId: foreignTask, idempotencyKey: newKey() }), 409, 'CONFIRM_REQUIRED');
  assert.deepEqual(await sheetState(id), before, 'nothing written');
  assert.equal((await rawAuditsOf(id)).length, 0);

  // upsert has no user field: the sheet is always the caller's.
  assert.equal('user' in upsertMyTimesheetTool.inputSchema.shape || 'userId' in upsertMyTimesheetTool.inputSchema.shape, false);
  assert.throws(() => upsertMyTimesheetTool.inputSchema.parse({ userId: users.SPECIALIST_2.id, idempotencyKey: newKey() }));

  // No tool deletes an entry (tool-catalog "Chặn").
  const timesheetTools = TOOL_REGISTRY.filter((tool) => /timesheet/.test(tool.name));
  assert.deepEqual(timesheetTools.map((tool) => tool.name).sort(), [
    'add_my_timesheet_entry', 'get_department_timesheets', 'get_my_timesheet', 'review_timesheet', 'submit_my_timesheet', 'upsert_my_timesheet',
  ]);
  for (const tool of timesheetTools) assert.equal('entryId' in (tool.inputSchema as any).shape, false, tool.name);
  assert.ok(!TOOL_REGISTRY.some((tool) => /delete|remove/.test(tool.name)));
});

test('9.5 idempotency: a replayed key returns the stored result and the sheet or entry is written once', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const date = nextDate();
  const key = newKey();
  const first = await call(upsertMyTimesheetTool, specialist, { date, idempotencyKey: key });
  const second = await call(upsertMyTimesheetTool, specialist, { date, idempotencyKey: key });
  assert.equal(first.isError, undefined, JSON.stringify(first.structuredContent));
  assert.deepEqual(second.structuredContent, first.structuredContent);
  assert.equal(first.structuredContent.created, true);
  // A new key on the same day returns the existing sheet, as the web does.
  const third = await call(upsertMyTimesheetTool, specialist, { date, idempotencyKey: newKey() });
  assert.equal(third.structuredContent.created, false);
  assert.equal(third.structuredContent.timesheet.id, first.structuredContent.timesheet.id);
  assert.equal(await TimesheetModel.countDocuments({ user: specialist.id, date }), 1);
  assert.equal((await rawAuditsOf(first.structuredContent.timesheet.id)).length, 1);

  const id = first.structuredContent.timesheet.id;
  const entryKey = newKey();
  const added = await call(addMyTimesheetEntryTool, specialist, { id, estimatedMinutes: 60, title: 'Họp giao ban', idempotencyKey: entryKey });
  const replayed = await call(addMyTimesheetEntryTool, specialist, { id, estimatedMinutes: 60, title: 'Họp giao ban', idempotencyKey: entryKey });
  assert.deepEqual(replayed.structuredContent, added.structuredContent);
  assert.equal((await sheetState(id))!.entries.length, 1);
  failWith(await call(addMyTimesheetEntryTool, specialist, { id, estimatedMinutes: 30, idempotencyKey: entryKey }), 409, 'IDEMPOTENCY_KEY_REUSED');

  const submitKey = newKey();
  const submitted = await call(submitMyTimesheetTool, specialist, { id, idempotencyKey: submitKey });
  assert.equal(submitted.structuredContent.timesheet.status, 'SUBMITTED');
  assert.deepEqual((await call(submitMyTimesheetTool, specialist, { id, idempotencyKey: submitKey })).structuredContent, submitted.structuredContent);
  assert.equal((await rawAuditsOf(id)).filter((entry) => entry.action === 'TIMESHEET_SUBMITTED').length, 1);
});

test('9.5 readiness and waves: the four tools are wave 2 (absent at MCP_WAVE=1, present at 2 by role), the gate opens with these proofs', () => {
  const names = ['upsert_my_timesheet', 'add_my_timesheet_entry', 'submit_my_timesheet', 'review_timesheet'];
  const tools = [...TIMESHEET_WRITE_TOOLS, ...TIMESHEET_CONFIRM_TOOLS];
  assert.deepEqual(tools.map((tool) => tool.name), names);
  assert.deepEqual(validateRegistry(TOOL_REGISTRY), []);
  for (const tool of tools) {
    assert.ok(TOOL_REGISTRY.includes(tool), tool.name);
    assert.equal(tool.wave, 2, tool.name);
  }
  assert.deepEqual(tools.map((tool) => tool.mode), ['direct', 'direct', 'direct', 'confirm']);
  for (const code of ROLES) {
    const role = { role: { id: 'r', code, level: 1 } };
    const wave1 = visibleTools(role, 1).map((tool) => tool.name);
    const wave2 = visibleTools(role, 2).map((tool) => tool.name);
    for (const name of names) assert.ok(!wave1.includes(name), `${name} hidden at wave 1 for ${code}`);
    const expected = code === 'SPECIALIST' ? names.slice(0, 3) : code === 'DEPARTMENT_LEADER' ? ['review_timesheet'] : [];
    assert.deepEqual(names.filter((name) => wave2.includes(name)), expected, code);
  }
  const services = ['timesheetService.upsert', 'timesheetService.addEntry', 'timesheetService.submit', 'timesheetService.review'];
  assert.deepEqual(tools.flatMap((tool) => tool.services ?? []), services);
  for (const key of services) {
    for (const item of ['auditInRunMutation', 'previewRead', 'fingerprint', 'orgCheck'] as const) {
      const point: any = SERVICE_READINESS[key][item];
      assert.equal(point.ready, true, `${key}.${item}`);
      assert.equal(point.test.file, TIMESHEET_TEST_FILE, `${key}.${item}`);
      assert.ok(Object.values(TIMESHEET_PROOFS).includes(point.test.name), `${key}.${item}`);
      assert.equal(defaultTestExists(point.test), true, `${key}.${item}: proving test exists`);
    }
  }
  assert.deepEqual(checkWaveGate(tools, SERVICE_READINESS, 2), []);
  assert.deepEqual(checkWaveGate(tools, {}, 1), [], 'not gated at MCP_WAVE=1');
  assert.ok(checkWaveGate(tools, {}, 2).length > 0, 'gated at MCP_WAVE=2');
});
