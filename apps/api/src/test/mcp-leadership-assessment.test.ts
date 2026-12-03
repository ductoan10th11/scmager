/**
 * Story 9.6: leadership assessment through MCP, on a real replica set.
 * - Foundation of `upsertLeadershipAssessmentService`: write + AuditLog in one
 *   `runMutation` (rollback on a failing audit), a preview read sharing the
 *   write's checks, CAS on a `canonicalHash` fingerprint (no `revision`), org
 *   check (ADMIN keeps its cross-organization access).
 * - `upsert_leadership_assessment` (confirm, wave 2): empty fields merged from
 *   the stored record, preview with a field-level diff and the previous rater,
 *   STALE_PREVIEW, matrix against the web route × 4 roles, wave visibility, no
 *   PL4 import/export tool.
 * The titles named by `SERVICE_READINESS` (AD-57) are the proofs below.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mongoose, { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { LeadershipAssessmentModel } from '../models/leadership-assessment.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpOrgSettingModel } from '../models/mcp-org-setting.model';
import { McpPendingActionModel } from '../models/mcp-pending-action.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { setMcpClock } from '../mcp/clock';
import { MCP_MODELS } from '../mcp/indexes';
import { scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, isConfirmAction, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { setToolTimeoutMs } from '../mcp/result';
import { dispatchTool } from '../mcp/server';
import {
  LEADERSHIP_ASSESSMENT_PROOFS,
  LEADERSHIP_ASSESSMENT_TEST_FILE,
  SERVICE_READINESS,
  checkWaveGate,
  defaultTestExists,
} from '../mcp/service-readiness';
import { confirmActionTool } from '../mcp/tools/confirm-action';
import {
  LEADERSHIP_ASSESSMENT_SERVICE,
  LEADERSHIP_PREVIEW_SUMMARIES,
  LEADERSHIP_RATER_ROLES,
  upsertLeadershipAssessmentTool,
} from '../mcp/tools/confirm-leadership-assessment';
import type { ConfirmToolDefinition } from '../mcp/tool-types';
import { setOAuthClock } from '../oauth/clock';
import { userRepository } from '../repositories/user.repository';
import {
  LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS,
  LEADERSHIP_ASSESSMENT_AUDIT_ENTITY,
  LEADERSHIP_ASSESSMENT_STALE_CODE,
  previewLeadershipAssessmentUpsertService,
  upsertLeadershipAssessmentService,
  type LeadershipAssessmentMutationOptions,
} from '../services/leadership-assessment.service';
import { clearMcpOrgSettingCache } from '../services/mcp-org-setting.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { toErrorShape } from '../utils/http-error';
import { signJwt } from '../utils/jwt';
import { hashPassword } from '../utils/password';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { connectAccount, mcpCallTool, mcpPost, mcpRpc } from './helpers/mcp-client';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, PASSWORD } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

const TOOL = upsertLeadershipAssessmentTool as ConfirmToolDefinition;
const ROLES = ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'] as const;
type Role = (typeof ROLES)[number];
type ActorKey = Role | 'DEPARTMENT_LEADER_2' | 'OTHER_ORG_LEADER' | 'OTHER_ORG_CHIEF' | 'ADMIN' | 'NO_ORG_CHIEF' | 'LOCKED_LEADER';

type Actor = { id: string; role: string; fullName: string; authUser: AuthUser; grantId: string; cookie: string };

const PASSWORD_HASH = hashPassword(PASSWORD);
let orgA = '';
let users: Record<ActorKey, Actor>;
let clientId = '';
let periodSeq = 0;

const sessionCookie = (id: string) => `${AUTH_COOKIE_NAME}=${signJwt({ id, email: `${id}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

const seed = async () => {
  setMcpClock();
  setOAuthClock();
  setToolTimeoutMs();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  for (const model of MCP_MODELS) await model.syncIndexes();
  for (const model of [AuditLogModel, LeadershipAssessmentModel]) await model.createCollection().catch(() => undefined);
  await LeadershipAssessmentModel.syncIndexes();
  clearMcpOrgSettingCache();
  periodSeq = 0;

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
  const [tuPhap, vanHoa, phongB] = await DepartmentModel.create([
    { organization: a._id, name: 'Phòng Tư pháp', code: 'TP' },
    { organization: a._id, name: 'Phòng Văn hóa', code: 'VH' },
    { organization: b._id, name: 'Phòng B', code: 'PB' },
  ]);
  const make = async (username: string, fullName: string, role: string, organization: any, department: any, position: string, status = 'ACTIVE'): Promise<Actor> => {
    const user = await UserModel.create({
      username, fullName, email: `${username}@example.test`, passwordHash: PASSWORD_HASH,
      role: roleId(role), organization, department, status, position,
    });
    const id = String(user._id);
    return {
      id,
      role,
      fullName,
      authUser: toAuthUser(await userRepository.findAuthById(id))!,
      grantId: String(new Types.ObjectId()),
      cookie: sessionCookie(id),
    };
  };
  users = {
    OFFICE_CHIEF: await make('chanhvp', 'Phạm Chánh', 'OFFICE_CHIEF', a._id, null, 'Chánh văn phòng'),
    COMMUNE_LEADER: await make('ldxa', 'Lê Chủ Tịch', 'COMMUNE_LEADER', a._id, null, 'Chủ tịch'),
    DEPARTMENT_LEADER: await make('truongphong', 'Trần Trưởng Phòng', 'DEPARTMENT_LEADER', a._id, tuPhap._id, 'Trưởng phòng'),
    SPECIALIST: await make('chuyenvien', 'Chuyên Viên Một', 'SPECIALIST', a._id, tuPhap._id, 'Chuyên viên'),
    DEPARTMENT_LEADER_2: await make('truongvanhoa', 'Trưởng Phòng Văn Hóa', 'DEPARTMENT_LEADER', a._id, vanHoa._id, 'Trưởng phòng'),
    OTHER_ORG_LEADER: await make('truongphongb', 'Trưởng Phòng Xã B', 'DEPARTMENT_LEADER', b._id, phongB._id, 'Trưởng phòng'),
    OTHER_ORG_CHIEF: await make('chanhxab', 'Chánh Xã B', 'OFFICE_CHIEF', b._id, null, 'Chánh văn phòng'),
    ADMIN: await make('quantri', 'Quản Trị', 'ADMIN', b._id, null, 'Quản trị'),
    NO_ORG_CHIEF: await make('khongtochuc', 'Không Tổ Chức', 'OFFICE_CHIEF', null, null, 'Chánh văn phòng'),
    LOCKED_LEADER: await make('bikhoa', 'Trưởng Phòng Bị Khóa', 'DEPARTMENT_LEADER', a._id, tuPhap._id, 'Trưởng phòng', 'INACTIVE'),
  };
  await McpOrgSettingModel.create([{ organization: a._id, enabled: true }, { organization: b._id, enabled: true }]);
  const client = await McpOAuthClientModel.create({ clientId: 'ewk_client_test_claude_0906', clientName: 'Claude', redirectUris: [CLAUDE_CALLBACK] });
  clientId = client.clientId;
};

/** A month nobody used yet in this seed. */
const nextPeriod = () => {
  periodSeq += 1;
  return `${2020 + Math.floor((periodSeq - 1) / 12)}-${String(((periodSeq - 1) % 12) + 1).padStart(2, '0')}`;
};

