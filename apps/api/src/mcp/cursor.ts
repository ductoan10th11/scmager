import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { parseCursorSecret } from '../configs/mcp';
import { canonicalHash } from '../utils/canonical-hash';
import { HttpError } from '../utils/http-error';
import { safeEqual } from '../utils/token-hash';
import { MAX_LIST_LIMIT, MAX_RESULT_BYTES } from './result';

/**
 * Signed opaque list cursor (AD-51): `base64url(payload).HMAC-SHA256(MCP_CURSOR_SECRET)`.
 * The payload binds the cursor to the caller, the tool and the canonical hash
 * of the filter, and carries the position:
 * - `o` + `l`: offset and the service page size, wrapping a page/limit service
 *   (the services read here have no keyset support yet, spine "Deferred");
 * - `k` + `l`: keyset `(sortValue, _id)` for lists paged in the MCP layer.
 * Tampered, foreign-user, other-tool or other-filter cursors → 400 `INVALID_CURSOR`.
 */

export type CursorPosition =
  | { kind: 'offset'; offset: number; limit: number }
  | { kind: 'keyset'; after: [string, string]; limit: number };

export type CursorBinding = { userId: string; tool: string; filter: unknown };

type Payload = { v: 1; u: string; t: string; f: string; l: number; o?: number; k?: [string, string] };

export const limitSchema = z.number().int().min(1).max(MAX_LIST_LIMIT);
export const cursorSchema = z.string().min(1).max(1024);

const invalidCursor = () =>
  new HttpError(400, 'Cursor không hợp lệ hoặc không thuộc yêu cầu này. Hãy gọi lại từ trang đầu.', undefined, 'INVALID_CURSOR');

const secret = () => {
  try {
    return parseCursorSecret(process.env.MCP_CURSOR_SECRET);
  } catch {
    throw new HttpError(503, 'Chưa cấu hình khóa ký cursor.', undefined, 'CURSOR_UNAVAILABLE');
  }
};

const sign = (body: string) => createHmac('sha256', secret()).update(body, 'utf8').digest('base64url');

/** Hash of the filter a cursor is bound to: canonical JSON, so key order and filled defaults do not matter. */
export const filterHash = (filter: unknown) => canonicalHash(filter ?? {});

export const encodeCursor = (binding: CursorBinding, position: CursorPosition): string => {
  const payload: Payload = {
    v: 1,
    u: binding.userId,
    t: binding.tool,
    f: filterHash(binding.filter),
    l: position.limit,
    ...(position.kind === 'offset' ? { o: position.offset } : { k: position.after }),
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${sign(body)}`;
};

export const decodeCursor = (cursor: string, binding: CursorBinding): CursorPosition => {
  const [body, signature, extra] = String(cursor).split('.');
  if (!body || !signature || extra !== undefined || !safeEqual(sign(body), signature)) throw invalidCursor();
  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (
    payload?.v !== 1
    || payload.u !== binding.userId
    || payload.t !== binding.tool
    || payload.f !== filterHash(binding.filter)
    || !Number.isSafeInteger(payload.l) || payload.l < 1 || payload.l > MAX_LIST_LIMIT
  ) throw invalidCursor();
  if (Number.isSafeInteger(payload.o) && payload.o! >= 0) return { kind: 'offset', offset: payload.o!, limit: payload.l };
  if (Array.isArray(payload.k) && payload.k.length === 2 && payload.k.every((part) => typeof part === 'string')) {
    return { kind: 'keyset', after: payload.k, limit: payload.l };
  }
  throw invalidCursor();
};

// ---------------------------------------------------------------------------
// Page fitting (AD-56): shrink the page before any text is cut.
// ---------------------------------------------------------------------------

const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * Largest prefix of `items` (halving) whose payload fits `maxBytes`; at least
 * one item is kept, and the envelope then truncates its `untrusted` strings.
 * `build(count)` returns the full payload for the first `count` items,
 * including the matching `nextCursor`.
 */
export const fitPage = <T extends Record<string, unknown>>(
  itemCount: number,
  build: (count: number, reduced: boolean) => T,
  maxBytes = MAX_RESULT_BYTES,
): T => {
  let count = itemCount;
  let payload = build(count, false);
  while (count > 1 && byteSize(payload) > maxBytes) {
    count = Math.ceil(count / 2);
    payload = build(count, true);
  }
  return payload;
};

/** Offset paging over a page/limit service: which service page to read and where to start in it. */
export const servicePage = (position: { offset: number; limit: number }) => ({
  page: Math.floor(position.offset / position.limit) + 1,
  skip: position.offset % position.limit,
  limit: position.limit,
});
