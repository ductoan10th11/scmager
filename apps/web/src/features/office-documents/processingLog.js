// The "Nhật ký xử lý" of a document. The eOffice track log (statusSync.trackLogs,
// read by the status sync) is the real routing: every hand-off, in order. The
// extension's observation.timeline is only a snapshot of the page at the moment
// it was observed, so it misses whatever happened afterwards; it is shown only
// while a document has no track log yet, and labelled as such.

const MAX_NAMED_RECIPIENTS = 6;

const text = (value) => String(value ?? "").trim();

const recipientNames = (log) => {
  const people = Array.isArray(log?.recipients) && log.recipients.length
    ? log.recipients
    : [log?.receiver].filter(Boolean);
  const names = people.map((person) => text(person?.fullName || person?.username)).filter(Boolean);
  if (names.length <= MAX_NAMED_RECIPIENTS) return names.join(", ");
  return `${names.slice(0, MAX_NAMED_RECIPIENTS).join(", ")} và ${names.length - MAX_NAMED_RECIPIENTS} người khác`;
};

/** One track log in the shape the timeline renders (the extension's column names). */
export const trackLogEntry = (log) => {
  const action = text(log?.action);
  const comment = text(log?.comment);
  return {
    TT: text(log?.sequence),
    "Mã nhật ký": text(log?.id),
    "Người gửi": text(log?.sender?.fullName || log?.sender?.username),
    "Người nhận": recipientNames(log),
    "Thao tác": action,
    // The content field only repeats "Thao tác: <action>"; the comment is the direction.
    "Nội dung": comment,
    "Chưa xử lý": text(log?.receivedAt),
    "Đang xử lý": text(log?.processingAt),
    "Đã xử lý": text(log?.completedAt),
    "Thời gian": text(log?.completedAt || log?.processingAt || log?.receivedAt || log?.updatedAt),
  };
};

/**
 * @returns {{ source: "EOFFICE" | "EXTENSION" | "NONE", syncedAt: string | null, entries: object[] }}
 */
export const processingLogFor = (context) => {
  const trackLogs = context?.statusSync?.trackLogs;
  if (Array.isArray(trackLogs) && trackLogs.length) {
    return {
      source: "EOFFICE",
      syncedAt: context?.statusSync?.lastSyncedAt ?? null,
      entries: [...trackLogs]
        .sort((left, right) => Number(left?.sequence ?? 0) - Number(right?.sequence ?? 0))
        .map(trackLogEntry),
    };
  }
  const timeline =
    context?.management?.overrides?.timeline ?? context?.observation?.timeline ?? [];
  if (Array.isArray(timeline) && timeline.length) {
    return { source: "EXTENSION", syncedAt: context?.observedAt ?? null, entries: timeline };
  }
  return { source: "NONE", syncedAt: null, entries: [] };
};
