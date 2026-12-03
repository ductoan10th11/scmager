import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

Object.assign(process.env, {
  MCP_ENABLED: 'true',
  MCP_TOKEN_PEPPER: 'review-fixes-pepper-0123456789abcdef0123',
  MCP_TOKEN_PEPPER_VERSION: '1',
  MCP_CURSOR_SECRET: 'review-fixes-cursor-secret-0123456789abcdef',
  PUBLIC_BASE_URL: 'https://ework.example.vn',
  JWT_SECRET: process.env.JWT_SECRET || 'review-fixes-jwt-secret-0123456789abcdef',
});

import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { OAuthError } from '@modelcontextprotocol/server';
import { AuditLogModel } from '../models/audit-log.model';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpCallLogModel } from '../models/mcp-call-log.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { NotificationModel } from '../models/notification.model';
import { OrganizationModel } from '../models/organization.model';
import { RoleModel } from '../models/role.model';
import { UserModel } from '../models/user.model';
import { attachCallState, finishCall, flushCallLogs, markOutcome, type CallState } from '../mcp/call-log';
import { MCP_MODELS } from '../mcp/indexes';
import { keysetList, offsetList } from '../mcp/list';
import { listItemsSchema, personRef, scanForbidden } from '../mcp/projection';
import { setToolTimeoutMs, toToolResult } from '../mcp/result';
import { assertCleanText, dispatchTool } from '../mcp/server';
import { listAssignmentParticipantsTool, PARTICIPANTS_SOURCE_LIMIT } from '../mcp/tools/assignment-participants';
import { getDocumentTool, projectDocumentDetail, projectDocumentSummary, searchDocumentsTool } from '../mcp/tools/documents';
import { whoamiTool } from '../mcp/tools/whoami';
import { listWorkDeclarationsTool, projectWorkDeclarationSummary } from '../mcp/tools/work-declarations';
import { defineTool, type ToolPrincipal } from '../mcp/tool-types';
import { clientDisplayName, officeText, untrustedText } from '../mcp/untrusted';
import { purgeUnusedOAuthClients } from '../oauth/client-purge';
import { issueTokenPair } from '../oauth/token-store';
import { verifyMcpAccessToken } from '../oauth/verifier';
import { userRepository } from '../repositories/user.repository';
import { saveUserWithMcpRevocation } from '../scripts/mcp-user-change';
import { mcpGrantNoticeService } from '../services/mcp-grant-notice.service';
import { toAuthUser } from '../utils/auth-user';
import { HttpError } from '../utils/http-error';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, MCP_URL, seedOAuthFixture } from './helpers/oauth-fixtures';

// Review 8.7–8.12 (review-mcp-8-7-8-12.md): fixes M1, M3, M4 (projection),
// L1, L2, L3, L5, L7, L8, L10, I1, I2. HTTP-level checks of M1, M2 and M4
// live in mcp-review-endpoint.test.ts.

const rs = useMongoReplSet();

