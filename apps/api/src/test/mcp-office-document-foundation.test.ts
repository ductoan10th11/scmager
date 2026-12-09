/**
 * Story 9.1: write foundation of the office-document task services, on a real
 * replica set (transactions). Proves, for every function in scope:
 * - the mutation and its AuditLog commit in one `runMutation`; a failing audit
 *   rolls everything back (document, note, notifications);
 * - the preview returns the current state and the change, writes nothing and
 *   refuses exactly what the write refuses (same status, code and message);
 * - the fingerprint covers the fields the action reads or writes: a change to
 *   one of them is 409 STALE_FINGERPRINT with nothing written, a change landing
 *   inside the transaction is caught too, and ingest touching only `updatedAt`
 *   or unrelated fields does not conflict;
 * - the organization check (another organization or none is the 404 of an
 *   unknown id; ADMIN keeps its cross-organization access).
 * The titles below are the proofs named by `SERVICE_READINESS` (AD-57).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Types } from 'mongoose';
import { AuditLogModel } from '../models/audit-log.model';
import { DepartmentModel } from '../models/department.model';
import { NotificationModel } from '../models/notification.model';
import OfficeDocumentContextModel from '../models/office-document-context.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { TOOL_REGISTRY, type ToolDefinition } from '../mcp/registry';
import {
  OFFICE_DOCUMENT_PROOFS,
  OFFICE_DOCUMENT_TEST_FILE,
  SERVICE_READINESS,
  checkWaveGate,
  defaultTestExists,
} from '../mcp/service-readiness';
import { userRepository } from '../repositories/user.repository';
import { listAuditLogsForEntityService } from '../services/audit-log.service';
import {
  cancelOfficeDocumentComplaintService,
  decideOfficeDocumentComplaintService,
  previewOfficeDocumentComplaintCancelService,
  previewOfficeDocumentComplaintDecisionService,
  previewOfficeDocumentComplaintRequestService,
  requestOfficeDocumentComplaintService,
} from '../services/office-document-complaint.service';
import {
  previewManagedOfficeDocumentUpdate,
  updateManagedOfficeDocumentContext,
} from '../services/office-document-context.service';
import {
  completeOfficeDocumentManuallyService,
  previewOfficeDocumentManualCompletionService,
  previewOfficeDocumentManualCompletionUndoService,
  undoOfficeDocumentManualCompletionService,
} from '../services/office-document-manual-completion.service';
import {
  OFFICE_DOCUMENT_AUDIT_ACTIONS,
  OFFICE_DOCUMENT_STALE_CODE,
  type OfficeDocumentMutationOptions,
} from '../services/office-document-mutation.service';
import {
  cancelOfficeDocumentNotRequiredService,
  decideOfficeDocumentNotRequiredService,
  discardOfficeDocumentService,
  previewOfficeDocumentDiscardService,
  previewOfficeDocumentNotRequiredCancelService,
  previewOfficeDocumentNotRequiredDecisionService,
  previewOfficeDocumentNotRequiredRequestService,
  previewOfficeDocumentNotRequiredRestoreService,
  requestOfficeDocumentNotRequiredService,
  restoreOfficeDocumentNotRequiredService,
} from '../services/office-document-not-required.service';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { toErrorShape } from '../utils/http-error';
import { runWithRequestContext } from '../utils/request-context';
import { useMongoReplSet } from './helpers/mongo-rs';

const rs = useMongoReplSet();

type ActorKey =
  | 'OFFICE_CHIEF' | 'COMMUNE_LEADER' | 'DEPARTMENT_LEADER' | 'OTHER_LEADER'
  | 'SPECIALIST' | 'SPECIALIST_2' | 'OTHER_ORG_CHIEF' | 'OTHER_ORG_SPECIALIST' | 'ADMIN_OTHER_ORG';

let users: Record<ActorKey, AuthUser>;
let orgA = '';
let deptA = '';
let docSlot = 0;

const seed = async () => {
  await rs.reset();
  for (const model of [AuditLogModel, NotificationModel, OfficeDocumentContextModel]) {
    await model.createCollection().catch(() => undefined);
  }
  await OfficeDocumentContextModel.syncIndexes();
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
  deptA = String(tuPhap._id);
  const make = async (username: string, fullName: string, role: string, organization: any, department: any) => {
    const user = await UserModel.create({
      username, fullName, email: `${username}@example.test`, role: roleId(role), organization, department, status: 'ACTIVE',
    });
    return toAuthUser(await userRepository.findAuthById(String(user._id)))!;
  };
  users = {
    OFFICE_CHIEF: await make('chanhvp', 'Phạm Chánh', 'OFFICE_CHIEF', a._id, null),
    COMMUNE_LEADER: await make('ldxa', 'Lê Chủ Tịch', 'COMMUNE_LEADER', a._id, null),
    DEPARTMENT_LEADER: await make('truongphong', 'Trần Trưởng Phòng', 'DEPARTMENT_LEADER', a._id, tuPhap._id),
    OTHER_LEADER: await make('truongvanhoa', 'Trưởng Phòng Văn Hóa', 'DEPARTMENT_LEADER', a._id, vanHoa._id),
    SPECIALIST: await make('chuyenvien', 'Chuyên Viên Một', 'SPECIALIST', a._id, tuPhap._id),
    SPECIALIST_2: await make('chuyenvienhai', 'Chuyên Viên Hai', 'SPECIALIST', a._id, tuPhap._id),
    OTHER_ORG_CHIEF: await make('chanhxab', 'Chánh Xã B', 'OFFICE_CHIEF', b._id, null),
    OTHER_ORG_SPECIALIST: await make('chuyenvienxab', 'Chuyên Viên Xã B', 'SPECIALIST', b._id, phongB._id),
    ADMIN_OTHER_ORG: await make('quantri', 'Quản Trị', 'ADMIN', b._id, null),
  };
};

/** An incoming task of organization A worked by SPECIALIST (department A), routed through DEPARTMENT_LEADER. */
const makeDocument = async (management: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => {
  docSlot += 1;
  const created = await OfficeDocumentContextModel.create({
    organizationId: orgA,
    origin: 'EXTENSION',
    sourceHost: 'vanphongdientu.example.vn',
    pageType: 'incoming',
    externalDocumentId: `91-${docSlot}`,
    sourceUrl: 'https://vanphongdientu.example.vn/main',
    observedAt: new Date('2026-07-20T00:00:00Z'),
    observation: {
      available: true,
      modalOpen: false,
      subject: 'Văn bản kiểm thử',
      soKyHieu: `${docSlot}/TEST`,
      dueDate: '25/07/2026',
      point: 4,
      reworkCount: 1,
      comment: 'Giao đ/c Một thực hiện',
    },
    statusSync: {
      completed: false,
      processing: {
        primaryAssignee: { userId: new Types.ObjectId(users.SPECIALIST.id), fullName: 'Chuyên Viên Một', departmentId: deptA },
        assignees: [],
      },
    },
    management: {
      assignment: { userId: users.DEPARTMENT_LEADER.id, fullName: 'Trần Trưởng Phòng', departmentId: deptA, departmentName: 'Phòng Tư pháp' },
      assignmentMode: 'AUTO',
      ...management,
    },
    ...overrides,
  });
  return String(created._id);
};

/**
 * A product (outgoing document) drafted by SPECIALIST in department A: complaints
 * and scores live on products only (A6, D3).
 */
const PRODUCT = { pageType: 'outgoing' } as const;
const productManagement = (management: Record<string, unknown> = {}) => ({
  assignment: { userId: users.SPECIALIST.id, fullName: 'Chuyên Viên Một', departmentId: deptA, departmentName: 'Phòng Tư pháp' },
  assignmentMode: 'MANUAL',
  ...management,
});
const makeProduct = (management: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
  makeDocument(productManagement(management), { ...PRODUCT, ...overrides });

const raw = async (id: string) => OfficeDocumentContextModel.collection.findOne({ _id: new Types.ObjectId(id) });
const auditsOf = async (id: string) => AuditLogModel.find({ entityId: id }).lean();

type Settled = { ok: true; value: any } | { ok: false; error: ReturnType<typeof toErrorShape> };
const settle = async (run: () => Promise<any>): Promise<Settled> => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: toErrorShape(error) };
  }
};

