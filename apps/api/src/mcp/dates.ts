import { HttpError } from '../utils/http-error';

/** Vietnam offset used for every MCP date output (Conventions: Dates). */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** ISO 8601 with `+07:00`, second precision, e.g. `2026-12-03T09:15:00+07:00`; null for an invalid date. */
export const toVietnamIso = (value: Date | string | number | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return null;
  return `${new Date(time + VN_OFFSET_MS).toISOString().slice(0, 19)}+07:00`;
};

// ---------------------------------------------------------------------------
// Date inputs (Conventions: Dates, Story 8.10): a date without offset is
// Vietnam time; a date without time is the Vietnam day [00:00, 24:00).
// ---------------------------------------------------------------------------

const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Accepted input: `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm[:ss[.sss]]`, optionally with `Z` or `±HH:mm`. */
export const DATE_INPUT_PATTERN = DATE_INPUT;
export const DATE_INPUT_HINT = 'YYYY-MM-DD hoặc YYYY-MM-DDTHH:mm[:ss]; không ghi múi giờ thì hiểu là giờ Việt Nam (+07:00).';

const invalidDate = (value: string) =>
  new HttpError(400, `Ngày không hợp lệ: ${value.slice(0, 40)}.`, undefined, 'VALIDATION_ERROR');

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * Instant range of an input date: a bare day is `[start of day, start of next
 * day)` in Vietnam; a date-time is the instant itself (`end === start`).
 */
export const vietnamInputRange = (value: string): { start: Date; end: Date; dateOnly: boolean } => {
  const match = DATE_INPUT.exec(String(value ?? '').trim());
  if (!match) throw invalidDate(String(value ?? ''));
  const [, y, mo, d, h, mi, s, ms, offset] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) throw invalidDate(value);
  if (h === undefined) {
    const start = new Date(`${y}-${mo}-${d}T00:00:00.000+07:00`);
    return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000), dateOnly: true };
  }
  if (Number(h) > 23 || Number(mi) > 59 || Number(s ?? 0) > 59) throw invalidDate(value);
  const instant = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}.${(ms ?? '0').padEnd(3, '0')}${offset ?? '+07:00'}`);
  if (Number.isNaN(instant.getTime())) throw invalidDate(value);
  return { start: instant, end: instant, dateOnly: false };
};

/** Lower bound (inclusive) for a `dateFrom` input. */
export const vietnamFromInstant = (value: string): Date => vietnamInputRange(value).start;

/** Upper bound (inclusive) for a `dateTo` input: a bare day ends at 23:59:59.999 Vietnam time. */
export const vietnamToInstant = (value: string): Date => {
  const range = vietnamInputRange(value);
  return range.dateOnly ? new Date(range.end.getTime() - 1) : range.end;
};
