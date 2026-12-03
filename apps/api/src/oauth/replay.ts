import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Sealed copy of the pair issued by a refresh rotation (AD-54 30 s window).
 *
 * The plaintext of issued tokens can never be rebuilt from their hashes, so the
 * rotated refresh token keeps an AES-256-GCM copy of the new pair. The key is
 * HKDF-SHA256 of the presented (rotated) refresh token itself, salted with the
 * row id: only a caller holding that refresh token can open it, a database
 * read alone reveals nothing, and no extra server secret is needed. The copy
 * is honoured only until `replayUntil` and is cleared when the successor
 * rotates or the grant is revoked.
 */
export type SealedPair = { iv: string; tag: string; data: string };

export type IssuedPair = {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  accessExpiresAt: number;
  scope: string;
};

const INFO = 'ework-mcp-refresh-replay-v1';

const keyFor = (presentedRefreshToken: string, rowId: string) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(presentedRefreshToken, 'utf8'), Buffer.from(rowId, 'utf8'), INFO, 32));

export const sealPair = (presentedRefreshToken: string, rowId: string, pair: IssuedPair): SealedPair => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(presentedRefreshToken, rowId), iv);
  cipher.setAAD(Buffer.from(rowId, 'utf8'));
  const data = Buffer.concat([cipher.update(JSON.stringify(pair), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
};

/** The pair, or null when the seal cannot be opened with this token. */
export const openPair = (presentedRefreshToken: string, rowId: string, sealed: SealedPair | null | undefined): IssuedPair | null => {
  if (!sealed?.iv || !sealed.tag || !sealed.data) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFor(presentedRefreshToken, rowId), Buffer.from(sealed.iv, 'base64'));
    decipher.setAAD(Buffer.from(rowId, 'utf8'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    const text = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
    const pair = JSON.parse(text) as IssuedPair;
    return typeof pair.accessToken === 'string' && typeof pair.refreshToken === 'string' ? pair : null;
  } catch {
    return null;
  }
};
