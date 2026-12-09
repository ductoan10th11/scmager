import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { parseAllowedOrigins, parseMcpWave } from '../configs/mcp';
import { ROLE_CODES } from '../models/enums';
import { toVietnamIso } from '../mcp/dates';
import { createMcpRouter, rateScopeFor } from '../mcp/router';
import { TOOL_REGISTRY, validateRegistry, visibleTools, type ToolDefinition } from '../mcp/registry';
import { toToolError, toToolResult, withToolTimeout, MAX_RESULT_BYTES } from '../mcp/result';
import {
  SERVICE_READINESS,
  assertWaveGate,
  checkWaveGate,
  defaultTestExists,
  type ServiceReadiness,
} from '../mcp/service-readiness';
import { redactArgs, REDACTED } from '../mcp/call-log';
import { HttpError } from '../utils/http-error';
import { SAMPLE_READINESS, SAMPLE_TOOLS } from './helpers/mcp-write-samples';

// Story 8.8: static registry (AD-40), wave gate (AD-57), result envelope
// (AD-56) and tool errors (AD-50).

/** Approved `tools/list` per role for wave 1 so far; a new tool turns this red until reviewed (8.BL-INT-001). */
/** A supervisor keeps a specialist's own tools (I3) and has the leader tools (I2). */
const ownsSpecialistTools = (code: string) => code === 'SPECIALIST' || code === 'SUPERVISOR';
const toolsFor = (code: string) => [
  'whoami', 'search_documents', 'get_document', 'list_work_declarations', 'get_work_declaration', 'list_assignment_participants',
  // Story 8.10; role-gated tools appear only for roles whose service allows them.
  'get_dashboard_summary', 'get_workload', 'get_deadlines',
  ...(code === 'SPECIALIST' ? [] : ['get_overdue_report', 'get_late_assignments']),
  ...(ownsSpecialistTools(code) ? ['get_my_timesheet'] : []),
  ...(code === 'DEPARTMENT_LEADER' ? ['get_department_timesheets'] : []),
  'list_notifications', 'get_unread_count', 'list_result_links', 'resolve_result_link', 'get_kpi_overview',
  ...(code === 'SPECIALIST' ? [] : ['list_leadership_assessments']),
  'get_audit_trail',
  // Story 8.14: wave-1 direct writes for every MCP role.
  'create_my_work_declaration', 'update_my_work_declaration', 'reschedule_my_work_declaration', 'submit_my_work_declaration',
  'cancel_my_work_declaration', 'submit_my_completion', 'request_point_adjustment', 'cancel_point_adjustment',
  'mark_notification_read', 'mark_all_notifications_read',
  // Story 8.15: wave-1 confirm tools for leaders, and confirm_action with them (hidden from a specialist).
  ...(code === 'SPECIALIST' ? [] : [
    'assign_work_declaration', 'reschedule_work_declaration', 'cancel_work_declaration', 'approve_work_declaration',
    'return_work_declaration', 'forward_work_declaration', 'confirm_completion', 'return_completion',
    'approve_point_adjustment', 'reject_point_adjustment', 'forward_point_adjustment', 'confirm_action',
  ]),
];
const APPROVED_TOOLS_WAVE_1 = toolsFor('SPECIALIST');

