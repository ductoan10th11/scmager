import { createHmac, timingSafeEqual } from 'node:crypto';
import { getMcpConfig } from '../configs/mcp';

/**
 * Hashes OAuth codes, tokens and consent request ids (AD-38, AD-58).
 *
 * Format: `hash = hex(HMAC-SHA256(key = pepper[version], msg = value))`,
 * 64 lowercase hex characters, stored next to `pepperVersion`. The raw value
 * is never stored. Lookups hash the presented value with each known pepper
 * (`candidateTokenHashes`) so a rotation keeps older rows valid until they expire.
 */
export type TokenHash = {
  hash: string;
  pepperVersion: number;
};

const pepperFor = (version: number): string => {
  const pepper = getMcpConfig().peppers.get(version);
  if (!pepper) throw new Error(`MCP token pepper version ${version} is not configured.`);
  return pepper;
};

export const hashTokenWithVersion = (value: string, pepperVersion: number): TokenHash => ({
  hash: createHmac('sha256', pepperFor(pepperVersion)).update(value, 'utf8').digest('hex'),
  pepperVersion,
});

/** Hash with the current pepper; use for new rows. */
export const hashToken = (value: string): TokenHash => hashTokenWithVersion(value, getMcpConfig().pepperVersion);

/** Hashes under every configured pepper, current first; use for lookups. */
export const candidateTokenHashes = (value: string): TokenHash[] => {
  const { peppers, pepperVersion } = getMcpConfig();
  const versions = [...peppers.keys()].sort((a, b) => (a === pepperVersion ? -1 : b === pepperVersion ? 1 : b - a));
  return versions.map((version) => hashTokenWithVersion(value, version));
};

/** Constant-time string comparison; false on any length mismatch. */
export const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
};

/** Recomputes the hash of `value` under the stored version and compares in constant time. */
export const verifyTokenHash = (value: string, stored: TokenHash): boolean => {
  if (!getMcpConfig().peppers.has(stored.pepperVersion)) return false;
  return safeEqual(hashTokenWithVersion(value, stored.pepperVersion).hash, stored.hash);
};
