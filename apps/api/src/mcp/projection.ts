import { z } from 'zod';
import { HttpError } from '../utils/http-error';
import { getRequestContext } from '../utils/request-context';
import {
  BARE_DOMAIN_PATTERN,
  EMAIL_PATTERN,
  IPV4_PATTERN,
  IPV6_PATTERN,
  URL_PATTERN,
  officeText,
  officeTextOrNull,
  stripUsernames,
} from './untrusted';

/**
 * Output projection helpers and the deny scanner (AD-41).
 *
 * - Every tool builds its result from an explicit field whitelist (its
 *   projector) and declares an object-root `outputSchema`.
 * - Anyone but the caller is a `PersonRef {id, fullName, position,
 *   departmentName}`, built only by `personRef`.
 * - `assertCleanOutput` runs on every tool result inside the envelope
 *   (`dispatchTool`): a forbidden key or value fails the call closed with
 *   500 `OUTPUT_BLOCKED` and a log line naming the paths (never the values).
 *   Nothing is silently dropped.
 */

export const PersonRefSchema = z.object({
  id: z.string().nullable(),
  fullName: z.string(),
  position: z.string().nullable(),
  departmentName: z.string().nullable(),
});
export type PersonRef = z.infer<typeof PersonRefSchema>;

const idOf = (value: any): string | null => {
  const raw = value?._id ?? value;
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw);
  return /^[a-f0-9]{24}$/i.test(text) ? text : null;
};

const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text : null;
};

/**
 * A person's display name without the `(username)` suffix eOffice and the
 * ingest append ("Nguyễn Văn A (nva), Trần B (tb)"). `usernames` lists logins
 * known for the record; any `(lowercase-login)` group is always removed.
 */
export const cleanPersonName = (value: unknown, usernames: Iterable<string> = []): string => {
  if (typeof value !== 'string') return '';
  return stripUsernames(value, usernames)
    .replace(/\s*\(\s*[a-z0-9._-]*[a-z][a-z0-9._-]*\s*\)/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
};

/** Longest `PersonRef.fullName` (same bound as the user profile, review M2 of 8.13–8.16). */
export const PERSON_NAME_MAX = 120;

/** One line, at most `PERSON_NAME_MAX` characters (older profiles predate the bound). */
const personName = (value: string) => {
  const line = value.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return line.length > PERSON_NAME_MAX ? `${line.slice(0, PERSON_NAME_MAX - 1).trimEnd()}…` : line;
};

export type PersonSource = {
  _id?: unknown;
  id?: unknown;
  userId?: unknown;
  fullName?: unknown;
  position?: unknown;
  department?: unknown;
  departmentName?: unknown;
} | string | null | undefined;

/**
 * The only builder of `PersonRef`. Accepts a populated user (`department`
 * populated → its `name`), a bare ObjectId, or a tracking-style
 * `{userId, fullName, departmentName}` record. `departmentName` falls back to
 * `options.departmentName` (e.g. the declaration's own populated department).
 * Returns null when nothing identifies a person.
 */
export const personRef = (
  source: PersonSource,
  options: { departmentName?: string | null; usernames?: Iterable<string> } = {},
): PersonRef | null => {
  if (source === null || source === undefined || source === '') return null;
  if (typeof source === 'string' || (typeof source === 'object' && !('fullName' in source) && idOf(source))) {
    const id = idOf(source);
    return id ? { id, fullName: '', position: null, departmentName: options.departmentName ?? null } : null;
  }
  const record = source as Exclude<PersonSource, string | null | undefined>;
  const id = idOf(record._id ?? record.id ?? record.userId);
  const usernames = [...(options.usernames ?? [])];
  // Every text of a PersonRef may come from eOffice: one sanitiser (review M3).
  const fullName = typeof record.fullName === 'string' ? personName(officeText(record.fullName, usernames)) : '';
  if (!id && !fullName) return null;
  const department = record.department as any;
  const populatedName = department && typeof department === 'object' ? textOrNull(department.name) : null;
  return {
    id,
    fullName,
    position: officeTextOrNull(textOrNull(record.position), usernames),
    departmentName: officeTextOrNull(populatedName ?? textOrNull(record.departmentName) ?? options.departmentName ?? null, usernames),
  };
};

// ---------------------------------------------------------------------------
// Deny scanner
// ---------------------------------------------------------------------------

export type ScanViolation = { path: string; rule: string };

export type ScanOptions = {
  /** Paths (`a.b`, arrays as `[]`) where a `role` key is the caller's own role. */
  ownRolePaths?: readonly string[];
  /** Scan as if inside `untrusted` (free text such as a custom text rendering). */
  inUntrusted?: boolean;
};

const FORBIDDEN_KEYS = new Set([
  'email', 'username', 'phone', 'ipaddress', 'ip', 'useragent', 'cookie', 'password',
  'passwordhash', 'secrethash', '_id', '__v',
  // Review L3: link-like keys whatever their suffix.
  'link', 'links', 'href', 'src', 'uri',
]);
const ALLOWED_TOKEN_KEYS = new Set(['confirmToken']);

const keyRule = (key: string): string | null => {
  const lower = key.toLowerCase();
  if (FORBIDDEN_KEYS.has(lower)) return `key:${lower}`;
  if (lower.endsWith('hash')) return 'key:*Hash';
  if (lower.endsWith('token') && !ALLOWED_TOKEN_KEYS.has(key)) return 'key:*Token';
  if (lower.endsWith('url')) return 'key:*Url';
  if (lower.endsWith('path')) return 'key:*Path';
  if (lower.startsWith('connector')) return 'key:connector*';
  if (lower.startsWith('avatar')) return 'key:avatar*';
  if (lower.startsWith('photo')) return 'key:photo*';
  return null;
};

const once = (pattern: RegExp) => new RegExp(pattern.source, pattern.flags.replace('g', ''));
const VALUE_RULES: Array<{ rule: string; pattern: RegExp }> = [
  { rule: 'value:url', pattern: once(URL_PATTERN) },
  { rule: 'value:email', pattern: once(EMAIL_PATTERN) },
  { rule: 'value:ipv4', pattern: once(IPV4_PATTERN) },
  { rule: 'value:ipv6', pattern: once(IPV6_PATTERN) },
];
// "Họ tên (username)" as written by the ingest; checked outside `untrusted` only.
const USERNAME_SUFFIX = /\(\s*[a-z0-9._-]*[a-z][a-z0-9._-]*\s*\)/u;
// Outside `untrusted` only: free text inside it is not rewritten for bare domains.
const BARE_DOMAIN = once(BARE_DOMAIN_PATTERN);
// Số ký hiệu keeps groups such as "(bs)" (review L10); known logins are stripped by `officeText`.
const keepsGroups = (path: string) => /sokyhieu$/i.test(path);

/** Every forbidden key and value in `value` (AD-41). */
export const scanForbidden = (value: unknown, options: ScanOptions = {}): ScanViolation[] => {
  const violations: ScanViolation[] = [];
  const ownRole = new Set(options.ownRolePaths ?? []);
  const walk = (node: unknown, path: string, inUntrusted: boolean) => {
    if (typeof node === 'string') {
      for (const { rule, pattern } of VALUE_RULES) if (pattern.test(node)) violations.push({ path: path || '$', rule });
      if (!inUntrusted) {
        if (!keepsGroups(path) && USERNAME_SUFFIX.test(node)) violations.push({ path: path || '$', rule: 'value:username' });
        if (BARE_DOMAIN.test(node)) violations.push({ path: path || '$', rule: 'value:domain' });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, `${path}[]`, inUntrusted));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      const rule = key === 'role' ? (ownRole.has(childPath) ? null : 'key:role') : keyRule(key);
      if (rule) violations.push({ path: childPath, rule });
      walk(child, childPath, inUntrusted || key === 'untrusted');
    }
  };
  walk(value, '', options.inUntrusted === true);
  return violations;
};

