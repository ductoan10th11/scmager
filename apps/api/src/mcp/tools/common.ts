import { z } from 'zod';
import { parseOfficeDate } from '../../services/office-document-projection.service';
import { vietnamDateKey, vietnamPeriodKey } from '../../services/work-policy.service';
import { toVietnamIso } from '../dates';

/** Shared bits of the read tools of Story 8.10. */

export const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const plain = (value: any) => (value && typeof value.toObject === 'function' ? value.toObject() : value);
export const idOf = (value: any) => String(value?._id ?? value ?? '');
export const objectIdOrNull = (value: any): string | null => {
  const id = idOf(value);
  return /^[a-f0-9]{24}$/i.test(id) ? id : null;
};
export const num = (value: unknown) => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};
export const numberOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const textOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
export const iso = (value: unknown) => toVietnamIso((value ?? null) as Date | null);
/** eOffice `dd/mm/yyyy[ HH:mm]` or a Date; deadlines are the end of the day, as on the web. */
export const officeIso = (value: unknown, endOfDay = false) =>
  toVietnamIso(value instanceof Date ? value : parseOfficeDate(value, endOfDay));

export const idInput = z.string().trim().min(1).max(64);
export const DAY_INPUT = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày theo dạng YYYY-MM-DD (giờ Việt Nam).');
export const PERIOD_INPUT = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Kỳ theo dạng YYYY-MM.');

export const vietnamToday = () => vietnamDateKey(new Date());
export const vietnamThisPeriod = () => vietnamPeriodKey(new Date());

/** Fields telling Claude that a service cap cut the data (tool-catalog "Quy tắc chung"). */
export const sourceLimitShape = {
  sourceLimit: z.number().int(),
  /** True when eWork's own cap was reached: there may be more data than counted here. */
  sourceLimitReached: z.boolean(),
};
