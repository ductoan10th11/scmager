import { pbkdf2, pbkdf2Sync, randomBytes, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const pbkdf2Async = promisify(pbkdf2);

const ITERATIONS = 120000;
const KEY_LENGTH = 64;
const DIGEST = 'sha512';

export const hashPassword = (password: string) => {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(password, salt, ITERATIONS, KEY_LENGTH, DIGEST).toString('hex');

  return `pbkdf2$${ITERATIONS}$${salt}$${hash}`;
};

export const verifyPassword = (password: string, storedHash: string) => {
  const [algorithm, iterationsRaw, salt, hash] = storedHash.split('$');
  if (algorithm !== 'pbkdf2' || !iterationsRaw || !salt || !hash) return false;

  const iterations = Number(iterationsRaw);
  if (!Number.isInteger(iterations) || iterations <= 0) return false;

  const candidate = pbkdf2Sync(password, salt, iterations, KEY_LENGTH, DIGEST);
  const expected = Buffer.from(hash, 'hex');

  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
};

/**
 * Same check and stored format as `verifyPassword`, but with async `pbkdf2`
 * so the event loop is not blocked (consent page, Story 8.4).
 */
export const verifyPasswordAsync = async (password: string, storedHash: string): Promise<boolean> => {
  const [algorithm, iterationsRaw, salt, hash] = String(storedHash ?? '').split('$');
  if (algorithm !== 'pbkdf2' || !iterationsRaw || !salt || !hash) return false;

  const iterations = Number(iterationsRaw);
  if (!Number.isInteger(iterations) || iterations <= 0) return false;

  const candidate = await pbkdf2Async(password, salt, iterations, KEY_LENGTH, DIGEST);
  const expected = Buffer.from(hash, 'hex');

  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
};