const logBlocked = (message: string, tool: string, violations: ScanViolation[], extra: Record<string, unknown> = {}) => {
  console.error(message, { tool, traceId: getRequestContext()?.traceId, ...extra, violations: violations.slice(0, 20) });
};

/** A list item withheld by the scanner (review M3): only its id, if clean. */
export const BlockedItemSchema = z.object({ id: z.string().nullable(), blocked: z.literal(true) });
export type BlockedItem = z.infer<typeof BlockedItemSchema>;

/** `items` of a list tool: each entry is the item or a `BlockedItem`. */
export const listItemsSchema = <T extends z.ZodType>(item: T) => z.array(z.union([item, BlockedItemSchema]));

export const isBlockedItem = (value: unknown): value is BlockedItem =>
  Boolean(value && typeof value === 'object' && (value as { blocked?: unknown }).blocked === true);

/**
 * Per-item scan of a list page (review M3): an item with any violation is
 * replaced by `{id, blocked: true}` (fail closed for that item only) and
 * logged with paths and rules; the rest of the page is returned. The
 * whole-result scan in `dispatchTool` still runs afterwards.
 */
export const screenListItem = <T>(tool: string, item: T): T | BlockedItem => {
  const violations = scanForbidden(item);
  if (!violations.length) return item;
  const rawId = (item as { id?: unknown } | null)?.id;
  const id = typeof rawId === 'string' && !scanForbidden(rawId).length ? rawId : null;
  logBlocked('MCP list item blocked by the deny scanner:', tool, violations, { itemId: id });
  return { id, blocked: true };
};

/**
 * Fails closed: a result with any violation becomes 500 `OUTPUT_BLOCKED`, and
 * the paths and rules (never the values) are logged with the trace id.
 */
export const assertCleanOutput = (tool: string, value: unknown, options: ScanOptions = {}) => {
  const violations = scanForbidden(value, options);
  if (!violations.length) return;
  logBlocked('MCP output blocked by the deny scanner:', tool, violations);
  throw new HttpError(500, 'Kết quả bị chặn vì chứa dữ liệu không được phép trả ra.', undefined, 'OUTPUT_BLOCKED');
};
