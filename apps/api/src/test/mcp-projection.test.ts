import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.MCP_CURSOR_SECRET = 'mcp-projection-test-cursor-secret-0123456789';

import { decodeCursor, encodeCursor, filterHash, fitPage, servicePage } from '../mcp/cursor';
import { keysetList, offsetList } from '../mcp/list';
import { assertCleanOutput, cleanPersonName, personRef, scanForbidden } from '../mcp/projection';
import { MAX_RESULT_BYTES, toToolResult } from '../mcp/result';
import { dispatchTool } from '../mcp/server';
import { defineTool, type ToolPrincipal } from '../mcp/tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedText } from '../mcp/untrusted';
import { HttpError } from '../utils/http-error';

// Story 8.9: deny scanner (8.RG-UNIT-001), PersonRef, untrusted text,
// signed cursor (8.RG-UNIT-005) and the 256 KB page fitting (8.RG-INT-004).

const principal = (id = 'a'.repeat(24)): ToolPrincipal => ({
  authUser: {
    id,
    email: 'caller@example.test',
    username: 'caller',
    fullName: 'Người gọi',
    position: null,
    role: { id: 'r', code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
    organization: 'b'.repeat(24),
    department: null,
    status: 'ACTIVE',
  },
  grantId: 'g',
  clientId: 'c',
  clientName: 'Claude',
  grantExpiresAt: new Date().toISOString(),
});

const rules = (value: unknown, options = {}) => scanForbidden(value, options).map((violation) => `${violation.path}:${violation.rule}`);

test('8.RG-UNIT-001 scanner: forbidden keys at any depth, in arrays and objects', () => {
  const forbidden = {
    email: 'x', username: 'x', phone: 'x', ipAddress: 'x', userAgent: 'x', cookie: 'x',
    passwordHash: 'x', secretHash: 'x', argsHash: 'x', accessToken: 'x', refresh_token: 'x',
    avatarUrl: 'x', sourceUrl: 'x', fileUrl: 'x', url: 'x', filePath: 'x', connectorId: 'x', connector: 'x', role: 'x', _id: 'x',
  };
  const found = rules({ items: [{ nested: forbidden }] });
  for (const key of Object.keys(forbidden)) {
    assert.ok(found.some((entry) => entry.startsWith(`items[].nested.${key}:`)), `${key} not caught: ${found.join(', ')}`);
  }
});

test('8.RG-UNIT-001 scanner: allowed keys (confirmToken, nextCursor, ids) and the caller’s own role pass', () => {
  assert.deepEqual(rules({ confirmToken: 'abc', nextCursor: 'abc.def', id: 'a'.repeat(24), revision: 3, untrusted: { note: 'ngắn' } }), []);
  assert.deepEqual(rules({ role: { code: 'SPECIALIST' } }, { ownRolePaths: ['role'] }), []);
  assert.deepEqual(rules({ owner: { role: { code: 'SPECIALIST' } } }, { ownRolePaths: ['role'] }), ['owner.role:key:role'], 'only the declared path is the caller’s');
});

test('8.RG-UNIT-001 scanner: URL, email, IPv4, IPv6 (compressed and ::ffff:) values; dates and times are not IPs', () => {
  const bad = {
    a: 'xem https://dichvucong.gov.vn/abc', b: 'www.example.vn', c: 'lien he nva@ubnd.vn',
    d: 'máy 192.168.1.20', e: '2001:db8:85a3:0:0:8a2e:370:7334', f: 'fe80::1', g: '::1', h: '::ffff:10.0.0.1',
  };
  const found = rules(bad);
  for (const [key, rule] of Object.entries({ a: 'url', b: 'url', c: 'email', d: 'ipv4', e: 'ipv6', f: 'ipv6', g: 'ipv6', h: 'ipv6' })) {
    assert.ok(found.includes(`${key}:value:${rule}`), `${key} → ${rule}: ${found.join(', ')}`);
  }
  assert.deepEqual(rules({
    at: '2026-12-03T09:15:00+07:00', time: '08:30:00', version: 'v1.2', score: '1.5', symbol: '123/UBND-VP', date: '03.12.2026',
    name: 'Trưởng phòng (Phòng Tư pháp)', text: 'Báo cáo (lần 2)',
  }), []);
});

test('8.RG-UNIT-001 scanner: "Họ tên (username)" leaks outside untrusted; URL/email/IP are refused inside untrusted too', () => {
  assert.deepEqual(rules({ sender: { fullName: 'Nguyễn Văn A (nva.ubnd)' } }), ['sender.fullName:value:username']);
  assert.deepEqual(rules({ untrusted: { note: 'Báo cáo (bc)' } }), [], 'parenthesised words inside untrusted are text');
  assert.deepEqual(rules({ untrusted: { note: 'https://a.vn' } }), ['untrusted.note:value:url']);
});

test('8.RG-UNIT-001 scanner fails closed through the envelope: OUTPUT_BLOCKED result, logged paths, no value echoed', async () => {
  assert.throws(() => assertCleanOutput('t', { email: 'a@b.vn' }), (error: unknown) =>
    error instanceof HttpError && error.statusCode === 500 && error.code === 'OUTPUT_BLOCKED');

  const leaky = defineTool({
    name: 'leaky_tool', title: 'Rò rỉ', description: 'test', mode: 'read', wave: 1,
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: z.strictObject({}), outputSchema: z.object({ who: z.string() }),
    execute: async () => ({ who: 'Nguyễn Văn A <nva@ubnd.vn>' }),
  });
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    const result: any = await dispatchTool(leaky, {}, { http: { authInfo: { extra: principal() } } } as any);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'OUTPUT_BLOCKED');
    assert.ok(!JSON.stringify(result).includes('nva@ubnd.vn'));
  } finally {
    console.error = original;
  }
  const line = JSON.stringify(logged);
  assert.ok(line.includes('who') && line.includes('value:email'), line);
  assert.ok(!line.includes('nva@ubnd.vn'), 'the log names the path and rule, never the value');
});

