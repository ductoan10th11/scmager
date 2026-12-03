/**
 * Story 9.4: result links through MCP, on a real replica set (transactions) and
 * against the real web routes (cookie session). Proves:
 * - the foundation of document-result-link.service: create/approve/return/forward
 *   commit with their AuditLog in one `runMutation` (a failing audit rolls back the
 *   link, the source task's completion and the notifications), previews sharing
 *   the write's checks, fingerprint = `revision`, org check;
 * - `create_result_link` (direct, own product only, idempotent, never returns a URL)
 *   and `approve_result_link`, `return_result_link`, `forward_result_link`
 *   (preview → confirm_action) equal the web per role;
 * - the tools are wave 2: absent at MCP_WAVE=1, present at 2, gate open.
 * The titles named by `SERVICE_READINESS` (AD-57) are in `RESULT_LINK_PROOFS`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mongoose, { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import DocumentResultLinkModel from '../models/document-result-link.model';
import { McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpPendingActionModel } from '../models/mcp-pending-action.model';
import { NotificationModel } from '../models/notification.model';
import OfficeDocumentContextModel from '../models/office-document-context.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { setMcpClock } from '../mcp/clock';
import { MCP_MODELS } from '../mcp/indexes';
import { assertCleanOutput, scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { setToolTimeoutMs } from '../mcp/result';
import { dispatchTool } from '../mcp/server';
import {
  RESULT_LINK_PROOFS,
  RESULT_LINK_TEST_FILE,
  SERVICE_READINESS,
  checkWaveGate,
  defaultTestExists,
} from '../mcp/service-readiness';
import { confirmActionTool } from '../mcp/tools/confirm-action';
import {
  RESULT_LINK_CONFIRM_TOOLS,
  RESULT_LINK_WRITE_TOOLS,
  approveResultLinkTool,
  createResultLinkTool,
  forwardResultLinkTool,
  returnResultLinkTool,
} from '../mcp/tools/write-result-links';
import type { ConfirmToolDefinition } from '../mcp/tool-types';
import { setOAuthClock } from '../oauth/clock';
import { userRepository } from '../repositories/user.repository';
import {
  approveDocumentResultLinkService,
  createDocumentResultLinkService,
  forwardDocumentResultLinkService,
  previewDocumentResultLinkCreateService,
  previewDocumentResultLinkDecisionService,
  returnDocumentResultLinkService,
  type DocumentResultLinkDecision,
} from '../services/document-result-link.service';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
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

type Actor = { id: string; role: string; department: string | null; fullName: string; authUser: AuthUser; grantId: string; cookie: string };

const PASSWORD_HASH = hashPassword(PASSWORD);
const NOW = new Date('2026-12-01T02:00:00.000Z');
const URL_IN_TEXT = 'https://evil.example/ket-qua?token=abc';

let orgA = '';
let orgB = '';
let deptA = '';
let users: Record<Role, Actor> & { SPECIALIST_2: Actor; OTHER_ORG_CHIEF: Actor; OTHER_ORG_SPECIALIST: Actor; ADMIN: Actor };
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
  for (const model of [AuditLogModel, NotificationModel]) await model.createCollection().catch(() => undefined);
  await OfficeDocumentContextModel.syncIndexes();
  await DocumentResultLinkModel.syncIndexes();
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
  const make = async (username: string, fullName: string, role: string, organization: any, department: any): Promise<Actor> => {
    const user = await UserModel.create({
      username, fullName, email: `${username}@example.test`, passwordHash: PASSWORD_HASH,
      role: roleId(role), organization, department, status: 'ACTIVE', position: role === 'SPECIALIST' ? 'Chuyên viên' : 'Lãnh đạo',
    });
    const id = String(user._id);
    return {
      id, role, department: department ? String(department) : null, fullName,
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
    OTHER_ORG_CHIEF: await make('chanhxab', 'Chánh Xã B', 'OFFICE_CHIEF', b._id, null),
    OTHER_ORG_SPECIALIST: await make('chuyenvienxab', 'Chuyên Viên Xã B', 'SPECIALIST', b._id, deptB._id),
    ADMIN: await make('quantri', 'Quản Trị', 'ADMIN', b._id, null),
  };
  await McpOrgSettingModel.create([{ organization: a._id, enabled: true }, { organization: b._id, enabled: true }]);
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const orgOf = (actor: Actor) => (actor.authUser.organization === orgB ? orgB : orgA);

/** An incoming task assigned to `owner` (department A unless the owner has another). */
const task = async (owner: Actor, extra: Record<string, unknown> = {}) => {
  slot += 1;
  const created = await OfficeDocumentContextModel.create({
    organizationId: orgOf(owner),
    origin: 'EXTENSION',
    sourceHost: 'vanphongdientu.example.vn',
    pageType: 'incoming',
    externalDocumentId: `94-in-${slot}`,
    sourceUrl: 'https://vanphongdientu.example.vn/van-ban-den',
    observedAt: NOW,
    observation: {
      available: true, modalOpen: false,
      subject: `Báo cáo tổng kết năm, xem ${URL_IN_TEXT}`,
      soKyHieu: `${slot}/UBND-VP`, dueDate: '25/12/2026', point: 4, reworkCount: 0,
    },
    statusSync: { completed: false, processing: { assignees: [] } },
    management: {
      assignment: { userId: owner.id, fullName: owner.fullName, departmentId: owner.department ?? deptA, departmentName: 'Phòng' },
      assignmentMode: 'AUTO',
    },
    ...extra,
  });
  return String(created._id);
};

/** An outgoing product drafted by and assigned to `drafter`. */
const product = async (drafter: Actor) => {
  slot += 1;
  const created = await OfficeDocumentContextModel.create({
    organizationId: orgOf(drafter),
    origin: 'EXTENSION',
    sourceHost: 'vanphongdientu.example.vn',
    pageType: 'outgoing',
    externalDocumentId: `94-out-${slot}`,
    sourceUrl: 'https://vanphongdientu.example.vn/van-ban-di',
    observedAt: NOW,
    observation: {
      available: true, modalOpen: false,
      subject: `Báo cáo kết quả ${URL_IN_TEXT}`,
      soKyHieu: `${slot}/BC-UBND`, draftingUserId: drafter.id, draftingUser: drafter.fullName,
    },
    statusSync: { completed: false },
    management: { assignment: { userId: drafter.id, fullName: drafter.fullName, departmentId: drafter.department ?? deptA } },
  });
  return String(created._id);
};