/** A stored assessment of `user` for `period`, rated by `rater`. */
const stored = async (user: Actor, period: string, rater: Actor, values: Record<string, unknown> = {}) => {
  const created = await LeadershipAssessmentModel.create({
    organization: orgA, user: user.id, period,
    fieldResultScore: 0.5, executionScore: 0.6, cohesionScore: 0.7, note: 'Nhận xét cũ',
    ratedBy: rater.id, ratedAt: new Date('2026-11-02T03:00:00Z'),
    ...values,
  });
  return String(created._id);
};

const recordOf = async (user: Actor, period: string) => {
  const row: any = await LeadershipAssessmentModel.findOne({ user: user.id, period }).lean();
  if (!row) return null;
  return {
    organization: String(row.organization),
    fieldResultScore: row.fieldResultScore ?? null,
    executionScore: row.executionScore ?? null,
    cohesionScore: row.cohesionScore ?? null,
    note: row.note ?? '',
    ratedBy: row.ratedBy ? String(row.ratedBy) : null,
  };
};
const rawRecord = (user: Actor, period: string) => LeadershipAssessmentModel.collection.findOne({ user: new Types.ObjectId(user.id), period });

const auditsFor = async (user: Actor, period: string): Promise<any[]> =>
  AuditLogModel.find({ entityModel: LEADERSHIP_ASSESSMENT_AUDIT_ENTITY, 'metadata.user': user.id, 'metadata.period': period }).sort({ createdAt: 1, _id: 1 }).lean();
const CONTEXT_KEYS = ['via', 'grantId', 'tool', 'period'];
/** Audits without the request-context keys, the period and timestamps (twins differ only there). */
const comparableAudits = async (user: Actor, period: string) => (await auditsFor(user, period)).map((entry) => {
  const metadata = JSON.parse(JSON.stringify(entry.metadata ?? {}));
  if (metadata.previous) delete metadata.previous.ratedAt;
  return {
    action: entry.action,
    actor: String(entry.actor),
    organization: entry.organization ? String(entry.organization) : null,
    department: entry.department ? String(entry.department) : null,
    metadata: Object.fromEntries(Object.entries(metadata).filter(([key]) => !CONTEXT_KEYS.includes(key))),
  };
});

/** Every collection but the pending actions and the call log, as JSON: what a preview must leave untouched. */
const snapshot = async () => {
  const out: Record<string, unknown> = {};
  for (const collection of await mongoose.connection.db!.collections()) {
    if (['mcppendingactions', 'mcpcalllogs'].includes(collection.collectionName)) continue;
    out[collection.collectionName] = await collection.find().sort({ _id: 1 }).toArray();
  }
  return JSON.stringify(out);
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
const principalOf = (caller: Actor) => ctxOf(caller).http.authInfo.extra;

const newKey = () => `key-${randomUUID()}`;

/** Calls a tool as the SDK would (input parsed by its schema) inside an MCP request context. */
const call = async (tool: ToolDefinition, caller: Actor, args: Record<string, unknown>, wave: 1 | 2 = 2) => {
  const parsed = tool.inputSchema.parse(args);
  const context: RequestContext = { via: 'mcp', actorId: caller.authUser.id, grantId: caller.grantId, traceId: randomUUID() };
  const result: any = await runWithRequestContext(context, () => dispatchTool(tool, parsed, ctxOf(caller) as any, { wave }));
  if (!result.isError) tool.outputSchema.parse(result.structuredContent);
  assert.deepEqual(scanForbidden(result.structuredContent), [], `${tool.name}: deny scanner`);
  return result;
};
const preview = async (caller: Actor, args: Record<string, unknown>) => {
  const result = await call(TOOL, caller, args);
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};
const confirm = (caller: Actor, confirmToken: string, wave: 1 | 2 = 2, idempotencyKey = newKey()) =>
  call(confirmActionTool, caller, { confirmToken, idempotencyKey }, wave);

const failWith = (result: any, statusCode: number, code: string, label = '') => {
  assert.equal(result.isError, true, `${label}: expected ${code}, got ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.code, code, `${label}: ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.statusCode, statusCode, label);
  return result.structuredContent;
};

const pendingActionsOf = (caller: Actor) => McpPendingActionModel.countDocuments({ user: caller.id });

type Settled = { ok: true; value: any } | { ok: false; error: ReturnType<typeof toErrorShape> };
const settle = async (run: () => Promise<any>): Promise<Settled> => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: toErrorShape(error) };
  }
};
const shapeOf = (outcome: Settled) => (outcome.ok ? 'ok' : JSON.stringify({ statusCode: outcome.error.statusCode, code: outcome.error.code, message: outcome.error.message }));

const asMcp = <T>(caller: Actor, run: () => Promise<T>) =>
  runWithRequestContext({ via: 'mcp', actorId: caller.id, grantId: caller.grantId, tool: 'upsert_leadership_assessment', traceId: randomUUID() }, run);

const web = (actor: Actor, body: Record<string, unknown>) =>
  server.json('POST', '/api/performance/leadership-assessments', body, { cookie: actor.cookie });

type Outcome = { ok: true } | { ok: false; statusCode: number; code: string; message: string };
const webOutcome = (response: RawResponse): Outcome => (response.status < 300
  ? { ok: true }
  : { ok: false, statusCode: response.status, code: response.json?.error?.code, message: response.json?.error?.message });
const mcpOutcome = (result: any): Outcome => (result.isError
  ? { ok: false, statusCode: result.structuredContent.statusCode, code: result.structuredContent.code, message: result.structuredContent.message }
  : { ok: true });

const FULL = { fieldResultScore: 0.9, executionScore: 0.8, cohesionScore: 0.75, note: 'Hoàn thành tốt nhiệm vụ' };

// ---------------------------------------------------------------------------
// Foundation proofs (AD-57)
// ---------------------------------------------------------------------------