const asMcp = <T>(actor: AuthUser, run: () => Promise<T>) => runWithRequestContext(
  { via: 'mcp', actorId: actor.id, grantId: 'grant-91', tool: 'test_office_tool', traceId: randomUUID() },
  run,
);

const pendingComplaint = (requestedBy: () => string) => ({
  scoreComplaint: {
    status: 'PENDING', requestedPoint: 6, requestedReworkCount: null, reason: 'Điểm thấp', decisionNote: '',
    requestedBy: requestedBy(), requestedAt: new Date('2026-07-22T03:00:00Z'),
    history: [{ action: 'REQUESTED', actor: requestedBy(), requestedPoint: 6, note: 'Điểm thấp' }],
  },
});
const notRequiredIn = (status: string) => ({
  notRequired: {
    status, reason: 'Giao nhầm', requestedBy: users.SPECIALIST.id, requestedByName: 'Chuyên Viên Một',
    requestedAt: new Date('2026-07-22T03:00:00Z'), decisionNote: '',
    history: [{ action: 'REQUESTED', actor: users.SPECIALIST.id, note: 'Giao nhầm' }],
  },
});

type Scenario = {
  key: string;
  actor: ActorKey;
  auditAction: string;
  state: () => Record<string, unknown>;
  preview: (actor: AuthUser, id: string) => Promise<any>;
  write: (actor: AuthUser, id: string, options?: OfficeDocumentMutationOptions) => Promise<any>;
  /** A change to a field this action reads or writes. */
  stale: Record<string, unknown>;
  /** The action works on a product, not a task (complaints: D3). */
  product?: boolean;
};