/** Approved wave-2 additions per role (Epic 9): `tools/list` at MCP_WAVE=2 is the wave-1 list plus these (order-free). */
const wave2ToolsFor = (code: string): string[] => [
  // Story 9.6: leadership assessment for raters (confirm_action is already listed for them).
  ...(['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER'].includes(code) ? ['upsert_leadership_assessment'] : []),
  // Story 9.2: update_task for every role (a specialist edits their own product; confirm_action comes with it),
  // manual completion for leaders.
  'update_task', 'confirm_action',
  ...(code === 'SPECIALIST' ? [] : ['complete_task_manually', 'undo_manual_completion']),
  // Story 9.3: complaint / not-required requests (direct, own task), decisions for leaders.
  'request_complaint', 'cancel_complaint', 'cancel_not_required',
  ...(ownsSpecialistTools(code) ? ['request_not_required'] : []),
  ...(code === 'SPECIALIST' ? [] : ['decide_complaint', 'decide_not_required', 'discard_task', 'restore_task']),
  // Story 9.4: create_result_link for every role (own product), decisions for leaders.
  'create_result_link',
  ...(code === 'SPECIALIST' ? [] : ['approve_result_link', 'return_result_link', 'forward_result_link']),
  // Story 9.5: own timesheet for specialists (the only role the service lets keep one), review for department leaders.
  ...(ownsSpecialistTools(code) ? ['upsert_my_timesheet', 'add_my_timesheet_entry', 'submit_my_timesheet'] : []),
  ...(code === 'DEPARTMENT_LEADER' ? ['review_timesheet'] : []),
];
const APPROVED_WAVE_2_TOOLS = new Set(['OFFICE_CHIEF', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST'].flatMap(wave2ToolsFor).filter((name) => name !== 'confirm_action'));

const fakeTool = (overrides: Record<string, unknown>): ToolDefinition => ({
  name: 'fake_tool',
  title: 'Công cụ giả',
  description: 'Chỉ dùng trong test.',
  mode: 'read',
  wave: 1,
  annotations: { readOnlyHint: true, destructiveHint: false },
  inputSchema: z.strictObject({}),
  outputSchema: z.object({ ok: z.boolean() }),
  execute: async () => ({ ok: true }),
  ...overrides,
}) as unknown as ToolDefinition;

const writeTool = (overrides: Record<string, unknown> = {}) => fakeTool({
  name: 'approve_fake',
  mode: 'confirm',
  annotations: { readOnlyHint: false, destructiveHint: true },
  services: ['fakeService.approve'],
  ...overrides,
});

const PROVEN = { file: 'mcp-registry.test.ts', name: 'wave gate: a ready entry whose proving tests exist opens the gate' };

const readyEntry = (): ServiceReadiness => ({
  auditInRunMutation: { ready: true, test: PROVEN },
  previewRead: { ready: true, test: PROVEN },
  fingerprint: { ready: true, test: PROVEN },
  orgCheck: { ready: true, test: PROVEN },
});

test('registry: every tool passes the AD-40 structural rules; whoami is a wave-1 read tool', () => {
  assert.deepEqual(validateRegistry(TOOL_REGISTRY), []);
  for (const tool of TOOL_REGISTRY.filter((entry) => !['whoami', 'confirm_action'].includes(entry.name))) {
    // Story 8.14 direct tools are checked in mcp-write-tools.test.ts, Story 8.15 confirm tools in mcp-confirm-tools.test.ts.
    assert.ok(tool.services?.length ? ['direct', 'confirm'].includes(tool.mode) : tool.mode === 'read', tool.name);
    assert.equal(tool.wave, APPROVED_WAVE_2_TOOLS.has(tool.name) ? 2 : 1, tool.name);
    assert.equal(tool.ownRolePaths, undefined, `${tool.name} returns nobody's role`);
  }
  const whoami = TOOL_REGISTRY.find((tool) => tool.name === 'whoami')!;
  assert.equal(whoami.mode, 'read');
  assert.equal(whoami.wave, 1);
  assert.equal(whoami.title, 'Tôi là ai');
  assert.deepEqual({ readOnlyHint: whoami.annotations.readOnlyHint, destructiveHint: whoami.annotations.destructiveHint }, { readOnlyHint: true, destructiveHint: false });
});

test('registry: structural violations are reported (name, duplicates, modes vs annotations, schemas, write services)', () => {
  const problems = validateRegistry([
    fakeTool({ name: 'Bad-Name' }),
    fakeTool({ name: 'dup' }),
    fakeTool({ name: 'dup' }),
    fakeTool({ name: 'no_title', title: ' ' }),
    fakeTool({ name: 'read_writes', annotations: { readOnlyHint: false, destructiveHint: false } }),
    fakeTool({ name: 'confirm_soft', mode: 'confirm', annotations: { readOnlyHint: false, destructiveHint: false }, services: ['x'] }),
    fakeTool({ name: 'loose_input', inputSchema: z.object({}) }),
    fakeTool({ name: 'array_output', outputSchema: z.array(z.string()) as any }),
    fakeTool({ name: 'direct_no_service', mode: 'direct', annotations: { readOnlyHint: false, destructiveHint: false } }),
  ]);
  for (const expected of [
    /Bad-Name: name must be snake_case/,
    /dup: declared twice/,
    /no_title: missing title/,
    /read_writes: read tools need readOnlyHint true/,
    /confirm_soft: confirm tools need destructiveHint true/,
    /loose_input: inputSchema must be z.strictObject/,
    /array_output: outputSchema root must be an object/,
    /direct_no_service: write tools must name their service functions/,
  ]) {
    assert.ok(problems.some((problem) => expected.test(problem)), `${expected}: ${problems.join(' | ')}`);
  }
});

test('8.BL-INT-001: tools/list per role matches the approved wave-1 allowlist; wave-2 and role-restricted tools are hidden', () => {
  for (const code of ROLE_CODES.filter((role) => role !== 'ADMIN')) {
    const names = visibleTools({ role: { id: 'r', code, level: 1 } }, 1).map((tool) => tool.name);
    assert.deepEqual(names, toolsFor(code), code);
  }
  const extra = [
    ...TOOL_REGISTRY,
    fakeTool({ name: 'wave_two', wave: 2 }),
    fakeTool({ name: 'leaders_only', roles: ['COMMUNE_LEADER'] }),
  ];
  const specialist = { role: { id: 'r', code: 'SPECIALIST', level: 4 } };
  assert.deepEqual(visibleTools(specialist, 1, extra).map((tool) => tool.name), APPROVED_TOOLS_WAVE_1);
  assert.deepEqual(
    visibleTools(specialist, 2, extra).map((tool) => tool.name).sort(),
    [...new Set([...APPROVED_TOOLS_WAVE_1, ...wave2ToolsFor('SPECIALIST'), 'wave_two'])].sort(),
  );
  assert.deepEqual(visibleTools({ role: { id: 'r', code: 'COMMUNE_LEADER', level: 2 } }, 1, extra).map((tool) => tool.name), [...toolsFor('COMMUNE_LEADER'), 'leaders_only']);
  assert.deepEqual(visibleTools(null, 2, extra), []);
});

test('8.BL-INT-001 (wave 2): tools/list per role at MCP_WAVE=2 is the wave-1 allowlist plus the approved wave-2 tools', () => {
  for (const code of ROLE_CODES.filter((role) => role !== 'ADMIN')) {
    const names = visibleTools({ role: { id: 'r', code, level: 1 } }, 2).map((tool) => tool.name);
    assert.deepEqual([...names].sort(), [...new Set([...toolsFor(code), ...wave2ToolsFor(code)])].sort(), code);
  }
});

test('wave gate: the real registry and readiness map pass for wave 1 and wave 2', () => {
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 1), []);
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 2), []);
  assert.doesNotThrow(() => assertWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 1));
});