test('9.6 audit: upsertLeadershipAssessmentService commits the assessment with its AuditLog in one runMutation; a failing audit rolls the write back', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;

  // Create, then update: one audit each, on the assessment, in the target's organization.
  const period = nextPeriod();
  const created: any = await asMcp(chief, () => upsertLeadershipAssessmentService(chief.authUser, { userId: leader.id, period, ...FULL }));
  const updated: any = await upsertLeadershipAssessmentService(users.COMMUNE_LEADER.authUser, { userId: leader.id, period, fieldResultScore: 0.4 });
  assert.equal(String(updated.data._id), String(created.data._id));
  const audits = await auditsFor(leader, period);
  assert.deepEqual(audits.map((entry) => entry.action), [LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS.created, LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS.updated]);
  for (const entry of audits) {
    assert.equal(entry.entityModel, 'LeadershipAssessment');
    assert.equal(String(entry.entityId), String(created.data._id));
    assert.equal(String(entry.organization), orgA);
  }
  assert.deepEqual(
    { via: audits[0].metadata.via, grantId: audits[0].metadata.grantId, tool: audits[0].metadata.tool },
    { via: 'mcp', grantId: chief.grantId, tool: 'upsert_leadership_assessment' },
  );
  assert.equal(String(audits[0].actor), chief.id);
  assert.equal(audits[0].metadata.previous, null);
  assert.deepEqual(audits[0].metadata.changedCriteria, ['fieldResultScore', 'executionScore', 'cohesionScore', 'note']);
  // The web keeps its semantics: criteria left empty become null; the audit keeps what was overwritten.
  assert.equal(String(audits[1].actor), users.COMMUNE_LEADER.id);
  assert.deepEqual(audits[1].metadata.changedCriteria, ['fieldResultScore', 'executionScore', 'cohesionScore', 'note']);
  assert.equal(audits[1].metadata.previous.ratedBy, chief.id);
  assert.equal(audits[1].metadata.previous.executionScore, 0.8);
  assert.deepEqual(await recordOf(leader, period), {
    organization: orgA, fieldResultScore: 0.4, executionScore: null, cohesionScore: null, note: '', ratedBy: users.COMMUNE_LEADER.id,
  });

  // A failing audit rolls the write back: no new record, no overwrite.
  const freshPeriod = nextPeriod();
  const failing = t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
  await assert.rejects(upsertLeadershipAssessmentService(chief.authUser, { userId: leader.id, period: freshPeriod, ...FULL }), /injected audit failure/);
  const before = await rawRecord(leader, period);
  await assert.rejects(upsertLeadershipAssessmentService(chief.authUser, { userId: leader.id, period, ...FULL }), /injected audit failure/);
  failing.mock.restore();
  assert.equal(await rawRecord(leader, freshPeriod), null, 'nothing created');
  assert.deepEqual(await rawRecord(leader, period), before, 'nothing overwritten');
  assert.equal((await auditsFor(leader, freshPeriod)).length, 0);
  assert.equal((await auditsFor(leader, period)).length, 2);

  // Through confirm_action: the failed confirm wrote nothing and left the action PENDING; a retry runs once.
  const mcpPeriod = nextPeriod();
  await stored(leader, mcpPeriod, users.COMMUNE_LEADER);
  const shown = await preview(chief, { userId: leader.id, period: mcpPeriod, executionScore: 0.95 });
  const recordBefore = await rawRecord(leader, mcpPeriod);
  const injected = t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
  const failed = await confirm(chief, shown.confirmToken);
  injected.mock.restore();
  assert.equal(failed.isError, true);
  assert.deepEqual(await rawRecord(leader, mcpPeriod), recordBefore, 'rolled back');
  assert.equal((await McpPendingActionModel.findById(shown.confirmToken).lean() as any).status, 'PENDING');
  const done = await confirm(chief, shown.confirmToken);
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
  const mcpAudits = await auditsFor(leader, mcpPeriod);
  assert.equal(mcpAudits.length, 1);
  assert.equal(mcpAudits[0].metadata.via, 'mcp');
  assert.equal(mcpAudits[0].metadata.tool, 'upsert_leadership_assessment');
  assert.deepEqual(mcpAudits[0].metadata.changedCriteria, ['executionScore']);

  // The web route audits too (via web), response unchanged ({data: assessment}).
  const webPeriod = nextPeriod();
  const response = await web(chief, { userId: leader.id, period: webPeriod, ...FULL });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.data.executionScore, 0.8);
  assert.equal(response.json.data.ratedBy, chief.id);
  const [webAudit] = await auditsFor(leader, webPeriod);
  assert.equal(webAudit.metadata.via, 'web');
  assert.equal(String(webAudit.entityId), String(response.json.data._id));
});