const makeFor = (scenario: Scenario, overrides: Record<string, unknown> = {}) => (scenario.product
  ? makeProduct(scenario.state(), overrides)
  : makeDocument(scenario.state(), overrides));

const SCENARIOS: Scenario[] = [
  {
    key: 'officeDocumentService.updateManaged',
    actor: 'OFFICE_CHIEF',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.updated,
    state: () => ({}),
    preview: (actor, id) => previewManagedOfficeDocumentUpdate(actor, id, { dueDate: '30/07/2026' }),
    write: (actor, id, options) => updateManagedOfficeDocumentContext(actor, id, { dueDate: '30/07/2026' }, options),
    stale: { 'management.overrides.dueDate': '29/07/2026' },
  },
  {
    key: 'officeDocumentManualCompletionService.complete',
    actor: 'DEPARTMENT_LEADER',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.manualCompleted,
    state: () => ({}),
    preview: (actor, id) => previewOfficeDocumentManualCompletionService(actor, id, { reworkCount: 2 }),
    write: (actor, id, options) => completeOfficeDocumentManuallyService(actor, id, { reworkCount: 2 }, options),
    stale: { 'observation.reworkCount': 3 },
  },
  {
    key: 'officeDocumentManualCompletionService.undo',
    actor: 'OFFICE_CHIEF',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.manualCompletionUndone,
    state: () => ({
      businessCompletion: {
        completed: true, evidenceType: 'MANUAL', submittedBy: users.OFFICE_CHIEF.id, submittedAt: new Date('2026-07-23T10:00:00Z'),
        approvedBy: users.OFFICE_CHIEF.id, approvedAt: new Date('2026-07-23T10:00:00Z'), point: null, reworkCount: 1,
      },
    }),
    preview: (actor, id) => previewOfficeDocumentManualCompletionUndoService(actor, id),
    write: (actor, id, options) => undoOfficeDocumentManualCompletionService(actor, id, options),
    stale: { 'management.businessCompletion.submittedAt': new Date('2026-07-24T10:00:00Z') },
  },
  {
    key: 'officeDocumentComplaintService.request',
    product: true,
    actor: 'SPECIALIST',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.complaintRequested,
    state: () => ({}),
    preview: (actor, id) => previewOfficeDocumentComplaintRequestService(actor, id, { requestedPoint: 6, reason: 'Điểm chưa đúng' }),
    write: (actor, id, options) => requestOfficeDocumentComplaintService(actor, id, { requestedPoint: 6, reason: 'Điểm chưa đúng' }, options),
    stale: { 'observation.point': 9 },
  },
  {
    key: 'officeDocumentComplaintService.cancel',
    product: true,
    actor: 'SPECIALIST',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.complaintCancelled,
    state: () => pendingComplaint(() => users.SPECIALIST.id),
    preview: (actor, id) => previewOfficeDocumentComplaintCancelService(actor, id),
    write: (actor, id, options) => cancelOfficeDocumentComplaintService(actor, id, options),
    stale: { 'management.scoreComplaint.reason': 'Lý do khác' },
  },
  {
    key: 'officeDocumentComplaintService.decide',
    product: true,
    actor: 'OFFICE_CHIEF',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.complaintApproved,
    state: () => pendingComplaint(() => users.SPECIALIST.id),
    preview: (actor, id) => previewOfficeDocumentComplaintDecisionService(actor, id, { accept: true, note: 'Đồng ý' }),
    write: (actor, id, options) => decideOfficeDocumentComplaintService(actor, id, { accept: true, note: 'Đồng ý' }, options),
    stale: { 'management.scoreComplaint.requestedPoint': 7 },
  },
  {
    key: 'officeDocumentNotRequiredService.request',
    actor: 'SPECIALIST',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRequested,
    state: () => ({}),
    preview: (actor, id) => previewOfficeDocumentNotRequiredRequestService(actor, id, { reason: 'Giao nhầm' }),
    write: (actor, id, options) => requestOfficeDocumentNotRequiredService(actor, id, { reason: 'Giao nhầm' }, options),
    stale: { 'management.notRequired.reason': 'Còn từ lần trước' },
  },
  {
    key: 'officeDocumentNotRequiredService.cancel',
    actor: 'SPECIALIST',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredCancelled,
    state: () => notRequiredIn('PENDING'),
    preview: (actor, id) => previewOfficeDocumentNotRequiredCancelService(actor, id),
    write: (actor, id, options) => cancelOfficeDocumentNotRequiredService(actor, id, options),
    stale: { 'management.notRequired.reason': 'Lý do khác' },
  },
  {
    key: 'officeDocumentNotRequiredService.decide',
    actor: 'DEPARTMENT_LEADER',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRejected,
    state: () => notRequiredIn('PENDING'),
    preview: (actor, id) => previewOfficeDocumentNotRequiredDecisionService(actor, id, { accept: false, note: 'Đúng việc của phòng' }),
    write: (actor, id, options) => decideOfficeDocumentNotRequiredService(actor, id, { accept: false, note: 'Đúng việc của phòng' }, options),
    stale: { 'management.notRequired.reason': 'Lý do khác' },
  },
  {
    key: 'officeDocumentNotRequiredService.discard',
    actor: 'OFFICE_CHIEF',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredDiscarded,
    state: () => ({}),
    preview: (actor, id) => previewOfficeDocumentDiscardService(actor, id, { reason: 'Không thuộc thẩm quyền' }),
    write: (actor, id, options) => discardOfficeDocumentService(actor, id, { reason: 'Không thuộc thẩm quyền' }, options),
    stale: { 'management.assignmentMode': 'MANUAL' },
  },
  {
    key: 'officeDocumentNotRequiredService.restore',
    actor: 'OFFICE_CHIEF',
    auditAction: OFFICE_DOCUMENT_AUDIT_ACTIONS.notRequiredRestored,
    state: () => notRequiredIn('CONFIRMED'),
    preview: (actor, id) => previewOfficeDocumentNotRequiredRestoreService(actor, id, { note: 'Xác nhận nhầm' }),
    write: (actor, id, options) => restoreOfficeDocumentNotRequiredService(actor, id, { note: 'Xác nhận nhầm' }, options),
    stale: { 'management.notRequired.reason': 'Lý do khác' },
  },
];