test('wave gate: a ready entry whose proving tests exist opens the gate', () => {
  assert.deepEqual(checkWaveGate([writeTool()], { 'fakeService.approve': readyEntry() }, 1), []);
  assert.equal(defaultTestExists(PROVEN), true, 'this test file and title are found on disk');
});

test('wave gate: missing entry, an item not ready, or a missing proving test refuses the registry (startup fails)', () => {
  const missing = checkWaveGate([writeTool()], {}, 1);
  assert.match(missing.join('\n'), /fakeService\.approve has no readiness entry/);

  const notReady = readyEntry();
  notReady.fingerprint = { ...notReady.fingerprint, ready: false };
  assert.match(checkWaveGate([writeTool()], { 'fakeService.approve': notReady }, 1).join('\n'), /fakeService\.approve\.fingerprint is not ready/);

  const ghost = readyEntry();
  ghost.orgCheck = { ready: true, test: { file: 'mcp-registry.test.ts', name: ['a test', 'never written'].join(' that was ') } };
  assert.match(checkWaveGate([writeTool()], { 'fakeService.approve': ghost }, 1).join('\n'), /orgCheck names a missing test/);

  const noFile = readyEntry();
  noFile.previewRead = { ready: true, test: { file: 'does-not-exist.test.ts', name: 'x' } };
  assert.match(checkWaveGate([writeTool()], { 'fakeService.approve': noFile }, 1).join('\n'), /previewRead names a missing test/);

  const escape = readyEntry();
  escape.auditInRunMutation = { ready: true, test: { file: '../app.ts', name: 'app' } };
  assert.match(checkWaveGate([writeTool()], { 'fakeService.approve': escape }, 1).join('\n'), /auditInRunMutation names a missing test/);

  assert.throws(() => assertWaveGate([writeTool()], {}, 1), /MCP wave gate refused MCP_WAVE=1/);
  // A fake `testExists` is honoured, and read tools are never gated.
  assert.deepEqual(checkWaveGate([writeTool()], { 'fakeService.approve': ghost }, 1, () => true), []);
  assert.deepEqual(checkWaveGate([fakeTool({})], {}, 1), []);
});