test('9.6 preview: the preview returns the stored record, its rater and the merged change, writes nothing, and refuses exactly what the write refuses', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const leader = users.DEPARTMENT_LEADER;
  const ratedPeriod = nextPeriod();
  await stored(leader, ratedPeriod, users.COMMUNE_LEADER);
  const mergePeriod = nextPeriod();
  await stored(leader, mergePeriod, users.COMMUNE_LEADER);
  const unknownId = String(new Types.ObjectId());

  const cases: Array<[string, ActorKey, Record<string, unknown>, LeadershipAssessmentMutationOptions?]> = [
    ['specialist', 'SPECIALIST', { userId: leader.id, period: nextPeriod(), ...FULL }],
    ['department leader', 'DEPARTMENT_LEADER', { userId: users.DEPARTMENT_LEADER_2.id, period: nextPeriod(), ...FULL }],
    ['bad period', 'OFFICE_CHIEF', { userId: leader.id, period: '2026-13', ...FULL }],
    ['bad user id', 'OFFICE_CHIEF', { userId: 'abc', period: nextPeriod(), ...FULL }],
    ['unknown user', 'OFFICE_CHIEF', { userId: unknownId, period: nextPeriod(), ...FULL }],
    ['locked user', 'OFFICE_CHIEF', { userId: users.LOCKED_LEADER.id, period: nextPeriod(), ...FULL }],
    ['other organization', 'OFFICE_CHIEF', { userId: users.OTHER_ORG_LEADER.id, period: nextPeriod(), ...FULL }],
    ['not a department leader', 'OFFICE_CHIEF', { userId: users.SPECIALIST.id, period: nextPeriod(), ...FULL }],
    ['no score', 'OFFICE_CHIEF', { userId: leader.id, period: nextPeriod(), note: 'Chỉ có nhận xét' }],
    ['no score, kept from nothing', 'OFFICE_CHIEF', { userId: leader.id, period: nextPeriod(), note: 'Chỉ có nhận xét' }, { keepExistingWhenEmpty: true }],
    ['score out of range', 'OFFICE_CHIEF', { userId: leader.id, period: nextPeriod(), fieldResultScore: 1.5 }],
    ['web: empty criteria become null', 'OFFICE_CHIEF', { userId: leader.id, period: ratedPeriod, executionScore: 0.9 }],
    ['merge: empty criteria kept', 'COMMUNE_LEADER', { userId: leader.id, period: mergePeriod, note: 'Chỉ đổi nhận xét' }, { keepExistingWhenEmpty: true }],
    ['create', 'COMMUNE_LEADER', { userId: users.DEPARTMENT_LEADER_2.id, period: nextPeriod(), ...FULL }],
  ];
  for (const [label, key, body, options] of cases) {
    const actor = users[key].authUser;
    const before = await snapshot();
    const shown = await settle(() => previewLeadershipAssessmentUpsertService(actor, body, options));
    assert.equal(await snapshot(), before, `${label}: the preview wrote nothing`);
    if (shown.ok) {
      const { data, change, fingerprint } = shown.value;
      assert.match(fingerprint, /^[a-f0-9]{64}$/, label);
      assert.equal(data.period, body.period, label);
      assert.equal(String(data.user._id), body.userId, label);
      if (label === 'create') {
        assert.equal(change.created, true);
        assert.equal(data.current, null);
        assert.equal(change.previous, null);
        assert.deepEqual(change.next, FULL);
      } else {
        assert.equal(change.created, false, label);
        assert.equal(String(data.current.ratedBy._id), users.COMMUNE_LEADER.id, `${label}: the previous rater`);
        assert.equal(data.current.ratedBy.fullName, 'Lê Chủ Tịch', label);
        assert.deepEqual(change.previous, { fieldResultScore: 0.5, executionScore: 0.6, cohesionScore: 0.7, note: 'Nhận xét cũ' }, label);
      }
      if (label === 'web: empty criteria become null') {
        assert.deepEqual(change.next, { fieldResultScore: null, executionScore: 0.9, cohesionScore: null, note: '' });
      }
      if (label === 'merge: empty criteria kept') {
        assert.deepEqual(change.next, { fieldResultScore: 0.5, executionScore: 0.6, cohesionScore: 0.7, note: 'Chỉ đổi nhận xét' });
        assert.deepEqual(change.changedFields, ['note']);
      }
    }
    // The write refuses exactly the same way (or succeeds, with the previewed values).
    const written = await settle(() => upsertLeadershipAssessmentService(actor, body, options));
    assert.equal(shapeOf(written), shapeOf(shown), label);
    if (shown.ok && written.ok) {
      const record = await recordOf(users[body.userId === leader.id ? 'DEPARTMENT_LEADER' : 'DEPARTMENT_LEADER_2'], String(body.period));
      const { next } = shown.value.change;
      assert.deepEqual(
        { fieldResultScore: record!.fieldResultScore, executionScore: record!.executionScore, cohesionScore: record!.cohesionScore, note: record!.note },
        next,
        `${label}: wrote what the preview showed`,
      );
    }
  }
});

test('9.6 fingerprint: a change to the stored criteria, note, rater or target after the preview is 409 STALE_FINGERPRINT with nothing written; updatedAt alone does not conflict', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF.authUser;
  const leader = users.DEPARTMENT_LEADER;
  const body = (period: string) => ({ userId: leader.id, period, executionScore: 0.95 });
  const MERGE = { keepExistingWhenEmpty: true };

  // updatedAt alone: same fingerprint, the write goes through.
  const quiet = nextPeriod();
  await stored(leader, quiet, users.COMMUNE_LEADER);
  const { fingerprint: quietFingerprint } = await previewLeadershipAssessmentUpsertService(chief, body(quiet), MERGE);
  await LeadershipAssessmentModel.collection.updateOne({ user: new Types.ObjectId(leader.id), period: quiet }, { $set: { updatedAt: new Date('2030-01-01T00:00:00Z') } });
  assert.equal((await previewLeadershipAssessmentUpsertService(chief, body(quiet), MERGE)).fingerprint, quietFingerprint);
  await upsertLeadershipAssessmentService(chief, body(quiet), { ...MERGE, expectedFingerprint: quietFingerprint });
  assert.equal((await recordOf(leader, quiet))!.executionScore, 0.95);

  // Each field the upsert reads or overwrites: 409, nothing written.
  const changes: Array<[string, Record<string, unknown>]> = [
    ['fieldResultScore', { fieldResultScore: 0.1 }],
    ['executionScore', { executionScore: 0.2 }],
    ['cohesionScore', { cohesionScore: null }],
    ['note', { note: 'Nhận xét của người khác' }],
    ['ratedBy', { ratedBy: new Types.ObjectId(users.OTHER_ORG_CHIEF.id) }],
    ['ratedAt', { ratedAt: new Date('2026-11-20T03:00:00Z') }],
  ];
  for (const [label, set] of changes) {
    const period = nextPeriod();
    await stored(leader, period, users.COMMUNE_LEADER);
    const { fingerprint } = await previewLeadershipAssessmentUpsertService(chief, body(period), MERGE);
    await LeadershipAssessmentModel.collection.updateOne({ user: new Types.ObjectId(leader.id), period }, { $set: set });
    const before = await rawRecord(leader, period);
    const stale = await settle(() => upsertLeadershipAssessmentService(chief, body(period), { ...MERGE, expectedFingerprint: fingerprint }));
    assert.equal(stale.ok, false, label);
    assert.deepEqual([(stale as any).error.statusCode, (stale as any).error.code], [409, LEADERSHIP_ASSESSMENT_STALE_CODE], label);
    assert.deepEqual(await rawRecord(leader, period), before, `${label}: nothing written`);
    assert.equal((await auditsFor(leader, period)).length, 0, `${label}: nothing audited`);
  }

  // A record created by someone else after a "create" preview: stale, not silently overwritten.
  const raced = nextPeriod();
  const { fingerprint: createFingerprint } = await previewLeadershipAssessmentUpsertService(chief, { userId: leader.id, period: raced, ...FULL }, MERGE);
  await upsertLeadershipAssessmentService(users.COMMUNE_LEADER.authUser, { userId: leader.id, period: raced, fieldResultScore: 0.3 });
  const overwrite = await settle(() => upsertLeadershipAssessmentService(chief, { userId: leader.id, period: raced, ...FULL }, { ...MERGE, expectedFingerprint: createFingerprint }));
  assert.equal((overwrite as any).error?.code, LEADERSHIP_ASSESSMENT_STALE_CODE);
  assert.equal((await recordOf(leader, raced))!.ratedBy, users.COMMUNE_LEADER.id);

  // The target moved out of the department-leader role: the web's check answers first.
  const demotedPeriod = nextPeriod();
  const { fingerprint: demotedFingerprint } = await previewLeadershipAssessmentUpsertService(chief, { userId: users.DEPARTMENT_LEADER_2.id, period: demotedPeriod, ...FULL }, MERGE);
  const specialistRole: any = await RoleModel.findOne({ code: 'SPECIALIST' }).lean();
  await UserModel.updateOne({ _id: users.DEPARTMENT_LEADER_2.id }, { $set: { role: specialistRole._id } });
  const demoted = await settle(() => upsertLeadershipAssessmentService(chief, { userId: users.DEPARTMENT_LEADER_2.id, period: demotedPeriod, ...FULL }, { ...MERGE, expectedFingerprint: demotedFingerprint }));
  assert.deepEqual([(demoted as any).error?.statusCode, (demoted as any).error?.message], [400, 'Leadership criteria only apply to department leaders.']);

  // A change landing inside the transaction, after its read: the write conflicts,
  // the transaction re-runs, reads the new state and refuses.
  const inside = nextPeriod();
  await stored(leader, inside, users.COMMUNE_LEADER);
  const { fingerprint: insideFingerprint } = await previewLeadershipAssessmentUpsertService(chief, body(inside), MERGE);
  const original = LeadershipAssessmentModel.findOneAndUpdate.bind(LeadershipAssessmentModel);
  let landed = false;
  const race = t.mock.method(LeadershipAssessmentModel, 'findOneAndUpdate', (...args: any[]) => ({
    lean: async () => {
      if (!landed) {
        landed = true;
        await LeadershipAssessmentModel.collection.updateOne({ user: new Types.ObjectId(leader.id), period: inside }, { $set: { cohesionScore: 0.05 } });
      }
      return (original as any)(...args).lean();
    },
  }));
  const insideResult = await settle(() => upsertLeadershipAssessmentService(chief, body(inside), { ...MERGE, expectedFingerprint: insideFingerprint }));
  race.mock.restore();
  assert.equal(landed, true);
  assert.equal((insideResult as any).error?.code, LEADERSHIP_ASSESSMENT_STALE_CODE);
  const insideRecord = await recordOf(leader, inside);
  assert.deepEqual([insideRecord!.cohesionScore, insideRecord!.executionScore, insideRecord!.ratedBy], [0.05, 0.6, users.COMMUNE_LEADER.id]);
  assert.equal((await auditsFor(leader, inside)).length, 0);

  // The web passes no fingerprint: unchanged behaviour.
  await upsertLeadershipAssessmentService(chief, body(inside));
  assert.equal((await recordOf(leader, inside))!.executionScore, 0.95);
});

