const DAY_MS = 86_400_000;

/** The calendar day in Vietnam, as a day number, so two dates can be subtracted. */
const vietnamDay = (date) => Math.floor((date.getTime() + 7 * 3_600_000) / DAY_MS);

const TONES = {
  green: "bg-emerald-50 text-emerald-700 border-emerald-200",
  amber: "bg-amber-50 text-amber-700 border-amber-200",
  blue: "bg-sky-50 text-sky-700 border-sky-200",
  yellow: "bg-yellow-100 text-yellow-800 border-yellow-300",
  red: "bg-rose-50 text-rose-700 border-rose-200",
};

/**
 * The badge under a task's due date. An open task shows only the number of days:
 * blue while there is time, yellow "Hôm nay" on the day, red once it is late.
 * `title` spells it out for anyone who cannot rely on the colour.
 *
 * Days are counted on the calendar: a deadline is stored as the end of its day,
 * so counting 24-hour spans would call today "1 day left" and yesterday "today".
 */
export const deadlineBadge = (tracking, now = new Date()) => {
  const state = tracking?.deadlineStatus;
  if (!state || state === "NO_DEADLINE") return null;
  if (state === "DONE_ON_TIME") return { label: "Đã làm đúng hạn", title: "Đã làm đúng hạn", class: TONES.green };
  if (state === "DONE_LATE") return { label: "Đã làm chậm hạn", title: "Đã làm chậm hạn", class: TONES.amber };
  const dueAt = new Date(tracking.dueAt ?? NaN);
  if (Number.isNaN(dueAt.getTime())) return null;
  const days = vietnamDay(dueAt) - vietnamDay(now);
  if (days === 0) return { label: "Hôm nay", title: "Đến hạn hôm nay", class: TONES.yellow };
  return days > 0
    ? { label: `${days} ngày`, title: `Còn hạn ${days} ngày`, class: TONES.blue }
    : { label: `${-days} ngày`, title: `Quá hạn ${-days} ngày`, class: TONES.red };
};