/** A link pending at `approver`, performed by `performer`, with its own task and product. */
const pendingLink = async (performer: Actor, approver: Actor | null, extra: Record<string, unknown> = {}) => {
  const incoming = await task(performer);
  const outgoing = await product(performer);
  const created = await DocumentResultLinkModel.create({
    organization: orgOf(performer),
    incomingDocument: incoming,
    outgoingDocument: outgoing,
    status: 'PENDING_APPROVAL',
    submittedBy: performer.id,
    performedBy: performer.id,
    submittedAt: NOW,
    revision: 1,
    approval: {
      currentApprover: approver?.id ?? null, openToHigher: !approver, submittedAt: NOW,
      history: [{ action: 'SUBMITTED', actor: performer.id, toApprover: approver?.id ?? null, actedAt: NOW }],
    },
    ...extra,
  });
  return { id: String(created._id), incoming, outgoing };
};

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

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
const shapeOf = (settled: Settled) => (settled.ok ? 'ok' : { statusCode: settled.error.statusCode, code: settled.error.code, message: settled.error.message });

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const idOrNull = (value: unknown) => (value ? String(value) : null);

const linkState = async (id: string) => {
  const link: any = await DocumentResultLinkModel.findById(id).lean();
  if (!link) return null;
  return {
    status: link.status,
    revision: link.revision,
    submittedBy: idOrNull(link.submittedBy),
    performedBy: idOrNull(link.performedBy),
    approved: Boolean(link.approvedAt),
    approval: {
      currentApprover: idOrNull(link.approval?.currentApprover),
      openToHigher: Boolean(link.approval?.openToHigher),
      approved: Boolean(link.approval?.approvedAt),
      returned: Boolean(link.approval?.returnedAt),
      history: (link.approval?.history ?? []).map((entry: any) => [entry.action, idOrNull(entry.actor), idOrNull(entry.fromApprover), idOrNull(entry.toApprover), entry.note ?? null]),
    },
  };
};

const taskState = async (id: string) => {
  const context: any = await OfficeDocumentContextModel.findById(id).lean();
  const business = context?.management?.businessCompletion ?? {};
  return {
    completed: business.completed === true,
    evidenceType: business.evidenceType ?? null,
    submittedBy: idOrNull(business.submittedBy),
    approvedBy: idOrNull(business.approvedBy),
    point: business.point ?? null,
    reworkCount: business.reworkCount ?? 0,
  };
};

const productState = async (id: string) => {
  const context: any = await OfficeDocumentContextModel.findById(id).lean();
  const productInfo = context?.management?.product ?? {};
  return { classification: productInfo.classification ?? null, scoreStatus: productInfo.scoreStatus ?? null, scoreSource: productInfo.scoreSource ?? null };
};

const CONTEXT_KEYS = ['via', 'grantId', 'tool', 'incomingDocumentId', 'outgoingDocumentId'];
const rawAuditsOf = async (id: string): Promise<any[]> => AuditLogModel.find({ entityId: id }).sort({ createdAt: 1, _id: 1 }).lean();
const auditsOf = async (id: string) => (await rawAuditsOf(id)).map((entry) => ({
  action: entry.action,
  actor: String(entry.actor),
  entityModel: entry.entityModel,
  organization: idOrNull(entry.organization),
  metadata: Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(entry.metadata ?? {}))).filter(([key]) => !CONTEXT_KEYS.includes(key))),
}));
const notificationsOf = async (id: string) => ((await NotificationModel.find({ relatedId: id }).lean()) as any[])
  .map((entry) => ({ recipient: String(entry.recipient), type: entry.type, title: entry.title }))
  .sort((left, right) => `${left.recipient}${left.type}`.localeCompare(`${right.recipient}${right.type}`));