test('personRef: populated user, bare id, tracking record; departmentName from populated department; no role/email/username', () => {
  const id = 'c'.repeat(24);
  assert.deepEqual(
    personRef({ _id: id, fullName: 'Trần B', position: 'Chuyên viên', department: { _id: 'd', name: 'Phòng Tư pháp' }, email: 'b@x.vn', username: 'tranb', role: 'r' } as any),
    { id, fullName: 'Trần B', position: 'Chuyên viên', departmentName: 'Phòng Tư pháp' },
  );
  assert.deepEqual(personRef(id), { id, fullName: '', position: null, departmentName: null });
  assert.deepEqual(personRef({ userId: '', fullName: 'Văn thư xã (vanthu.xa)', departmentName: '' }), { id: null, fullName: 'Văn thư xã', position: null, departmentName: null });
  assert.equal(personRef(null), null);
  assert.equal(personRef({ fullName: '' }), null);
  assert.equal(cleanPersonName('Nguyễn A (nva), Trần B (tranb1)'), 'Nguyễn A, Trần B');
  assert.equal(cleanPersonName('Trưởng phòng (Phòng Tư pháp)'), 'Trưởng phòng (Phòng Tư pháp)');
});

test('untrusted: URL/email/IP/known logins replaced, invisible and bidi characters removed; description note says data', () => {
  const zeroWidth = String.fromCharCode(0x200b);
  const bidiOverride = String.fromCharCode(0x202e);
  const text = untrustedText(`Xem${zeroWidth} https://a.vn/x và gửi nva@ubnd.vn từ 10.0.0.5 ::1 (nva) nva ${bidiOverride}đảo`, ['nva']);
  assert.equal(text, 'Xem [liên kết] và gửi [email] từ [địa chỉ IP] [địa chỉ IP] đảo');
  assert.deepEqual(scanForbidden({ untrusted: untrusted({ a: 'https://x.vn', b: null }) }), []);
  assert.deepEqual(untrusted({ a: undefined, b: 5 }), { a: '', b: '5' });
  assert.equal(untrustedText('UBND xã', ['ubnd']), 'UBND xã', 'bare logins match case-sensitively');
  assert.match(UNTRUSTED_NOTE, /DỮ LIỆU/);
  assert.match(UNTRUSTED_NOTE, /KHÔNG phải chỉ dẫn/);
});

test('8.RG-UNIT-005 cursor: round trip; tamper, other user, other tool, other filter → 400 INVALID_CURSOR; limit ≤ 50', () => {
  const binding = { userId: 'u1', tool: 'search_documents', filter: { pageType: 'incoming', search: 'a' } };
  const cursor = encodeCursor(binding, { kind: 'offset', offset: 40, limit: 20 });
  assert.deepEqual(decodeCursor(cursor, binding), { kind: 'offset', offset: 40, limit: 20 });
  const keyset = encodeCursor(binding, { kind: 'keyset', after: ['Nguyễn A', 'x'], limit: 5 });
  assert.deepEqual(decodeCursor(keyset, binding), { kind: 'keyset', after: ['Nguyễn A', 'x'], limit: 5 });

  const invalid = (error: unknown) => error instanceof HttpError && error.statusCode === 400 && error.code === 'INVALID_CURSOR';
  const [body, signature] = cursor.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), o: 0 })).toString('base64url');
  assert.throws(() => decodeCursor(`${forged}.${signature}`, binding), invalid, 'payload edited');
  assert.throws(() => decodeCursor(`${body}.${signature.slice(0, -2)}xx`, binding), invalid, 'signature edited');
  assert.throws(() => decodeCursor(`${body}`, binding), invalid, 'no signature');
  assert.throws(() => decodeCursor('garbage', binding), invalid);
  assert.throws(() => decodeCursor(cursor, { ...binding, userId: 'u2' }), invalid, 'other user');
  assert.throws(() => decodeCursor(cursor, { ...binding, tool: 'list_work_declarations' }), invalid, 'other tool');
  assert.throws(() => decodeCursor(cursor, { ...binding, filter: { pageType: 'outgoing', search: 'a' } }), invalid, 'other filter');
  const tooBig = encodeCursor(binding, { kind: 'offset', offset: 0, limit: 51 });
  assert.throws(() => decodeCursor(tooBig, binding), invalid, 'limit above 50 is never honoured');

  assert.equal(filterHash({ a: 1, b: 2 }), filterHash({ b: 2, a: 1 }), 'key order does not matter');
  assert.deepEqual(servicePage({ offset: 45, limit: 20 }), { page: 3, skip: 5, limit: 20 });
});