test('wave gate: API startup (createMcpRouter) fails on a refused gate or an invalid registry', () => {
  // A refused gate stops startup while MCP is enabled; with MCP off it only warns (review L8, see mcp-write-infra.test.ts).
  assert.throws(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: {}, env: { MCP_ENABLED: 'true' } }), /MCP wave gate refused/);
  assert.throws(() => createMcpRouter({ tools: [fakeTool({ name: 'Bad Name' })] }), /MCP tool registry is invalid/);
  assert.throws(() => createMcpRouter({ tools: [writeTool()], readiness: { 'fakeService.approve': readyEntry() } }), /confirm tools must declare preview/);
  assert.doesNotThrow(() => createMcpRouter({ tools: SAMPLE_TOOLS, readiness: SAMPLE_READINESS }));
  assert.doesNotThrow(() => createMcpRouter());
});

test('wave gate: a wave-2 write tool is checked only when MCP_WAVE=2', () => {
  const tool = writeTool({ wave: 2 });
  assert.deepEqual(checkWaveGate([tool], {}, 1), []);
  assert.match(checkWaveGate([tool], {}, 2).join('\n'), /no readiness entry/);
});

test('config: MCP_WAVE and MCP_ALLOWED_ORIGINS are validated', () => {
  assert.equal(parseMcpWave(undefined), 1);
  assert.equal(parseMcpWave('2'), 2);
  for (const bad of ['0', '3', 'true', '1.5']) assert.throws(() => parseMcpWave(bad), /MCP_WAVE/);
  assert.deepEqual(parseAllowedOrigins(undefined), []);
  assert.deepEqual(parseAllowedOrigins('https://Claude.ai, https://claude.com/'), ['https://claude.ai', 'https://claude.com']);
  for (const bad of ['claude.ai', 'https://claude.ai/path', 'ftp://x.example', 'https://claude.ai?x=1']) {
    assert.throws(() => parseAllowedOrigins(bad), /MCP_ALLOWED_ORIGINS/, bad);
  }
});

test('rate scope: tools/call by registry mode, known notifications in grant-notify, any other id-less message as a read (review M2)', () => {
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } }), 'grant-read');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'not_registered' } }), 'grant-read');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'confirm_action' } }), 'grant-confirm');
  // Story 8.13: direct tools and confirm-mode previews are writes; only confirm_action uses grant-confirm.
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sample_rename_my_note' } }, SAMPLE_TOOLS), 'grant-write');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sample_approve_note' } }, SAMPLE_TOOLS), 'grant-write');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 'grant-read');
  for (const method of ['notifications/initialized', 'notifications/cancelled', 'notifications/progress', 'notifications/roots/list_changed']) {
    assert.equal(rateScopeFor({ jsonrpc: '2.0', method }), 'grant-notify', method);
  }
  // An id-less request is not a free notification: it counts as a read.
  assert.equal(rateScopeFor({ jsonrpc: '2.0', method: 'tools/list' }), 'grant-read');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', method: 'notifications/unknown' }), 'grant-read');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: null, method: 'resources/list' }), 'grant-read');
  assert.equal(rateScopeFor({ jsonrpc: '2.0', id: 3, method: 'notifications/initialized' }), 'grant-read', 'with an id it is a request');
  assert.equal(rateScopeFor(undefined), 'grant-read');
});

