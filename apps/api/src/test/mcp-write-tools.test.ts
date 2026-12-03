import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { NotificationModel } from '../models/notification.model';
import { OfficeDocumentContextModel } from '../models/office-document-context.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { WorkDeclarationModel } from '../models/work-declaration.model';
import { flushCallLogs } from '../mcp/call-log';
import { setMcpClock } from '../mcp/clock';
import { toVietnamIso } from '../mcp/dates';
import { MCP_MODELS } from '../mcp/indexes';
import { scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { setToolTimeoutMs } from '../mcp/result';
import { dispatchTool } from '../mcp/server';
import {
  AD45_MARK_READ_EXEMPTION,
  SERVICE_READINESS,
  WRITE_TOOLS_TEST_FILE,
  WRITE_TOOL_PROOFS,
  checkWaveGate,
  defaultTestExists,
} from '../mcp/service-readiness';
import { untrustedText } from '../mcp/untrusted';
import { markAllNotificationsReadTool, markNotificationReadTool } from '../mcp/tools/write-notifications';
import {
  WORK_DECLARATION_WRITE_TOOLS,
  cancelMyWorkDeclarationTool,
  cancelPointAdjustmentTool,
  createMyWorkDeclarationTool,
  requestPointAdjustmentTool,
  rescheduleMyWorkDeclarationTool,
  submitMyCompletionTool,
  submitMyWorkDeclarationTool,
  updateMyWorkDeclarationTool,
} from '../mcp/tools/write-work-declarations';
import { setOAuthClock } from '../oauth/clock';
import { notificationRepository } from '../repositories/notification.repository';
import { userRepository } from '../repositories/user.repository';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { signJwt } from '../utils/jwt';
import { hashPassword } from '../utils/password';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { connectAccount, mcpCallTool, mcpPost, mcpRpc } from './helpers/mcp-client';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, PASSWORD } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

// Story 8.14: wave-1 direct write tools (8.WR-INT-001..007, 8.WR-UNIT-002,
// 8.MX for these tools). Every tool is compared with the web route it mirrors
// (same input → same result, state, validation, audit and notifications),
// on a real replica set, through `dispatchTool` and over real OAuth + HTTP.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const ROLES = ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] as const;
type Role = (typeof ROLES)[number];

type Actor = {
  id: string;
  role: string;
  department: string | null;
  authUser: AuthUser;
  grantId: string;
  cookie: string;
};

const PASSWORD_HASH = hashPassword(PASSWORD);
const NOW = new Date('2026-12-01T02:00:00.000Z');

let orgA: string;
let orgB: string;
let deptA: string;
let users: Record<Role, Actor> & { SPECIALIST_2: Actor; OTHER_ORG: Actor };
let clientId: string;

const sessionCookie = (id: string) => `${AUTH_COOKIE_NAME}=${signJwt({ id, email: `${id}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

const seed = async () => {
  setMcpClock();
  setOAuthClock();
  setToolTimeoutMs();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  for (const model of MCP_MODELS) await model.syncIndexes();
  for (const model of [WorkDeclarationModel, AuditLogModel, NotificationModel]) await model.createCollection().catch(() => undefined);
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
  orgB = String(b._id);
  const [tuPhap, deptB] = await DepartmentModel.create([
    { organization: a._id, name: 'Phòng Tư pháp', code: 'TP' },
    { organization: b._id, name: 'Phòng B', code: 'PB' },
  ]);
  deptA = String(tuPhap._id);

  const makeUser = async (username: string, fullName: string, role: string, organization: any, department: any): Promise<Actor> => {
    const user = await UserModel.create({
      username, fullName, email: `${username}@example.test`, passwordHash: PASSWORD_HASH,
      role: roleId(role), organization, department, status: 'ACTIVE',
    });
    const id = String(user._id);
    return {
      id,
      role,
      department: department ? String(department) : null,
      authUser: toAuthUser(await userRepository.findAuthById(id))!,
      grantId: String(new Types.ObjectId()),
      cookie: sessionCookie(id),
    };
  };
  users = {
    OFFICE_CHIEF: await makeUser('chanhvp', 'Phạm Chánh', 'OFFICE_CHIEF', a._id, null),
    COMMUNE_LEADER: await makeUser('ldxa', 'Lê Chủ Tịch', 'COMMUNE_LEADER', a._id, null),
    DEPARTMENT_LEADER: await makeUser('truongphong', 'Trần Trưởng Phòng', 'DEPARTMENT_LEADER', a._id, tuPhap._id),
    SPECIALIST: await makeUser('chuyenvien', 'Chuyên Viên Một', 'SPECIALIST', a._id, tuPhap._id),
    SPECIALIST_2: await makeUser('chuyenvienhai', 'Chuyên Viên Hai', 'SPECIALIST', a._id, tuPhap._id),
    OTHER_ORG: await makeUser('xab', 'Người Xã B', 'SPECIALIST', b._id, deptB._id),
  };
  await McpOrgSettingModel.create([{ organization: a._id, enabled: true }, { organization: b._id, enabled: false }]);
  const client = await McpOAuthClientModel.create({ clientId: 'ewk_client_test_claude_0814', clientName: 'Claude', redirectUris: [CLAUDE_CALLBACK] });
  clientId = client.clientId;
};

// ---------------------------------------------------------------------------
// Declarations and helpers
// ---------------------------------------------------------------------------

let slot = 0;
/** A fresh 30-minute slot (no overlap, under the daily capacity) for every declaration or reschedule. */
const nextSlot = () => {
  slot += 1;
  const start = new Date(Date.UTC(2027, 0, 4 + Math.floor(slot / 8), 1 + (slot % 8), 0));
  return { start, end: new Date(start.getTime() + 30 * 60_000) };
};
/** `YYYY-MM-DDTHH:mm` in Vietnam time, the form the web date-time inputs send. */
const vnLocal = (date: Date) => toVietnamIso(date)!.slice(0, 16);

const approverOf = (owner: Actor): Actor => {
  if (owner.role === 'SPECIALIST') return users.DEPARTMENT_LEADER;
  if (owner.role === 'DEPARTMENT_LEADER') return users.OFFICE_CHIEF;
  return owner; // OFFICE_CHIEF / COMMUNE_LEADER approve their own work
};

const approvedState = (owner: Actor) => ({
  status: 'APPROVED',
  approval: {
    currentApprover: approverOf(owner).id, openToHigher: false, submittedAt: NOW, approvedAt: NOW,
    history: [{ action: 'APPROVED', actor: approverOf(owner).id, fromApprover: approverOf(owner).id, actedAt: NOW }],
  },
});
const completedState = (owner: Actor) => ({
  ...approvedState(owner),
  status: 'COMPLETED',
  completion: { submittedAt: NOW, confirmedAt: NOW, submittedResult: 'Đã hoàn thành báo cáo' },
});
const pendingAdjustmentState = (owner: Actor) => ({
  ...approvedState(owner),
  pointAdjustment: {
    status: 'PENDING', requestedPoint: 3, reason: 'Khối lượng lớn hơn dự kiến', requestedBy: owner.id, requestedAt: NOW,
    currentApprover: approverOf(owner).id,
    history: [{ action: 'REQUESTED', actor: owner.id, toApprover: approverOf(owner).id, requestedPoint: 3, note: 'Khối lượng lớn hơn dự kiến', actedAt: NOW }],
  },
});