const principal = (overrides: Partial<ToolPrincipal> = {}): ToolPrincipal => ({
  authUser: {
    id: 'a'.repeat(24),
    email: 'caller@example.test',
    username: 'caller',
    fullName: 'Người gọi',
    position: null,
    role: { id: 'r', code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
    organization: null,
    department: null,
    status: 'ACTIVE',
  } as any,
  grantId: 'g',
  clientId: 'c',
  clientName: 'Claude',
  grantExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  ...overrides,
});

const ctxOf = (value: ToolPrincipal) => ({ http: { authInfo: { extra: value } } }) as any;

const rules = (value: unknown) => scanForbidden(value).map((violation) => `${violation.path}:${violation.rule}`);

// ---------------------------------------------------------------------------
// M3 + L10: one sanitiser for eOffice text outside `untrusted`
// ---------------------------------------------------------------------------

test('review M3: officeText cleans logins, emails, URLs, bare domains and IPs; PersonRef fields go through it', () => {
  assert.equal(officeText('Văn phòng (vp)'), 'Văn phòng');
  assert.equal(officeText('Số 5 - vanthu@ubnd.gov.vn'), 'Số 5 - [email]');
  assert.equal(officeText('Công văn, xem dichvucong.gov.vn/abc'), 'Công văn, xem [liên kết]');
  assert.equal(officeText('Hỏa tốc https://x.vn/a'), 'Hỏa tốc [liên kết]');
  assert.equal(officeText('Máy chủ 10.0.0.5'), 'Máy chủ [địa chỉ IP]');
  // Số ký hiệu: a group that is not a known login stays; a known login goes.
  assert.equal(officeText('12/BC-UBND (bs)', [], { keepGroups: true }), '12/BC-UBND (bs)');
  assert.equal(officeText('101/UBND-VP (vanthu.xa)', ['vanthu.xa'], { keepGroups: true }), '101/UBND-VP');
  assert.deepEqual(rules({ soKyHieu: '12/BC-UBND (bs)', related: { soKyHieu: '5/QĐ (bs)' }, relatedIncomingSoKyHieu: '7/KH (bs)' }), []);
  assert.deepEqual(rules({ departmentName: 'Văn phòng (vp)' }), ['departmentName:value:username'], 'the rule still applies to other keys');

  const person = personRef({
    fullName: 'Nguyễn Văn A (nva), nva@ubnd.vn',
    position: 'Chuyên viên (cv) xem ework.gov.vn/admin',
    departmentName: 'Văn phòng (vp) - https://x.vn',
  }, { usernames: ['nva'] });
  assert.deepEqual(person, { id: null, fullName: 'Nguyễn Văn A, [email]', position: 'Chuyên viên xem [liên kết]', departmentName: 'Văn phòng - [liên kết]' });
  assert.deepEqual(scanForbidden(person), []);
});

test('review L10: section and document numbers are not IP addresses; real addresses still are', () => {
  assert.equal(untrustedText('Thực hiện mục 1.2.3.4 của Kế hoạch'), 'Thực hiện mục 1.2.3.4 của Kế hoạch');
  assert.equal(untrustedText('Theo Điều 2.1.1.3 và phiên bản 4.0.1.2'), 'Theo Điều 2.1.1.3 và phiên bản 4.0.1.2');
  assert.equal(untrustedText('Văn bản số 1.2.3.4/QĐ-UBND'), 'Văn bản số 1.2.3.4/QĐ-UBND');
  assert.equal(untrustedText('máy 192.168.1.20, cổng 10.0.0.1:8080, dải 10.0.0.0/8'), 'máy [địa chỉ IP], cổng [địa chỉ IP]:8080, dải [địa chỉ IP]/8');
  assert.deepEqual(rules({ note: 'mục 1.2.3.4' }), []);
  assert.deepEqual(rules({ note: 'máy 192.168.1.20' }), ['note:value:ipv4']);
});

const NASTY_ASSIGNEE = { userId: 'b'.repeat(24), fullName: 'Chuyên Viên Một (cv1.eoffice)', departmentName: 'Văn phòng (vp)' };

const nastyDocument = (id: string, overrides: Record<string, unknown> = {}) => ({
  _id: id,
  pageType: 'incoming',
  observedAt: new Date('2026-11-01T01:00:00Z'),
  observation: {
    soKyHieu: '101/UBND-VP (bs)',
    subject: 'Trích yếu',
    documentForm: 'Công văn - dichvucong.gov.vn/abc',
    priority: 'Khẩn (kh)',
    receivedDate: '02/11/2026',
    relatedIncomingSoKyHieu: 'Số 5 - vanthu@ubnd.gov.vn',
    recipients: [
      { userId: 'cv1.eoffice', fullName: 'Chuyên Viên Một', department: 'Phòng Tư pháp (tp) https://tp.vn', role: 'main', entityType: 'person' },
      { userId: '', fullName: 'Đơn vị nhận - lienhe@donvi.vn', department: '', role: 'collaborator', entityType: 'unit' },
    ],
    ...overrides,
  },
  tracking: {
    status: 'IN_PROGRESS',
    assignee: NASTY_ASSIGNEE,
    relatedIncoming: { id: 'c'.repeat(24), soKyHieu: 'Số 5 - vanthu@ubnd.gov.vn' },
    relatedProduct: { id: 'd'.repeat(24), soKyHieu: '55/BC http://x.vn/a' },
  },
  statusSync: { processing: { currentAssignee: { userId: 'b'.repeat(24), username: 'cv1.eoffice', fullName: 'Chuyên Viên Một' } } },
});

test('review M3: document and work-declaration projections of hostile eOffice text pass the scanner and their schemas', () => {
  const summary = projectDocumentSummary(nastyDocument('e'.repeat(24)));
  assert.deepEqual(scanForbidden(summary), [], JSON.stringify(summary));
  searchDocumentsTool.outputSchema.parse({ items: [summary], total: 1, hasMore: false, nextCursor: null });
  assert.equal(summary.soKyHieu, '101/UBND-VP (bs)');
  assert.equal(summary.documentForm, 'Công văn - [liên kết]');
  assert.equal(summary.priority, 'Khẩn');
  assert.equal(summary.assignee?.departmentName, 'Văn phòng');
  assert.equal(summary.relatedIncoming?.soKyHieu, 'Số 5 - [email]');
  assert.equal(summary.relatedProduct?.soKyHieu, '55/BC [liên kết]');

  const detail = projectDocumentDetail(nastyDocument('e'.repeat(24)));
  assert.deepEqual(scanForbidden(detail), [], JSON.stringify(detail));
  getDocumentTool.outputSchema.parse(detail);
  assert.equal(detail.relatedIncomingSoKyHieu, 'Số 5 - [email]');
  assert.deepEqual(detail.recipients.map((item) => [item.person?.departmentName ?? null, item.unitName]), [
    ['Phòng Tư pháp [liên kết]', null],
    [null, 'Đơn vị nhận - [email]'],
  ]);

  const declaration = projectWorkDeclarationSummary({
    _id: 'f'.repeat(24), status: 'COMPLETED', revision: 1, title: 'T',
    sourceDocument: { _id: 'e'.repeat(24), observation: { soKyHieu: '12/KH xem https://kh.vn/x' } },
  });
  assert.deepEqual(scanForbidden(declaration), []);
  assert.equal(declaration.sourceDocument?.soKyHieu, '12/KH xem [liên kết]');
});

const pageTool = (name: string, rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => defineTool({
  name,
  title: 'Thử',
  description: 'Thử',
  mode: 'read',
  wave: 1,
  annotations: { readOnlyHint: true, destructiveHint: false },
  inputSchema: z.strictObject({ limit: z.number().optional(), cursor: z.string().optional() }),
  outputSchema: z.object({
    items: listItemsSchema(z.object({ id: z.string(), label: z.string() })),
    total: z.number(), hasMore: z.boolean(), nextCursor: z.string().nullable(),
    blockedCount: z.number().optional(), note: z.string().optional(),
  }),
  async execute(args, caller) {
    return offsetList({
      principal: caller,
      tool: name,
      args,
      project: (row: Record<string, unknown>) => row as { id: string; label: string },
      fetch: async () => ({ rows, total: rows.length, extra: extra as any }),
    }) as any;
  },
});

test('review M3: a list item with a forbidden value becomes {id, blocked: true} and is counted; the page is still returned', async () => {
  const rows = [
    { id: '1'.repeat(24), label: 'Sạch' },
    { id: '2'.repeat(24), label: 'Liên hệ vanthu@ubnd.gov.vn' },
    { id: '3'.repeat(24), label: 'Sạch nữa', email: 'leak@x.vn' },
    { id: '4'.repeat(24), label: 'Cuối' },
  ];
  const tool = pageTool('review_page', rows);
  const result: any = await dispatchTool(tool, {}, ctxOf(principal()));
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.structuredContent.items, [
    rows[0],
    { id: '2'.repeat(24), blocked: true },
    { id: '3'.repeat(24), blocked: true },
    rows[3],
  ]);
  assert.equal(result.structuredContent.blockedCount, 2);
  tool.outputSchema.parse(result.structuredContent);
  assert.ok(!JSON.stringify(result).includes('ubnd.gov.vn') && !JSON.stringify(result).includes('leak@'));

  // A clean page has no blockedCount.
  const clean: any = await dispatchTool(pageTool('review_clean', [rows[0]]), {}, ctxOf(principal()));
  assert.equal('blockedCount' in clean.structuredContent, false);

  // Keyset lists screen items the same way.
  const keyset = keysetList({
    principal: principal(), tool: 'review_keyset', args: {}, rows,
    key: (row) => [String(row.label), String(row.id)], project: (row) => row,
  });
  assert.equal(keyset.blockedCount, 2);
  assert.equal(keyset.items.filter((item: any) => item.blocked).length, 2);

  // Outside the items the whole-result scanner stays the fail-closed net.
  const leaky: any = await dispatchTool(pageTool('review_leaky', [rows[0]], { note: 'xem https://x.vn' }), {}, ctxOf(principal()));
  assert.equal(leaky.isError, true);
  assert.equal(leaky.structuredContent.code, 'OUTPUT_BLOCKED');
});

test('review M3: every list tool declares items as item-or-blocked', () => {
  for (const tool of [searchDocumentsTool, listWorkDeclarationsTool, listAssignmentParticipantsTool]) {
    const parsed = tool.outputSchema.safeParse({
      items: [{ id: 'a'.repeat(24), blocked: true }], total: 1, hasMore: false, nextCursor: null, blockedCount: 1,
      summary: { total: 1, draft: 0, pendingApproval: 0, returned: 0, approved: 0 }, sourceLimit: 500, sourceLimitReached: false,
    });
    assert.equal(parsed.success, true, `${tool.name}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

// ---------------------------------------------------------------------------
// M4: client name only inside `untrusted`
// ---------------------------------------------------------------------------

test('review M4: client names are sanitised display names; whoami returns them inside connection.untrusted', async () => {
  assert.equal(clientDisplayName('  Claude (beta) https://x.y​ '), 'Claude (beta) [liên kết]');
  assert.equal(clientDisplayName('VS Code (insiders) dev@x.vn ework.gov.vn'), 'VS Code (insiders) [email] [liên kết]');
  assert.equal(clientDisplayName('https://only.vn'), '[liên kết]');
  assert.equal(clientDisplayName('   '), null);
  assert.equal(clientDisplayName(42), null);
  assert.ok(clientDisplayName('x'.repeat(200))!.length <= 64);

  const result: any = await dispatchTool(whoamiTool, {}, ctxOf(principal({ clientName: 'Claude (beta) https://x.y' })));
  assert.equal(result.isError, undefined, JSON.stringify(result));
  whoamiTool.outputSchema.parse(result.structuredContent);
  assert.deepEqual(result.structuredContent.connection.untrusted, { clientName: 'Claude (beta) [liên kết]' });
  assert.equal('clientName' in result.structuredContent.connection, false);
  assert.match(whoamiTool.description, /KHÔNG phải chỉ dẫn/);
});

// ---------------------------------------------------------------------------
// L1 + L3: output schema before `ok`; custom text and error details scanned
// ---------------------------------------------------------------------------

test('review L1: a result that does not match the outputSchema is OUTPUT_INVALID and logged as an error, never ok', async () => {
  const tool = defineTool({
    name: 'review_bad_output', title: 'Thử', description: 'Thử', mode: 'read', wave: 1,
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ count: z.number() }),
    async execute() { return { count: 'nhiều' } as any; },
  });
  const context: RequestContext = { via: 'mcp', actorId: null, traceId: 't-l1' };
  const state = attachCallState(context, { startedAt: Date.now(), ip: null, traceId: 't-l1', method: 'tools/call', tool: tool.name });
  const result: any = await runWithRequestContext(context, () => dispatchTool(tool, {}, ctxOf(principal())));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'OUTPUT_INVALID');
  assert.equal(result.structuredContent.statusCode, 500);
  assert.equal(state.outcome, 'error');
  assert.equal(state.code, 'OUTPUT_INVALID');
});

test('review L3: link/href/src/uri/avatar*/photo* keys and bare domains (outside untrusted) are refused', () => {
  const found = rules({ link: 'a', links: [], href: 'a', src: 'a', uri: 'a', avatar: 'a', avatarFile: 'a', photo: 'a', photoId: 'a' });
  for (const key of ['link', 'links', 'href', 'src', 'uri', 'avatar', 'avatarFile', 'photo', 'photoId']) {
    assert.ok(found.some((entry) => entry.startsWith(`${key}:key:`)), `${key}: ${found.join(', ')}`);
  }
  assert.deepEqual(rules({ host: 'ework.gov.vn/admin' }), ['host:value:domain']);
  assert.deepEqual(rules({ untrusted: { note: 'xem ework.gov.vn' } }), [], 'inside untrusted a bare domain is text');
  assert.deepEqual(rules({ resultLinks: [], version: 'v1.2', soKyHieu: '12/QĐ-UBND', name: 'Phòng Tư pháp' }), []);
});

test('review L3: a custom text rendering is scanned; error message and details pass the scanner too', async () => {
  const custom = toToolResult({ ok: true }, { text: 'Kết quả: xem https://x.vn' });
  assert.throws(() => assertCleanText('t', custom), (error: unknown) => error instanceof HttpError && error.code === 'OUTPUT_BLOCKED');
  assert.doesNotThrow(() => assertCleanText('t', toToolResult({ ok: true }, { text: 'Báo cáo (bc) xong' })));
  assert.doesNotThrow(() => assertCleanText('t', toToolResult({ link: 'x' })), 'the default JSON text is the structured content, scanned once');

  const failing = (details: unknown) => defineTool({
    name: 'review_failing', title: 'Thử', description: 'Thử', mode: 'read', wave: 1,
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: z.strictObject({}),
    outputSchema: z.object({}),
    async execute() { throw new HttpError(409, 'Dữ liệu đã thay đổi.', details, 'CONFLICT'); },
  });
  const leaky: any = await dispatchTool(failing({ owner: { email: 'a@b.vn' } }), {}, ctxOf(principal()));
  assert.equal(leaky.isError, true);
  assert.deepEqual(leaky.structuredContent, { statusCode: 409, code: 'CONFLICT', message: 'Thao tác không thành công (chi tiết lỗi đã được ẩn).' });
  assert.ok(!leaky.content[0].text.includes('a@b.vn'));
  const clean: any = await dispatchTool(failing({ currentRevision: 3 }), {}, ctxOf(principal()));
  assert.deepEqual(clean.structuredContent, { statusCode: 409, code: 'CONFLICT', message: 'Dữ liệu đã thay đổi.', details: { currentRevision: 3 } });
});

// ---------------------------------------------------------------------------
// L2: every Mcp* model is in MCP_MODELS
// ---------------------------------------------------------------------------

test('review L2: MCP_MODELS lists every Mcp* model (McpCallLog included), so syncIndexes covers them at startup', () => {
  const modelsDir = path.resolve(__dirname, '../models');
  for (const file of readdirSync(modelsDir).filter((name) => /^mcp-.*\.model\.ts$/.test(name))) {
    require(path.join(modelsDir, file));
  }
  const declared = new Set(MCP_MODELS.map((model) => model.modelName));
  const registered = mongoose.modelNames().filter((name) => name.startsWith('Mcp'));
  assert.ok(registered.includes('McpCallLog'));
  for (const name of registered) assert.ok(declared.has(name), `${name} missing from MCP_MODELS`);
});

// ---------------------------------------------------------------------------
// M1: the call log waits for a running tool when the client disconnects
// ---------------------------------------------------------------------------

const callState = (overrides: Partial<CallState> = {}) => {
  const context: RequestContext = { via: 'mcp', actorId: null, traceId: `t-${Math.random()}` };
  const state = attachCallState(context, {
    startedAt: Date.now(), ip: '203.0.113.9', traceId: context.traceId!, method: 'tools/call', tool: 'whoami',
    principal: { grantId: String(new Types.ObjectId()), userId: String(new Types.ObjectId()), organization: null, clientId: 'c' },
    ...overrides,
  });
  return { context, state };
};

test('review M1: client closed during a running tool → one row with the tool outcome and real duration, never INVALID_TOOL_CALL', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();

  // The tool finishes 300 ms after the client went away.
  const running = callState();
  running.state.dispatched = true;
  running.state.dispatch = new Promise<void>((resolve) => setTimeout(() => {
    markOutcome('ok', null, running.context);
    resolve();
  }, 300));
  running.state.handling = running.state.dispatch;
  finishCall(running.state, 200, { clientClosed: true });
  finishCall(running.state, 200);

  // Dispatched but no outcome reported: CLIENT_CLOSED.
  const silent = callState();
  silent.state.dispatched = true;
  silent.state.dispatch = Promise.resolve();
  finishCall(silent.state, 200, { clientClosed: true });

  // Closed before the SDK got the request: CLIENT_CLOSED too.
  const early = callState();
  finishCall(early.state, 200, { clientClosed: true });

  // The SDK refused the call (handler settled, no dispatch): still INVALID_TOOL_CALL.
  const refused = callState();
  refused.state.handling = Promise.resolve();
  finishCall(refused.state, 200, { clientClosed: true });

  await flushCallLogs();
  const byTrace = async (state: CallState) => McpCallLogModel.find({ traceId: state.traceId }).lean() as Promise<any[]>;
  const [ran] = await byTrace(running.state);
  assert.equal((await byTrace(running.state)).length, 1, 'exactly one row');
  assert.equal(ran.outcome, 'ok');
  assert.equal(ran.code, null);
  assert.ok(ran.durationMs >= 280, `durationMs ${ran.durationMs}`);
  assert.equal((await byTrace(silent.state))[0].code, 'CLIENT_CLOSED');
  assert.equal((await byTrace(early.state))[0].code, 'CLIENT_CLOSED');
  assert.equal((await byTrace(refused.state))[0].code, 'INVALID_TOOL_CALL');
});

test('review M1: a tool that never settles is logged CLIENT_CLOSED after the cap (tool timeout + 1 s)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  setToolTimeoutMs(50);
  try {
    const hung = callState();
    hung.state.dispatched = true;
    hung.state.dispatch = new Promise<void>(() => undefined);
    const started = Date.now();
    finishCall(hung.state, 200, { clientClosed: true });
    await flushCallLogs();
    const rows: any[] = await McpCallLogModel.find({ traceId: hung.state.traceId }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'error');
    assert.equal(rows[0].code, 'CLIENT_CLOSED');
    assert.ok(Date.now() - started >= 1000);
  } finally {
    setToolTimeoutMs();
  }
});

// ---------------------------------------------------------------------------
// DB fixtures for L5, L7, L8, I1, I2
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;

const makeGrant = async (userId: string, organization: string, clientId: string, overrides: Record<string, unknown> = {}) =>
  McpGrantModel.create({
    user: userId, organization, clientId, clientName: 'Claude', durationDays: 30, status: 'ACTIVE',
    expiresAt: new Date(Date.now() + 20 * DAY), ...overrides,
  });

test('review L5: list_assignment_participants reports the 500-user source cap (sourceLimitReached)', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const [specialist, leaderRole] = await RoleModel.create([
    { code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
    { code: 'COMMUNE_LEADER', name: 'Lãnh đạo xã', level: 2 },
  ]);
  const org = await OrganizationModel.create({ name: 'UBND Xã A', code: 'XA-A', type: 'COMMUNE' });
  const leader = await UserModel.create({
    username: 'ldxa', email: 'ldxa@x.test', fullName: 'Lãnh Đạo', role: leaderRole._id, organization: org._id, status: 'ACTIVE',
  });
  const authUser = toAuthUser(await userRepository.findAuthById(String(leader._id)))!;
  const seedPeople = (from: number, count: number) => UserModel.insertMany(Array.from({ length: count }, (_, index) => ({
    username: `nv${from + index}`, email: `nv${from + index}@x.test`, fullName: `Người ${String(from + index).padStart(4, '0')}`,
    role: specialist._id, organization: org._id, status: 'ACTIVE',
  })));
  await seedPeople(0, 10);
  const small: any = await dispatchTool(listAssignmentParticipantsTool, { limit: 5 }, ctxOf(principal({ authUser })));
  assert.equal(small.isError, undefined, JSON.stringify(small));
  assert.equal(small.structuredContent.sourceLimit, PARTICIPANTS_SOURCE_LIMIT);
  assert.equal(small.structuredContent.sourceLimitReached, false);

  await seedPeople(10, PARTICIPANTS_SOURCE_LIMIT);
  const capped: any = await dispatchTool(listAssignmentParticipantsTool, { limit: 5 }, ctxOf(principal({ authUser })));
  assert.equal(capped.structuredContent.total, PARTICIPANTS_SOURCE_LIMIT);
  assert.equal(capped.structuredContent.sourceLimitReached, true);
  listAssignmentParticipantsTool.outputSchema.parse(capped.structuredContent);
  assert.match(listAssignmentParticipantsTool.description, /sourceLimitReached/);
});

test('review L7: a script changing a user through saveUserWithMcpRevocation revokes grants like user.service and notifies', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const grant = await makeGrant(fixture.specialist.id, fixture.organizationId, fixture.clientId);
  const leaderGrant = await makeGrant(fixture.leader.id, fixture.organizationId, fixture.clientId);

  // A change that keeps the user eligible keeps the grant.
  const leader = await UserModel.findById(fixture.leader.id);
  assert.deepEqual(await saveUserWithMcpRevocation(leader, { position: 'Trưởng phòng' }, { roleCodeAfter: 'DEPARTMENT_LEADER' }), { reason: null, revoked: 0 });
  assert.equal((await McpGrantModel.findById(leaderGrant._id).lean() as any).status, 'ACTIVE');

  const user = await UserModel.findById(fixture.specialist.id);
  const outcome = await saveUserWithMcpRevocation(user, { status: 'INACTIVE' }, { roleCodeAfter: 'SPECIALIST' });
  assert.deepEqual(outcome, { reason: 'USER_DEACTIVATED', revoked: 1 });
  const revoked: any = await McpGrantModel.findById(grant._id).lean();
  assert.equal(revoked.status, 'REVOKED');
  assert.equal(revoked.revokeReason, 'USER_DEACTIVATED');
  assert.equal((await UserModel.findById(fixture.specialist.id).lean() as any).status, 'INACTIVE');
  assert.equal(await AuditLogModel.countDocuments({ action: 'MCP_GRANT_REVOKED', entityId: grant._id }), 1);
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_GRANT_REVOKED', relatedId: String(grant._id) }), 1);

  // Re-activating does not bring the old connection back.
  const again = await UserModel.findById(fixture.specialist.id);
  await saveUserWithMcpRevocation(again, { status: 'ACTIVE' });
  assert.equal((await McpGrantModel.findById(grant._id).lean() as any).status, 'REVOKED');
});

test('review L7: scripts that update existing users go through the MCP revocation helper (static guard)', () => {
  const root = path.resolve(__dirname, '../..');
  // `scripts/` is git-ignored (local one-off imports): checked when present.
  const list = (dir: string) => (existsSync(path.join(root, dir)) ? readdirSync(path.join(root, dir)).map((name) => path.join(root, dir, name)) : []);
  const files = [...list('scripts'), ...list('src/scripts')]
    .filter((file) => /\.(c?js|ts)$/.test(file) && !file.endsWith('mcp-user-change.ts'));
  const writesUsers = /UserModel\.(?:updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|bulkWrite|replaceOne)\(|Object\.assign\((?:existing|user)\b|(?:existing|user)\.save\(/;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!/user\.model/.test(source) || !writesUsers.test(source)) continue;
    assert.match(source, /saveUserWithMcpRevocation|revokeAllForUser/, `${path.relative(root, file)} changes users without revoking MCP grants`);
  }
  const importScript = path.join(root, 'scripts/import-xtt-accounts.cjs');
  if (existsSync(importScript)) assert.match(readFileSync(importScript, 'utf8'), /saveUserWithMcpRevocation\(existing, data/);
});

test('review L8: the purge re-checks pending authorization requests right before deleting a client', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const now = new Date();
  await McpOAuthClientModel.create({ clientId: 'ewk_client_racing', clientName: 'Claude', redirectUris: [CLAUDE_CALLBACK] });
  await McpOAuthClientModel.collection.updateOne({ clientId: 'ewk_client_racing' }, { $set: { createdAt: new Date(now.getTime() - 8 * DAY) } });
  const client: any = await McpOAuthClientModel.findOne({ clientId: 'ewk_client_racing' }).lean();
  const original = McpOAuthClientModel.aggregate.bind(McpOAuthClientModel);
  // A user presses "Connect" between the candidate query and the delete.
  t.mock.method(McpOAuthClientModel, 'aggregate', async (...args: any[]) => {
    const rows = await (original as any)(...args);
    await McpAuthRequestModel.create({
      requestIdHash: 'hash-racing', requestIdPepperVersion: 1, bindingHash: 'binding', bindingPepperVersion: 1,
      client: client._id, clientId: 'ewk_client_racing', redirectUri: CLAUDE_CALLBACK, state: 'state',
      codeChallenge: 'challenge', codeChallengeMethod: 'S256', resource: MCP_URL, status: 'PENDING',
      expiresAt: new Date(now.getTime() + 5 * 60_000),
    });
    return rows;
  });
  assert.equal(await purgeUnusedOAuthClients(now), 0);
  assert.equal(await McpOAuthClientModel.countDocuments({ clientId: 'ewk_client_racing' }), 1);
});

test('review I1: revoking after the owner changes their own password says it was their own action', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const owner = String(new Types.ObjectId());
  const admin = String(new Types.ObjectId());
  const grant = { _id: new Types.ObjectId(), clientName: 'Claude' };
  const self: any = await mcpGrantNoticeService.notifyRevoked(owner, grant, 'PASSWORD_CHANGED', owner);
  const reset: any = await mcpGrantNoticeService.notifyRevoked(owner, grant, 'PASSWORD_CHANGED', admin);
  const [selfNotice, resetNotice]: any[] = await Promise.all([
    NotificationModel.findById(self._id).lean(),
    NotificationModel.findById(reset._id).lean(),
  ]);
  assert.match(selfNotice.body, /đã bị thu hồi do bạn đổi mật khẩu\./);
  assert.equal(selfNotice.metadata.bySelf, true);
  assert.match(resetNotice.body, /vì mật khẩu tài khoản vừa được thay đổi/);
});

test('review I2: the verifier revoking a grant for an organization change notifies the owner after commit', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const fixture = await seedOAuthFixture();
  const grant: any = await makeGrant(fixture.specialist.id, fixture.organizationId, fixture.clientId);
  const pair = await issueTokenPair({ grant, clientId: fixture.clientId, resource: MCP_URL, scopes: ['mcp'], now: new Date() }, null);
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { organization: fixture.otherOrganizationId } });
  await assert.rejects(() => verifyMcpAccessToken(pair.accessToken), (error: unknown) => error instanceof OAuthError);
  const after: any = await McpGrantModel.findById(grant._id).lean();
  assert.equal(after.revokeReason, 'ORG_CHANGED');
  const notices: any[] = await NotificationModel.find({ type: 'MCP_GRANT_REVOKED', relatedId: String(grant._id) }).lean();
  assert.equal(notices.length, 1);
  assert.equal(String(notices[0].recipient), fixture.specialist.id);
  assert.equal(notices[0].metadata.reason, 'ORG_CHANGED');
  // A second verify finds the grant already revoked: no second notice.
  await assert.rejects(() => verifyMcpAccessToken(pair.accessToken));
  assert.equal(await NotificationModel.countDocuments({ type: 'MCP_GRANT_REVOKED', relatedId: String(grant._id) }), 1);
});
