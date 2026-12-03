import { createHash, randomBytes } from 'node:crypto';
import type { McpTokenKind } from '../models/mcp-token.model';

/**
 * Opaque OAuth token format (AD-54, AD-59):
 *
 *   `ewk_at_` | `ewk_rt_`  +  base64url(32 random bytes) (43 chars)  +  checksum (6 chars)
 *
 * The checksum is base64url of the first 4 bytes of SHA-256(prefix + body).
 * It is not a secret: it only lets the verifier and the token endpoint reject
 * malformed or mistyped tokens without a database read.
 */
export const TOKEN_PREFIXES: Record<McpTokenKind, string> = {
  access: 'ewk_at_',
  refresh: 'ewk_rt_',
};

const BODY_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
const TOKEN_PATTERN = /^ewk_(at|rt)_([A-Za-z0-9_-]{43})([A-Za-z0-9_-]{6})$/;

const checksumOf = (prefix: string, body: string) =>
  createHash('sha256').update(`${prefix}${body}`, 'utf8').digest().subarray(0, 4).toString('base64url');

/** New random token of the given kind. */
export const generateOAuthToken = (kind: McpTokenKind): string => {
  const prefix = TOKEN_PREFIXES[kind];
  const body = randomBytes(32).toString('base64url');
  return `${prefix}${body}${checksumOf(prefix, body)}`;
};

/**
 * Parses a presented token: its kind when prefix, length and checksum are
 * correct, otherwise null. Never touches the database.
 */
export const parseOAuthToken = (value: unknown): { kind: McpTokenKind } | null => {
  if (typeof value !== 'string' || value.length !== 7 + BODY_LENGTH + CHECKSUM_LENGTH) return null;
  const match = TOKEN_PATTERN.exec(value);
  if (!match) return null;
  const kind: McpTokenKind = match[1] === 'at' ? 'access' : 'refresh';
  const prefix = TOKEN_PREFIXES[kind];
  return checksumOf(prefix, match[2]) === match[3] ? { kind } : null;
};