test('9.6 org check: a department leader of another organization, or a rater without one, is refused at preview and write; ADMIN keeps its cross-organization access', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const refusals: Array<[string, ActorKey, Actor]> = [
    ['leader of another organization', 'OFFICE_CHIEF', users.OTHER_ORG_LEADER],
    ['rater of another organization', 'OTHER_ORG_CHIEF', users.DEPARTMENT_LEADER],
    ['rater without organization', 'NO_ORG_CHIEF', users.DEPARTMENT_LEADER],
  ];
  for (const [label, key, target] of refusals) {
    const period = nextPeriod();
    const body = { userId: target.id, period, ...FULL };
    const before = await snapshot();
    const shown = await settle(() => previewLeadershipAssessmentUpsertService(users[key].authUser, body));
    const written = await settle(() => upsertLeadershipAssessmentService(users[key].authUser, body));
    for (const outcome of [shown, written]) {
      assert.equal(outcome.ok, false, label);
      assert.deepEqual([(outcome as any).error.statusCode, (outcome as any).error.message], [403, 'Access denied.'], label);
    }
    assert.equal(await snapshot(), before, `${label}: nothing written`);
  }
  // Through the tool: the same 403, no pending action.
  const chief = users.OFFICE_CHIEF;
  const refused = await call(TOOL, chief, { userId: users.OTHER_ORG_LEADER.id, period: nextPeriod(), ...FULL });
  failWith(refused, 403, 'FORBIDDEN', 'tool, other organization');
  assert.equal(await pendingActionsOf(chief), 0);

  // ADMIN (organization B) rates a leader of organization A, as today; the record and audit belong to A.
  const period = nextPeriod();
  const admin = users.ADMIN.authUser;
  const { fingerprint } = await previewLeadershipAssessmentUpsertService(admin, { userId: users.DEPARTMENT_LEADER.id, period, ...FULL });
  await upsertLeadershipAssessmentService(admin, { userId: users.DEPARTMENT_LEADER.id, period, ...FULL }, { expectedFingerprint: fingerprint });
  assert.deepEqual(await recordOf(users.DEPARTMENT_LEADER, period), { organization: orgA, ...FULL, ratedBy: users.ADMIN.id });
  assert.equal(String((await auditsFor(users.DEPARTMENT_LEADER, period))[0].organization), orgA);
});

test('9.6 readiness: leadershipAssessmentService.upsert has the four AD-57 points, each naming a test of this file; the wave-2 gate is open', () => {
  const entry = SERVICE_READINESS[LEADERSHIP_ASSESSMENT_SERVICE];
  assert.ok(entry);
  const names = new Set(Object.values(LEADERSHIP_ASSESSMENT_PROOFS));
  for (const item of ['auditInRunMutation', 'previewRead', 'fingerprint', 'orgCheck'] as const) {
    const point: any = entry[item];
    assert.equal(point.ready, true, item);
    assert.equal(point.test.file, LEADERSHIP_ASSESSMENT_TEST_FILE, item);
    assert.ok(names.has(point.test.name), item);
    assert.ok(defaultTestExists(point.test), `${item}: ${point.test.name}`);
  }
  assert.deepEqual(TOOL.services, [LEADERSHIP_ASSESSMENT_SERVICE]);
  assert.deepEqual(validateRegistry(TOOL_REGISTRY), []);
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 2).filter((problem) => problem.includes('leadership')), []);
  // Without its entry the wave-2 gate refuses the tool; wave 1 does not look at it.
  const { [LEADERSHIP_ASSESSMENT_SERVICE]: _omitted, ...without } = SERVICE_READINESS;
  assert.ok(checkWaveGate([TOOL], without, 2).some((problem) => problem.includes('upsert_leadership_assessment')));
  assert.deepEqual(checkWaveGate([TOOL], without, 1), []);
});

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

