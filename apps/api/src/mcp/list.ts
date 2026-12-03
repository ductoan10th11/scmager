import { z } from 'zod';
import { HttpError } from '../utils/http-error';
import { decodeCursor, encodeCursor, fitPage, servicePage, type CursorPosition } from './cursor';
import { isBlockedItem, screenListItem } from './projection';
import type { ToolPrincipal } from './tool-types';

/** Fields shared by every list result (AD-51, AD-56). */
export const listMetaShape = {
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  /** Set when the page was shrunk to stay under 256 KB; follow `nextCursor` for the rest. */
  pageSizeReduced: z.boolean().optional(),
  /** Items of this page withheld by the deny scanner (`{id, blocked: true}`), when any. */
  blockedCount: z.number().int().positive().optional(),
};

/** `blockedCount` of the first `count` items, as a spreadable field. */
const blockedMeta = (items: readonly unknown[]) => {
  const blocked = items.filter(isBlockedItem).length;
  return blocked ? { blockedCount: blocked } : {};
};

export const DEFAULT_LIST_LIMIT = 20;

const wrongCursorKind = () =>
  new HttpError(400, 'Cursor không hợp lệ hoặc không thuộc yêu cầu này. Hãy gọi lại từ trang đầu.', undefined, 'INVALID_CURSOR');

export type ListArgs = { limit?: number; cursor?: string };

/** Filter a cursor is bound to: the parsed arguments without paging. */
export const filterOf = (args: Record<string, unknown>) => {
  const { cursor: _cursor, limit: _limit, ...filter } = args;
  return filter;
};

const startPosition = (
  principal: ToolPrincipal,
  tool: string,
  args: ListArgs & Record<string, unknown>,
  kind: CursorPosition['kind'],
): CursorPosition => {
  if (!args.cursor) {
    const limit = args.limit ?? DEFAULT_LIST_LIMIT;
    return kind === 'offset' ? { kind, offset: 0, limit } : { kind, after: ['', ''], limit };
  }
  const position = decodeCursor(args.cursor, { userId: principal.authUser.id, tool, filter: filterOf(args) });
  if (position.kind !== kind) throw wrongCursorKind();
  return position;
};

/**
 * A list over a page/limit service: the cursor holds the offset and the page
 * size of the first call; the service is read with that page size. The page
 * shrinks (never below one item) when the payload would pass 256 KB.
 */
export const offsetList = async <Row, Item extends Record<string, unknown>, Extra extends Record<string, unknown>>(options: {
  principal: ToolPrincipal;
  tool: string;
  args: ListArgs & Record<string, unknown>;
  fetch: (page: number, limit: number) => Promise<{ rows: Row[]; total: number; extra?: Extra }>;
  project: (row: Row) => Item;
}) => {
  const { principal, tool, args } = options;
  const position = startPosition(principal, tool, args, 'offset') as Extract<CursorPosition, { kind: 'offset' }>;
  const { page, skip, limit } = servicePage(position);
  const { rows, total, extra } = await options.fetch(page, limit);
  const items = rows.slice(skip).map((row) => screenListItem(tool, options.project(row)));
  const binding = { userId: principal.authUser.id, tool, filter: filterOf(args) };
  return fitPage(items.length, (count, reduced) => {
    const nextOffset = position.offset + count;
    const hasMore = count > 0 && nextOffset < total;
    const page = items.slice(0, count);
    return {
      ...(extra ?? ({} as Extra)),
      items: page,
      total,
      hasMore,
      nextCursor: hasMore ? encodeCursor(binding, { kind: 'offset', offset: nextOffset, limit }) : null,
      ...(reduced ? { pageSizeReduced: true } : {}),
      ...blockedMeta(page),
    };
  });
};

/**
 * A list paged in the MCP layer with keyset `(sortValue, id)` ascending.
 * `rows` must hold the whole (already scoped and filtered) result.
 */
export const keysetList = <Row, Item extends Record<string, unknown>>(options: {
  principal: ToolPrincipal;
  tool: string;
  args: ListArgs & Record<string, unknown>;
  rows: Row[];
  key: (row: Row) => [string, string];
  project: (row: Row) => Item;
}) => {
  const { principal, tool, args } = options;
  const position = startPosition(principal, tool, args, 'keyset') as Extract<CursorPosition, { kind: 'keyset' }>;
  const compare = (left: [string, string], right: [string, string]) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0;
  const sorted = [...options.rows].sort((a, b) => compare(options.key(a), options.key(b)));
  const start = args.cursor ? sorted.findIndex((row) => compare(options.key(row), position.after) > 0) : 0;
  const remaining = start < 0 ? [] : sorted.slice(start);
  const page = remaining.slice(0, position.limit);
  const items = page.map((row) => screenListItem(tool, options.project(row)));
  const binding = { userId: principal.authUser.id, tool, filter: filterOf(args) };
  return fitPage(items.length, (count, reduced) => {
    const hasMore = count > 0 && remaining.length > count;
    const shown = items.slice(0, count);
    return {
      items: shown,
      total: sorted.length,
      hasMore,
      nextCursor: hasMore
        ? encodeCursor(binding, { kind: 'keyset', after: options.key(page[count - 1]), limit: position.limit })
        : null,
      ...(reduced ? { pageSizeReduced: true } : {}),
      ...blockedMeta(shown),
    };
  });
};
