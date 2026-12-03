import { createHash } from 'node:crypto';

/**
 * Canonical JSON: object keys sorted at every depth, array order kept,
 * `undefined` members dropped, `toJSON` honoured (Date, ObjectId) — the same
 * rules as `JSON.stringify` otherwise. Used for `argsHash`, `filterHash` and
 * fingerprints so equal values hash equally regardless of key order.
 */
const normalize = (value: unknown): unknown => {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return normalize((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) return value.map((item) => (item === undefined || typeof item === 'function' ? null : normalize(item)));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const member = (value as Record<string, unknown>)[key];
      if (member === undefined || typeof member === 'function' || typeof member === 'symbol') continue;
      out[key] = normalize(member);
    }
    return out;
  }
  if (typeof value === 'bigint') throw new TypeError('canonicalJson does not support bigint.');
  return value;
};

export const canonicalJson = (value: unknown): string => JSON.stringify(normalize(value)) ?? 'null';

/** SHA-256 of the canonical JSON, lowercase hex. */
export const canonicalHash = (value: unknown): string => createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
