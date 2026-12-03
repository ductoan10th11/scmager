import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { isTrustedProxy } from '../configs/mcp';
import { AuditLogModel } from '../models/audit-log.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { McpPendingActionModel } from '../models/mcp-pending-action.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { flushCallLogs } from '../mcp/call-log';
import { setMcpClock } from '../mcp/clock';
import { argsHashOf, classifyWriteFailure } from '../mcp/idempotency';
import { MCP_MODELS } from '../mcp/indexes';
import { scanForbidden } from '../mcp/projection';
import { TOOL_REGISTRY, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { WRITE_LEASE_MARGIN_MS, WRITE_TIMEOUT_MESSAGES, setToolTimeoutMs, withToolTimeout } from '../mcp/result';
import { createMcpRouter } from '../mcp/router';
import { OUTPUT_WITHHELD_MESSAGE, dispatchTool } from '../mcp/server';
import { answerSettledAction } from '../mcp/pending-action';
import { SERVICE_READINESS, checkWaveGate, declaresTest, defaultTestExists } from '../mcp/service-readiness';
import { confirmActionTool } from '../mcp/tools/confirm-action';
import { CONFIRM_PREVIEW_SHAPE, IDEMPOTENCY_KEY_SCHEMA } from '../mcp/tool-types';
import { setOAuthClock } from '../oauth/clock';
import { userRepository } from '../repositories/user.repository';
import type { AuthUser } from '../types/auth';
import { toAuthUser } from '../utils/auth-user';
import { HttpError, toErrorShape } from '../utils/http-error';
import { newMutationTracker } from '../utils/run-mutation';
import { resetLocalRateCounters } from '../utils/rate-limit';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { connectAccount, mcpCallTool, mcpPost, mcpRpc } from './helpers/mcp-client';
import {
  McpTestNoteModel,
  SAMPLE_PROOFS,
  SAMPLE_READINESS,
  SAMPLE_TOOLS,
  mcpTestNoteService,
  noteCounters,
  noteFaults,
  resetNoteFaults,
  sampleApproveNoteTool,
  sampleRenameMyNoteTool,
} from './helpers/mcp-write-samples';
import { useMongoReplSet } from './helpers/mongo-rs';
import { seedOAuthFixture, type Fixture } from './helpers/oauth-fixtures';
import { setOAuthTestEnv, useOAuthServer, type RawResponse } from './helpers/oauth-http';

// Story 8.13: safe-write infrastructure (AD-42, AD-43, AD-44, AD-53, AD-55,
// AD-57) proven with TEST-ONLY tools (`sample_rename_my_note` direct,
// `sample_approve_note` confirm) on a real replica set.
setOAuthTestEnv();
const rs = useMongoReplSet();
const server = useOAuthServer();

// A second app serving `/api/mcp` with the real registry plus the sample tools.
const sampleApp = express();
sampleApp.set('trust proxy', (address: string, hop: number) => isTrustedProxy(address, hop));
sampleApp.use('/api/mcp', createMcpRouter({ tools: SAMPLE_TOOLS, readiness: SAMPLE_READINESS }));
const mcpServer = useOAuthServer(sampleApp as any);

type Caller = { authUser: AuthUser; grantId: string };

let fixture: Fixture;
let specialist: Caller;
let leader: Caller;
let otherOrg: Caller;
let notes: { specialist: string; leader: string; otherOrg: string };

const authUserOf = async (id: string) => toAuthUser(await userRepository.findAuthById(id))!;

const seed = async () => {
  setMcpClock();
  setOAuthClock();
  setToolTimeoutMs();
  resetNoteFaults();
  resetLocalRateCounters();
  await flushCallLogs({ resetThrottle: true });
  await rs.reset();
  for (const model of MCP_MODELS) await model.syncIndexes();
  for (const model of [McpTestNoteModel, AuditLogModel]) await model.createCollection().catch(() => undefined);
  fixture = await seedOAuthFixture();
  specialist = { authUser: await authUserOf(fixture.specialist.id), grantId: String(new Types.ObjectId()) };
  leader = { authUser: await authUserOf(fixture.leader.id), grantId: String(new Types.ObjectId()) };
  otherOrg = { authUser: await authUserOf(fixture.otherOrgUser.id), grantId: String(new Types.ObjectId()) };
  const [a, b, c] = await McpTestNoteModel.create([
    { organization: fixture.organizationId, owner: fixture.specialist.id, text: 'Ghi chú của chuyên viên' },
    { organization: fixture.organizationId, owner: fixture.leader.id, text: 'Ghi chú của trưởng phòng' },
    { organization: fixture.otherOrganizationId, owner: fixture.otherOrgUser.id, text: 'Ghi chú xã B' },
  ]);
  notes = { specialist: String(a._id), leader: String(b._id), otherOrg: String(c._id) };
};

const ctxOf = (caller: Caller) => ({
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

/** Calls a tool as the SDK would (input parsed by its schema) inside an MCP request context. */
const call = async (tool: ToolDefinition, caller: Caller, args: Record<string, unknown>, tools: readonly ToolDefinition[] = SAMPLE_TOOLS) => {
  const parsed = tool.inputSchema.parse(args);
  const context: RequestContext = { via: 'mcp', actorId: caller.authUser.id, grantId: caller.grantId, traceId: randomUUID() };
  const result: any = await runWithRequestContext(context, () => dispatchTool(tool, parsed, ctxOf(caller) as any, { tools, wave: 1 }));
  if (!result.isError) {
    tool.outputSchema.parse(result.structuredContent);
    assert.deepEqual(scanForbidden(result.structuredContent), [], `${tool.name}: deny scanner`);
  }
  return result;
};

const ok = async (tool: ToolDefinition, caller: Caller, args: Record<string, unknown>, tools?: readonly ToolDefinition[]) => {
  const result = await call(tool, caller, args, tools);
  assert.equal(result.isError, undefined, `${tool.name}: ${JSON.stringify(result.structuredContent)}`);
  return result.structuredContent;
};

const fail = async (tool: ToolDefinition, caller: Caller, args: Record<string, unknown>, statusCode: number, code: string, tools?: readonly ToolDefinition[]) => {
  const result = await call(tool, caller, args, tools);
  assert.equal(result.isError, true, `${tool.name}: expected ${code}, got ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent.code, code, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.statusCode, statusCode, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};

const rename = (caller: Caller, noteId: string, text: string, idempotencyKey: string) =>
  call(sampleRenameMyNoteTool, caller, { noteId, text, idempotencyKey });
const preview = (caller: Caller, noteId: string) => ok(sampleApproveNoteTool, caller, { noteId });
const confirm = (caller: Caller, confirmToken: string, idempotencyKey: string, tools?: readonly ToolDefinition[]) =>
  call(confirmActionTool, caller, { confirmToken, idempotencyKey }, tools);

const noteOf = async (id: string): Promise<any> => McpTestNoteModel.findById(id).lean();
const auditsOf = async (id: string): Promise<any[]> => AuditLogModel.find({ entityId: id }).lean();
const claimOf = async (caller: Caller, tool: string, idempotencyKey: string): Promise<any> =>
  McpIdempotencyModel.findOne({ user: caller.authUser.id, tool, idempotencyKey }).lean();
const actionOf = async (id: string): Promise<any> => McpPendingActionModel.findById(id).lean();

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
};

const waitFor = async (condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** Document counts of every collection: proves that a call wrote nothing (but the listed ones). */
const snapshot = async (except: string[] = []) => {
  const counts: Record<string, number> = {};
  for (const collection of await mongoose.connection.db!.collections()) {
    if (except.includes(collection.collectionName)) continue;
    counts[collection.collectionName] = await collection.countDocuments();
  }
  return counts;
};

// ---------------------------------------------------------------------------
// Sample service readiness proofs (AD-57 entries in SAMPLE_READINESS)
// ---------------------------------------------------------------------------

test('8.WG sample service: audit is written inside runMutation and rolls back with the mutation', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();

  const result = (await rename(specialist, notes.specialist, 'Nội dung mới', 'key-audit-0001')).structuredContent;
  assert.deepEqual(result, { id: notes.specialist, status: 'OPEN', revision: 1 });
  const [audit] = await auditsOf(notes.specialist);
  assert.equal(audit.action, 'TEST_NOTE_RENAMED');
  assert.deepEqual(
    { via: audit.metadata.via, grantId: audit.metadata.grantId, tool: audit.metadata.tool },
    { via: 'mcp', grantId: specialist.grantId, tool: 'sample_rename_my_note' },
  );

  noteFaults.insideTransaction = () => { throw new Error('injected failure inside the transaction'); };
  const failed = await rename(specialist, notes.specialist, 'Không được lưu', 'key-audit-0002');
  assert.equal(failed.isError, true);
  assert.equal((await noteOf(notes.specialist)).text, 'Nội dung mới');
  assert.equal((await auditsOf(notes.specialist)).length, 1, 'the audit rolled back with the mutation');
});

test('8.WG sample service: a note of another organization is not found', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await assert.rejects(mcpTestNoteService.get(specialist.authUser, notes.otherOrg), (error: unknown) => error instanceof HttpError && error.statusCode === 404);
  await fail(sampleRenameMyNoteTool, otherOrg, { noteId: notes.specialist, text: 'x', idempotencyKey: 'key-org-0001' }, 404, 'NOT_FOUND');
  await fail(sampleApproveNoteTool, leader, { noteId: notes.otherOrg }, 404, 'NOT_FOUND');
  assert.equal((await noteOf(notes.specialist)).revision, 0);
  assert.equal(await McpPendingActionModel.countDocuments(), 0);
});

// ---------------------------------------------------------------------------
// Idempotency (AD-43, 8.CF-INT-006)
// ---------------------------------------------------------------------------

test('8.CF-INT-006: same key and same arguments execute once; the repeat returns the stored result', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const first = await rename(specialist, notes.specialist, 'Lần một', 'same-key-0001');
  const second = await rename(specialist, notes.specialist, 'Lần một', 'same-key-0001');
  assert.equal(first.isError, undefined);
  assert.deepEqual(second.structuredContent, first.structuredContent);
  assert.equal(noteCounters.renames, 1, 'the service ran once');
  assert.equal((await noteOf(notes.specialist)).revision, 1);
  assert.equal((await auditsOf(notes.specialist)).length, 1);
  const claim = await claimOf(specialist, 'sample_rename_my_note', 'same-key-0001');
  assert.equal(claim.status, 'DONE');
  assert.equal(claim.argsHash, argsHashOf({ noteId: notes.specialist, text: 'Lần một' }));
  assert.ok(claim.expiresAt.getTime() - claim.createdAt.getTime() >= 24 * 3600 * 1000 - 1000, 'kept 24 h');
});

test('8.CF-INT-006: same key with other arguments is IDEMPOTENCY_KEY_REUSED; the key is scoped to {user, tool, key}', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  assert.equal((await rename(specialist, notes.specialist, 'Lần một', 'scoped-key-01')).isError, undefined);
  await fail(sampleRenameMyNoteTool, specialist, { noteId: notes.specialist, text: 'Khác', idempotencyKey: 'scoped-key-01' }, 409, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await noteOf(notes.specialist)).text, 'Lần một');
  // Another user with the same key, and the same user's same key on another tool, are independent.
  assert.equal((await rename(leader, notes.leader, 'Của trưởng phòng', 'scoped-key-01')).isError, undefined);
  const { confirmToken } = await preview(leader, notes.specialist);
  assert.equal((await confirm(leader, confirmToken, 'scoped-key-01')).isError, undefined);
  assert.equal(noteCounters.renames, 2);
  assert.equal(noteCounters.approvals, 1);
});

test('8.CF-INT-006: a duplicate while the first call runs is IN_PROGRESS', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const held = gate();
  noteFaults.beforeWrite = () => held.opened;
  const first = rename(specialist, notes.specialist, 'Chậm', 'slow-key-0001');
  await waitFor(() => noteCounters.renames === 1, 'first call in the service');
  await fail(sampleRenameMyNoteTool, specialist, { noteId: notes.specialist, text: 'Chậm', idempotencyKey: 'slow-key-0001' }, 409, 'IN_PROGRESS');
  held.open();
  assert.equal((await first).isError, undefined);
  assert.equal((await noteOf(notes.specialist)).revision, 1);
  assert.equal(noteCounters.renames, 1);
});

test('8.CF-INT-006: after the tool timeout a retry is IN_PROGRESS, after the lease UNKNOWN_OUTCOME; the write happens once', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const t0 = Date.now();
  setMcpClock(() => t0);
  setToolTimeoutMs(150);
  const held = gate();
  noteFaults.beforeWrite = () => held.opened;
  const args = { noteId: notes.specialist, text: 'Sau timeout', idempotencyKey: 'timeout-key-01' };

  await fail(sampleRenameMyNoteTool, specialist, args, 504, 'TOOL_TIMEOUT');
  // The write keeps running and keeps its claim (AD-56): within the lease the retry waits.
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'IN_PROGRESS');
  // The lease is the tool timeout plus WRITE_LEASE_MARGIN_MS (review L2).
  setMcpClock(() => t0 + 150 + WRITE_LEASE_MARGIN_MS + 1000);
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await claimOf(specialist, 'sample_rename_my_note', 'timeout-key-01')).status, 'UNKNOWN_OUTCOME');

  held.open();
  await waitFor(() => noteCounters.commits === 1, 'background write committed');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await claimOf(specialist, 'sample_rename_my_note', 'timeout-key-01')).status, 'UNKNOWN_OUTCOME', 'a late finish never rewrites UNKNOWN_OUTCOME');
  assert.equal((await noteOf(notes.specialist)).revision, 1, 'written exactly once');
  assert.equal(noteCounters.renames, 1);
});

test('8.CF-INT-006: a failure after commit ends UNKNOWN_OUTCOME and is never re-executed; an error before any transaction frees the key', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  noteFaults.afterCommit = () => { throw new Error('injected failure after commit'); };
  const args = { noteId: notes.specialist, text: 'Đã commit', idempotencyKey: 'post-commit-01' };
  await fail(sampleRenameMyNoteTool, specialist, args, 500, 'INTERNAL_ERROR');
  delete noteFaults.afterCommit;
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await noteOf(notes.specialist)).revision, 1);
  assert.equal(noteCounters.renames, 1);

  // Review L5: a 5xx before any runMutation started wrote nothing: the claim is deleted and the retry runs once.
  noteFaults.beforeWrite = () => { throw new Error('unclassified'); };
  const other = { noteId: notes.specialist, text: 'Lỗi lạ', idempotencyKey: 'unclassified-1' };
  await fail(sampleRenameMyNoteTool, specialist, other, 500, 'INTERNAL_ERROR');
  assert.equal(await claimOf(specialist, 'sample_rename_my_note', 'unclassified-1'), null, 'claim deleted');
  delete noteFaults.beforeWrite;
  assert.equal((await rename(specialist, notes.specialist, 'Lỗi lạ', 'unclassified-1')).isError, undefined);
  assert.equal((await rename(specialist, notes.specialist, 'Lỗi lạ', 'unclassified-1')).isError, undefined, 'replayed');
  assert.equal(noteCounters.renames, 3, 'the retry reached the service once');
  assert.equal((await noteOf(notes.specialist)).text, 'Lỗi lạ');
  assert.equal((await noteOf(notes.specialist)).revision, 2);
});

test('8.CF-INT-006: an aborted transaction releases the claim and the retry runs exactly once', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  noteFaults.insideTransaction = () => { throw new Error('injected abort'); };
  const args = { noteId: notes.specialist, text: 'Thử lại', idempotencyKey: 'abort-key-0001' };
  await fail(sampleRenameMyNoteTool, specialist, args, 500, 'INTERNAL_ERROR');
  assert.equal(await claimOf(specialist, 'sample_rename_my_note', 'abort-key-0001'), null, 'claim deleted');
  assert.equal((await noteOf(notes.specialist)).revision, 0);
  delete noteFaults.insideTransaction;
  assert.equal((await rename(specialist, notes.specialist, 'Thử lại', 'abort-key-0001')).isError, undefined);
  assert.equal((await rename(specialist, notes.specialist, 'Thử lại', 'abort-key-0001')).isError, undefined);
  assert.equal((await noteOf(notes.specialist)).revision, 1);
  assert.equal((await auditsOf(notes.specialist)).length, 1);
});

test('8.CF-INT-006: a 4xx is stored DONE and replayed without executing', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  noteFaults.beforeWrite = () => { throw new HttpError(400, 'Nội dung không hợp lệ.', undefined, 'VALIDATION_ERROR'); };
  const args = { noteId: notes.specialist, text: 'Sai', idempotencyKey: 'client-err-01' };
  await fail(sampleRenameMyNoteTool, specialist, args, 400, 'VALIDATION_ERROR');
  delete noteFaults.beforeWrite;
  const replay = await fail(sampleRenameMyNoteTool, specialist, args, 400, 'VALIDATION_ERROR');
  assert.equal(replay.message, 'Nội dung không hợp lệ.');
  assert.equal(noteCounters.renames, 1);
  assert.equal((await claimOf(specialist, 'sample_rename_my_note', 'client-err-01')).status, 'DONE');
  assert.equal((await rename(specialist, notes.specialist, 'Sai', 'client-err-02')).isError, undefined, 'a new key runs');
});

test('8.CF-INT-006: an IN_PROGRESS claim found past its lease (process died) is UNKNOWN_OUTCOME; an expired claim frees the key', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const now = Date.now();
  const args = { noteId: notes.specialist, text: 'Tiến trình chết' };
  await McpIdempotencyModel.create({
    user: specialist.authUser.id, grant: specialist.grantId, tool: 'sample_rename_my_note', idempotencyKey: 'dead-process-1', argsHash: argsHashOf(args),
    status: 'IN_PROGRESS', leaseUntil: new Date(now - 1000), expiresAt: new Date(now + 3600_000),
  });
  await fail(sampleRenameMyNoteTool, specialist, { ...args, idempotencyKey: 'dead-process-1' }, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await claimOf(specialist, 'sample_rename_my_note', 'dead-process-1')).status, 'UNKNOWN_OUTCOME');
  assert.equal(noteCounters.renames, 0);

  await McpIdempotencyModel.create({
    user: specialist.authUser.id, tool: 'sample_rename_my_note', idempotencyKey: 'expired-key-01', argsHash: 'other',
    status: 'DONE', resultJson: '{}', expiresAt: new Date(now - 1000),
  });
  assert.equal((await rename(specialist, notes.specialist, 'Khóa đã hết hạn', 'expired-key-01')).isError, undefined);
  assert.equal(noteCounters.renames, 1);
});

test('8.CF-INT-006: idempotencyKey is required on direct tools and confirm_action, 8–64 visible characters', () => {
  for (const bad of [undefined, '', 'short77', 'x'.repeat(65), 'có dấu cách 123', 'tab\tkey-123']) {
    assert.equal(sampleRenameMyNoteTool.inputSchema.safeParse({ noteId: 'a'.repeat(24), text: 'x', idempotencyKey: bad }).success, false, String(bad));
    assert.equal(confirmActionTool.inputSchema.safeParse({ confirmToken: 'a'.repeat(24), idempotencyKey: bad }).success, false, String(bad));
  }
  for (const good of ['12345678', randomUUID(), 'k'.repeat(64)]) assert.equal(IDEMPOTENCY_KEY_SCHEMA.safeParse(good).success, true, good);
  for (const tool of [...TOOL_REGISTRY, ...SAMPLE_TOOLS].filter((entry) => entry.mode === 'direct' || entry.name === 'confirm_action')) {
    assert.equal((tool.inputSchema as any).shape.idempotencyKey, IDEMPOTENCY_KEY_SCHEMA, tool.name);
  }
});

// ---------------------------------------------------------------------------
// Ownership guard (AD-55)
// ---------------------------------------------------------------------------

test('8.WR (AD-55): a direct tool on a record the caller does not own is CONFIRM_REQUIRED and writes nothing', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const before = await snapshot(['mcpidempotencies']);
  const refused = await fail(sampleRenameMyNoteTool, leader, { noteId: notes.specialist, text: 'Sửa hộ', idempotencyKey: 'not-mine-0001' }, 409, 'CONFIRM_REQUIRED');
  assert.deepEqual(refused.details, { confirmTool: 'sample_approve_note' });
  assert.match(refused.message, /sample_approve_note/);
  assert.deepEqual(await snapshot(['mcpidempotencies']), before, 'nothing written, no audit');
  assert.equal(noteCounters.renames, 0);
  // The owner succeeds; a guard whose read fails releases the claim (nothing written).
  assert.equal((await rename(specialist, notes.specialist, 'Của tôi', 'mine-key-0001')).isError, undefined);
  noteFaults.onRead = () => { throw new Error('read failed'); };
  await fail(sampleRenameMyNoteTool, specialist, { noteId: notes.specialist, text: 'Lỗi đọc', idempotencyKey: 'read-fail-001' }, 500, 'INTERNAL_ERROR');
  assert.equal(await claimOf(specialist, 'sample_rename_my_note', 'read-fail-001'), null);
});

// ---------------------------------------------------------------------------
// Preview and confirm (AD-42, AD-53)
// ---------------------------------------------------------------------------

test('8.CF-INT-001: preview returns the server-written preview and a confirmToken and writes nothing else', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const before = await snapshot(['mcppendingactions']);
  const shown = await preview(leader, notes.specialist);
  assert.deepEqual(await snapshot(['mcppendingactions']), before, 'no business write, no audit, no claim');
  assert.equal(shown.summary, 'Bạn sắp duyệt ghi chú này. Trạng thái sẽ chuyển từ "Mở" sang "Đã duyệt".');
  assert.deepEqual(shown.note, { id: notes.specialist, revision: 0, untrusted: { text: 'Ghi chú của chuyên viên' } });
  assert.deepEqual([shown.before, shown.after], [{ status: 'OPEN' }, { status: 'APPROVED' }]);
  assert.match(shown.confirmToken, /^[a-f0-9]{24}$/);
  assert.match(shown.expiresAt, /\+07:00$/);

  const action = await actionOf(shown.confirmToken);
  assert.equal(String(action.user), leader.authUser.id);
  assert.equal(String(action.grant), leader.grantId);
  assert.equal(String(action.organization), fixture.organizationId);
  assert.equal(action.tool, 'sample_approve_note');
  assert.equal(action.entityId, notes.specialist);
  assert.deepEqual(action.canonicalArgs, { noteId: notes.specialist });
  assert.equal(action.fingerprint, '0');
  assert.equal(action.roleCode, 'DEPARTMENT_LEADER');
  assert.equal(action.status, 'PENDING');
  const ttl = action.expiresAt.getTime() - action.createdAt.getTime();
  assert.ok(ttl > 299_000 && ttl <= 300_000, `TTL ${ttl}`);
  assert.equal((await noteOf(notes.specialist)).status, 'OPEN');
  assert.equal(noteCounters.approvals, 0);
});

test('8.CF-INT-004: confirm executes once with the stored arguments; repeating the token returns the stored result', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  const done = await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-key-01' });
  assert.deepEqual(done, { tool: 'sample_approve_note', status: 'USED', result: { id: notes.specialist, status: 'APPROVED', revision: 1 } });
  const action = await actionOf(confirmToken);
  assert.equal(action.status, 'USED');
  assert.ok(action.purgeAt.getTime() - Date.now() > 23 * 3600 * 1000, 'kept for replays');

  assert.deepEqual(await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-key-01' }), done, 'same key → stored');
  assert.deepEqual(await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-key-02' }), done, 'used token → stored');
  assert.equal(noteCounters.approvals, 1);
  const audits = await auditsOf(notes.specialist);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'TEST_NOTE_APPROVED');
  assert.deepEqual(
    { via: audits[0].metadata.via, grantId: audits[0].metadata.grantId, tool: audits[0].metadata.tool },
    { via: 'mcp', grantId: leader.grantId, tool: 'sample_approve_note' },
  );
});

test('8.CF-INT-002: STALE_PREVIEW when the record changed after the preview; updatedAt alone is not stale', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  // Changed on the web after the preview (revision bumps).
  await mcpTestNoteService.rename(specialist.authUser, notes.specialist, 'Đổi sau bản xem trước');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'stale-key-001' }, 409, 'STALE_PREVIEW');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'stale-key-002' }, 409, 'STALE_PREVIEW');
  assert.equal((await noteOf(notes.specialist)).status, 'OPEN');
  assert.equal((await actionOf(confirmToken)).status, 'FAILED');
  assert.equal(noteCounters.approvals, 0);

  // Ingest touching only updatedAt never makes a preview stale.
  const second = await preview(leader, notes.specialist);
  await McpTestNoteModel.collection.updateOne({ _id: new Types.ObjectId(notes.specialist) }, { $set: { updatedAt: new Date(Date.now() + 60_000) } });
  assert.equal((await confirm(leader, second.confirmToken, 'stale-key-003')).isError, undefined);
  assert.equal((await noteOf(notes.specialist)).status, 'APPROVED');
});

test('8.CF-INT-003: a role change between preview and confirm is STALE_PREVIEW; another user or grant cannot use the token', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  await fail(confirmActionTool, specialist, { confirmToken, idempotencyKey: 'other-user-01' }, 404, 'CONFIRM_TOKEN_INVALID');
  await fail(confirmActionTool, { ...leader, grantId: String(new Types.ObjectId()) }, { confirmToken, idempotencyKey: 'other-grant-1' }, 404, 'CONFIRM_TOKEN_INVALID');
  await fail(confirmActionTool, otherOrg, { confirmToken, idempotencyKey: 'other-org-001' }, 404, 'CONFIRM_TOKEN_INVALID');
  await fail(confirmActionTool, leader, { confirmToken: String(new Types.ObjectId()), idempotencyKey: 'no-such-tok1' }, 404, 'CONFIRM_TOKEN_INVALID');
  assert.equal((await actionOf(confirmToken)).status, 'PENDING', 'rejections leave the action untouched');

  const specialistRole: any = await RoleModel.findOne({ code: 'SPECIALIST' }).lean();
  await UserModel.updateOne({ _id: fixture.leader.id }, { $set: { role: specialistRole._id } });
  const demoted = { ...leader, authUser: await authUserOf(fixture.leader.id) };
  assert.equal(demoted.authUser.role.code, 'SPECIALIST');
  await fail(confirmActionTool, demoted, { confirmToken, idempotencyKey: 'role-change-1' }, 409, 'STALE_PREVIEW');
  assert.equal((await actionOf(confirmToken)).status, 'FAILED');
  assert.equal(noteCounters.approvals, 0);
  assert.equal((await noteOf(notes.specialist)).status, 'OPEN');
});

test('8.CF-INT-004: two concurrent confirm_action calls with one token execute once', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  const held = gate();
  noteFaults.beforeWrite = () => held.opened;
  const first = confirm(leader, confirmToken, 'race-key-0001');
  await waitFor(() => noteCounters.approvals === 1, 'first confirm executing');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'race-key-0002' }, 409, 'IN_PROGRESS');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'race-key-0001' }, 409, 'IN_PROGRESS');
  held.open();
  const done = (await first).structuredContent;
  assert.equal(done.status, 'USED');
  // The caller that lost the race repeats with its own key and gets the stored result.
  assert.deepEqual(await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'race-key-0002' }), done);

  // Truly parallel, no gate: one execution, the other waits or replays.
  delete noteFaults.beforeWrite;
  const again = await preview(leader, notes.leader);
  const results = await Promise.all([
    confirm(leader, again.confirmToken, 'parallel-key-1'),
    confirm(leader, again.confirmToken, 'parallel-key-2'),
    confirm(leader, again.confirmToken, 'parallel-key-1'),
  ]);
  assert.ok(results.some((result) => !result.isError), 'one confirm succeeded');
  for (const result of results.filter((entry) => entry.isError)) assert.equal(result.structuredContent.code, 'IN_PROGRESS');
  assert.equal(noteCounters.approvals, 2, 'each token executed exactly once');
  assert.equal((await noteOf(notes.leader)).revision, 1);
  assert.equal((await auditsOf(notes.leader)).length, 1);
});

test('8.CF-INT-004: a token past 5 minutes is refused even before the TTL monitor removes it', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  setMcpClock(() => Date.now() + 5 * 60_000 + 1000);
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'expired-tok-1' }, 410, 'CONFIRM_TOKEN_EXPIRED');
  assert.equal((await actionOf(confirmToken)).status, 'PENDING');
  assert.equal(noteCounters.approvals, 0);
});

test('8.CF-INT-005: an EXECUTING action past its lease is UNKNOWN_OUTCOME and is not re-executed', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  // The process that took it died mid-execution.
  await McpPendingActionModel.updateOne({ _id: confirmToken }, { $set: { status: 'EXECUTING', leaseUntil: new Date(Date.now() - 1000) } });
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'lease-key-001' }, 409, 'UNKNOWN_OUTCOME');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'lease-key-002' }, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await actionOf(confirmToken)).status, 'UNKNOWN_OUTCOME');
  assert.equal(noteCounters.approvals, 0);
});

test('8.CF-INT-005: a failure after commit during confirm ends UNKNOWN_OUTCOME; an aborted confirm can be retried', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const first = await preview(leader, notes.specialist);
  noteFaults.afterCommit = () => { throw new Error('after commit'); };
  await fail(confirmActionTool, leader, { confirmToken: first.confirmToken, idempotencyKey: 'commit-fail-1' }, 500, 'INTERNAL_ERROR');
  delete noteFaults.afterCommit;
  assert.equal((await actionOf(first.confirmToken)).status, 'UNKNOWN_OUTCOME');
  await fail(confirmActionTool, leader, { confirmToken: first.confirmToken, idempotencyKey: 'commit-fail-1' }, 409, 'UNKNOWN_OUTCOME');
  await fail(confirmActionTool, leader, { confirmToken: first.confirmToken, idempotencyKey: 'commit-fail-2' }, 409, 'UNKNOWN_OUTCOME');
  assert.equal(noteCounters.approvals, 1);

  const second = await preview(leader, notes.leader);
  noteFaults.insideTransaction = () => { throw new Error('abort'); };
  await fail(confirmActionTool, leader, { confirmToken: second.confirmToken, idempotencyKey: 'abort-conf-01' }, 500, 'INTERNAL_ERROR');
  delete noteFaults.insideTransaction;
  assert.equal((await actionOf(second.confirmToken)).status, 'PENDING', 'nothing committed: confirmable again');
  assert.equal(await claimOf(leader, 'confirm_action', 'abort-conf-01'), null);
  assert.equal((await confirm(leader, second.confirmToken, 'abort-conf-01')).isError, undefined);
  assert.equal((await noteOf(notes.leader)).revision, 1);
  assert.equal((await auditsOf(notes.leader)).length, 1);
});

test('8.CF-INT-007: confirm_action accepts only {confirmToken, idempotencyKey}; the executor gets the stored arguments', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const extra of [{ noteId: 'b'.repeat(24) }, { args: {} }, { tool: 'sample_approve_note' }]) {
    assert.equal(confirmActionTool.inputSchema.safeParse({ confirmToken: 'a'.repeat(24), idempotencyKey: 'strict-key-1', ...extra }).success, false);
  }
  const { confirmToken } = await preview(leader, notes.specialist);
  const done = await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'stored-args-1' });
  assert.equal(done.result.id, notes.specialist);
  assert.equal((await noteOf(notes.leader)).status, 'OPEN');
  // A tool no longer offered (wave lowered, registry changed) is not executed.
  const other = await preview(leader, notes.leader);
  const withoutTool = SAMPLE_TOOLS.filter((tool) => tool.name !== 'sample_approve_note');
  await fail(confirmActionTool, leader, { confirmToken: other.confirmToken, idempotencyKey: 'no-tool-key-1' }, 403, 'FORBIDDEN', withoutTool);
  assert.equal((await noteOf(notes.leader)).status, 'OPEN');
});

test('8.CF/8.RL-INT-002: idempotency or pending-action store failures refuse the write with 503', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const create = t.mock.method(McpIdempotencyModel, 'create', async () => { throw new Error('store down'); });
  await fail(sampleRenameMyNoteTool, specialist, { noteId: notes.specialist, text: 'x', idempotencyKey: 'store-down-01' }, 503, 'IDEMPOTENCY_UNAVAILABLE');
  create.mock.restore();
  assert.equal(noteCounters.renames, 0);
  t.mock.method(McpPendingActionModel, 'create', async () => { throw new Error('store down'); });
  await fail(sampleApproveNoteTool, leader, { noteId: notes.specialist }, 503, 'PENDING_ACTION_UNAVAILABLE');
  assert.equal((await noteOf(notes.specialist)).revision, 0);
});

// ---------------------------------------------------------------------------
// Registry contract and wave gate (AD-40, AD-57)
// ---------------------------------------------------------------------------

test('8.WG-UNIT-001: the registry contract of write modes and the wave gate refuse incomplete tools (startup fails)', () => {
  assert.deepEqual(validateRegistry(SAMPLE_TOOLS), []);
  assert.deepEqual(checkWaveGate(SAMPLE_TOOLS, SAMPLE_READINESS, 1), []);
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 1), [], 'confirm_action itself needs no service entry');
  for (const name of Object.values(SAMPLE_PROOFS)) assert.ok(defaultTestExists({ file: 'mcp-write-infra.test.ts', name }), name);

  const direct = sampleRenameMyNoteTool as any;
  const confirmTool = sampleApproveNoteTool as any;
  const problems = validateRegistry([
    ...TOOL_REGISTRY,
    { ...direct, name: 'direct_without_key', inputSchema: z.strictObject({ noteId: z.string() }) },
    { ...direct, name: 'direct_own_key', inputSchema: z.strictObject({ noteId: z.string(), idempotencyKey: z.string() }) },
    { ...direct, name: 'direct_without_owner', ownerOf: undefined },
    { ...direct, name: 'direct_without_service', services: [] },
    { ...confirmTool, name: 'confirm_without_preview', preview: undefined },
    { ...confirmTool, name: 'confirm_without_fingerprint', fingerprint: undefined },
    { ...confirmTool, name: 'confirm_without_token', outputSchema: z.object({ summary: z.string() }) },
    { ...confirmTool, name: 'confirm_with_key', inputSchema: z.strictObject({ noteId: z.string(), idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }) },
    { ...confirmTool, name: 'confirm_without_result', resultSchema: z.array(z.string()) },
    { ...confirmActionTool, name: 'confirm_action_two' },
  ] as ToolDefinition[]);
  for (const expected of [
    /direct_without_key: direct tools need the shared idempotencyKey schema/,
    /direct_own_key: direct tools need the shared idempotencyKey schema/,
    /direct_without_owner: direct tools must declare ownerOf/,
    /direct_without_service: write tools must name their service functions/,
    /confirm_without_preview: confirm tools must declare preview/,
    /confirm_without_fingerprint: confirm tools must declare fingerprint/,
    /confirm_without_token: confirm output needs confirmToken and expiresAt/,
    /confirm_with_key: previews take no idempotencyKey/,
    /confirm_without_result: resultSchema root must be an object/,
    /confirm_action_two: only confirm_action may be the confirm executor/,
  ]) {
    assert.ok(problems.some((problem) => expected.test(problem)), `${expected}: ${problems.join(' | ')}`);
  }
  assert.match(validateRegistry([sampleApproveNoteTool]).join('\n'), /confirm-mode tools are registered without confirm_action/);

  // Gate: missing entry, an item not ready, or a proving test that does not exist → startup fails.
  const notReady = { ...SAMPLE_READINESS, 'mcpTestNoteService.approve': { ...SAMPLE_READINESS['mcpTestNoteService.approve'], orgCheck: { ready: false, test: { file: 'mcp-write-infra.test.ts', name: SAMPLE_PROOFS.orgCheck } } } };
  assert.match(checkWaveGate(SAMPLE_TOOLS, notReady, 1).join('\n'), /sample_approve_note: mcpTestNoteService\.approve\.orgCheck is not ready/);
  const ghost = { ...SAMPLE_READINESS, 'mcpTestNoteService.rename': { ...SAMPLE_READINESS['mcpTestNoteService.rename'], previewRead: { ready: true, test: { file: 'mcp-write-infra.test.ts', name: ['no', 'such test'].join(' ') } } } };
  assert.match(checkWaveGate(SAMPLE_TOOLS, ghost, 1).join('\n'), /mcpTestNoteService\.rename\.previewRead names a missing test/);
  assert.throws(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: notReady }), /MCP wave gate refused MCP_WAVE=1/);
  assert.throws(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: ghost }), /MCP wave gate refused/);
  assert.throws(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: {} }), /no readiness entry/);
  assert.doesNotThrow(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: SAMPLE_READINESS }));
  // Wave-2 write tools are checked only when MCP_WAVE=2.
  const waveTwo = [...TOOL_REGISTRY, { ...direct, wave: 2 }] as ToolDefinition[];
  assert.deepEqual(checkWaveGate(waveTwo, SERVICE_READINESS, 1), []);
  assert.match(checkWaveGate(waveTwo, {}, 2).join('\n'), /no readiness entry/);
  assert.ok(CONFIRM_PREVIEW_SHAPE.confirmToken);
});

test('8.WG-INT-002 / AD-40: confirm_action is listed only when a confirm-mode tool is visible to the caller', () => {
  const role = (code: string) => ({ role: { id: 'r', code, level: 1 } });
  assert.ok(TOOL_REGISTRY.some((tool) => tool.name === 'confirm_action'), 'registered');
  // Wave 1: a specialist sees no confirm tool (at wave 2 update_task, Story 9.2, brings confirm_action).
  assert.ok(!visibleTools(role('SPECIALIST'), 1).some((tool) => tool.name === 'confirm_action'), 'a specialist sees no confirm tool → hidden');
  const names = visibleTools(role('SPECIALIST'), 1, SAMPLE_TOOLS).map((tool) => tool.name);
  assert.ok(names.includes('confirm_action') && names.includes('sample_approve_note') && names.includes('sample_rename_my_note'));
  const leadersOnly = [...TOOL_REGISTRY, { ...(sampleApproveNoteTool as any), roles: ['COMMUNE_LEADER'] }] as ToolDefinition[];
  assert.ok(!visibleTools(role('SPECIALIST'), 1, leadersOnly).some((tool) => tool.name === 'confirm_action'));
  assert.ok(visibleTools(role('COMMUNE_LEADER'), 1, leadersOnly).some((tool) => tool.name === 'confirm_action'));
  const waveTwo = [...TOOL_REGISTRY, { ...(sampleApproveNoteTool as any), wave: 2 }] as ToolDefinition[];
  // A specialist (no Story 8.15 confirm tool) whose only confirm tool is in a later wave sees no confirm_action.
  assert.ok(!visibleTools(role('SPECIALIST'), 1, waveTwo).some((tool) => tool.name === 'confirm_action'));
  assert.ok(visibleTools(role('SPECIALIST'), 2, waveTwo).some((tool) => tool.name === 'confirm_action'));
  assert.equal(confirmActionTool.annotations.destructiveHint, true);
  assert.equal(confirmActionTool.wave, 1);
  assert.equal(confirmActionTool.mode, 'confirm');
});

// ---------------------------------------------------------------------------
// Over HTTP: rate limits by mode (AD-44) and the full preview → confirm path
// ---------------------------------------------------------------------------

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

const awaitFreshWindow = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 50));
};

const connectBoth = async () => {
  await McpGrantModel.syncIndexes();
  await McpTokenModel.syncIndexes();
  const specialistTokens = await connectAccount(server, fixture.specialist, fixture.clientId);
  const leaderTokens = await connectAccount(server, fixture.leader, fixture.clientId);
  const grantOf = async (user: string) => String((await McpGrantModel.findOne({ user, status: 'ACTIVE' }).lean() as any)._id);
  return {
    specialist: { token: specialistTokens.access_token, grant: await grantOf(fixture.specialist.id) },
    leader: { token: leaderTokens.access_token, grant: await grantOf(fixture.leader.id) },
  };
};

const bucket = async (scope: string, subject: string) =>
  ((await McpRateBucketModel.find({ scope, subject }).lean()) as any[]).reduce((sum, entry) => sum + entry.count, 0);

test('8.RL-INT-001 / 8.CF-INT-008: direct writes and previews share grant-write 10/min; confirm_action has grant-confirm 5/min (429 + Retry-After)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const grants = await connectBoth();
  await awaitFreshWindow();

  for (let index = 0; index < 10; index += 1) {
    const result = toolResult(await mcpCallTool(mcpServer, grants.specialist.token, 'sample_rename_my_note', {
      noteId: notes.specialist, text: `Lần ${index}`, idempotencyKey: `rl-write-key-${index}`,
    }));
    assert.equal(result.isError, undefined, JSON.stringify(result));
  }
  const limited = await mcpCallTool(mcpServer, grants.specialist.token, 'sample_rename_my_note', {
    noteId: notes.specialist, text: 'Quá giới hạn', idempotencyKey: 'rl-write-key-x',
  });
  assert.equal(limited.status, 429, limited.text);
  assert.equal(limited.json.error.data.code, 'RATE_LIMITED');
  const retryAfter = Number(limited.headers['retry-after']);
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After ${retryAfter}`);
  // Previews are writes too; reads keep their own quota.
  assert.equal((await mcpCallTool(mcpServer, grants.specialist.token, 'sample_approve_note', { noteId: notes.leader })).status, 429);
  assert.equal(toolResult(await mcpCallTool(mcpServer, grants.specialist.token, 'whoami')).isError, undefined);
  assert.equal((await noteOf(notes.specialist)).revision, 10);
  assert.equal(await bucket('grant-write', grants.specialist.grant), 12);

  // Leader: one preview (grant-write), then confirm_action 5/min on its own scope.
  const shown = toolResult(await mcpCallTool(mcpServer, grants.leader.token, 'sample_approve_note', { noteId: notes.specialist })).structuredContent;
  for (let index = 0; index < 5; index += 1) {
    const result = toolResult(await mcpCallTool(mcpServer, grants.leader.token, 'confirm_action', {
      confirmToken: shown.confirmToken, idempotencyKey: `rl-confirm-key-${index}`,
    }));
    assert.equal(result.isError, undefined, JSON.stringify(result));
  }
  const confirmLimited = await mcpCallTool(mcpServer, grants.leader.token, 'confirm_action', {
    confirmToken: shown.confirmToken, idempotencyKey: 'rl-confirm-key-x',
  });
  assert.equal(confirmLimited.status, 429, confirmLimited.text);
  assert.ok(Number(confirmLimited.headers['retry-after']) >= 1);
  assert.equal(await bucket('grant-write', grants.leader.grant), 1, 'the preview counted once as a write');
  assert.equal(await bucket('grant-confirm', grants.leader.grant), 6);
  assert.equal(noteCounters.approvals, 1, 'repeated confirms replayed the stored result');
});

test('8.RL-INT-002: a failing rate store refuses writes and confirm_action with 503 while reads still pass', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const grants = await connectBoth();
  t.mock.method(McpRateBucketModel, 'findOneAndUpdate', () => { throw new Error('bucket store down'); });
  const write = await mcpCallTool(mcpServer, grants.specialist.token, 'sample_rename_my_note', {
    noteId: notes.specialist, text: 'Không ghi', idempotencyKey: 'rl-store-down-1',
  });
  assert.equal(write.status, 503, write.text);
  assert.equal(write.json.error.data.code, 'RATE_LIMIT_UNAVAILABLE');
  const previewed = await mcpCallTool(mcpServer, grants.leader.token, 'sample_approve_note', { noteId: notes.specialist });
  assert.equal(previewed.status, 503);
  const confirmed = await mcpCallTool(mcpServer, grants.leader.token, 'confirm_action', {
    confirmToken: String(new Types.ObjectId()), idempotencyKey: 'rl-store-down-2',
  });
  assert.equal(confirmed.status, 503);
  assert.equal(confirmed.json.error.data.code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(toolResult(await mcpCallTool(mcpServer, grants.specialist.token, 'whoami')).isError, undefined);
  assert.equal((await noteOf(notes.specialist)).revision, 0);
  assert.equal(await McpIdempotencyModel.countDocuments(), 0);
  assert.equal(await McpPendingActionModel.countDocuments(), 0);
});

test('8.13 E2E: tools/list, preview and confirm over Streamable HTTP; SDK schemas, call log and audit name each tool', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const grants = await connectBoth();
  const listed = message(await mcpPost(mcpServer, grants.leader.token, mcpRpc('tools/list'))).result.tools;
  const byName = new Map<string, any>(listed.map((tool: any) => [tool.name, tool]));
  for (const name of ['sample_rename_my_note', 'sample_approve_note', 'confirm_action']) assert.ok(byName.has(name), name);
  assert.equal(byName.get('confirm_action').annotations.destructiveHint, true);
  assert.equal(byName.get('sample_approve_note').annotations.destructiveHint, true);
  assert.deepEqual(byName.get('confirm_action').inputSchema.required.sort(), ['confirmToken', 'idempotencyKey']);
  assert.equal(byName.get('confirm_action').inputSchema.additionalProperties, false);
  // The production app lists confirm_action only for roles that see a confirm tool (Story 8.15: leaders).
  const production = message(await mcpPost(server, grants.leader.token, mcpRpc('tools/list'))).result.tools;
  assert.ok(production.some((tool: any) => tool.name === 'confirm_action'));
  const productionSpecialist = message(await mcpPost(server, grants.specialist.token, mcpRpc('tools/list'))).result.tools;
  assert.ok(!productionSpecialist.some((tool: any) => tool.name === 'confirm_action'));

  const shown = toolResult(await mcpCallTool(mcpServer, grants.leader.token, 'sample_approve_note', { noteId: notes.specialist })).structuredContent;
  assert.match(shown.confirmToken, /^[a-f0-9]{24}$/);
  const extra = toolResult(await mcpCallTool(mcpServer, grants.leader.token, 'confirm_action', {
    confirmToken: shown.confirmToken, idempotencyKey: 'e2e-confirm-01', noteId: notes.leader,
  }));
  assert.equal(extra.isError, true, 'strict schema refuses extra arguments');
  const done = toolResult(await mcpCallTool(mcpServer, grants.leader.token, 'confirm_action', {
    confirmToken: shown.confirmToken, idempotencyKey: 'e2e-confirm-01',
  }));
  assert.equal(done.isError, undefined, JSON.stringify(done));
  assert.deepEqual(done.structuredContent.result, { id: notes.specialist, status: 'APPROVED', revision: 1 });
  // Another user's grant cannot use the token.
  const stolen = toolResult(await mcpCallTool(mcpServer, grants.specialist.token, 'confirm_action', {
    confirmToken: shown.confirmToken, idempotencyKey: 'e2e-confirm-02',
  }));
  assert.equal(stolen.structuredContent.code, 'CONFIRM_TOKEN_INVALID');

  await flushCallLogs();
  const rows: any[] = await McpCallLogModel.find({ method: 'tools/call' }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(rows.map((row) => [row.tool, row.outcome]), [
    ['sample_approve_note', 'ok'], ['confirm_action', 'error'], ['confirm_action', 'ok'], ['confirm_action', 'error'],
  ]);
  const [audit] = await auditsOf(notes.specialist);
  assert.deepEqual(
    { via: audit.metadata.via, grantId: audit.metadata.grantId, tool: audit.metadata.tool },
    { via: 'mcp', grantId: grants.leader.grant, tool: 'sample_approve_note' },
  );
});

// ---------------------------------------------------------------------------
// Review 8.13–8.16 fixes (review-mcp-8-13-8-16.md, "Xử lý")
// ---------------------------------------------------------------------------

const notFoundAfterCommit = () => { throw new HttpError(404, 'Không tìm thấy ghi chú.', undefined, 'NOT_FOUND'); };

test('review M1: a 4xx raised after the commit is UNKNOWN_OUTCOME (direct tool and confirm_action), never a decided failure', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  for (const tracker of [{ committed: 1, aborted: 0, unknown: 0 }, { committed: 0, aborted: 1, unknown: 1 }]) {
    assert.equal(classifyWriteFailure(new HttpError(404, 'x'), tracker), 'unknown');
    assert.equal(classifyWriteFailure(new HttpError(409, 'x', undefined, 'CONFLICT'), tracker), 'unknown');
  }
  assert.equal(classifyWriteFailure(new HttpError(404, 'x'), newMutationTracker()), 'done');

  noteFaults.afterCommit = notFoundAfterCommit;
  const args = { noteId: notes.specialist, text: 'Sau commit 404', idempotencyKey: 'post-commit-404' };
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await claimOf(specialist, 'sample_rename_my_note', 'post-commit-404')).status, 'UNKNOWN_OUTCOME');
  delete noteFaults.afterCommit;
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'UNKNOWN_OUTCOME');
  assert.equal((await noteOf(notes.specialist)).revision, 1, 'written once');
  assert.equal(noteCounters.renames, 1, 'the retry did not reach the service');

  const { confirmToken } = await preview(leader, notes.leader);
  noteFaults.afterCommit = notFoundAfterCommit;
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-404-01' }, 409, 'UNKNOWN_OUTCOME');
  delete noteFaults.afterCommit;
  assert.equal((await actionOf(confirmToken)).status, 'UNKNOWN_OUTCOME', 'not FAILED');
  assert.equal((await claimOf(leader, 'confirm_action', 'confirm-404-01')).status, 'UNKNOWN_OUTCOME');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-404-01' }, 409, 'UNKNOWN_OUTCOME');
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'confirm-404-02' }, 409, 'UNKNOWN_OUTCOME');
  assert.equal(noteCounters.approvals, 1);
  assert.equal((await noteOf(notes.leader)).status, 'APPROVED');
});