test('9.6 merge and diff: empty fields keep the stored values; the preview shows the field-level diff and the previous rater with fixed sentences', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;

  // Update: only executionScore given; the other criteria and the note are kept.
  const period = nextPeriod();
  const id = await stored(leader, period, users.COMMUNE_LEADER, { note: 'Nhận xét cũ, xem https://evil.example/x' });
  const before = await snapshot();
  const shown = await preview(chief, { userId: leader.id, period, executionScore: 0.9 });
  assert.equal(await snapshot(), before, 'the preview wrote nothing');
  assert.equal(shown.summary, LEADERSHIP_PREVIEW_SUMMARIES.updated);
  assert.equal(shown.period, period);
  assert.equal(shown.created, false);
  assert.deepEqual(shown.person, { id: leader.id, fullName: 'Trần Trưởng Phòng', position: 'Trưởng phòng', departmentName: 'Phòng Tư pháp' });
  assert.deepEqual(shown.previousRater, { id: users.COMMUNE_LEADER.id, fullName: 'Lê Chủ Tịch', position: 'Chủ tịch', departmentName: null });
  assert.equal(shown.previousRatedAt, '2026-11-02T10:00:00+07:00');
  assert.deepEqual(shown.before, { fieldResultScore: 0.5, executionScore: 0.6, cohesionScore: 0.7 });
  assert.deepEqual(shown.after, { fieldResultScore: 0.5, executionScore: 0.9, cohesionScore: 0.7 });
  assert.deepEqual(shown.changes, [{ field: 'executionScore', label: 'Năng lực tổ chức thực hiện', before: 0.6, after: 0.9 }]);
  assert.equal(shown.noteChanged, false);
  assert.deepEqual(shown.keptFromCurrent, ['fieldResultScore', 'cohesionScore', 'note']);
  assert.equal(shown.untrusted.noteBefore, shown.untrusted.noteAfter);
  assert.ok(!JSON.stringify(shown).includes('https://evil.example'), 'links in the note are neutralised');
  const pending: any = await McpPendingActionModel.findById(shown.confirmToken).lean();
  assert.equal(pending.entityId, id);
  assert.deepEqual(pending.canonicalArgs, { userId: leader.id, period, executionScore: 0.9 });

  const done = await confirm(chief, shown.confirmToken);
  assert.equal(done.isError, undefined, JSON.stringify(done.structuredContent));
  assert.equal(done.structuredContent.tool, 'upsert_leadership_assessment');
  const result = done.structuredContent.result.assessment;
  assert.deepEqual(
    [result.id, result.fieldResultScore, result.executionScore, result.cohesionScore, result.ratedBy.id, result.person.id],
    [id, 0.5, 0.9, 0.7, chief.id, leader.id],
  );
  assert.deepEqual(await recordOf(leader, period), {
    organization: orgA, fieldResultScore: 0.5, executionScore: 0.9, cohesionScore: 0.7, note: 'Nhận xét cũ, xem https://evil.example/x', ratedBy: chief.id,
  });
  const [audit] = await auditsFor(leader, period);
  assert.deepEqual(audit.metadata.changedCriteria, ['executionScore']);
  assert.equal(audit.metadata.previous.ratedBy, users.COMMUNE_LEADER.id);

  // The web with the same partial body would null the others: the MCP difference is the merge only.
  const webPeriod = nextPeriod();
  await stored(leader, webPeriod, users.COMMUNE_LEADER);
  await web(chief, { userId: leader.id, period: webPeriod, executionScore: 0.9 });
  assert.deepEqual(await recordOf(leader, webPeriod), {
    organization: orgA, fieldResultScore: null, executionScore: 0.9, cohesionScore: null, note: '', ratedBy: chief.id,
  });

  // Note only: the criteria stay; the note diff is a flag, the texts are untrusted.
  const notePeriod = nextPeriod();
  await stored(leader, notePeriod, users.COMMUNE_LEADER);
  const noteShown = await preview(users.COMMUNE_LEADER, { userId: leader.id, period: notePeriod, note: 'Cần đôn đốc tiến độ' });
  assert.deepEqual(noteShown.changes, []);
  assert.equal(noteShown.noteChanged, true);
  assert.deepEqual(noteShown.untrusted, { noteBefore: 'Nhận xét cũ', noteAfter: 'Cần đôn đốc tiến độ' });
  assert.equal(noteShown.previousRater.id, users.COMMUNE_LEADER.id, 'own previous rating shows the caller as previous rater');
  assert.equal((await confirm(users.COMMUNE_LEADER, noteShown.confirmToken)).isError, undefined);
  assert.deepEqual(await recordOf(leader, notePeriod), {
    organization: orgA, fieldResultScore: 0.5, executionScore: 0.6, cohesionScore: 0.7, note: 'Cần đôn đốc tiến độ', ratedBy: users.COMMUNE_LEADER.id,
  });

  // Create: nothing stored yet; empty criteria stay empty (null), no previous rater.
  const newPeriod = nextPeriod();
  const created = await preview(chief, { userId: users.DEPARTMENT_LEADER_2.id, period: newPeriod, fieldResultScore: 0.4 });
  assert.equal(created.summary, LEADERSHIP_PREVIEW_SUMMARIES.created);
  assert.deepEqual(
    [created.created, created.previousRater, created.previousRatedAt, created.before, created.keptFromCurrent],
    [true, null, null, null, []],
  );
  assert.deepEqual(created.after, { fieldResultScore: 0.4, executionScore: null, cohesionScore: null });
  assert.deepEqual(created.changes, [{ field: 'fieldResultScore', label: 'Kết quả lĩnh vực phụ trách', before: null, after: 0.4 }]);
  assert.equal((await McpPendingActionModel.findById(created.confirmToken).lean() as any).entityId, null);
  assert.equal((await confirm(chief, created.confirmToken)).isError, undefined);
  assert.equal((await recordOf(users.DEPARTMENT_LEADER_2, newPeriod))!.fieldResultScore, 0.4);

  // The summaries are fixed server sentences: no name, note or period typed by anyone.
  for (const summary of Object.values(LEADERSHIP_PREVIEW_SUMMARIES)) {
    for (const text of ['Trần', 'Lê Chủ Tịch', 'Nhận xét', period]) assert.ok(!summary.includes(text), text);
  }

  // Nothing to write, a note that is a cut copy of the stored one, out-of-range or unknown keys: refused before any pending action.
  const pendingBefore = await pendingActionsOf(chief);
  failWith(await call(TOOL, chief, { userId: leader.id, period }), 400, 'VALIDATION_ERROR', 'no field');
  const longPeriod = nextPeriod();
  const longNote = `Đánh giá chi tiết ${'rất '.repeat(300)}tốt`;
  await stored(leader, longPeriod, users.COMMUNE_LEADER, { note: longNote });
  failWith(await call(TOOL, chief, { userId: leader.id, period: longPeriod, note: `${longNote.slice(0, 200)}…` }), 400, 'TRUNCATED_VALUE', 'truncated copy');
  assert.equal(await pendingActionsOf(chief), pendingBefore);
  for (const bad of [{ fieldResultScore: 1.2 }, { executionScore: -0.1 }, { cohesionScore: null }, { note: '' }, { ratedBy: chief.id }]) {
    assert.equal(TOOL.inputSchema.safeParse({ userId: leader.id, period, ...bad }).success, false, JSON.stringify(bad));
  }
});