test('result envelope: structured content + text, untrusted strings truncated first, ids never cut, oversize refused', () => {
  const small = toToolResult({ id: 'abc', untrusted: { summary: 'ngắn' } });
  assert.deepEqual(small.structuredContent, { id: 'abc', untrusted: { summary: 'ngắn' } });
  assert.equal((small.content[0] as any).text, JSON.stringify(small.structuredContent));

  const id = 'a'.repeat(24);
  const big = toToolResult({ items: [{ id, untrusted: { summary: 'x'.repeat(400_000) } }], nextCursor: 'c'.repeat(100) });
  const item = (big.structuredContent as any).items[0];
  assert.equal(item.id, id);
  assert.equal(item.truncated, true);
  assert.ok(item.untrusted.summary.length < 400_000);
  assert.equal((big.structuredContent as any).nextCursor, 'c'.repeat(100));
  assert.ok(Buffer.byteLength(JSON.stringify(big.structuredContent)) <= MAX_RESULT_BYTES);

  assert.throws(() => toToolResult({ ids: Array.from({ length: 20_000 }, (_, index) => `id-${index}-${'z'.repeat(10)}`) }), (error: unknown) =>
    error instanceof HttpError && error.statusCode === 413 && error.code === 'RESULT_TOO_LARGE');
});

test('tool errors use toErrorShape: isError with {statusCode, code, message}; unexpected errors hide details', async () => {
  const known = toToolError(new HttpError(404, 'Không tìm thấy.', undefined, 'NOT_FOUND')).result;
  assert.equal(known.isError, true);
  assert.deepEqual(known.structuredContent, { statusCode: 404, code: 'NOT_FOUND', message: 'Không tìm thấy.' });
  const duplicate = toToolError(Object.assign(new Error('E11000 duplicate key'), { code: 11000 })).result;
  assert.equal((duplicate.structuredContent as any).statusCode, 409);
  const crash = toToolError(new Error('secret stack detail')).result;
  assert.deepEqual(crash.structuredContent, { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  assert.ok(!JSON.stringify(crash).includes('secret'));

  await assert.rejects(withToolTimeout(new Promise((resolve) => setTimeout(resolve, 300)), 20), (error: unknown) =>
    error instanceof HttpError && error.statusCode === 504 && error.code === 'TOOL_TIMEOUT');
  assert.equal(await withToolTimeout(Promise.resolve(7), 1000), 7);
});

test('call log arguments: declared keys redacted at any depth; oversized arguments replaced', () => {
  assert.deepEqual(redactArgs({ title: 'a', note: 'b', nested: [{ note: 'c' }] }, ['note']), {
    title: 'a', note: REDACTED, nested: [{ note: REDACTED }],
  });
  assert.deepEqual(redactArgs({ blob: 'x'.repeat(5000) }), { truncated: true });
  assert.equal(redactArgs(null), null);
  assert.equal(redactArgs(['a']), null);
});

test('dates: outputs are ISO 8601 with +07:00', () => {
  assert.equal(toVietnamIso('2026-12-03T02:15:00.000Z'), '2026-12-03T09:15:00+07:00');
  assert.equal(toVietnamIso('2026-12-31T20:00:00Z'), '2027-01-01T03:00:00+07:00');
  assert.equal(toVietnamIso(null), null);
  assert.equal(toVietnamIso('not a date'), null);
});