test('review L5: a 5xx in confirm_action before any runMutation started puts the action back to PENDING and frees the key', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  noteFaults.beforeWrite = () => { throw new Error('read failed before the transaction'); };
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'pre-write-5xx1' }, 500, 'INTERNAL_ERROR');
  delete noteFaults.beforeWrite;
  assert.equal((await actionOf(confirmToken)).status, 'PENDING');
  assert.equal(await claimOf(leader, 'confirm_action', 'pre-write-5xx1'), null);
  const done = await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'pre-write-5xx1' });
  assert.equal(done.status, 'USED');
  assert.deepEqual(await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'pre-write-5xx1' }), done);
  assert.equal(noteCounters.commits, 1);
  assert.equal((await auditsOf(notes.specialist)).length, 1);
});

test('review L1: a key settled under one grant is never replayed to another grant of the same user', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const otherGrant = (caller: Caller): Caller => ({ ...caller, grantId: String(new Types.ObjectId()) });

  const { confirmToken } = await preview(leader, notes.specialist);
  const done = await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'grant-a-key-01' });
  const refused = await fail(confirmActionTool, otherGrant(leader), { confirmToken, idempotencyKey: 'grant-a-key-01' }, 404, 'CONFIRM_TOKEN_INVALID');
  assert.equal(refused.result, undefined, 'no stored result');
  assert.deepEqual(await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'grant-a-key-01' }), done, 'the same grant still replays');

  const args = { noteId: notes.specialist, text: 'Một grant', idempotencyKey: 'grant-a-direct' };
  await ok(sampleRenameMyNoteTool, specialist, args);
  await fail(sampleRenameMyNoteTool, otherGrant(specialist), args, 409, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(noteCounters.renames, 1);
  assert.equal(noteCounters.approvals, 1);
});

