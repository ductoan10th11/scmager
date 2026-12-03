import type { ToolDefinition } from '../mcp/tool-types';
import type { ActionLookup } from './tools';

/**
 * Action cards of the eWork assistant (Story 10.2): what the user reads before
 * pressing "Xác nhận". Built on the server from the tool preview (confirm-mode
 * tools: summary, before/after, people affected) or from the arguments
 * (wrapped direct tools). Plain strings only; the web renders them as text.
 */
export type ActionCardStatus = 'pending' | 'done' | 'stale' | 'failed' | 'cancelled' | 'expired';

export type ActionCard = {
  actionId: string;
  tool: string;
  title: string;
  summary: string;
  changes: Array<{ label: string; before: string; after: string }>;
  details: Array<{ label: string; value: string }>;
  people: string[];
  expiresAt: string | null;
  status: ActionCardStatus;
  message?: string | null;
};

const MAX_VALUE = 300;
const MAX_DETAILS = 12;
const MAX_CHANGES = 10;

const LABELS: Record<string, string> = {
  title: 'Tiêu đề',
  description: 'Mô tả',
  workStartAt: 'Bắt đầu',
  workEndAt: 'Kết thúc',
  declaredPoint: 'Điểm khai báo',
  point: 'Điểm',
  sourceDocument: 'Văn bản nguồn',
  note: 'Ghi chú',
  reason: 'Lý do',
  result: 'Kết quả',
  status: 'Trạng thái',
  currentApprover: 'Người duyệt',
  requestedPoint: 'Điểm đề nghị',
  approvedPoint: 'Điểm được duyệt',
  requestedReworkCount: 'Số lần làm lại đề nghị',
  approvedReworkCount: 'Số lần làm lại được duyệt',
  reworkCount: 'Số lần làm lại',
  date: 'Ngày',
  estimatedMinutes: 'Thời lượng (phút)',
  departmentName: 'Phòng ban',
  owner: 'Người thực hiện',
  accept: 'Chấp nhận',
  deadline: 'Hạn xử lý',
  progress: 'Tiến độ',
  soKyHieu: 'Số ký hiệu',
  trichYeu: 'Trích yếu',
  score: 'Điểm',
  period: 'Kỳ',
  workSource: 'Nguồn công việc',
  openToHigher: 'Mở cho cấp trên',
  sourceTaskCompleted: 'Ghi nhận hoàn thành nhiệm vụ nguồn',
};

const STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Nháp',
  PENDING_APPROVAL: 'Chờ duyệt',
  APPROVED: 'Đã duyệt',
  RETURNED: 'Bị trả lại',
  REJECTED: 'Không duyệt',
  CANCELLED: 'Đã hủy',
  PENDING_COMPLETION: 'Chờ xác nhận hoàn thành',
  COMPLETED: 'Hoàn thành',
  SUBMITTED: 'Đã gửi',
  PENDING: 'Đang chờ',
  NONE: 'Không có',
  IN_PROGRESS: 'Đang xử lý',
  NOT_REQUIRED: 'Không cần làm',
  DISCARDED: 'Đã loại bỏ',
};

/** Keys never shown (technical) at any depth. */
const HIDDEN = new Set(['id', 'revision', 'confirmToken', 'expiresAt', 'summary', 'truncated', 'idempotencyKey', 'changedFields']);
const isHidden = (key: string) => HIDDEN.has(key) || /Id$/.test(key) || key === 'untrusted';

const labelOf = (key: string) => LABELS[key] ?? key;

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

const formatIso = (value: string) => {
  const match = ISO.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  if (hour === undefined) return `${day}/${month}/${year}`;
  if (/Z$|[+-]\d{2}:\d{2}$/.test(value) && !/\+07:00$/.test(value)) {
    const parts = new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(value));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
    return `${get('hour')}:${get('minute')} ${get('day')}/${get('month')}/${get('year')}`;
  }
  return `${hour}:${minute} ${day}/${month}/${year}`;
};

const clip = (text: string) => (text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text);

const isPersonRef = (value: unknown): value is { fullName: string; position?: string | null; departmentName?: string | null } =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value) && typeof (value as any).fullName === 'string'
    && 'departmentName' in (value as object));

const personText = (person: { fullName: string; position?: string | null; departmentName?: string | null }) =>
  [person.fullName || 'Không rõ', person.position, person.departmentName].filter(Boolean).join(' · ');