/** What eOffice ingest refreshes on every sync: none of it is read by these actions. */
const ingestTouch = {
  'statusSync.lastSyncedAt': new Date('2026-07-25T01:00:00Z'),
  'statusSync.lastAttemptAt': new Date('2026-07-25T01:00:00Z'),
  'statusSync.attempts': 2,
  'observation.subject': 'Trích yếu do eOffice cập nhật',
  observedAt: new Date('2026-07-25T01:00:00Z'),
};

test('9.1 audit: every office-document task write commits with its AuditLog in one runMutation; a failing audit rolls back the write, its note and its notifications', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const scenario of SCENARIOS) {
    const actor = users[scenario.actor];
    const id = await makeFor(scenario);
    const before = await raw(id);
    const notificationsBefore = await NotificationModel.countDocuments();

    const injected = t.mock.method(AuditLogModel, 'create', async () => { throw new Error('injected audit failure'); });
    await assert.rejects(asMcp(actor, () => scenario.write(actor, id)), /injected audit failure/, scenario.key);
    injected.mock.restore();
    assert.deepEqual(await raw(id), before, `${scenario.key}: the write and its note rolled back`);
    assert.equal((await auditsOf(id)).length, 0, `${scenario.key}: no audit`);
    assert.equal(await NotificationModel.countDocuments(), notificationsBefore, `${scenario.key}: no notification`);

    await asMcp(actor, () => scenario.write(actor, id));
    const audits = await auditsOf(id);
    assert.equal(audits.length, 1, scenario.key);
    const [audit]: any[] = audits;
    assert.equal(audit.action, scenario.auditAction, scenario.key);
    assert.equal(audit.entityModel, 'IncomingDocument', scenario.key);
    assert.equal(String(audit.actor), actor.id, scenario.key);
    assert.equal(String(audit.organization), orgA, scenario.key);
    assert.equal(audit.metadata.via, 'mcp', scenario.key);
    assert.equal(audit.metadata.grantId, 'grant-91', scenario.key);
    assert.equal(audit.metadata.tool, 'test_office_tool', scenario.key);
    assert.notDeepEqual(await raw(id), before, `${scenario.key}: committed`);
    // The trail is readable where get_audit_trail reads it.
    const trail: any = await listAuditLogsForEntityService(users.OFFICE_CHIEF, 'IncomingDocument', id, {});
    assert.deepEqual(trail.data.map((row: any) => row.action), [scenario.auditAction], scenario.key);
  }

  // A web call (no MCP context) gets the same row, marked via web.
  const id = await makeDocument();
  await runWithRequestContext({ via: 'web', actorId: users.OFFICE_CHIEF.id, traceId: randomUUID() }, () =>
    completeOfficeDocumentManuallyService(users.OFFICE_CHIEF, id, {}));
  const [webAudit]: any[] = await auditsOf(id);
  assert.equal(webAudit.action, OFFICE_DOCUMENT_AUDIT_ACTIONS.manualCompleted);
  assert.equal(webAudit.metadata.via, 'web');

  // A failure after the write (here the note) rolls back the write too.
  const noteId = await makeDocument();
  const noteBefore = await raw(noteId);
  const failingNote = t.mock.method(OfficeDocumentContextModel, 'findByIdAndUpdate', () => { throw new Error('injected note failure'); });
  await assert.rejects(completeOfficeDocumentManuallyService(users.OFFICE_CHIEF, noteId, {}), /injected note failure/);
  failingNote.mock.restore();
  assert.deepEqual(await raw(noteId), noteBefore);
  assert.equal((await auditsOf(noteId)).length, 0);
});