const declaration = async (owner: Actor, state: Record<string, unknown> = {}, organization = orgA) => {
  const { start, end } = nextSlot();
  const created = await WorkDeclarationModel.create({
    organization, department: owner.department, createdBy: owner.id,
    title: 'Soạn báo cáo tháng', description: 'Tổng hợp số liệu của phòng',
    workStartAt: start, workEndAt: end, durationMinutes: 30, declaredPoint: 2, revision: 1, status: 'DRAFT',
    ...state,
  });
  return String(created._id);
};

const ctxOf = (caller: Actor) => ({
  http: {
    authInfo: {
      extra: {
        authUser: caller.authUser,
        grantId: caller.grantId,
        clientId: 'client-test',
        clientName: 'Claude',
        grantExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    },
  },
});

const newKey = () => `key-${randomUUID()}`;

/** Calls a tool as the SDK would (input parsed by its schema) inside an MCP request context. */
const call = async (tool: ToolDefinition, caller: Actor, args: Record<string, unknown>, options: { parse?: boolean } = {}) => {
  const input = { idempotencyKey: newKey(), ...args };
  const parsed = options.parse === false ? input : tool.inputSchema.parse(input);
  const context: RequestContext = { via: 'mcp', actorId: caller.authUser.id, grantId: caller.grantId, traceId: randomUUID() };
  const result: any = await runWithRequestContext(context, () => dispatchTool(tool, parsed, ctxOf(caller) as any, { wave: 1 }));
  if (!result.isError) {
    tool.outputSchema.parse(result.structuredContent);
    assert.deepEqual(scanForbidden(result.structuredContent), [], `${tool.name}: deny scanner`);
  }
  return result;
};

const ok = async (tool: ToolDefinition, caller: Actor, args: Record<string, unknown>) => {
  const result = await call(tool, caller, args);
  assert.equal(result.isError, undefined, `${tool.name}: ${JSON.stringify(result.structuredContent)}`);
  return result.structuredContent;
};

const fail = async (tool: ToolDefinition, caller: Actor, args: Record<string, unknown>, statusCode: number, code: string) => {
  const result = await call(tool, caller, args);
  assert.equal(result.isError, true, `${tool.name}: expected ${code}, got ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.code, code, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.statusCode, statusCode, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};

const web = (actor: Actor, method: string, path: string, body: Record<string, unknown> = {}) =>
  server.json(method, path, body, { cookie: actor.cookie });

type Outcome = { ok: true } | { ok: false; statusCode: number; code: string; message: string };
const webOutcome = (response: RawResponse): Outcome => (response.status < 300
  ? { ok: true }
  : { ok: false, statusCode: response.status, code: response.json?.error?.code, message: response.json?.error?.message });
const mcpOutcome = (result: any): Outcome => (result.isError
  ? { ok: false, statusCode: result.structuredContent.statusCode, code: result.structuredContent.code, message: result.structuredContent.message }
  : { ok: true });

const idOrNull = (value: unknown) => (value ? String(value) : null);

/** Declaration state without ids, times and timestamps of the record itself. */
const stateOf = async (id: string) => {
  const d: any = await WorkDeclarationModel.findById(id).lean();
  if (!d) return null;
  const adjustment = d.pointAdjustment ?? {};
  return {
    status: d.status,
    revision: d.revision,
    title: d.title,
    description: d.description,
    durationMinutes: d.durationMinutes,
    declaredPoint: d.declaredPoint,
    workSource: d.workSource,
    organization: idOrNull(d.organization),
    department: idOrNull(d.department),
    createdBy: idOrNull(d.createdBy),
    assignedBy: idOrNull(d.assignedBy),
    sourceDocument: idOrNull(d.sourceDocument),
    approval: {
      currentApprover: idOrNull(d.approval?.currentApprover),
      openToHigher: Boolean(d.approval?.openToHigher),
      submitted: Boolean(d.approval?.submittedAt),
      approved: Boolean(d.approval?.approvedAt),
      history: (d.approval?.history ?? []).map((entry: any) => [entry.action, idOrNull(entry.actor), idOrNull(entry.toApprover), entry.note ?? null]),
    },
    completion: { submittedResult: d.completion?.submittedResult ?? null, submitted: Boolean(d.completion?.submittedAt) },
    pointAdjustment: {
      status: adjustment.status ?? null,
      requestedPoint: adjustment.requestedPoint ?? null,
      requestedReworkCount: adjustment.requestedReworkCount ?? null,
      reason: adjustment.reason ?? null,
      requestedBy: idOrNull(adjustment.requestedBy),
      currentApprover: idOrNull(adjustment.currentApprover),
      history: (adjustment.history ?? []).map((entry: any) => [entry.action, idOrNull(entry.actor), entry.note ?? null]),
    },
  };
};

const CONTEXT_KEYS = ['via', 'grantId', 'tool'];
const TIME_KEYS = ['workStartAt', 'workEndAt', 'previousStartAt', 'previousEndAt'];
const rawAuditsOf = async (id: string): Promise<any[]> => AuditLogModel.find({ entityId: id }).sort({ createdAt: 1, _id: 1 }).lean();
/** Audit entries without the request-context keys (checked separately) and the slot times. */
const auditsOf = async (id: string) => (await rawAuditsOf(id)).map((entry) => ({
  action: entry.action,
  actor: String(entry.actor),
  metadata: Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(entry.metadata ?? {})))
    .filter(([key]) => !CONTEXT_KEYS.includes(key) && !TIME_KEYS.includes(key))),
}));
const notificationsOf = async (id: string) => ((await NotificationModel.find({ relatedId: id }).lean()) as any[])
  .map((entry) => ({ recipient: String(entry.recipient), type: entry.type, title: entry.title, body: entry.body ?? null, read: Boolean(entry.readAt) }))
  .sort((left, right) => `${left.recipient}${left.type}`.localeCompare(`${right.recipient}${right.type}`));

/** Every audit of `id` written by `caller` through `tool` carries `{via: 'mcp', grantId, tool}`. */
const assertMcpAudits = async (id: string, caller: Actor, tool: string, label = tool) => {
  const entries = await rawAuditsOf(id);
  assert.ok(entries.length > 0, `${label}: audited`);
  for (const entry of entries) {
    assert.deepEqual(
      { via: entry.metadata?.via, grantId: entry.metadata?.grantId, tool: entry.metadata?.tool },
      { via: 'mcp', grantId: caller.grantId, tool },
      label,
    );
  }
};

// ---------------------------------------------------------------------------
// Scenarios: one per tool acting on an existing declaration, with the web route it mirrors
// ---------------------------------------------------------------------------

type Call = { method: string; path: string; body: Record<string, unknown> };
type Scenario = {
  tool: ToolDefinition;
  state: (owner: Actor) => Record<string, unknown>;
  web: (owner: Actor, id: string, revision: number) => Call;
  mcp: (owner: Actor, id: string, revision: number) => Record<string, unknown>;
};

const base = (id: string) => `/api/work-declarations/${id}`;

const SCENARIOS: Scenario[] = [
  {
    tool: updateMyWorkDeclarationTool,
    state: () => ({}),
    web: (_owner, id, revision) => {
      return {
        method: 'PATCH', path: base(id), body: {
          revision, title: 'Soạn báo cáo tháng 12', description: 'Tổng hợp số liệu của phòng', declaredPoint: 2,
          // The web form resends the stored times.
          workStartAt: '__keep__', workEndAt: '__keep__',
        },
      };
    },
    mcp: (_owner, id, revision) => ({ id, revision, title: 'Soạn báo cáo tháng 12' }),
  },
  {
    tool: rescheduleMyWorkDeclarationTool,
    state: (owner) => completedState(owner),
    web: (_owner, id, revision) => {
      const { start, end } = nextSlot();
      return { method: 'PATCH', path: `${base(id)}/schedule`, body: { revision, workStartAt: vnLocal(start), workEndAt: vnLocal(end) } };
    },
    mcp: (_owner, id, revision) => {
      const { start, end } = nextSlot();
      return { id, revision, workStartAt: vnLocal(start), workEndAt: vnLocal(end) };
    },
  },
  {
    tool: submitMyWorkDeclarationTool,
    state: () => ({}),
    web: (_owner, id, revision) => ({ method: 'POST', path: `${base(id)}/submit`, body: { revision, note: 'Kính gửi lãnh đạo' } }),
    mcp: (_owner, id, revision) => ({ id, revision, note: 'Kính gửi lãnh đạo' }),
  },
  {
    tool: cancelMyWorkDeclarationTool,
    state: () => ({}),
    web: (_owner, id, revision) => ({ method: 'POST', path: `${base(id)}/cancel`, body: { revision } }),
    mcp: (_owner, id, revision) => ({ id, revision }),
  },
  {
    tool: submitMyCompletionTool,
    state: (owner) => approvedState(owner),
    web: (_owner, id, revision) => ({ method: 'POST', path: `${base(id)}/completion/submit`, body: { revision, result: 'Đã nộp báo cáo' } }),
    mcp: (_owner, id, revision) => ({ id, revision, result: 'Đã nộp báo cáo' }),
  },
  {
    tool: requestPointAdjustmentTool,
    state: (owner) => approvedState(owner),
    web: (_owner, id, revision) => ({ method: 'POST', path: `${base(id)}/point-adjustment/request`, body: { revision, requestedPoint: 4, reason: 'Phát sinh thêm hồ sơ' } }),
    mcp: (_owner, id, revision) => ({ id, revision, requestedPoint: 4, reason: 'Phát sinh thêm hồ sơ' }),
  },
  {
    tool: cancelPointAdjustmentTool,
    state: (owner) => pendingAdjustmentState(owner),
    web: (_owner, id, revision) => ({ method: 'POST', path: `${base(id)}/point-adjustment/cancel`, body: { revision } }),
    mcp: (_owner, id, revision) => ({ id, revision }),
  },
];

/** Fills `__keep__` with the stored times (what the web form sends back). */
const resolveWebBody = async (id: string, body: Record<string, unknown>) => {
  const current: any = await WorkDeclarationModel.findById(id).lean();
  const out = { ...body };
  for (const field of ['workStartAt', 'workEndAt']) if (out[field] === '__keep__') out[field] = new Date(current[field]).toISOString();
  return out;
};

const runWeb = async (owner: Actor, call: Call, id: string) => web(owner, call.method, call.path, await resolveWebBody(id, call.body));

const createBodies = (owner: Actor) => {
  const webSlot = nextSlot();
  const mcpSlot = nextSlot();
  const common = { title: 'Họp giao ban tuần', description: 'Chuẩn bị nội dung họp', declaredPoint: 1.5 };
  return {
    web: {
      ...common, workStartAt: vnLocal(webSlot.start), workEndAt: vnLocal(webSlot.end),
      // The web form sends assigneeIds for leaders (self-declaration) and nothing for specialists.
      ...(owner.role === 'SPECIALIST' ? {} : { assigneeIds: [owner.id] }),
    },
    mcp: { ...common, workStartAt: vnLocal(mcpSlot.start), workEndAt: vnLocal(mcpSlot.end) },
  };
};

// ---------------------------------------------------------------------------
// 8.MX: tools × roles against the web
// ---------------------------------------------------------------------------

test('8.MX: matrix of the wave-1 direct tools × 4 roles equals the web (result, state, validation, audit, notifications)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const outcomes = new Map<string, Outcome>();

  for (const role of ROLES) {
    const owner = users[role];

    // create_my_work_declaration ↔ POST /work-declarations
    const bodies = createBodies(owner);
    const webCreated = await web(owner, 'POST', '/api/work-declarations', bodies.web);
    const mcpCreated = await call(createMyWorkDeclarationTool, owner, bodies.mcp);
    const createLabel = `create_my_work_declaration × ${role}`;
    assert.deepEqual(mcpOutcome(mcpCreated), webOutcome(webCreated), createLabel);
    const webId = String(webCreated.json.data._id);
    const mcpId = mcpCreated.structuredContent.declaration.id;
    assert.deepEqual(await stateOf(mcpId), await stateOf(webId), createLabel);
    assert.deepEqual(await auditsOf(mcpId), await auditsOf(webId), createLabel);
    assert.deepEqual(await notificationsOf(mcpId), await notificationsOf(webId), createLabel);
    await assertMcpAudits(mcpId, owner, 'create_my_work_declaration', createLabel);
    assert.equal((await rawAuditsOf(webId))[0].metadata.via, 'web');
    outcomes.set(createLabel, mcpOutcome(mcpCreated));

    for (const scenario of SCENARIOS) {
      const label = `${scenario.tool.name} × ${role}`;
      const webDecl = await declaration(owner, scenario.state(owner));
      const mcpDecl = await declaration(owner, scenario.state(owner));
      const webResponse = await runWeb(owner, scenario.web(owner, webDecl, 1), webDecl);
      const mcpResult = await call(scenario.tool, owner, scenario.mcp(owner, mcpDecl, 1));
      const outcome = mcpOutcome(mcpResult);
      outcomes.set(label, outcome);
      assert.deepEqual(outcome, webOutcome(webResponse), label);
      assert.deepEqual(await stateOf(mcpDecl), await stateOf(webDecl), label);
      assert.deepEqual(await auditsOf(mcpDecl), await auditsOf(webDecl), label);
      assert.deepEqual(await notificationsOf(mcpDecl), await notificationsOf(webDecl), label);
      if (outcome.ok) {
        await assertMcpAudits(mcpDecl, owner, scenario.tool.name, label);
        const state = (await stateOf(mcpDecl))!;
        assert.equal(mcpResult.structuredContent.declaration.status, state.status, label);
        assert.equal(mcpResult.structuredContent.declaration.revision, state.revision, label);
        assert.equal(state.revision, 2, `${label}: one revisioned write`);
      } else {
        assert.equal((await stateOf(mcpDecl))!.revision, 1, `${label}: nothing written`);
        assert.equal((await rawAuditsOf(mcpDecl)).length, 0, `${label}: no audit`);
      }
    }
  }

  // 8.WR-INT-004: a role the web refuses gets the same error (a specialist cannot reschedule completed work).
  assert.deepEqual(outcomes.get('reschedule_my_work_declaration × SPECIALIST'), {
    ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only a leader can reschedule work that is already completed.',
  });
  for (const [label, outcome] of outcomes) {
    if (label !== 'reschedule_my_work_declaration × SPECIALIST') assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`);
  }
  assert.equal(outcomes.size, 8 * ROLES.length);
});