const assertMcpAudits = async (id: string, caller: Actor, tool: string, label = tool) => {
  const entries = await rawAuditsOf(id);
  assert.ok(entries.length > 0, `${label}: audited`);
  for (const entry of entries) {
    assert.equal(entry.entityModel, 'DocumentResultLink', label);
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

/** Approver of a link `actor` decides on, and its performer. */
const approverFor = (actor: Actor): Actor => (actor.role === 'SPECIALIST' ? users.DEPARTMENT_LEADER : actor);
const performerFor = (actor: Actor): Actor => (actor.role === 'SPECIALIST' ? users.SPECIALIST_2 : users.SPECIALIST);
const forwardTargetFor = (actor: Actor): Actor => (actor.role === 'OFFICE_CHIEF' ? users.COMMUNE_LEADER : users.OFFICE_CHIEF);

type DecisionScenario = { tool: ToolDefinition; action: DocumentResultLinkDecision; body: (actor: Actor) => Record<string, unknown> };
const DECISIONS: DecisionScenario[] = [
  { tool: approveResultLinkTool, action: 'approve', body: () => ({ note: 'Đồng ý' }) },
  { tool: returnResultLinkTool, action: 'return', body: () => ({ note: 'Bổ sung số liệu' }) },
  { tool: forwardResultLinkTool, action: 'forward', body: (actor) => ({ approverId: forwardTargetFor(actor).id, note: 'Kính chuyển lãnh đạo' }) },
];
const DECISION_SERVICES = {
  approve: approveDocumentResultLinkService,
  return: returnDocumentResultLinkService,
  forward: forwardDocumentResultLinkService,
} as const;

const createArgs = (actor: Actor, outgoing: string, incoming: string, note = 'Kính gửi lãnh đạo') => ({
  outgoingDocumentId: outgoing,
  incomingDocumentId: incoming,
  note,
  ...(actor.role === 'DEPARTMENT_LEADER' ? { approverId: users.OFFICE_CHIEF.id } : {}),
});

const previewAndConfirm = async (tool: ToolDefinition, actor: Actor, args: Record<string, unknown>) => {
  const shown = await call(tool, actor, args);
  if (shown.isError) return shown;
  return confirm(actor, shown.structuredContent.confirmToken);
};

// ---------------------------------------------------------------------------
// Matrix: each tool × 4 roles against the web
// ---------------------------------------------------------------------------

test('9.4 matrix: create_result_link and the three decision tools × 4 roles equal the web (result, link, task, product, audit, notifications)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const outcomes: Record<string, Outcome> = {};

  for (const role of ROLES) {
    const actor = users[role];
    // create ↔ POST /document-result-links
    const webPair = { incoming: await task(actor), outgoing: await product(actor) };
    const mcpPair = { incoming: await task(actor), outgoing: await product(actor) };
    const webResponse = await web(actor, '/api/document-result-links', createArgs(actor, webPair.outgoing, webPair.incoming));
    const done = await call(createResultLinkTool, actor, { ...createArgs(actor, mcpPair.outgoing, mcpPair.incoming), idempotencyKey: newKey() });
    const label = `create_result_link × ${role}`;
    const outcome = mcpOutcome(done);
    outcomes[label] = outcome;
    assert.deepEqual(outcome, webOutcome(webResponse), label);
    assert.ok(outcome.ok, `${label}: ${JSON.stringify(done.structuredContent)}`);
    const webId = String(webResponse.json.data._id);
    const mcpId = done.structuredContent.resultLink.id;
    assert.deepEqual(await linkState(mcpId), await linkState(webId), label);
    assert.deepEqual(await taskState(mcpPair.incoming), await taskState(webPair.incoming), label);
    assert.deepEqual(await productState(mcpPair.outgoing), await productState(webPair.outgoing), label);
    assert.deepEqual(await auditsOf(mcpId), await auditsOf(webId), label);
    assert.deepEqual(await notificationsOf(mcpId), await notificationsOf(webId), label);
    await assertMcpAudits(mcpId, actor, 'create_result_link', label);
    assert.equal((await rawAuditsOf(webId))[0].metadata.via, 'web', label);
    assert.equal(done.structuredContent.resultLink.status, ['OFFICE_CHIEF', 'COMMUNE_LEADER'].includes(role) ? 'APPROVED' : 'PENDING_APPROVAL', label);

    // decisions ↔ POST /document-result-links/:id/{approve,return,forward}
    for (const scenario of DECISIONS) {
      const cell = `${scenario.tool.name} × ${role}`;
      const webLink = await pendingLink(performerFor(actor), approverFor(actor));
      const mcpLink = await pendingLink(performerFor(actor), approverFor(actor));
      const response = await web(actor, `/api/document-result-links/${webLink.id}/${scenario.action}`, { revision: 1, ...scenario.body(actor) });
      const before = await McpPendingActionModel.countDocuments({ user: actor.id });
      const shown = await call(scenario.tool, actor, { id: mcpLink.id, ...scenario.body(actor) });
      let result = shown;
      if (shown.isError) {
        assert.equal(await McpPendingActionModel.countDocuments({ user: actor.id }), before, `${cell}: a refused preview creates no pending action`);
      } else {
        result = await confirm(actor, shown.structuredContent.confirmToken);
        if (!result.isError) {
          assert.equal(result.structuredContent.tool, scenario.tool.name, cell);
          assert.equal(result.structuredContent.result.resultLink.revision, 2, cell);
        }
      }
      const cellOutcome = mcpOutcome(result);
      outcomes[cell] = cellOutcome;
      assert.deepEqual(cellOutcome, webOutcome(response), cell);
      assert.deepEqual(await linkState(mcpLink.id), await linkState(webLink.id), cell);
      assert.deepEqual(await taskState(mcpLink.incoming), await taskState(webLink.incoming), cell);
      assert.deepEqual(await productState(mcpLink.outgoing), await productState(webLink.outgoing), cell);
      assert.deepEqual(await auditsOf(mcpLink.id), await auditsOf(webLink.id), cell);
      assert.deepEqual(await notificationsOf(mcpLink.id), await notificationsOf(webLink.id), cell);
      if (cellOutcome.ok) await assertMcpAudits(mcpLink.id, actor, scenario.tool.name, cell);
      else assert.equal((await rawAuditsOf(mcpLink.id)).length, 0, `${cell}: no audit`);
    }
  }

  // The cells the web refuses are refused the same way.
  for (const scenario of DECISIONS) {
    assert.deepEqual(outcomes[`${scenario.tool.name} × SPECIALIST`], {
      ok: false, statusCode: 403, code: 'FORBIDDEN',
      message: { approve: 'Bạn không có quyền duyệt sản phẩm này.', return: 'Bạn không có quyền trả lại sản phẩm này.', forward: 'Bạn không có quyền chuyển duyệt sản phẩm này.' }[scenario.action],
    });
  }
  assert.deepEqual(outcomes['forward_result_link × COMMUNE_LEADER'], { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Chỉ được chuyển lên người duyệt cấp cao hơn.' });
  for (const role of ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'] as const) {
    assert.ok(outcomes[`approve_result_link × ${role}`].ok, role);
    assert.ok(outcomes[`return_result_link × ${role}`].ok, role);
  }
});

// ---------------------------------------------------------------------------
// AD-57 proofs
// ---------------------------------------------------------------------------

test('9.4 audit: create, approve, return and forward of a result link commit with their AuditLog in one runMutation (via mcp, grantId, tool); a failing audit rolls back the link, the task completion and the notifications', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;

  // Over MCP: one audit per write, carrying the MCP context and the tool.
  const own = { incoming: await task(users.SPECIALIST), outgoing: await product(users.SPECIALIST) };
  const created = await call(createResultLinkTool, users.SPECIALIST, { ...createArgs(users.SPECIALIST, own.outgoing, own.incoming), idempotencyKey: newKey() });
  assert.equal(created.isError, undefined, JSON.stringify(created.structuredContent));
  await assertMcpAudits(created.structuredContent.resultLink.id, users.SPECIALIST, 'create_result_link');
  assert.deepEqual((await rawAuditsOf(created.structuredContent.resultLink.id)).map((entry) => entry.action), ['DOCUMENT_RESULT_LINK_SUBMITTED']);
  for (const scenario of DECISIONS) {
    const actor = scenario.action === 'forward' ? leader : chief;
    const link = await pendingLink(users.SPECIALIST, actor);
    const done = await previewAndConfirm(scenario.tool, actor, { id: link.id, ...scenario.body(actor) });
    assert.equal(done.isError, undefined, `${scenario.tool.name}: ${JSON.stringify(done.structuredContent)}`);
    await assertMcpAudits(link.id, actor, scenario.tool.name);
    assert.equal((await rawAuditsOf(link.id)).length, 1, scenario.tool.name);
  }

  // A failing audit rolls everything back, on the web path too.
  const failAudit = () => t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
  const linksBefore = await DocumentResultLinkModel.countDocuments();
  const notificationsBefore = await NotificationModel.countDocuments();
  for (const [label, creator] of [['submitted', users.SPECIALIST], ['self-approved', chief]] as const) {
    const pair = { incoming: await task(creator), outgoing: await product(creator) };
    const productBefore = await productState(pair.outgoing);
    const injected = failAudit();
    const refused = await settle(() => createDocumentResultLinkService(creator.authUser, createArgs(creator, pair.outgoing, pair.incoming)));
    injected.mock.restore();
    assert.equal(refused.ok, false, label);
    assert.equal(await DocumentResultLinkModel.countDocuments(), linksBefore, `${label}: no link`);
    assert.equal((await taskState(pair.incoming)).completed, false, `${label}: task not completed`);
    assert.deepEqual(await productState(pair.outgoing), productBefore, `${label}: product unchanged`);
  }
  for (const scenario of DECISIONS) {
    const actor = scenario.action === 'forward' ? leader : chief;
    const link = await pendingLink(users.SPECIALIST, actor);
    const before = { link: await linkState(link.id), task: await taskState(link.incoming), product: await productState(link.outgoing) };
    const injected = failAudit();
    const refused = await settle(() => DECISION_SERVICES[scenario.action](actor.authUser, link.id, { revision: 1, ...scenario.body(actor) }));
    injected.mock.restore();
    assert.equal(refused.ok, false, scenario.action);
    assert.deepEqual({ link: await linkState(link.id), task: await taskState(link.incoming), product: await productState(link.outgoing) }, before, scenario.action);
  }
  assert.equal(await NotificationModel.countDocuments(), notificationsBefore, 'no notification after a rolled-back write');

  // Over MCP: the claim is released and the same key then writes once.
  const retry = { incoming: await task(users.SPECIALIST), outgoing: await product(users.SPECIALIST) };
  const key = newKey();
  const injected = failAudit();
  const failed = await call(createResultLinkTool, users.SPECIALIST, { ...createArgs(users.SPECIALIST, retry.outgoing, retry.incoming), idempotencyKey: key });
  injected.mock.restore();
  assert.equal(failed.isError, true);
  assert.equal(await McpIdempotencyModel.countDocuments({ idempotencyKey: key }), 0, 'claim released after an aborted transaction');
  const again = await call(createResultLinkTool, users.SPECIALIST, { ...createArgs(users.SPECIALIST, retry.outgoing, retry.incoming), idempotencyKey: key });
  assert.equal(again.isError, undefined, JSON.stringify(again.structuredContent));
  assert.equal(await DocumentResultLinkModel.countDocuments({ outgoingDocument: retry.outgoing }), 1);
});

test('9.4 preview: every result-link preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;

  // Decisions: preview vs write on twin links, for allowed and refused cases.
  type Case = { label: string; actor: Actor; action: DocumentResultLinkDecision; body: Record<string, unknown>; link: () => Promise<{ id: string }> };
  const completedElsewhere = async () => {
    const link = await pendingLink(users.SPECIALIST, chief);
    await OfficeDocumentContextModel.updateOne({ _id: link.incoming }, {
      $set: { 'management.businessCompletion': { completed: true, evidenceType: 'WORK_DECLARATION', evidenceId: new Types.ObjectId() } },
    });
    return link;
  };
  const cases: Case[] = [
    { label: 'approve ok', actor: chief, action: 'approve', body: { note: 'Đồng ý' }, link: () => pendingLink(users.SPECIALIST, chief) },
    { label: 'open to higher', actor: leader, action: 'approve', body: {}, link: () => pendingLink(users.SPECIALIST, null) },
    { label: 'return ok', actor: leader, action: 'return', body: { note: 'Bổ sung' }, link: () => pendingLink(users.SPECIALIST, leader) },
    { label: 'forward ok', actor: leader, action: 'forward', body: { approverId: chief.id, note: 'Chuyển' }, link: () => pendingLink(users.SPECIALIST, leader) },
    { label: 'specialist', actor: users.SPECIALIST, action: 'approve', body: {}, link: () => pendingLink(users.SPECIALIST_2, leader) },
    { label: 'not the approver', actor: leader, action: 'approve', body: {}, link: () => pendingLink(users.SPECIALIST, chief) },
    { label: 'already approved', actor: chief, action: 'approve', body: {}, link: () => pendingLink(users.SPECIALIST, chief, { status: 'APPROVED' }) },
    { label: 'return without note', actor: chief, action: 'return', body: {}, link: () => pendingLink(users.SPECIALIST, chief) },
    { label: 'forward to a specialist', actor: leader, action: 'forward', body: { approverId: users.SPECIALIST_2.id, note: 'x' }, link: () => pendingLink(users.SPECIALIST, leader) },
    { label: 'forward to another org', actor: leader, action: 'forward', body: { approverId: users.OTHER_ORG_CHIEF.id, note: 'x' }, link: () => pendingLink(users.SPECIALIST, leader) },
    { label: 'forward by the commune leader', actor: users.COMMUNE_LEADER, action: 'forward', body: { approverId: chief.id, note: 'x' }, link: () => pendingLink(users.SPECIALIST, users.COMMUNE_LEADER) },
    { label: 'other organization', actor: users.OTHER_ORG_CHIEF, action: 'approve', body: {}, link: () => pendingLink(users.SPECIALIST, chief) },
    { label: 'unknown id', actor: chief, action: 'approve', body: {}, link: async () => ({ id: String(new Types.ObjectId()) }) },
    { label: 'source completed elsewhere', actor: chief, action: 'approve', body: {}, link: completedElsewhere },
  ];
  for (const item of cases) {
    const previewed = await item.link();
    const before = await snapshot();
    const preview = await settle(() => previewDocumentResultLinkDecisionService(item.actor.authUser, previewed.id, item.action, item.body));
    assert.equal(await snapshot(), before, `${item.label}: the preview writes nothing`);
    const written = await item.link();
    const write = await settle(() => DECISION_SERVICES[item.action](item.actor.authUser, written.id, { revision: 1, ...item.body }));
    assert.deepEqual(shapeOf(preview), shapeOf(write), item.label);
    if (preview.ok) {
      assert.equal(preview.value.fingerprint, '1', item.label);
      assert.equal(String(preview.value.data._id), previewed.id, item.label);
      assert.equal(preview.value.data.status, 'PENDING_APPROVAL', item.label);
      assert.equal(preview.value.change.status, write.ok ? write.value.data.status : null, item.label);
      assert.equal(String(preview.value.change.currentApprover ?? ''), String(write.ok ? write.value.data.approval.currentApprover?._id ?? write.value.data.approval.currentApprover ?? '' : ''), item.label);
    }
  }

  // Create: preview vs write on twin pairs.
  type CreateCase = { label: string; actor: Actor; body: () => Promise<Record<string, unknown>> };
  const pairOf = async (drafter: Actor, assignee: Actor = drafter) => ({ incoming: await task(assignee), outgoing: await product(drafter) });
  const createCases: CreateCase[] = [
    { label: 'specialist ok', actor: users.SPECIALIST, body: async () => { const p = await pairOf(users.SPECIALIST); return createArgs(users.SPECIALIST, p.outgoing, p.incoming); } },
    { label: 'chief self-approves', actor: chief, body: async () => { const p = await pairOf(chief); return createArgs(chief, p.outgoing, p.incoming); } },
    { label: 'by symbol', actor: users.SPECIALIST, body: async () => {
      const p = await pairOf(users.SPECIALIST);
      const symbol = ((await OfficeDocumentContextModel.findById(p.incoming).lean()) as any).observation.soKyHieu;
      return { outgoingDocumentId: p.outgoing, soKyHieu: symbol };
    } },
    { label: 'another specialist\'s product', actor: users.SPECIALIST_2, body: async () => { const p = await pairOf(users.SPECIALIST); return createArgs(users.SPECIALIST_2, p.outgoing, p.incoming); } },
    { label: 'no task', actor: users.SPECIALIST, body: async () => ({ outgoingDocumentId: (await pairOf(users.SPECIALIST)).outgoing }) },
    { label: 'task not required', actor: users.SPECIALIST, body: async () => {
      const p = await pairOf(users.SPECIALIST);
      await OfficeDocumentContextModel.updateOne({ _id: p.incoming }, { $set: { 'management.notRequired': { status: 'CONFIRMED', reason: 'Giao nhầm' } } });
      return createArgs(users.SPECIALIST, p.outgoing, p.incoming);
    } },
    { label: 'already linked', actor: users.SPECIALIST, body: async () => {
      const link = await pendingLink(users.SPECIALIST, leader);
      return createArgs(users.SPECIALIST, link.outgoing, link.incoming);
    } },
    { label: 'resubmitted by someone else', actor: chief, body: async () => {
      const link = await pendingLink(users.SPECIALIST, null, { status: 'RETURNED' });
      return createArgs(chief, link.outgoing, link.incoming);
    } },
    { label: 'self-approval on a task completed elsewhere', actor: chief, body: async () => {
      const p = await pairOf(chief);
      await OfficeDocumentContextModel.updateOne({ _id: p.incoming }, {
        $set: { 'management.businessCompletion': { completed: true, evidenceType: 'WORK_DECLARATION', evidenceId: new Types.ObjectId() } },
      });
      return createArgs(chief, p.outgoing, p.incoming);
    } },
  ];
  for (const item of createCases) {
    const previewBody = await item.body();
    const before = await snapshot();
    const preview = await settle(() => previewDocumentResultLinkCreateService(item.actor.authUser, previewBody));
    assert.equal(await snapshot(), before, `${item.label}: the preview writes nothing (no symbol cache either)`);
    const writeBody = await item.body();
    const write = await settle(() => createDocumentResultLinkService(item.actor.authUser, writeBody));
    assert.deepEqual(shapeOf(preview), shapeOf(write), item.label);
    if (preview.ok && write.ok) {
      assert.equal(preview.value.change.status, write.value.data.status, item.label);
      assert.equal(preview.value.change.performedBy, String(write.value.data.performedBy._id), item.label);
      assert.equal(String(preview.value.data.outgoing._id), String(previewBody.outgoingDocumentId), item.label);
    }
  }

  // The confirm tools show the state, the change and the people affected; text only inside untrusted.
  const link = await pendingLink(users.SPECIALIST, leader);
  const shown = await call(forwardResultLinkTool, leader, { id: link.id, approverId: chief.id, note: `Xem ${URL_IN_TEXT}` });
  assert.equal(shown.isError, undefined, JSON.stringify(shown.structuredContent));
  const preview = shown.structuredContent;
  assert.equal(preview.before.status, 'PENDING_APPROVAL');
  assert.equal(preview.before.currentApprover.id, leader.id);
  assert.equal(preview.after.currentApprover.id, chief.id);
  assert.deepEqual(preview.affectedPeople.map((person: any) => person.id), [chief.id]);
  assert.equal(preview.resultLink.performedBy.id, users.SPECIALIST.id);
  assert.equal(preview.untrusted.note, 'Xem [liên kết]');
  assert.doesNotMatch(preview.summary, /Chuyên Viên|Phạm Chánh|liên kết\]/);
  const approveShown = await call(approveResultLinkTool, chief, { id: (await pendingLink(users.SPECIALIST, chief)).id });
  assert.equal(approveShown.structuredContent.sourceTaskCompleted, true);
});