test('9.1 preview: every office-document task preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const scenario of SCENARIOS) {
    let refused = 0;
    let allowed = 0;
    for (const actorKey of Object.keys(users) as ActorKey[]) {
      const actor = users[actorKey];
      const label = `${scenario.key} × ${actorKey}`;
      const id = await makeFor(scenario);
      const before = await raw(id);
      const notificationsBefore = await NotificationModel.countDocuments();

      const preview = await settle(() => scenario.preview(actor, id));
      assert.deepEqual(await raw(id), before, `${label}: the preview writes nothing`);
      assert.equal((await auditsOf(id)).length, 0, `${label}: the preview audits nothing`);
      assert.equal(await NotificationModel.countDocuments(), notificationsBefore, `${label}: the preview notifies nobody`);

      const write = await settle(() => scenario.write(actor, id));
      if (!preview.ok) {
        refused += 1;
        assert.equal(write.ok, false, `${label}: the preview refused, so must the write`);
        assert.deepEqual((write as any).error, preview.error, `${label}: same error as the write`);
        assert.deepEqual(await raw(id), before, `${label}: nothing written`);
        assert.equal((await auditsOf(id)).length, 0, `${label}: nothing audited`);
        continue;
      }
      allowed += 1;
      assert.equal(write.ok, true, `${label}: the preview allowed it, so must the write (${JSON.stringify((write as any).error)})`);
      const { data, change, fingerprint } = preview.value;
      assert.equal(String(data.id), id, `${label}: current state`);
      assert.ok(change && typeof change === 'object', `${label}: intended change`);
      assert.match(fingerprint, /^[a-f0-9]{64}$/, `${label}: fingerprint`);
    }
    assert.ok(refused > 0 && allowed > 0, `${scenario.key}: the sweep covers both outcomes (${allowed} allowed, ${refused} refused)`);
  }

  // The preview shows the state it starts from and what the action does.
  const id = await makeProduct();
  const preview: any = await previewManagedOfficeDocumentUpdate(users.OFFICE_CHIEF, id, { management: { manualScore: 3 } });
  assert.equal(preview.data.current['management.manualScore'], null);
  assert.equal(preview.change.set['management.manualScore'], 3);
  assert.deepEqual(preview.change.changedFields, ['management.manualScore']);
  const decision: any = await previewOfficeDocumentComplaintDecisionService(
    users.OFFICE_CHIEF,
    await makeProduct(pendingComplaint(() => users.SPECIALIST.id)),
    { accept: true, note: 'Đồng ý' },
  );
  assert.equal(decision.data.complaint.status, 'PENDING');
  assert.deepEqual(decision.change.after, { point: 6, reworkCount: 1 });
  assert.equal(decision.data.current.point, 4);
});