// ---------------------------------------------------------------------------
// Readiness proofs (AD-57 entries in SERVICE_READINESS)
// ---------------------------------------------------------------------------

test('8.WR-INT-003: every wave-1 work-declaration direct tool audits inside runMutation with via mcp, grantId and tool; a failing audit rolls the write back', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.SPECIALIST;

  const cases: Array<{ tool: ToolDefinition; id?: string; args: Record<string, unknown> }> = [
    { tool: createMyWorkDeclarationTool, args: createBodies(owner).mcp },
  ];
  for (const scenario of SCENARIOS) {
    // A specialist cannot reschedule completed work: use a draft for this proof.
    const state = scenario.tool === rescheduleMyWorkDeclarationTool ? {} : scenario.state(owner);
    const id = await declaration(owner, state);
    cases.push({ tool: scenario.tool, id, args: scenario.mcp(owner, id, 1) });
  }

  for (const { tool, id, args } of cases) {
    const idempotencyKey = newKey();
    const declarationsBefore = await WorkDeclarationModel.countDocuments();
    const notificationsBefore = await NotificationModel.countDocuments();
    const injected = t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
    const failed = await call(tool, owner, { ...args, idempotencyKey });
    injected.mock.restore();
    assert.equal(failed.isError, true, tool.name);
    assert.equal(failed.structuredContent.statusCode, 500, `${tool.name}: ${JSON.stringify(failed.structuredContent)}`);
    assert.equal(await WorkDeclarationModel.countDocuments(), declarationsBefore, `${tool.name}: nothing created`);
    assert.equal(await NotificationModel.countDocuments(), notificationsBefore, `${tool.name}: no notification`);
    if (id) {
      assert.equal((await stateOf(id))!.revision, 1, `${tool.name}: rolled back`);
      assert.equal((await rawAuditsOf(id)).length, 0, `${tool.name}: no audit`);
    }
    assert.equal(await McpIdempotencyModel.countDocuments({ idempotencyKey }), 0, `${tool.name}: aborted transaction releases the claim`);

    // The same key now runs once and audits in the MCP context.
    const done = await call(tool, owner, { ...args, idempotencyKey });
    assert.equal(done.isError, undefined, `${tool.name}: ${JSON.stringify(done.structuredContent)}`);
    const entityId = id ?? done.structuredContent.declaration.id;
    await assertMcpAudits(entityId, owner, tool.name);
  }
});