test('9.4 fingerprint: the link revision is the fingerprint; a link changed after the preview is STALE_PREVIEW, the stored revision reaches the service and a stale one is 409 with nothing written', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;

  for (const scenario of DECISIONS) {
    const actor = scenario.action === 'forward' ? users.DEPARTMENT_LEADER : chief;
    const fingerprint = await (scenario.tool as unknown as ConfirmToolDefinition).fingerprint(ctxOf(actor).http.authInfo.extra as any, { id: (await pendingLink(users.SPECIALIST, actor)).id, ...scenario.body(actor) } as any);
    assert.equal(fingerprint, '1', scenario.tool.name);

    // Changed after the preview (another decision bumps the revision) → STALE_PREVIEW, nothing written by the confirm.
    const link = await pendingLink(users.SPECIALIST, actor);
    const shown = await call(scenario.tool, actor, { id: link.id, ...scenario.body(actor) });
    assert.equal(shown.isError, undefined, JSON.stringify(shown.structuredContent));
    await DocumentResultLinkModel.updateOne({ _id: link.id }, { $inc: { revision: 1 }, $set: { 'approval.history.0.note': 'sửa' } });
    const changed = await linkState(link.id);
    failWith(await confirm(actor, shown.structuredContent.confirmToken), 409, 'STALE_PREVIEW', scenario.tool.name);
    assert.deepEqual(await linkState(link.id), changed, `${scenario.tool.name}: nothing written`);
    assert.equal((await rawAuditsOf(link.id)).length, 0);

    // updatedAt alone is not a change.
    const touched = await pendingLink(users.SPECIALIST, actor);
    const again = await call(scenario.tool, actor, { id: touched.id, ...scenario.body(actor) });
    await DocumentResultLinkModel.collection.updateOne({ _id: new Types.ObjectId(touched.id) }, { $set: { updatedAt: new Date() } });
    const done = await confirm(actor, again.structuredContent.confirmToken);
    assert.equal(done.isError, undefined, `${scenario.tool.name}: ${JSON.stringify(done.structuredContent)}`);

    // The executor sends the stored revision (not a fresh read): a stored 7 on a revision-1 link is the web's 409.
    const raced = await pendingLink(users.SPECIALIST, actor);
    const context: RequestContext = { via: 'mcp', actorId: actor.id, grantId: actor.grantId, traceId: randomUUID() };
    const stale = await settle(() => runWithRequestContext(context, () => (scenario.tool as unknown as ConfirmToolDefinition).execute(
      ctxOf(actor).http.authInfo.extra as any, { id: raced.id, ...scenario.body(actor) } as any,
      { actionId: 'x', entityId: raced.id, fingerprint: '7', roleCode: actor.role },
    )));
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.error.statusCode, 409);
      assert.match(stale.error.message, scenario.action === 'approve' ? /Sản phẩm đã thay đổi/ : /đã được người khác xử lý/);
    }
    assert.equal((await linkState(raced.id))!.revision, 1, 'nothing written');
    assert.equal((await rawAuditsOf(raced.id)).length, 0);
  }
});