/** One display string for a scalar, a PersonRef or a list of them; null when nothing to show. */
export const displayValue = (value: unknown, key = ''): string | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value ? 'Có' : 'Không';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'string') {
    if (key === 'status' || key === 'workSource' || /^[A-Z][A-Z_]+$/.test(value)) return STATUS_LABELS[value] ?? value;
    return clip(formatIso(value) ?? value);
  }
  if (isPersonRef(value)) return personText(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => displayValue(item, key)).filter((item): item is string => Boolean(item));
    return items.length ? clip(items.join(', ')) : null;
  }
  return null;
};

/** Leaf values of `node` as `{label, value}` (untrusted texts included under their own key). */
const flatten = (node: unknown, out: Array<{ key: string; label: string; value: string }>, prefix = '') => {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'untrusted') {
      flatten(value, out, prefix);
      continue;
    }
    if (isHidden(key)) continue;
    const shown = displayValue(value, key);
    if (shown !== null) {
      out.push({ key: `${prefix}${key}`, label: labelOf(key), value: shown });
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && !isPersonRef(value)) flatten(value, out, `${prefix}${key}.`);
  }
};

const changesOf = (before: unknown, after: unknown) => {
  const left: Array<{ key: string; label: string; value: string }> = [];
  const right: Array<{ key: string; label: string; value: string }> = [];
  flatten(before, left);
  flatten(after, right);
  const keys = [...new Set([...left, ...right].map((entry) => entry.key))];
  return keys
    .map((key) => {
      const was = left.find((entry) => entry.key === key);
      const next = right.find((entry) => entry.key === key);
      return { label: (next ?? was)!.label, before: was?.value ?? '—', after: next?.value ?? '—' };
    })
    .filter((change) => change.before !== change.after)
    .slice(0, MAX_CHANGES);
};

const peopleOf = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter(isPersonRef).map(personText).slice(0, 20);

/** Card of a fresh preview (`preview` = tool result; `args` = parsed arguments without key). */
export const buildActionCard = (tool: ToolDefinition, preview: Record<string, unknown>, args: Record<string, unknown>): ActionCard => {
  const { before, after, affectedPeople, recipients, ...rest } = preview as Record<string, unknown>;
  const details: Array<{ key: string; label: string; value: string }> = [];
  // Confirm-mode tools describe the record in their preview; wrapped direct tools only echo the arguments.
  flatten(rest, details);
  if (!details.length) flatten(args, details);
  const people = [...peopleOf(affectedPeople), ...peopleOf(recipients)];
  return {
    actionId: String(preview.confirmToken ?? ''),
    tool: tool.name,
    title: tool.title,
    summary: typeof preview.summary === 'string' && preview.summary.trim() ? preview.summary : `Bạn sắp thực hiện thao tác "${tool.title}".`,
    changes: changesOf(before, after),
    details: details.slice(0, MAX_DETAILS).map(({ label, value }) => ({ label, value })),
    people: [...new Set(people)],
    expiresAt: typeof preview.expiresAt === 'string' ? preview.expiresAt : null,
    status: 'pending',
    message: null,
  };
};

export const STALE_CODES = new Set(['STALE_PREVIEW', 'STALE_FINGERPRINT']);
export const STALE_MESSAGE = 'Dữ liệu đã thay đổi, hãy hỏi lại.';

/** Card status for a confirm error. */
export const statusOfError = (code: string): ActionCardStatus => {
  if (STALE_CODES.has(code)) return 'stale';
  if (code === 'CONFIRM_TOKEN_EXPIRED' || code === 'CONFIRM_TOKEN_INVALID') return 'expired';
  return 'failed';
};

/** Live status of a stored card from its pending action (history view). */
export const statusFromAction = (action: ActionLookup, now = new Date()): { status: ActionCardStatus; message: string | null } => {
  if (!action) return { status: 'expired', message: null };
  switch (action.status) {
    case 'USED':
      return { status: 'done', message: null };
    case 'FAILED': {
      const code = action.error?.code ?? 'FAILED';
      return { status: statusOfError(code), message: STALE_CODES.has(code) ? STALE_MESSAGE : action.error?.message ?? null };
    }
    case 'UNKNOWN_OUTCOME':
      return { status: 'failed', message: 'Không xác định được kết quả. Hãy kiểm tra lại trên eWork.' };
    case 'EXECUTING':
      return { status: 'pending', message: null };
    default:
      return action.expiresAt > now ? { status: 'pending', message: null } : { status: 'expired', message: null };
  }
};