test('8.WR-INT-001: the ownership guard reads through getWorkDeclarationService; a declaration the caller does not own is CONFIRM_REQUIRED and nothing is written', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.SPECIALIST;
  const confirmTools: Record<string, string | undefined> = {
    reschedule_my_work_declaration: 'reschedule_work_declaration',
    cancel_my_work_declaration: 'cancel_work_declaration',
  };

  for (const leader of [users.DEPARTMENT_LEADER, users.OFFICE_CHIEF, users.COMMUNE_LEADER]) {
    for (const scenario of SCENARIOS) {
      const label = `${scenario.tool.name} by ${leader.role}`;
      const id = await declaration(owner, scenario.state(owner));
      const before = await stateOf(id);
      const error = await fail(scenario.tool, leader, scenario.mcp(owner, id, 1), 409, 'CONFIRM_REQUIRED');
      const confirmTool = confirmTools[scenario.tool.name];
      assert.deepEqual(error.details, confirmTool ? { confirmTool } : undefined, label);
      if (confirmTool) assert.match(error.message, new RegExp(confirmTool), label);
      assert.deepEqual(await stateOf(id), before, `${label}: nothing written`);
      assert.equal((await rawAuditsOf(id)).length, 0, `${label}: no audit`);
      assert.deepEqual(await notificationsOf(id), [], `${label}: no notification`);
    }
  }

  // The leader the web lets cancel (assignedBy) is still not the owner: CONFIRM_REQUIRED, not a direct cancel.
  const assigned = await declaration(owner, { workSource: 'MANAGER_ASSIGNED', assignedBy: users.DEPARTMENT_LEADER.id });
  await fail(cancelMyWorkDeclarationTool, users.DEPARTMENT_LEADER, { id: assigned, revision: 1 }, 409, 'CONFIRM_REQUIRED');

  // A record the caller cannot even read: the guard's service read answers exactly like the web.
  const other = await declaration(users.SPECIALIST_2, {});
  const webDenied = await web(owner, 'PATCH', `${base(other)}/schedule`, { revision: 1, workStartAt: '2027-03-01T08:00', workEndAt: '2027-03-01T09:00' });
  const mcpDenied = await call(rescheduleMyWorkDeclarationTool, owner, { id: other, revision: 1, workStartAt: '2027-03-01T08:00', workEndAt: '2027-03-01T09:00' });
  assert.deepEqual(mcpOutcome(mcpDenied), webOutcome(webDenied));
  assert.deepEqual(mcpOutcome(mcpDenied), { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Access denied.' });

  // The owner passes the guard (the matrix covers every tool × role).
  const mine = await declaration(owner, {});
  const done = await ok(cancelMyWorkDeclarationTool, owner, { id: mine, revision: 1 });
  assert.equal(done.declaration.status, 'CANCELLED');
});

test('8.WR-UNIT-002: create_my_work_declaration creates only for the caller; the schema refuses another recipient, unknown keys, null and empty strings', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const valid = { ...createBodies(users.SPECIALIST).mcp, idempotencyKey: newKey() };
  const schema = createMyWorkDeclarationTool.inputSchema;
  assert.equal(schema.safeParse(valid).success, true);
  for (const [label, extra] of Object.entries({
    assigneeIds: { assigneeIds: [users.SPECIALIST_2.id] },
    assigneeId: { assigneeId: users.SPECIALIST_2.id },
    unknownKey: { workSource: 'MANAGER_ASSIGNED' },
    nullTitle: { title: null },
    nullDescription: { description: null },
    emptyTitle: { title: '   ' },
    emptyDescription: { description: '' },
    nullPoint: { declaredPoint: null },
    dateOnly: { workStartAt: '2027-01-04' },
  })) {
    assert.equal(schema.safeParse({ ...valid, ...extra }).success, false, label);
  }

  // Defence in depth: arguments that name a recipient (impossible through the SDK) are CONFIRM_REQUIRED → assign_work_declaration.
  const before = await WorkDeclarationModel.countDocuments();
  const leader = users.DEPARTMENT_LEADER;
  const raw = await call(createMyWorkDeclarationTool, leader, { ...createBodies(leader).mcp, assigneeIds: [users.SPECIALIST.id] }, { parse: false });
  assert.equal(raw.structuredContent.code, 'CONFIRM_REQUIRED');
  assert.deepEqual(raw.structuredContent.details, { confirmTool: 'assign_work_declaration' });
  assert.equal(await WorkDeclarationModel.countDocuments(), before);

  // The executor inserts [actor.id]: a leader's declaration is their own draft, not an assignment.
  const created = await ok(createMyWorkDeclarationTool, leader, createBodies(leader).mcp);
  const state = (await stateOf(created.declaration.id))!;
  assert.deepEqual(
    { createdBy: state.createdBy, assignedBy: state.assignedBy, status: state.status, workSource: state.workSource, revision: state.revision },
    { createdBy: leader.id, assignedBy: null, status: 'DRAFT', workSource: 'SELF_REPORTED', revision: 1 },
  );
  assert.equal(created.declaration.owner.id, leader.id);
  const [audit] = await auditsOf(created.declaration.id);
  assert.equal(audit.action, 'WORK_DECLARATION_CREATED');
  assert.equal(audit.metadata.assigneeId, leader.id);

  // A source task assigned to the caller can be linked, as on the web.
  const task = await OfficeDocumentContextModel.create({
    organizationId: orgA, sourceHost: 'eoffice.example.vn', pageType: 'incoming', externalDocumentId: 'EXT-814', normalizedSoKyHieu: '814/UBND',
    sourceUrl: 'https://eoffice.example.vn/doc/814', observedAt: NOW, observation: { available: true, modalOpen: false, soKyHieu: '814/UBND', subject: 'Kế hoạch' },
    management: { assignment: { userId: users.SPECIALIST.id, fullName: 'Chuyên Viên Một', departmentId: deptA, departmentName: 'Phòng Tư pháp' }, assignmentMode: 'MANUAL' },
  });
  const linked = await ok(createMyWorkDeclarationTool, users.SPECIALIST, { ...createBodies(users.SPECIALIST).mcp, sourceDocument: String(task._id) });
  assert.equal((await stateOf(linked.declaration.id))!.sourceDocument, String(task._id));
  // Somebody else's task is refused with the web's error.
  const webOther = await web(users.SPECIALIST_2, 'POST', '/api/work-declarations', { ...createBodies(users.SPECIALIST_2).web, sourceDocument: String(task._id) });
  const mcpOther = await call(createMyWorkDeclarationTool, users.SPECIALIST_2, { ...createBodies(users.SPECIALIST_2).mcp, sourceDocument: String(task._id) });
  assert.deepEqual(mcpOutcome(mcpOther), webOutcome(webOther));
  assert.equal(mcpOther.structuredContent.statusCode, 403, 'not assigned to this caller');
});