test('9.4 org check: a link, product or task of another organization is refused like an unknown id at preview and write, and no pending action is created', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const outsider = users.OTHER_ORG_CHIEF;
  const unknown = String(new Types.ObjectId());
  for (const scenario of DECISIONS) {
    const link = await pendingLink(users.SPECIALIST, users.OFFICE_CHIEF);
    const body = scenario.action === 'forward' ? { approverId: users.COMMUNE_LEADER.id, note: 'x' } : scenario.action === 'return' ? { note: 'x' } : {};
    const before = await McpPendingActionModel.countDocuments();
    const refused = failWith(await call(scenario.tool, outsider, { id: link.id, ...body }), 404, 'NOT_FOUND', scenario.tool.name);
    const ghost = failWith(await call(scenario.tool, outsider, { id: unknown, ...body }), 404, 'NOT_FOUND', scenario.tool.name);
    assert.equal(refused.message, ghost.message, 'same as an unknown id');
    assert.equal(await McpPendingActionModel.countDocuments(), before, 'no pending action');
    const response = await web(outsider, `/api/document-result-links/${link.id}/${scenario.action}`, { revision: 1, ...body });
    assert.deepEqual(webOutcome(response), mcpOutcome({ isError: true, structuredContent: refused }), `${scenario.tool.name}: web`);
    assert.equal((await linkState(link.id))!.revision, 1);
  }

  // create: a product of organization A for an outsider, and a task of organization B with a product of A.
  const pairA = { incoming: await task(users.SPECIALIST), outgoing: await product(users.SPECIALIST) };
  const outsiderCreate = await call(createResultLinkTool, users.OTHER_ORG_SPECIALIST, {
    outgoingDocumentId: pairA.outgoing, incomingDocumentId: pairA.incoming, idempotencyKey: newKey(),
  });
  failWith(outsiderCreate, 404, 'NOT_FOUND', 'product of another organization');
  const webCreate = await web(users.OTHER_ORG_SPECIALIST, '/api/document-result-links', { outgoingDocumentId: pairA.outgoing, incomingDocumentId: pairA.incoming });
  assert.deepEqual(webOutcome(webCreate), mcpOutcome(outsiderCreate));
  const taskB = await task(users.OTHER_ORG_SPECIALIST);
  const crossTask = await call(createResultLinkTool, users.SPECIALIST, {
    outgoingDocumentId: pairA.outgoing, incomingDocumentId: taskB, idempotencyKey: newKey(),
  });
  failWith(crossTask, 404, 'NOT_FOUND', 'task of another organization');
  const webCrossTask = await web(users.SPECIALIST, '/api/document-result-links', { outgoingDocumentId: pairA.outgoing, incomingDocumentId: taskB });
  assert.deepEqual(webOutcome(webCrossTask), mcpOutcome(crossTask));
  assert.equal(await DocumentResultLinkModel.countDocuments({ outgoingDocument: pairA.outgoing }), 0);

  // An actor without organization is refused; ADMIN keeps its cross-organization access in the service.
  const homeless = { ...users.OFFICE_CHIEF.authUser, organization: '' } as AuthUser;
  const link = await pendingLink(users.SPECIALIST, users.OFFICE_CHIEF);
  assert.equal((shapeOf(await settle(() => previewDocumentResultLinkDecisionService(homeless, link.id, 'approve'))) as any).statusCode, 404);
  assert.equal((shapeOf(await settle(() => approveDocumentResultLinkService(homeless, link.id, { revision: 1 }))) as any).statusCode, 404);
  const admin = await settle(() => previewDocumentResultLinkDecisionService(users.ADMIN.authUser, link.id, 'approve'));
  assert.equal(admin.ok ? 'ok' : admin.error.statusCode, 403, 'ADMIN passes the org check and meets the deciding rule (not an approver)');
});