test('review L2: a write past the tool timeout says it may still run; the same key waits, then gets the stored result', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const t0 = Date.now();
  setMcpClock(() => t0);
  setToolTimeoutMs(100);
  const held = gate();
  noteFaults.beforeWrite = () => held.opened;
  const args = { noteId: notes.specialist, text: 'Chậm', idempotencyKey: 'slow-write-001' };
  const timedOut = await fail(sampleRenameMyNoteTool, specialist, args, 504, 'TOOL_TIMEOUT');
  assert.equal(timedOut.message, WRITE_TIMEOUT_MESSAGES.direct);
  assert.match(timedOut.message, /cùng idempotencyKey/);
  setMcpClock(() => t0 + 5000); // past the timeout, within the lease margin
  await fail(sampleRenameMyNoteTool, specialist, args, 409, 'IN_PROGRESS');
  held.open();
  await waitFor(async () => (await claimOf(specialist, 'sample_rename_my_note', 'slow-write-001'))?.status === 'DONE', 'claim settled');
  assert.equal((await ok(sampleRenameMyNoteTool, specialist, args)).revision, 1, 'stored result, not UNKNOWN_OUTCOME');
  assert.equal(noteCounters.renames, 1);

  const { confirmToken } = await preview(leader, notes.leader);
  const heldConfirm = gate();
  noteFaults.beforeWrite = () => heldConfirm.opened;
  const confirmTimedOut = await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'slow-confirm-1' }, 504, 'TOOL_TIMEOUT');
  assert.equal(confirmTimedOut.message, WRITE_TIMEOUT_MESSAGES.confirm);
  setMcpClock(() => t0 + 10_000);
  await fail(confirmActionTool, leader, { confirmToken, idempotencyKey: 'slow-confirm-1' }, 409, 'IN_PROGRESS');
  heldConfirm.open();
  await waitFor(async () => (await actionOf(confirmToken)).status === 'USED', 'action settled');
  await waitFor(async () => (await claimOf(leader, 'confirm_action', 'slow-confirm-1'))?.status === 'DONE', 'confirm claim settled');
  assert.equal((await ok(confirmActionTool, leader, { confirmToken, idempotencyKey: 'slow-confirm-1' })).status, 'USED');
  assert.equal(noteCounters.approvals, 1);

  // A read tool keeps the plain message.
  const plain: any = await withToolTimeout(new Promise(() => undefined), 5).catch((error) => error);
  assert.equal(plain.message, 'Thao tác quá thời gian chờ.');
});