test('8.WR revision: the revision the caller read reaches the service; a stale one is the same 409 CONFLICT as on the web and writes nothing', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.DEPARTMENT_LEADER;
  for (const scenario of SCENARIOS) {
    const webDecl = await declaration(owner, scenario.state(owner));
    const mcpDecl = await declaration(owner, scenario.state(owner));
    const webResponse = await runWeb(owner, scenario.web(owner, webDecl, 7), webDecl);
    const mcpResult = await call(scenario.tool, owner, scenario.mcp(owner, mcpDecl, 7));
    assert.deepEqual(mcpOutcome(mcpResult), webOutcome(webResponse), scenario.tool.name);
    assert.deepEqual(mcpOutcome(mcpResult), { ok: false, statusCode: 409, code: 'CONFLICT', message: 'Khai báo đã thay đổi. Hãy tải lại dữ liệu mới nhất.' });
    assert.deepEqual(mcpResult.structuredContent.details, { revision: 1 });
    assert.equal((await stateOf(mcpDecl))!.revision, 1, scenario.tool.name);
    assert.equal((await rawAuditsOf(mcpDecl)).length, 0, scenario.tool.name);
  }
});

test('8.WR org check: a declaration or notification of another organization is refused exactly like on the web', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const stranger = users.OTHER_ORG;
  for (const scenario of SCENARIOS) {
    const id = await declaration(users.SPECIALIST, scenario.state(users.SPECIALIST));
    const webResponse = await runWeb(stranger, scenario.web(stranger, id, 1), id);
    const mcpResult = await call(scenario.tool, stranger, scenario.mcp(stranger, id, 1));
    assert.deepEqual(mcpOutcome(mcpResult), webOutcome(webResponse), scenario.tool.name);
    assert.deepEqual(mcpOutcome(mcpResult), { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Access denied.' });
    assert.equal((await stateOf(id))!.revision, 1);
  }

  // A source task of another organization is not found, as on the web.
  const foreignTask = await OfficeDocumentContextModel.create({
    organizationId: orgB, sourceHost: 'eoffice.example.vn', pageType: 'incoming', externalDocumentId: 'EXT-B', normalizedSoKyHieu: '9/UBND',
    sourceUrl: 'https://eoffice.example.vn/doc/b', observedAt: NOW, observation: { available: true, modalOpen: false, soKyHieu: '9/UBND' },
  });
  const webTask = await web(users.SPECIALIST, 'POST', '/api/work-declarations', { ...createBodies(users.SPECIALIST).web, sourceDocument: String(foreignTask._id) });
  const mcpTask = await call(createMyWorkDeclarationTool, users.SPECIALIST, { ...createBodies(users.SPECIALIST).mcp, sourceDocument: String(foreignTask._id) });
  assert.deepEqual(mcpOutcome(mcpTask), webOutcome(webTask));
  assert.deepEqual(mcpOutcome(mcpTask), { ok: false, statusCode: 404, code: 'NOT_FOUND', message: 'Source document not found.' });

  // A notification of a user of another organization is not found.
  const [foreign] = await NotificationModel.create([{
    recipient: stranger.id, type: 'WORK_DECLARATION_APPROVED', title: 'Thông báo xã B', relatedModel: 'WorkDeclaration', relatedId: new Types.ObjectId(),
  }]);
  const webNotice = await web(users.SPECIALIST, 'PATCH', `/api/notifications/${foreign._id}/read`);
  const mcpNotice = await call(markNotificationReadTool, users.SPECIALIST, { id: String(foreign._id) });
  assert.deepEqual(mcpOutcome(mcpNotice), webOutcome(webNotice));
  assert.deepEqual(mcpOutcome(mcpNotice), { ok: false, statusCode: 404, code: 'NOT_FOUND', message: 'Notification not found.' });
  assert.equal(((await NotificationModel.findById(foreign._id).lean()) as any).readAt, null);
});

test('8.WR idempotency: a replayed key returns the stored result and nothing is created or changed twice', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.SPECIALIST;

  const createArgs = { ...createBodies(owner).mcp, idempotencyKey: newKey() };
  const first = await ok(createMyWorkDeclarationTool, owner, createArgs);
  const again = await ok(createMyWorkDeclarationTool, owner, createArgs);
  assert.deepEqual(again, first);
  assert.equal(await WorkDeclarationModel.countDocuments({ createdBy: owner.id }), 1);
  assert.equal((await rawAuditsOf(first.declaration.id)).length, 1);
  await fail(createMyWorkDeclarationTool, owner, { ...createArgs, title: 'Khác' }, 409, 'IDEMPOTENCY_KEY_REUSED');

  const id = first.declaration.id;
  const updateArgs = { id, revision: 1, declaredPoint: 5, idempotencyKey: newKey() };
  const updated = await ok(updateMyWorkDeclarationTool, owner, updateArgs);
  assert.deepEqual(await ok(updateMyWorkDeclarationTool, owner, updateArgs), updated);
  assert.equal((await stateOf(id))!.revision, 2);
  assert.equal((await rawAuditsOf(id)).length, 2);

  // A refused call (4xx) is stored and replayed without running again.
  const staleArgs = { id, revision: 1, declaredPoint: 6, idempotencyKey: newKey() };
  await fail(updateMyWorkDeclarationTool, owner, staleArgs, 409, 'CONFLICT');
  await WorkDeclarationModel.updateOne({ _id: id }, { $set: { revision: 1 } });
  await fail(updateMyWorkDeclarationTool, owner, staleArgs, 409, 'CONFLICT');
  assert.equal((await stateOf(id))!.declaredPoint, 5);

  // mark_*_read: marking twice is harmless and the repeat is the stored answer.
  await NotificationModel.create([{ recipient: owner.id, type: 'WORK_DECLARATION_APPROVED', title: 'Đã duyệt', relatedModel: 'WorkDeclaration', relatedId: new Types.ObjectId() }]);
  const markArgs = { idempotencyKey: newKey() };
  assert.deepEqual(await ok(markAllNotificationsReadTool, owner, markArgs), { success: true });
  assert.deepEqual(await ok(markAllNotificationsReadTool, owner, markArgs), { success: true });
  assert.equal(await NotificationModel.countDocuments({ recipient: owner.id, readAt: null }), 0);
});