test('9.6 STALE_PREVIEW: a rating changed on the web after the preview is refused; the executor maps STALE_FINGERPRINT; updatedAt alone is not stale', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = users.OFFICE_CHIEF;
  const leader = users.DEPARTMENT_LEADER;

  // Another rater re-rates on the web between the preview and the confirmation.
  const period = nextPeriod();
  await stored(leader, period, users.COMMUNE_LEADER);
  const shown = await preview(chief, { userId: leader.id, period, cohesionScore: 1 });
  const response = await web(users.COMMUNE_LEADER, { userId: leader.id, period, fieldResultScore: 0.2, executionScore: 0.2, cohesionScore: 0.2, note: 'Đánh giá lại' });
  assert.equal(response.status, 200, response.text);
  failWith(await confirm(chief, shown.confirmToken), 409, 'STALE_PREVIEW', 're-rated');
  assert.deepEqual(await recordOf(leader, period), {
    organization: orgA, fieldResultScore: 0.2, executionScore: 0.2, cohesionScore: 0.2, note: 'Đánh giá lại', ratedBy: users.COMMUNE_LEADER.id,
  });
  assert.deepEqual((await auditsFor(leader, period)).map((entry) => entry.metadata.via), ['web']);
  // Repeating the token returns the stored refusal.
  failWith(await confirm(chief, shown.confirmToken), 409, 'STALE_PREVIEW', 'replayed');

  // A record created after a "create" preview is stale too.
  const createPeriod = nextPeriod();
  const createShown = await preview(chief, { userId: leader.id, period: createPeriod, ...FULL });
  await web(users.COMMUNE_LEADER, { userId: leader.id, period: createPeriod, fieldResultScore: 0.3 });
  failWith(await confirm(chief, createShown.confirmToken), 409, 'STALE_PREVIEW', 'created meanwhile');
  assert.equal((await recordOf(leader, createPeriod))!.ratedBy, users.COMMUNE_LEADER.id);

  // updatedAt alone: confirmed.
  const quiet = nextPeriod();
  await stored(leader, quiet, users.COMMUNE_LEADER);
  const quietShown = await preview(chief, { userId: leader.id, period: quiet, cohesionScore: 1 });
  await LeadershipAssessmentModel.collection.updateOne({ user: new Types.ObjectId(leader.id), period: quiet }, { $set: { updatedAt: new Date('2031-01-01T00:00:00Z') } });
  assert.equal((await confirm(chief, quietShown.confirmToken)).isError, undefined);
  assert.equal((await recordOf(leader, quiet))!.cohesionScore, 1);

  // The executor passes the stored fingerprint; the service's STALE_FINGERPRINT becomes STALE_PREVIEW.
  const raced = nextPeriod();
  await stored(leader, raced, users.COMMUNE_LEADER);
  const before = await rawRecord(leader, raced);
  const args = TOOL.inputSchema.parse({ userId: leader.id, period: raced, cohesionScore: 1 });
  await assert.rejects(
    TOOL.execute(principalOf(chief) as any, args, { actionId: 'x', entityId: null, fingerprint: 'f'.repeat(64), roleCode: 'OFFICE_CHIEF' }),
    (error: any) => error.code === 'STALE_PREVIEW' && error.statusCode === 409,
  );
  assert.deepEqual(await rawRecord(leader, raced), before);
  assert.equal((await auditsFor(leader, raced)).length, 0);
});

// ---------------------------------------------------------------------------
// Matrix against the web × 4 roles
// ---------------------------------------------------------------------------

type Scenario = {
  name: string;
  target: () => Actor;
  existing: boolean;
  body: Record<string, unknown>;
};

const SCENARIOS: Scenario[] = [
  { name: 'create', target: () => users.DEPARTMENT_LEADER, existing: false, body: FULL },
  { name: 'overwrite another rater', target: () => users.DEPARTMENT_LEADER, existing: true, body: { fieldResultScore: 0.95, executionScore: 0.6, cohesionScore: 0.85, note: 'Tiến bộ rõ' } },
  { name: 'not a department leader', target: () => users.SPECIALIST, existing: false, body: FULL },
  { name: 'other organization', target: () => users.OTHER_ORG_LEADER, existing: false, body: FULL },
  { name: 'locked leader', target: () => users.LOCKED_LEADER, existing: false, body: FULL },
];

/** The rater of the stored twin records: someone other than the caller. */
const previousRaterFor = (actor: Actor) => (actor.role === 'COMMUNE_LEADER' ? users.OFFICE_CHIEF : users.COMMUNE_LEADER);

test('9.6 matrix: upsert_leadership_assessment × 4 roles equals the web route (result, record, audit); a refused preview creates no pending action', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const outcomes = new Map<string, Outcome>();
  for (const role of ROLES) {
    const actor = users[role];
    for (const scenario of SCENARIOS) {
      const label = `${scenario.name} × ${role}`;
      const target = scenario.target();
      const webPeriod = nextPeriod();
      const mcpPeriod = nextPeriod();
      if (scenario.existing) {
        await stored(target, webPeriod, previousRaterFor(actor));
        await stored(target, mcpPeriod, previousRaterFor(actor));
      }
      const response = await web(actor, { userId: target.id, period: webPeriod, ...scenario.body });

      const before = await pendingActionsOf(actor);
      const shown = await call(TOOL, actor, { userId: target.id, period: mcpPeriod, ...scenario.body });
      let outcome: Outcome;
      if (shown.isError) {
        outcome = mcpOutcome(shown);
        assert.equal(await pendingActionsOf(actor), before, `${label}: no pending action`);
      } else {
        assert.equal(await pendingActionsOf(actor), before + 1, label);
        const done = await confirm(actor, shown.structuredContent.confirmToken);
        outcome = mcpOutcome(done);
        if (outcome.ok) {
          const result = done.structuredContent.result.assessment;
          assert.deepEqual(
            [result.fieldResultScore, result.executionScore, result.cohesionScore, result.ratedBy.id],
            [response.json.data.fieldResultScore, response.json.data.executionScore, response.json.data.cohesionScore, String(response.json.data.ratedBy)],
            label,
          );
        }
      }
      outcomes.set(label, outcome);
      assert.deepEqual(outcome, webOutcome(response), label);
      assert.deepEqual(await recordOf(target, mcpPeriod), await recordOf(target, webPeriod), `${label}: record`);
      assert.deepEqual(await comparableAudits(target, mcpPeriod), await comparableAudits(target, webPeriod), `${label}: audit`);
      const mcpAudits = await auditsFor(target, mcpPeriod);
      if (outcome.ok) {
        assert.deepEqual(mcpAudits.map((entry) => [entry.metadata.via, entry.metadata.grantId, entry.metadata.tool]), [['mcp', actor.grantId, 'upsert_leadership_assessment']], label);
        assert.deepEqual((await auditsFor(target, webPeriod)).map((entry) => entry.metadata.via), ['web'], label);
      } else {
        assert.equal(mcpAudits.length, 0, `${label}: nothing audited`);
      }
    }
  }
  // Raters succeed on a department leader of their organization; every other cell is the web's refusal.
  for (const role of ROLES) {
    const rater = (LEADERSHIP_RATER_ROLES as readonly string[]).includes(role);
    assert.equal(outcomes.get(`create × ${role}`)!.ok, rater, role);
    assert.equal(outcomes.get(`overwrite another rater × ${role}`)!.ok, rater, role);
    if (!rater) assert.deepEqual(outcomes.get(`create × ${role}`), { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'Only a commune leader or office chief can rate leadership criteria.' });
  }
  assert.equal((outcomes.get('not a department leader × OFFICE_CHIEF') as any).statusCode, 400);
  assert.equal((outcomes.get('other organization × COMMUNE_LEADER') as any).statusCode, 403);
  assert.equal((outcomes.get('locked leader × OFFICE_CHIEF') as any).statusCode, 404);
});