test("9.4 ownership: create_result_link writes only the caller's own product; another person's product is CONFIRM_REQUIRED (read through the service preview) and nothing is written", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  // A chief may link (and self-approve) a specialist's product on the web; over MCP that is not the caller's own.
  const pair = { incoming: await task(users.SPECIALIST), outgoing: await product(users.SPECIALIST) };
  const productBefore = await productState(pair.outgoing);
  const refused = failWith(await call(createResultLinkTool, users.OFFICE_CHIEF, {
    outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, idempotencyKey: newKey(),
  }), 409, 'CONFIRM_REQUIRED', 'chief on a specialist product');
  assert.equal(refused.details, undefined, 'no confirm tool creates a link for someone else');
  assert.equal(await DocumentResultLinkModel.countDocuments(), 0);
  assert.deepEqual(await productState(pair.outgoing), productBefore);
  assert.equal((await taskState(pair.incoming)).completed, false);

  // A product the caller cannot use is the service's own error (same as the web), not CONFIRM_REQUIRED.
  const other = await call(createResultLinkTool, users.SPECIALIST_2, { outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, idempotencyKey: newKey() });
  const webOther = await web(users.SPECIALIST_2, '/api/document-result-links', { outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming });
  assert.deepEqual(mcpOutcome(other), webOutcome(webOther));
  failWith(other, 404, 'NOT_FOUND');

  // The department leader on a product drafted in the department by a specialist: not theirs either.
  failWith(await call(createResultLinkTool, users.DEPARTMENT_LEADER, {
    outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, approverId: users.OFFICE_CHIEF.id, idempotencyKey: newKey(),
  }), 409, 'CONFIRM_REQUIRED', 'department leader on a specialist product');

  // The owner writes it.
  const done = await call(createResultLinkTool, users.SPECIALIST, { outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, idempotencyKey: newKey() });
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
  assert.equal(done.structuredContent.resultLink.performedBy.id, users.SPECIALIST.id);
});