test('review L6: a committed write whose result is blocked answers WRITE_DONE_OUTPUT_WITHHELD (not a 5xx); a replay does not write again', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const badSchema = { ...sampleRenameMyNoteTool, outputSchema: z.object({ never: z.string() }) } as ToolDefinition;
  const leaky = {
    ...sampleRenameMyNoteTool,
    async execute(ctx: any, args: any) {
      return { ...(await (sampleRenameMyNoteTool as any).execute(ctx, args)), contact: 'lienhe@example.com' };
    },
  } as ToolDefinition;

  for (const [tool, key] of [[badSchema, 'withheld-key-01'], [leaky, 'withheld-key-02']] as const) {
    const args = { noteId: notes.specialist, text: `Đã ghi ${key}`, idempotencyKey: key };
    const first = await fail(tool, specialist, args, 200, 'WRITE_DONE_OUTPUT_WITHHELD');
    assert.equal(first.message, OUTPUT_WITHHELD_MESSAGE);
    assert.equal((await claimOf(specialist, 'sample_rename_my_note', key)).status, 'DONE');
    await fail(tool, specialist, args, 200, 'WRITE_DONE_OUTPUT_WITHHELD');
  }
  assert.equal(noteCounters.renames, 2, 'each key wrote once');
  assert.equal((await noteOf(notes.specialist)).revision, 2);

  // A preview (nothing written) still fails closed.
  const leakyPreview = { ...sampleApproveNoteTool, outputSchema: z.object({ never: z.string() }) } as ToolDefinition;
  await fail(leakyPreview, leader, { noteId: notes.leader }, 500, 'OUTPUT_INVALID');
});