test('9.1 fingerprint: a change to a field the action reads or writes is 409 STALE_FINGERPRINT with nothing written; ingest touching only updatedAt or unrelated fields does not conflict', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const scenario of SCENARIOS) {
    const actor = users[scenario.actor];

    // Ingest refreshing updatedAt and fields the action does not read: no conflict.
    const quietId = await makeFor(scenario);
    const { fingerprint: quietFingerprint } = await scenario.preview(actor, quietId);
    const beforeTouch: any = await raw(quietId);
    await OfficeDocumentContextModel.updateOne({ _id: quietId }, { $set: ingestTouch });
    assert.notEqual((await raw(quietId) as any).updatedAt.getTime(), beforeTouch.updatedAt.getTime(), `${scenario.key}: updatedAt moved`);
    assert.equal((await scenario.preview(actor, quietId)).fingerprint, quietFingerprint, `${scenario.key}: same fingerprint`);
    await scenario.write(actor, quietId, { expectedFingerprint: quietFingerprint });
    assert.equal((await auditsOf(quietId)).length, 1, `${scenario.key}: written`);

    // A change to a field the action reads or writes: 409, nothing written.
    const staleId = await makeFor(scenario);
    const { fingerprint } = await scenario.preview(actor, staleId);
    await OfficeDocumentContextModel.updateOne({ _id: staleId }, { $set: scenario.stale });
    const before = await raw(staleId);
    const notificationsBefore = await NotificationModel.countDocuments();
    const stale = await settle(() => scenario.write(actor, staleId, { expectedFingerprint: fingerprint }));
    assert.equal(stale.ok, false, scenario.key);
    assert.equal((stale as any).error.statusCode, 409, scenario.key);
    assert.equal((stale as any).error.code, OFFICE_DOCUMENT_STALE_CODE, scenario.key);
    assert.deepEqual(await raw(staleId), before, `${scenario.key}: nothing written`);
    assert.equal((await auditsOf(staleId)).length, 0, `${scenario.key}: nothing audited`);
    assert.equal(await NotificationModel.countDocuments(), notificationsBefore, `${scenario.key}: nobody notified`);
    // The web passes no fingerprint and is unchanged.
    await scenario.write(actor, staleId);
    assert.equal((await auditsOf(staleId)).length, 1, `${scenario.key}: web write`);
  }

  // A leader's score edit on a product between the preview and the write of
  // update_task is caught, not silently overwritten.
  const scoredId = await makeProduct();
  const update = { createdDate: '20/07/2026', management: { manualScore: 3 } };
  const { fingerprint } = await previewManagedOfficeDocumentUpdate(users.OFFICE_CHIEF, scoredId, update);
  await updateManagedOfficeDocumentContext(users.COMMUNE_LEADER, scoredId, { management: { manualScore: 8 } });
  const conflict = await settle(() => updateManagedOfficeDocumentContext(users.OFFICE_CHIEF, scoredId, update, { expectedFingerprint: fingerprint }));
  assert.equal((conflict as any).error?.code, OFFICE_DOCUMENT_STALE_CODE);
  assert.equal((await raw(scoredId) as any).management.manualScore, 8);

  // A change landing inside the transaction, after its read, is caught too:
  // the write conflicts, the transaction re-runs and sees the new state.
  const racedId = await makeDocument();
  const { fingerprint: racedFingerprint } = await previewOfficeDocumentManualCompletionService(users.OFFICE_CHIEF, racedId, {});
  const original = OfficeDocumentContextModel.findOneAndUpdate.bind(OfficeDocumentContextModel);
  let raced = false;
  const race = t.mock.method(OfficeDocumentContextModel, 'findOneAndUpdate', (...args: any[]) => ({
    lean: async () => {
      if (!raced) {
        raced = true;
        await OfficeDocumentContextModel.collection.updateOne({ _id: new Types.ObjectId(racedId) }, { $set: { 'observation.reworkCount': 5 } });
      }
      return (original as any)(...args).lean();
    },
  }));
  const racedResult = await settle(() => completeOfficeDocumentManuallyService(users.OFFICE_CHIEF, racedId, {}, { expectedFingerprint: racedFingerprint }));
  race.mock.restore();
  assert.equal(raced, true);
  assert.equal((racedResult as any).error?.code, OFFICE_DOCUMENT_STALE_CODE);
  const racedDoc: any = await raw(racedId);
  assert.equal(racedDoc.observation.reworkCount, 5);
  assert.notEqual(racedDoc.management?.businessCompletion?.completed, true);
  assert.equal((await auditsOf(racedId)).length, 0);
});