test('8.WR-INT-006: mark_notification_read and mark_all_notifications_read touch only notifications of the caller and write no AuditLog; McpCallLog is the trace', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const me = users.SPECIALIST;
  const notice = (recipient: Actor, title: string) => ({
    recipient: recipient.id, type: 'WORK_DECLARATION_APPROVED', title, relatedModel: 'WorkDeclaration', relatedId: new Types.ObjectId(),
  });
  const [mine1, mine2, mine3, colleague, stranger] = await NotificationModel.create([
    notice(me, 'Một'), notice(me, 'Hai'), notice(me, 'Ba'), notice(users.SPECIALIST_2, 'Đồng nghiệp'), notice(users.OTHER_ORG, 'Xã B'),
  ]);
  const readAt = async (doc: any) => ((await NotificationModel.findById(doc._id).lean()) as any).readAt;

  // Someone else's notification: same 404 as the web, nothing marked.
  const webOther = await web(me, 'PATCH', `/api/notifications/${colleague._id}/read`);
  const mcpOther = await call(markNotificationReadTool, me, { id: String(colleague._id) });
  assert.deepEqual(mcpOutcome(mcpOther), webOutcome(webOther));
  assert.equal(mcpOther.structuredContent.code, 'NOT_FOUND');
  assert.equal(await readAt(colleague), null);

  const marked = await ok(markNotificationReadTool, me, { id: String(mine1._id) });
  assert.equal(marked.id, String(mine1._id));
  assert.equal(marked.read, true);
  assert.match(marked.readAt, /\+07:00$/);
  assert.ok(await readAt(mine1));
  assert.equal(await readAt(mine2), null);

  assert.deepEqual(await ok(markAllNotificationsReadTool, me, {}), { success: true });
  assert.ok(await readAt(mine2));
  assert.equal(await readAt(colleague), null, 'a colleague keeps their unread notification');
  assert.equal(await readAt(stranger), null, 'another organization is untouched');
  assert.equal(await AuditLogModel.countDocuments(), 0, 'AD-45: marking read writes no AuditLog');

  // Readiness declares exactly this exemption; the gate refuses it anywhere else.
  assert.deepEqual(SERVICE_READINESS['notificationService.markRead'].auditInRunMutation, {
    exempt: AD45_MARK_READ_EXEMPTION, test: { file: WRITE_TOOLS_TEST_FILE, name: WRITE_TOOL_PROOFS.markRead },
  });

  // Over HTTP: McpCallLog is the trace of the call.
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  const tokens = await connectAccount(server, { id: me.id, cookie: me.cookie }, clientId);
  const response = await mcpCallTool(server, tokens.access_token, 'mark_notification_read', { id: String(mine3._id), idempotencyKey: newKey() });
  assert.equal(toolResult(response).isError, undefined, response.text);
  assert.ok(await readAt(mine3));
  await flushCallLogs();
  const rows: any[] = await McpCallLogModel.find({ method: 'tools/call', tool: 'mark_notification_read' }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'ok');
  assert.equal(String(rows[0].user), me.id);
  assert.equal(await AuditLogModel.countDocuments({ action: { $not: /^MCP_/ } }), 0, 'still no business audit');
});