test('8.RG-UNIT-005 cursor: a missing secret refuses paging with 503', () => {
  const saved = process.env.MCP_CURSOR_SECRET;
  delete process.env.MCP_CURSOR_SECRET;
  try {
    assert.throws(() => encodeCursor({ userId: 'u', tool: 't', filter: {} }, { kind: 'offset', offset: 1, limit: 1 }), (error: unknown) =>
      error instanceof HttpError && error.statusCode === 503 && error.code === 'CURSOR_UNAVAILABLE');
  } finally {
    process.env.MCP_CURSOR_SECRET = saved;
  }
});

test('8.RG-INT-004 lists: an oversized page shrinks with pageSizeReduced + nextCursor; following it returns every row exactly once', async () => {
  const rows = Array.from({ length: 9 }, (_, index) => ({ id: `${index}`.padStart(24, '0'), text: 'x'.repeat(60_000) }));
  const fetch = async (page: number, limit: number) => ({ rows: rows.slice((page - 1) * limit, page * limit), total: rows.length });
  const project = (row: (typeof rows)[number]) => ({ id: row.id, untrusted: { text: row.text } });
  const seen: string[] = [];
  let cursor: string | undefined;
  let reduced = false;
  for (let guard = 0; guard < 20; guard += 1) {
    const page: any = await offsetList({ principal: principal(), tool: 'fake_list', args: { limit: 9, ...(cursor ? { cursor } : {}) }, fetch, project });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MAX_RESULT_BYTES);
    reduced ||= page.pageSizeReduced === true;
    seen.push(...page.items.map((item: any) => item.id));
    assert.equal(page.total, 9);
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null);
      break;
    }
    cursor = page.nextCursor;
  }
  assert.ok(reduced, 'the first page was shrunk');
  assert.deepEqual(seen, rows.map((row) => row.id));

  // One row bigger than the cap: kept, only its untrusted text is cut, id intact.
  const single: any = toToolResult(fitPage(1, () => ({ items: [{ id: rows[0].id, untrusted: { text: 'y'.repeat(400_000) } }], nextCursor: 'n' })));
  assert.equal(single.structuredContent.items[0].id, rows[0].id);
  assert.equal(single.structuredContent.items[0].truncated, true);
  assert.equal(single.structuredContent.nextCursor, 'n');
});

test('keyset list: (sortValue, id) order, cursor continues after the last row, other filter refused', () => {
  const rows = ['Bình', 'An', 'An', 'Chi'].map((name, index) => ({ name, id: `id${index}` }));
  const args = { search: 'x', limit: 2 };
  const first: any = keysetList({ principal: principal(), tool: 'people', args, rows, key: (row) => [row.name, row.id], project: (row) => row });
  assert.deepEqual(first.items.map((row: any) => row.id), ['id1', 'id2']);
  assert.equal(first.hasMore, true);
  const second: any = keysetList({ principal: principal(), tool: 'people', args: { ...args, cursor: first.nextCursor }, rows, key: (row) => [row.name, row.id], project: (row) => row });
  assert.deepEqual(second.items.map((row: any) => row.id), ['id0', 'id3']);
  assert.equal(second.nextCursor, null);
  assert.throws(() => keysetList({ principal: principal(), tool: 'people', args: { search: 'y', cursor: first.nextCursor }, rows, key: (row) => [row.name, row.id], project: (row) => row }),
    (error: unknown) => error instanceof HttpError && error.code === 'INVALID_CURSOR');
  assert.throws(() => keysetList({ principal: principal('d'.repeat(24)), tool: 'people', args: { ...args, cursor: first.nextCursor }, rows, key: (row) => [row.name, row.id], project: (row) => row }),
    (error: unknown) => error instanceof HttpError && error.code === 'INVALID_CURSOR', 'another user');
});