test('9.1 org check: another organization or none is refused like an unknown id at preview and write; ADMIN keeps its cross-organization access', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const notFoundShape = { statusCode: 404, code: 'NOT_FOUND', message: 'Office document context was not found.' };
  for (const scenario of SCENARIOS) {
    const sameRole = users[scenario.actor];
    // The same role in another organization.
    const outsider = sameRole.role.code === 'SPECIALIST' ? users.OTHER_ORG_SPECIALIST : users.OTHER_ORG_CHIEF;
    const id = await makeFor(scenario);
    const before = await raw(id);
    for (const actor of [
      outsider,
      // An actor without an organization never matches, even a document without one.
      { ...sameRole, organization: null },
      { ...sameRole, organization: '' },
    ]) {
      const preview = await settle(() => scenario.preview(actor, id));
      const write = await settle(() => scenario.write(actor, id));
      assert.deepEqual((preview as any).error, notFoundShape, `${scenario.key}: preview`);
      assert.deepEqual((write as any).error, notFoundShape, `${scenario.key}: write`);
    }
    const orphanId = await makeFor(scenario, { organizationId: null });
    for (const actor of [{ ...sameRole, organization: null }, { ...sameRole, organization: '' }]) {
      assert.deepEqual((await settle(() => scenario.preview(actor, orphanId)) as any).error, notFoundShape, `${scenario.key}: orphan preview`);
      assert.deepEqual((await settle(() => scenario.write(actor, orphanId)) as any).error, notFoundShape, `${scenario.key}: orphan write`);
    }
    assert.deepEqual(await raw(id), before, `${scenario.key}: nothing written`);
    assert.equal((await auditsOf(id)).length + (await auditsOf(orphanId)).length, 0, `${scenario.key}: nothing audited`);

    // ADMIN keeps its access across organizations: never the tenant 404.
    const admin = await settle(() => scenario.preview(users.ADMIN_OTHER_ORG, id));
    assert.notEqual((admin as any).error?.statusCode, 404, `${scenario.key}: ADMIN`);
  }
  // e.g. an ADMIN of organization B completes a task of organization A, as on the web today.
  const id = await makeDocument();
  await completeOfficeDocumentManuallyService(users.ADMIN_OTHER_ORG, id, {});
  assert.equal(((await raw(id)) as any).management.businessCompletion.completed, true);
});