test('8.WR post-commit: a failing read-mark after the commit is logged; the committed cancel answers ok (not UNKNOWN_OUTCOME) on MCP and on the web', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.SPECIALIST;
  const mcpDecl = await declaration(owner, pendingAdjustmentState(owner));
  const webDecl = await declaration(owner, pendingAdjustmentState(owner));
  const failing = t.mock.method(notificationRepository, 'unreadRelatedRecipients', async () => { throw new Error('injected post-commit failure'); });
  const logged = t.mock.method(console, 'error', () => undefined);
  const idempotencyKey = newKey();
  const mcpResult = await call(cancelPointAdjustmentTool, owner, { id: mcpDecl, revision: 1, idempotencyKey });
  const webResponse = await web(owner, 'POST', `${base(webDecl)}/point-adjustment/cancel`, { revision: 1 });
  const cancelled = await call(cancelMyWorkDeclarationTool, owner, { id: await declaration(owner, {}), revision: 1 });
  failing.mock.restore();
  logged.mock.restore();
  assert.equal(mcpResult.isError, undefined, JSON.stringify(mcpResult.structuredContent));
  assert.equal(cancelled.isError, undefined, JSON.stringify(cancelled.structuredContent));
  assert.equal(webResponse.status, 200, webResponse.text);
  assert.equal(mcpResult.structuredContent.declaration.pointAdjustmentStatus, 'CANCELLED');
  assert.equal(((await McpIdempotencyModel.findOne({ idempotencyKey }).lean()) as any).status, 'DONE');
  assert.ok(logged.mock.calls.some((entry) => String(entry.arguments[0]).includes('post-commit')), 'the failure is logged');
});

// ---------------------------------------------------------------------------
// 8.WR-INT-007: update tool field rules
// ---------------------------------------------------------------------------

test('8.WR-INT-007: update_my_work_declaration writes only changed fields and refuses fields outside the whitelist, truncated copies and clearing (confirm level)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const owner = users.SPECIALIST;
  const longDescription = `Mô tả chi tiết ${'nội dung công việc '.repeat(30)}kết thúc.`;
  const id = await declaration(owner, { description: longDescription });
  const stored: any = await WorkDeclarationModel.findById(id).lean();
  const schema = updateMyWorkDeclarationTool.inputSchema;

  // Outside the whitelist or null: refused by the strict schema.
  for (const [label, extra] of Object.entries({
    status: { status: 'APPROVED' }, createdBy: { createdBy: users.SPECIALIST_2.id }, assigneeId: { assigneeId: users.SPECIALIST_2.id },
    workSource: { workSource: 'MANAGER_ASSIGNED' }, nullDescription: { description: null }, nullPoint: { declaredPoint: null },
  })) {
    assert.equal(schema.safeParse({ id, revision: 1, idempotencyKey: newKey(), ...extra }).success, false, label);
  }

  // A cut copy (as the envelope cuts untrusted text) is refused; nothing written.
  const cut = `${untrustedText(longDescription).slice(0, 64)}…`;
  const truncated = await fail(updateMyWorkDeclarationTool, owner, { id, revision: 1, description: cut }, 400, 'TRUNCATED_VALUE');
  assert.deepEqual(truncated.details, { field: 'description' });
  // A new text that merely ends with "…" is not a cut copy.
  const other = await declaration(owner, {});
  const continued = await ok(updateMyWorkDeclarationTool, owner, { id: other, revision: 1, description: 'Còn tiếp…' });
  assert.deepEqual(continued.changedFields, ['description']);

  // Clearing a field is confirm level.
  const clearing = await fail(updateMyWorkDeclarationTool, owner, { id, revision: 1, description: '' }, 409, 'CONFIRM_REQUIRED');
  assert.deepEqual(clearing.details, { fields: ['description'] });
  assert.deepEqual((await fail(updateMyWorkDeclarationTool, owner, { id, revision: 1, title: '   ' }, 409, 'CONFIRM_REQUIRED')).details, { fields: ['title'] });

  // Unchanged values only: nothing to write.
  await fail(updateMyWorkDeclarationTool, owner, {
    id, revision: 1, title: ` ${stored.title} `, declaredPoint: stored.declaredPoint, workStartAt: vnLocal(new Date(stored.workStartAt)),
  }, 400, 'NO_CHANGES');
  assert.equal((await stateOf(id))!.revision, 1);
  assert.equal((await rawAuditsOf(id)).length, 0);

  // Unchanged fields sent along are not written; the changed ones are.
  const newEnd = new Date(new Date(stored.workEndAt).getTime() + 15 * 60_000);
  const result = await ok(updateMyWorkDeclarationTool, owner, {
    id, revision: 1, title: stored.title, declaredPoint: 5, workStartAt: vnLocal(new Date(stored.workStartAt)), workEndAt: vnLocal(newEnd),
  });
  assert.deepEqual(result.changedFields, ['workEndAt', 'declaredPoint']);
  const after: any = await WorkDeclarationModel.findById(id).lean();
  assert.deepEqual(
    { title: after.title, description: after.description, declaredPoint: after.declaredPoint, revision: after.revision, start: after.workStartAt.getTime(), end: after.workEndAt.getTime(), duration: after.durationMinutes },
    { title: stored.title, description: longDescription, declaredPoint: 5, revision: 2, start: new Date(stored.workStartAt).getTime(), end: newEnd.getTime(), duration: 45 },
  );
  const audits = await auditsOf(id);
  assert.deepEqual(audits.map((entry) => entry.action), ['WORK_DECLARATION_UPDATED']);
  await assertMcpAudits(id, owner, 'update_my_work_declaration');

  // Other free-text fields follow the same truncation rule.
  const approved = await declaration(owner, { ...approvedState(owner), completion: { submittedResult: longDescription, returnedAt: NOW } });
  await fail(submitMyCompletionTool, owner, { id: approved, revision: 1, result: `${longDescription.slice(0, 128)}…` }, 400, 'TRUNCATED_VALUE');
  assert.equal((await stateOf(approved))!.revision, 1);
});

// ---------------------------------------------------------------------------
// Registry, readiness and the HTTP surface
// ---------------------------------------------------------------------------

const DIRECT_TOOL_NAMES = [
  'create_my_work_declaration', 'update_my_work_declaration', 'reschedule_my_work_declaration', 'submit_my_work_declaration',
  'cancel_my_work_declaration', 'submit_my_completion', 'request_point_adjustment', 'cancel_point_adjustment',
  'mark_notification_read', 'mark_all_notifications_read',
];