test('review L7: a token found PENDING and unexpired after losing the EXECUTING race answers IN_PROGRESS and frees the key', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const { confirmToken } = await preview(leader, notes.specialist);
  const binding = {
    _id: new Types.ObjectId(confirmToken), user: leader.authUser.id, grant: leader.grantId, organization: leader.authUser.organization,
  };
  const raced = await answerSettledAction(binding, new Date()).then(() => null, (error) => error);
  assert.equal(toErrorShape(raced).code, 'IN_PROGRESS');
  assert.equal(classifyWriteFailure(raced, newMutationTracker()), 'release', 'the key is freed, nothing stored');
  const late = await answerSettledAction(binding, new Date(Date.now() + 6 * 60_000)).then(() => null, (error) => error);
  assert.equal(toErrorShape(late).code, 'CONFIRM_TOKEN_EXPIRED');
  assert.equal((await actionOf(confirmToken)).status, 'PENDING');
});

test('review M3: a readiness proof counts only as the literal title of a running test call; CI requires the replica set', () => {
  const title = '8.X proof: the sample title (with parentheses) and more';
  const refused = [
    `assert.equal(PROOFS.audit, '${title}');`,
    `const name = '${title}';`,
    `test.skip('${title}', () => {});`,
    `test.todo('${title}');`,
    `test('${title}', { skip: true }, () => {});`,
    `test("${title}", { todo: 'later' }, () => {});`,
    `// test('${title}', () => {});`,
    `/*\n test('${title}', () => {});\n*/`,
    `describe('${title}', () => {});`,
    `test('${title} extended', () => {});`,
    `mytest('${title}', () => {});`,
  ];
  for (const content of refused) assert.equal(declaresTest(content, title), false, content);
  const accepted = [
    `test('${title}', async (t) => {});`,
    `it("${title}", () => {});`,
    `  await t.test(\`${title}\`, () => {});`,
    `(0, node_test_1.default)('${title}', async (t) => {});`,
    `test(\n  '${title}',\n  async () => {},\n);`,
    `/* done */ test('${title}', () => {});`,
  ];
  for (const content of accepted) assert.equal(declaresTest(content, title), true, content);
  // Every real proof is a running test title.
  for (const name of Object.values(SAMPLE_PROOFS)) assert.ok(defaultTestExists({ file: 'mcp-write-infra.test.ts', name }), name);

  const scripts = JSON.parse(readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')).scripts;
  // MCP_ENABLED=false: the root .env (loaded by dotenv in some services) may enable MCP on the host; tests opt in explicitly.
  assert.match(scripts['test:ci'], /^MCP_ENABLED=false MONGO_RS_REQUIRED=true /);
  assert.match(scripts.test, /^MCP_ENABLED=false MONGO_RS_REQUIRED=true /);
});

test('review L8: a refused wave gate stops startup only while MCP_ENABLED=true; with MCP off the API starts and /api/mcp refuses every call', async () => {
  assert.throws(() => createMcpRouter({ readiness: {}, env: { MCP_ENABLED: 'true', MCP_WAVE: '1' } }), /MCP wave gate refused MCP_WAVE=1/);

  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warnings.push(parts.map(String).join(' ')); };
  let router: express.Router;
  try {
    router = createMcpRouter({ readiness: {}, env: { MCP_ENABLED: 'false', MCP_WAVE: '1' } });
  } finally {
    console.warn = warn;
  }
  assert.match(warnings.join('\n'), /MCP wave gate refused MCP_WAVE=1/);

  const app = express();
  app.use('/api/mcp', router!);
  app.get('/api/readyz', (_req, res) => { res.json({ ok: true }); });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const base = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
  const previous = process.env.MCP_ENABLED;
  try {
    assert.equal((await fetch(`${base}/api/readyz`)).status, 200);
    const post = () => fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    process.env.MCP_ENABLED = 'false';
    const off = await post();
    assert.equal(off.status, 403);
    assert.equal(((await off.json()) as any).error.data.code, 'MCP_DISABLED');
    process.env.MCP_ENABLED = 'true'; // turned on without a restart: still refused
    const on = await post();
    assert.equal(on.status, 503);
    assert.equal(((await on.json()) as any).error.data.code, 'MCP_GATE_REFUSED');
  } finally {
    if (previous === undefined) delete process.env.MCP_ENABLED;
    else process.env.MCP_ENABLED = previous;
    await new Promise((resolve) => listener.close(resolve));
  }
});