test('9 review M1: create_result_link that would self-approve a task someone else owns is CONFIRM_REQUIRED (no completion, no KPI owner change, no audit); on the caller\'s own task it writes', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const leader of [users.OFFICE_CHIEF, users.COMMUNE_LEADER]) {
    // The web lets an organization leader link their own product to a specialist's task and self-approve it.
    const webPair = { incoming: await task(users.SPECIALIST), outgoing: await product(leader) };
    const webResponse = await web(leader, '/api/document-result-links', { outgoingDocumentId: webPair.outgoing, incomingDocumentId: webPair.incoming });
    assert.equal(webResponse.status < 300, true, webResponse.text);
    assert.equal((await taskState(webPair.incoming)).completed, true, 'web: completed at once');

    // Over MCP that acts on another person's record (AD-55): by id and by symbol.
    const pair = { incoming: await task(users.SPECIALIST), outgoing: await product(leader) };
    const symbol = (await OfficeDocumentContextModel.findById(pair.incoming).lean() as any).observation.soKyHieu;
    const state = async () => JSON.stringify([
      await taskState(pair.incoming), await productState(pair.outgoing), await AuditLogModel.countDocuments(), await NotificationModel.countDocuments(),
      await DocumentResultLinkModel.countDocuments(),
    ]);
    const before = await state();
    for (const reference of [{ incomingDocumentId: pair.incoming }, { soKyHieu: symbol }]) {
      failWith(await call(createResultLinkTool, leader, { outgoingDocumentId: pair.outgoing, ...reference, idempotencyKey: newKey() }), 409, 'CONFIRM_REQUIRED', `${leader.role} ${Object.keys(reference)[0]}`);
    }
    assert.equal(await state(), before, `${leader.role}: nothing written`);
    assert.equal((await taskState(pair.incoming)).completed, false);
    assert.equal(await DocumentResultLinkModel.countDocuments({ outgoingDocument: pair.outgoing }), 0);

    // The leader's own task: self-approved and written directly.
    const ownPair = { incoming: await task(leader), outgoing: await product(leader) };
    const done = await call(createResultLinkTool, leader, { outgoingDocumentId: ownPair.outgoing, incomingDocumentId: ownPair.incoming, idempotencyKey: newKey() });
    assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
    assert.equal(done.structuredContent.resultLink.status, 'APPROVED');
    assert.equal((await taskState(ownPair.incoming)).completed, true);
  }
  // Not self-approved (a specialist's link waits for a leader): the other rules are unchanged.
  const pending = await call(createResultLinkTool, users.SPECIALIST, {
    outgoingDocumentId: await product(users.SPECIALIST), incomingDocumentId: await task(users.SPECIALIST), idempotencyKey: newKey(),
  });
  assert.equal(pending.structuredContent.resultLink.status, 'PENDING_APPROVAL');
});

test('9 review M2: a result link decided or forwarded by someone else after the preview is STALE_PREVIEW at confirm_action (not 409 CONFLICT or 403), the action FAILED and nothing more written', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;
  const cases: Array<{ label: string; actor: Actor; tool: ToolDefinition; args: Record<string, unknown>; meanwhile: (id: string) => Promise<RawResponse> }> = [
    { label: 'approve, approved on the web meanwhile (409)', actor: chief, tool: approveResultLinkTool, args: {},
      meanwhile: (id) => web(chief, `/api/document-result-links/${id}/approve`, { revision: 1 }) },
    { label: 'return, approved on the web meanwhile (409)', actor: chief, tool: returnResultLinkTool, args: { note: 'Bổ sung' },
      meanwhile: (id) => web(chief, `/api/document-result-links/${id}/approve`, { revision: 1 }) },
    { label: 'approve, forwarded to the chief meanwhile (403)', actor: leader, tool: approveResultLinkTool, args: {},
      meanwhile: (id) => web(leader, `/api/document-result-links/${id}/forward`, { revision: 1, approverId: chief.id, note: 'Nhờ duyệt' }) },
    { label: 'forward, returned on the web meanwhile (409)', actor: leader, tool: forwardResultLinkTool, args: { approverId: chief.id, note: 'Nhờ duyệt' },
      meanwhile: (id) => web(leader, `/api/document-result-links/${id}/return`, { revision: 1, note: 'Trả lại' }) },
  ];
  for (const scenario of cases) {
    const link = await pendingLink(users.SPECIALIST, scenario.actor);
    const shown = await call(scenario.tool, scenario.actor, { id: link.id, ...scenario.args });
    assert.equal(shown.isError, undefined, `${scenario.label}: ${JSON.stringify(shown.structuredContent)}`);
    const response = await scenario.meanwhile(link.id);
    assert.equal(response.status < 300, true, `${scenario.label}: ${response.text}`);
    const after = await linkState(link.id);
    const audits = (await rawAuditsOf(link.id)).length;
    failWith(await confirm(scenario.actor, shown.structuredContent.confirmToken), 409, 'STALE_PREVIEW', scenario.label);
    const action: any = await McpPendingActionModel.findById(shown.structuredContent.confirmToken).lean();
    assert.equal(action.status, 'FAILED', scenario.label);
    assert.deepEqual(await linkState(link.id), after, `${scenario.label}: nothing more written`);
    assert.equal((await rawAuditsOf(link.id)).length, audits, `${scenario.label}: no audit`);
    // A fresh preview answers the web's own refusal.
    const fresh = await call(scenario.tool, scenario.actor, { id: link.id, ...scenario.args });
    assert.equal(fresh.isError, true, scenario.label);
    assert.ok(['CONFLICT', 'FORBIDDEN'].includes(fresh.structuredContent.code), scenario.label);
  }
});

test('9 review L4: the "symbol matches several tasks" refusal of create_result_link carries each subject only inside untrusted (no raw eOffice subject, no URL)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const first = await task(users.SPECIALIST);
  const second = await task(users.SPECIALIST);
  await OfficeDocumentContextModel.collection.updateOne({ _id: new Types.ObjectId(second) }, { $set: { 'observation.soKyHieu': `${slot - 1}/UBND-VP` } });
  const symbol = (await OfficeDocumentContextModel.findById(first).lean() as any).observation.soKyHieu;
  const refused = failWith(await call(createResultLinkTool, users.SPECIALIST, {
    outgoingDocumentId: await product(users.SPECIALIST), soKyHieu: symbol, idempotencyKey: newKey(),
  }), 409, 'CONFLICT', 'several matches');
  const matches = refused.details.matches as any[];
  assert.deepEqual(matches.map((match) => match.id).sort(), [first, second].sort());
  for (const match of matches) {
    assert.deepEqual(Object.keys(match).sort(), ['id', 'soKyHieu', 'untrusted']);
    assert.equal(match.soKyHieu, symbol);
    assert.match(match.untrusted.subject, /^Báo cáo tổng kết năm/);
  }
  assert.ok(!JSON.stringify(refused).includes('https://'), 'no URL');
});