test('8.14 registry: ten wave-1 direct tools with the write contract; the wave gate is open with real readiness entries', () => {
  assert.deepEqual(validateRegistry(TOOL_REGISTRY), []);
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 1), []);
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 2), []);
  const direct = TOOL_REGISTRY.filter((tool) => tool.mode === 'direct' && tool.wave === 1);
  assert.deepEqual(direct.map((tool) => tool.name), DIRECT_TOOL_NAMES);
  assert.deepEqual(WORK_DECLARATION_WRITE_TOOLS.map((tool) => tool.name), DIRECT_TOOL_NAMES.slice(0, 8));
  for (const tool of direct) {
    assert.equal(tool.wave, 1, tool.name);
    assert.equal(tool.annotations.readOnlyHint, false, tool.name);
    assert.equal(tool.roles, undefined, `${tool.name}: every MCP role`);
    for (const service of tool.services ?? []) assert.ok(SERVICE_READINESS[service], `${tool.name}: ${service}`);
  }
  for (const proof of Object.values(WRITE_TOOL_PROOFS)) assert.ok(defaultTestExists({ file: WRITE_TOOLS_TEST_FILE, name: proof }), proof);

  // The audit exemption is AD-45 mark read only.
  const markRead = SERVICE_READINESS['notificationService.markRead'];
  const forged = {
    ...SERVICE_READINESS,
    'workDeclarationService.cancel': { ...SERVICE_READINESS['workDeclarationService.cancel'], auditInRunMutation: markRead.auditInRunMutation },
  };
  assert.match(checkWaveGate(TOOL_REGISTRY, forged, 1).join('\n'), /cancel_my_work_declaration: workDeclarationService\.cancel\.auditInRunMutation cannot be exempt/);
  const otherItem = {
    ...SERVICE_READINESS,
    'notificationService.markAllRead': { ...SERVICE_READINESS['notificationService.markAllRead'], orgCheck: markRead.auditInRunMutation as any },
  };
  assert.match(checkWaveGate(TOOL_REGISTRY, otherItem, 1).join('\n'), /notificationService\.markAllRead\.orgCheck cannot be exempt/);
  const otherReason = {
    ...SERVICE_READINESS,
    'notificationService.markRead': { ...markRead, auditInRunMutation: { exempt: 'convenient', test: (markRead.auditInRunMutation as any).test } },
  };
  assert.match(checkWaveGate(TOOL_REGISTRY, otherReason, 1).join('\n'), /notificationService\.markRead\.auditInRunMutation cannot be exempt/);

  // Every MCP role sees the direct tools; confirm_action only with the Story 8.15 confirm tools (leaders).
  for (const code of ROLES) {
    const names = visibleTools({ role: { id: 'r', code, level: 1 } }, 1).map((tool) => tool.name);
    for (const name of DIRECT_TOOL_NAMES) assert.ok(names.includes(name), `${code}: ${name}`);
    assert.equal(names.includes('confirm_action'), code !== 'SPECIALIST', code);
  }
});

const message = (response: RawResponse): any => {
  if (response.json) return response.json;
  const data = response.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  assert.ok(data.length, `no JSON-RPC message in: ${response.text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]);
};

const toolResult = (response: RawResponse) => {
  assert.equal(response.status, 200, response.text);
  const result = message(response).result;
  assert.ok(result, response.text);
  return result;
};

test('8.14 E2E: over real OAuth and Streamable HTTP the direct tools are listed, write with the grant in the audit, replay, and guard ownership', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  const specialist = users.SPECIALIST;
  const leader = users.DEPARTMENT_LEADER;
  const specialistToken = (await connectAccount(server, { id: specialist.id, cookie: specialist.cookie }, clientId)).access_token;
  const leaderToken = (await connectAccount(server, { id: leader.id, cookie: leader.cookie }, clientId)).access_token;
  const grantOf = async (user: string) => String(((await McpGrantModel.findOne({ user, status: 'ACTIVE' }).lean()) as any)._id);

  const listed = message(await mcpPost(server, specialistToken, mcpRpc('tools/list'))).result.tools;
  const byName = new Map<string, any>(listed.map((tool: any) => [tool.name, tool]));
  for (const name of DIRECT_TOOL_NAMES) {
    const tool = byName.get(name);
    assert.ok(tool, name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    assert.equal(tool.inputSchema.additionalProperties, false, name);
    assert.ok(tool.inputSchema.required.includes('idempotencyKey'), name);
  }
  assert.ok(!byName.has('confirm_action'), 'a specialist sees no confirm-mode tool');
  assert.ok(!('assigneeIds' in byName.get('create_my_work_declaration').inputSchema.properties));

  const idempotencyKey = newKey();
  const args = { ...createBodies(specialist).mcp, idempotencyKey };
  const created = toolResult(await mcpCallTool(server, specialistToken, 'create_my_work_declaration', args));
  assert.equal(created.isError, undefined, JSON.stringify(created));
  const id = created.structuredContent.declaration.id;
  const replay = toolResult(await mcpCallTool(server, specialistToken, 'create_my_work_declaration', args));
  assert.deepEqual(replay.structuredContent, created.structuredContent);
  assert.equal(await WorkDeclarationModel.countDocuments({ createdBy: specialist.id }), 1);
  const [audit] = await rawAuditsOf(id);
  assert.deepEqual(
    { action: audit.action, via: audit.metadata.via, grantId: audit.metadata.grantId, tool: audit.metadata.tool },
    { action: 'WORK_DECLARATION_CREATED', via: 'mcp', grantId: await grantOf(specialist.id), tool: 'create_my_work_declaration' },
  );

  // Strict schema: a field outside the whitelist is refused before anything runs.
  const refused = toolResult(await mcpCallTool(server, specialistToken, 'update_my_work_declaration', { id, revision: 1, status: 'APPROVED', idempotencyKey: newKey() }));
  assert.equal(refused.isError, true);
  assert.equal((await stateOf(id))!.status, 'DRAFT');

  // The leader may see the declaration but does not own it.
  const guarded = toolResult(await mcpCallTool(server, leaderToken, 'cancel_my_work_declaration', { id, revision: 1, idempotencyKey: newKey() }));
  assert.equal(guarded.isError, true);
  assert.equal(guarded.structuredContent.code, 'CONFIRM_REQUIRED');
  assert.deepEqual(guarded.structuredContent.details, { confirmTool: 'cancel_work_declaration' });

  const submitted = toolResult(await mcpCallTool(server, specialistToken, 'submit_my_work_declaration', { id, revision: 1, idempotencyKey: newKey() }));
  assert.equal(submitted.isError, undefined, JSON.stringify(submitted));
  assert.equal(submitted.structuredContent.declaration.status, 'PENDING_APPROVAL');
  // Leaders of the organization are notified as on the web.
  const recipients = (await notificationsOf(id)).map((entry) => entry.recipient).sort();
  assert.deepEqual(recipients, [users.OFFICE_CHIEF.id, users.COMMUNE_LEADER.id, users.DEPARTMENT_LEADER.id].sort());

  await flushCallLogs();
  const rows: any[] = await McpCallLogModel.find({ method: 'tools/call' }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(rows.map((row) => [row.tool, row.outcome]), [
    ['create_my_work_declaration', 'ok'], ['create_my_work_declaration', 'ok'], ['update_my_work_declaration', 'error'],
    ['cancel_my_work_declaration', 'error'], ['submit_my_work_declaration', 'ok'],
  ]);
  assert.equal(rows[0].args.description, '[REDACTED]');
});
