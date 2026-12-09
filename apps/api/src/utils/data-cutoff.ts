/**
 * K3: the first day the system takes data from eOffice. Everything the server
 * pulls on its own (the outgoing product sync, its backfill script and the
 * track-log status sync) skips documents from before this day, so the old data
 * removed in the 7-12 migration is not pulled back in.
 *
 * Set DATA_CUTOFF_DATE=YYYY-MM-DD to move it. The day starts at 00:00 Vietnam time.
 */
export const DEFAULT_DATA_CUTOFF_DATE = '2026-12-09';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;

const startOfVietnamDay = (day: string): Date | null => {
  const match = day.match(DAY);
  if (!match) return null;
  const date = new Date(`${day}T00:00:00+07:00`);
  if (Number.isNaN(date.getTime())) return null;
  // Reject days such as 2026-02-31 that Date silently rolls over.
  const check = new Date(date.getTime() + 7 * 60 * 60_000).toISOString().slice(0, 10);
  return check === day ? date : null;
};

export const dataCutoff = (value = process.env.DATA_CUTOFF_DATE): Date => {
  const configured = value?.trim();
  if (configured) {
    const date = startOfVietnamDay(configured);
    if (date) return date;
    console.warn(`[data-cutoff] DATA_CUTOFF_DATE="${configured}" is not a YYYY-MM-DD day; using ${DEFAULT_DATA_CUTOFF_DATE}.`);
  }
  return startOfVietnamDay(DEFAULT_DATA_CUTOFF_DATE)!;
};

/** True when the day is on or after the cutoff. A missing day is never before it. */
export const notBeforeDataCutoff = (day: Date | null, cutoff = dataCutoff()) =>
  !day || day.getTime() >= cutoff.getTime();