// ---------------------------------------------------------------------------
// Waves and tools/list
// ---------------------------------------------------------------------------

const PL4_FILE_TOOL = /import|export|download|template|workbook|upload|file|pl4|phu_luc/i;

test('9.6 tools/list: upsert_leadership_assessment is absent at MCP_WAVE=1 and listed for raters at 2; no PL4 import/export tool in any role or wave', async (t) => {
  for (const wave of [1, 2] as const) {
    for (const code of ['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST']) {
      const names = visibleTools({ role: { id: 'r', code, level: 1 } }, wave).map((tool) => tool.name);
      const expected = wave === 2 && (LEADERSHIP_RATER_ROLES as readonly string[]).includes(code);
      assert.equal(names.includes('upsert_leadership_assessment'), expected, `${code} wave ${wave}`);
      if (expected) assert.ok(names.includes('confirm_action'), `${code}: confirm_action with it`);
      assert.deepEqual(names.filter((name) => PL4_FILE_TOOL.test(name)), [], `${code} wave ${wave}: no file tool`);
    }
  }
  assert.deepEqual(TOOL_REGISTRY.filter((tool) => PL4_FILE_TOOL.test(tool.name)).map((tool) => tool.name), []);
  assert.ok(!TOOL_REGISTRY.some((tool) => (tool.services ?? []).some((service) => /performance|import|export/i.test(service))));
  assert.equal(TOOL.wave, 2);
  assert.equal(TOOL.mode, 'confirm');
  assert.deepEqual({ readOnlyHint: TOOL.annotations.readOnlyHint, destructiveHint: TOOL.annotations.destructiveHint }, { readOnlyHint: false, destructiveHint: true });
  assert.ok(!('idempotencyKey' in TOOL.inputSchema.shape));
  assert.ok(TOOL_REGISTRY.indexOf(TOOL as ToolDefinition) < TOOL_REGISTRY.findIndex((tool) => isConfirmAction(tool)));

  if (rs.skipIfUnavailable(t)) return;
  await seed();
  // A pending action previewed while wave 2 was on cannot be confirmed once the wave is back to 1.
  const chief = users.OFFICE_CHIEF;
  const period = nextPeriod();
  const shown = await preview(chief, { userId: users.DEPARTMENT_LEADER.id, period, ...FULL });
  failWith(await confirm(chief, shown.confirmToken, 1), 403, 'FORBIDDEN', 'wave 1');
  assert.equal(await recordOf(users.DEPARTMENT_LEADER, period), null);

  // Over real OAuth + Streamable HTTP: tools/list follows MCP_WAVE at request time.
  const previousWave = process.env.MCP_WAVE;
  try {
    const tokens = await connectAccount(server, { id: chief.id, cookie: chief.cookie }, clientId, '198.51.100.96');
    const grant: any = await McpGrantModel.findOne({ user: chief.id, status: 'ACTIVE' }).lean();
    const list = async () => {
      const response = await mcpPost(server, tokens.access_token, mcpRpc('tools/list'));
      return message(response).result.tools as any[];
    };
    process.env.MCP_WAVE = '1';
    const waveOne = (await list()).map((tool) => tool.name);
    assert.ok(!waveOne.includes('upsert_leadership_assessment'));
    assert.ok(waveOne.includes('list_leadership_assessments'));
    const hidden = message(await mcpCallTool(server, tokens.access_token, 'upsert_leadership_assessment', { userId: users.DEPARTMENT_LEADER.id, period, ...FULL }));
    assert.ok(hidden.error || hidden.result?.isError, JSON.stringify(hidden));

    process.env.MCP_WAVE = '2';
    const waveTwo = await list();
    const listed = waveTwo.find((tool) => tool.name === 'upsert_leadership_assessment');
    assert.ok(listed);
    assert.equal(listed.annotations.destructiveHint, true);
    assert.equal(listed.inputSchema.additionalProperties, false);
    assert.deepEqual(waveTwo.map((tool) => tool.name).filter((name: string) => PL4_FILE_TOOL.test(name)), []);
    const previewed = message(await mcpCallTool(server, tokens.access_token, 'upsert_leadership_assessment', { userId: users.DEPARTMENT_LEADER.id, period, ...FULL })).result;
    assert.equal(previewed.isError, undefined, JSON.stringify(previewed));
    const confirmed = message(await mcpCallTool(server, tokens.access_token, 'confirm_action', { confirmToken: previewed.structuredContent.confirmToken, idempotencyKey: newKey() })).result;
    assert.equal(confirmed.isError, undefined, JSON.stringify(confirmed));
    const [audit] = await auditsFor(users.DEPARTMENT_LEADER, period);
    assert.deepEqual(
      { via: audit.metadata.via, grantId: audit.metadata.grantId, tool: audit.metadata.tool },
      { via: 'mcp', grantId: String(grant._id), tool: 'upsert_leadership_assessment' },
    );
    await flushCallLogs();
  } finally {
    if (previousWave === undefined) delete process.env.MCP_WAVE;
    else process.env.MCP_WAVE = previousWave;
  }
});

const message = (response: RawResponse): any => {
  if (response.json) return response.json;
  const data = response.text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
  assert.ok(data.length, `no JSON-RPC message in: ${response.text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]);
};