test('9.4 idempotency: create_result_link replayed with the same key returns the stored result and creates one link; a returned link is resubmitted under its revision', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const specialist = users.SPECIALIST;
  const pair = { incoming: await task(specialist), outgoing: await product(specialist) };
  const key = newKey();
  const args = { outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, idempotencyKey: key };
  const first = await call(createResultLinkTool, specialist, args);
  const second = await call(createResultLinkTool, specialist, args);
  assert.equal(first.isError, undefined);
  assert.deepEqual(second.structuredContent, first.structuredContent, 'replayed');
  assert.equal(await DocumentResultLinkModel.countDocuments({ outgoingDocument: pair.outgoing }), 1);
  assert.equal((await rawAuditsOf(first.structuredContent.resultLink.id)).length, 1);
  assert.equal(await NotificationModel.countDocuments({ relatedId: first.structuredContent.resultLink.id, type: 'DOCUMENT_RESULT_SUBMITTED' }), 3, 'the three eligible approvers, once');
  failWith(await call(createResultLinkTool, specialist, { ...args, note: 'khác' }), 409, 'IDEMPOTENCY_KEY_REUSED');
  const fresh = failWith(await call(createResultLinkTool, specialist, { ...args, idempotencyKey: newKey() }), 409, 'CONFLICT');
  assert.equal(fresh.message, 'Sản phẩm đã được liên kết với nhiệm vụ này.');

  // Returned → resubmitted with a new key: the CAS on the stored revision moves it 2 → 3.
  const linkId = first.structuredContent.resultLink.id;
  const returned = await previewAndConfirm(returnResultLinkTool, users.OFFICE_CHIEF, { id: linkId, note: 'Bổ sung' });
  assert.equal(returned.isError, undefined, JSON.stringify(returned.structuredContent));
  const resubmitted = await call(createResultLinkTool, specialist, { ...args, idempotencyKey: newKey() });
  assert.equal(resubmitted.isError, undefined, JSON.stringify(resubmitted.structuredContent));
  assert.equal(resubmitted.structuredContent.resultLink.id, linkId);
  assert.equal(resubmitted.structuredContent.resultLink.revision, 3);
  assert.equal(resubmitted.structuredContent.resultLink.status, 'PENDING_APPROVAL');
  assert.equal(await DocumentResultLinkModel.countDocuments({ outgoingDocument: pair.outgoing }), 1);
});

test('9.4 create_result_link never returns a URL, not even one the user just typed; the deny scanner blocks any that slips through', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const pair = { incoming: await task(users.SPECIALIST), outgoing: await product(users.SPECIALIST) };
  const note = `Kết quả ở ${URL_IN_TEXT} và www.drive.example.vn/thu-muc, liên hệ a.b@ubnd.gov.vn`;
  const done = await call(createResultLinkTool, users.SPECIALIST, {
    outgoingDocumentId: pair.outgoing, incomingDocumentId: pair.incoming, note, idempotencyKey: newKey(),
  });
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
  const text = JSON.stringify(done.structuredContent) + done.content.map((item: any) => item.text ?? '').join('');
  for (const forbidden of ['https://', 'http://', 'evil.example', 'www.', 'drive.example', '@ubnd', 'vanphongdientu', 'sourceUrl']) {
    assert.ok(!text.includes(forbidden), `output contains ${forbidden}`);
  }
  assert.deepEqual(scanForbidden(done.structuredContent), []);
  assert.equal(done.structuredContent.resultLink.history[0].untrusted.note, 'Kết quả ở [liên kết] và [liên kết], liên hệ [email]');
  // The note is stored as typed; only the output is cleaned.
  const stored: any = await DocumentResultLinkModel.findById(done.structuredContent.resultLink.id).lean();
  assert.equal(stored.approval.history[0].note, note);

  // The scanner fails closed on a raw URL anywhere in a result, and on any *Url key.
  for (const leaked of [{ resultLink: { note: URL_IN_TEXT } }, { resultLink: { untrusted: { note: URL_IN_TEXT } } }, { resultLink: { sourceUrl: 'x' } }]) {
    assert.throws(() => assertCleanOutput('create_result_link', leaked), (error: any) => error.code === 'OUTPUT_BLOCKED');
  }
});

test('9.4 readiness and waves: the four tools are wave 2 (absent at MCP_WAVE=1, present at 2 by role), the gate opens with these proofs', () => {
  const names = ['create_result_link', 'approve_result_link', 'return_result_link', 'forward_result_link'];
  const tools = [...RESULT_LINK_WRITE_TOOLS, ...RESULT_LINK_CONFIRM_TOOLS];
  assert.deepEqual(tools.map((tool) => tool.name), names);
  assert.deepEqual(validateRegistry(TOOL_REGISTRY), []);
  for (const tool of tools) {
    assert.ok(TOOL_REGISTRY.includes(tool), tool.name);
    assert.equal(tool.wave, 2, tool.name);
    assert.equal(tool.annotations.destructiveHint, true, tool.name);
    assert.ok(tool.redact?.includes('note'), `${tool.name} redacts note`);
  }
  assert.equal(createResultLinkTool.mode, 'direct');
  for (const tool of RESULT_LINK_CONFIRM_TOOLS) assert.equal(tool.mode, 'confirm');
  for (const code of ROLES) {
    const role = { role: { id: 'r', code, level: 1 } };
    const wave1 = visibleTools(role, 1).map((tool) => tool.name);
    const wave2 = visibleTools(role, 2).map((tool) => tool.name);
    for (const name of names) assert.ok(!wave1.includes(name), `${name} hidden at wave 1 for ${code}`);
    assert.deepEqual(names.filter((name) => wave2.includes(name)), code === 'SPECIALIST' ? ['create_result_link'] : names, code);
  }
  const services = ['documentResultLinkService.create', 'documentResultLinkService.approve', 'documentResultLinkService.return', 'documentResultLinkService.forward'];
  assert.deepEqual(tools.flatMap((tool) => tool.services ?? []), services);
  for (const key of services) {
    const entry = SERVICE_READINESS[key];
    for (const item of ['auditInRunMutation', 'previewRead', 'fingerprint', 'orgCheck'] as const) {
      const point: any = entry[item];
      assert.equal(point.ready, true, `${key}.${item}`);
      assert.equal(point.test.file, RESULT_LINK_TEST_FILE, `${key}.${item}`);
      assert.ok(Object.values(RESULT_LINK_PROOFS).includes(point.test.name), `${key}.${item}`);
      assert.equal(defaultTestExists(point.test), true, `${key}.${item}: proving test exists`);
    }
  }
  const problems = checkWaveGate(tools, SERVICE_READINESS, 2);
  assert.deepEqual(problems, []);
  assert.deepEqual(checkWaveGate(tools, {}, 1), [], 'wave-2 tools are not gated at MCP_WAVE=1');
  assert.ok(checkWaveGate(tools, {}, 2).length > 0, 'and are gated at MCP_WAVE=2');
});