test('9.1 readiness: every office-document task function has the four AD-57 points, each naming a test of this file', () => {
  for (const scenario of SCENARIOS) {
    const entry = SERVICE_READINESS[scenario.key];
    assert.ok(entry, scenario.key);
    assert.deepEqual(entry, {
      auditInRunMutation: { ready: true, test: { file: OFFICE_DOCUMENT_TEST_FILE, name: OFFICE_DOCUMENT_PROOFS.audit } },
      previewRead: { ready: true, test: { file: OFFICE_DOCUMENT_TEST_FILE, name: OFFICE_DOCUMENT_PROOFS.preview } },
      fingerprint: { ready: true, test: { file: OFFICE_DOCUMENT_TEST_FILE, name: OFFICE_DOCUMENT_PROOFS.fingerprint } },
      orgCheck: { ready: true, test: { file: OFFICE_DOCUMENT_TEST_FILE, name: OFFICE_DOCUMENT_PROOFS.orgCheck } },
    }, scenario.key);
  }
  assert.equal(SCENARIOS.length, 11);
  // The real gate (proving tests looked up in src/test) opens for a wave-2 tool on these services;
  // the Story 9.2/9.3 tools use them, all in wave 2.
  const probe = { ...TOOL_REGISTRY.find((tool) => tool.mode === 'direct')!, name: 'probe_office_tool', wave: 2, services: SCENARIOS.map((scenario) => scenario.key) } as ToolDefinition;
  assert.deepEqual(checkWaveGate([probe], SERVICE_READINESS, 2, defaultTestExists), []);
  const taskTools = TOOL_REGISTRY.filter((tool) => tool.services?.some((service) => SCENARIOS.some((scenario) => scenario.key === service)));
  assert.deepEqual(new Set(taskTools.flatMap((tool) => tool.services ?? [])), new Set(SCENARIOS.map((scenario) => scenario.key)));
  for (const tool of taskTools) assert.equal(tool.wave, 2, tool.name);
});
