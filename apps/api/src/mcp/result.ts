import type { CallToolResult } from '@modelcontextprotocol/server';
import { HttpError, toErrorShape, type ErrorShape } from '../utils/http-error';

/**
 * Result envelope shared by every tool (AD-56) and the tool error shape
 * (AD-50). Sizes are measured on the JSON of `structuredContent`.
 */
export const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_LIST_LIMIT = 50;
export const TOOL_TIMEOUT_MS = 20_000;

let toolTimeoutMs = TOOL_TIMEOUT_MS;

/** Tool timeout (AD-56). */
export const getToolTimeoutMs = () => toolTimeoutMs;

/**
 * Review L2: a write claim (and an EXECUTING action) outlives the tool timeout
 * by this margin, so a retry with the same key shortly after a 504 waits
 * (`IN_PROGRESS`) and then gets the stored result instead of `UNKNOWN_OUTCOME`.
 */
export const WRITE_LEASE_MARGIN_MS = 30_000;

/** Lease of idempotency claims and executing actions (AD-42/43): tool timeout + `WRITE_LEASE_MARGIN_MS`. */
export const getWriteLeaseMs = () => toolTimeoutMs + WRITE_LEASE_MARGIN_MS;

/** Test hook: shortens the timeout; call with no argument to restore 20 s. */
export const setToolTimeoutMs = (ms?: number) => {
  toolTimeoutMs = ms ?? TOOL_TIMEOUT_MS;
};

const TRUNCATED_SUFFIX = '…';

const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * Shortens the strings inside every `untrusted` object (and only there) until
 * the payload fits, marking the owner with `truncated: true`. Ids, cursors and
 * revisions are never touched because they never live under `untrusted`.
 */
const truncateUntrusted = (payload: Record<string, unknown>, maxBytes: number): Record<string, unknown> => {
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  const holders: Array<{ owner: Record<string, unknown>; untrusted: Record<string, unknown> }> = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.untrusted && typeof record.untrusted === 'object' && !Array.isArray(record.untrusted)) {
      holders.push({ owner: record, untrusted: record.untrusted as Record<string, unknown> });
    }
    for (const [key, value] of Object.entries(record)) if (key !== 'untrusted') walk(value);
  };
  walk(copy);

  for (let maxLength = 4096; maxLength >= 64 && byteSize(copy) > maxBytes; maxLength = Math.floor(maxLength / 2)) {
    for (const { owner, untrusted } of holders) {
      for (const [key, value] of Object.entries(untrusted)) {
        if (typeof value === 'string' && value.length > maxLength) {
          untrusted[key] = value.slice(0, maxLength) + TRUNCATED_SUFFIX;
          owner.truncated = true;
        }
      }
    }
  }
  return copy;
};

export type ToolResultOptions = {
  /** Plain-text rendering for clients that ignore `structuredContent`; defaults to the JSON. */
  text?: string;
  maxBytes?: number;
};

/**
 * Wraps a projected payload (object root, AD-41) as a tool result: the
 * structured content plus a text rendering, at most `MAX_RESULT_BYTES`.
 * List tools shrink their page before calling this (they own their cursor);
 * here only `untrusted` strings are cut. A payload that still does not fit is
 * refused with 413 `RESULT_TOO_LARGE` rather than cut elsewhere.
 */
export const toToolResult = (payload: Record<string, unknown>, options: ToolResultOptions = {}): CallToolResult => {
  const maxBytes = options.maxBytes ?? MAX_RESULT_BYTES;
  let structured = payload;
  if (byteSize(structured) > maxBytes) structured = truncateUntrusted(structured, maxBytes);
  if (byteSize(structured) > maxBytes) {
    throw new HttpError(413, 'Kết quả quá lớn. Hãy thu hẹp điều kiện tìm kiếm.', undefined, 'RESULT_TOO_LARGE');
  }
  return {
    content: [{ type: 'text', text: options.text ?? JSON.stringify(structured) }],
    structuredContent: structured,
  };
};

/** Tool failure as a result (AD-50): `isError: true` with `{statusCode, code, message}`. */
export const toToolError = (error: unknown): { result: CallToolResult; shape: ErrorShape } => {
  const shape = toErrorShape(error);
  const body: Record<string, unknown> = { statusCode: shape.statusCode, code: shape.code, message: shape.message };
  if (shape.details !== undefined) body.details = shape.details;
  return {
    shape,
    result: {
      content: [{ type: 'text', text: JSON.stringify(body) }],
      structuredContent: body,
      isError: true,
    },
  };
};

export const TOOL_TIMEOUT_MESSAGE = 'Thao tác quá thời gian chờ.';

/** Review L2: 504 of a write tool, which keeps running and settles its own claim. */
export const WRITE_TIMEOUT_MESSAGES = {
  direct: 'Thao tác quá thời gian chờ nhưng có thể vẫn đang chạy. Sau ít giây, hãy gọi lại đúng công cụ này với cùng idempotencyKey '
    + 'để nhận kết quả; không làm lại với khóa mới.',
  confirm: 'Thao tác quá thời gian chờ nhưng có thể vẫn đang chạy. Sau ít giây, hãy gọi lại confirm_action với cùng confirmToken '
    + 'và cùng idempotencyKey để nhận kết quả; không xem trước hay làm lại với khóa mới.',
} as const;

/** Rejects after `ms` with 504 `TOOL_TIMEOUT`; the work itself keeps running (AD-56). */
export const withToolTimeout = <T>(work: Promise<T>, ms = getToolTimeoutMs(), message: string = TOOL_TIMEOUT_MESSAGE): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HttpError(504, message, undefined, 'TOOL_TIMEOUT')), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};
