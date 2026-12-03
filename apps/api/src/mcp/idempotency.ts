import { Types } from 'mongoose';
import { MCP_IDEMPOTENCY_TTL_MS, McpIdempotencyModel } from '../models/mcp-idempotency.model';
import { canonicalHash } from '../utils/canonical-hash';
import { HttpError, serviceUnavailable, toErrorShape, type ErrorShape } from '../utils/http-error';
import { newMutationTracker, trackMutations, type MutationTracker } from '../utils/run-mutation';
import { mcpNow } from './clock';
import { getWriteLeaseMs } from './result';

export { IDEMPOTENCY_KEY_SCHEMA } from './tool-types';

/**
 * Idempotency of MCP writes (AD-43). Direct tools and `confirm_action` run
 * through `runIdempotent`:
 *
 * 1. insert-first claim `{user, tool, idempotencyKey}` with `argsHash`
 *    (`canonicalHash` of the arguments without the key), `IN_PROGRESS` and
 *    `leaseUntil = now + tool timeout + WRITE_LEASE_MARGIN_MS` (review L2);
 * 2. an existing claim answers instead of executing: a claim of another grant
 *    → 409 `IDEMPOTENCY_KEY_REUSED` (`CONFIRM_TOKEN_INVALID` for
 *    `confirm_action`, review L1); other `argsHash` → 409
 *    `IDEMPOTENCY_KEY_REUSED`; `DONE` → the stored result or 4xx; lease still
 *    running → 409 `IN_PROGRESS`; `UNKNOWN_OUTCOME` or a lease that ran out →
 *    409 `UNKNOWN_OUTCOME`;
 * 3. after the work: success → `DONE`; any error once a transaction committed
 *    or ended unknown → `UNKNOWN_OUTCOME` (review M1, even a 4xx); otherwise a
 *    4xx → `DONE`, and any other error (transactions all aborted, or none
 *    started, review L5) → claim deleted so a retry runs.
 *
 * The work keeps running after the 20 s tool timeout and settles the claim
 * itself; settling only touches a claim still `IN_PROGRESS`.
 */

export const IDEMPOTENCY_MESSAGES = {
  reused: 'Khóa chống lặp (idempotencyKey) đã được dùng cho một thao tác khác. Hãy dùng khóa mới.',
  inProgress: 'Thao tác với khóa này đang được xử lý. Vui lòng chờ rồi kiểm tra lại.',
  unknown: 'Không xác định được kết quả của lần gọi trước với khóa này. Hãy kiểm tra dữ liệu trên eWork trước khi làm lại với khóa mới.',
  unavailable: 'Không ghi nhận được khóa chống lặp nên chưa thực hiện thao tác. Vui lòng thử lại sau.',
} as const;

export const idempotencyKeyReused = () => new HttpError(409, IDEMPOTENCY_MESSAGES.reused, undefined, 'IDEMPOTENCY_KEY_REUSED');
export const inProgressError = () => new HttpError(409, IDEMPOTENCY_MESSAGES.inProgress, undefined, 'IN_PROGRESS');
export const unknownOutcomeError = () => new HttpError(409, IDEMPOTENCY_MESSAGES.unknown, undefined, 'UNKNOWN_OUTCOME');

const RELEASE_CLAIM = Symbol('mcp.releaseClaim');

/**
 * Marks an error raised before anything could be written (e.g. a read in a
 * guard failed, or the action is still executing elsewhere): the claim is
 * deleted so the same key can be retried.
 */
export const markReleaseClaim = <T>(error: T): T => {
  if (error && typeof error === 'object') Object.defineProperty(error, RELEASE_CLAIM, { value: true });
  return error;
};

const isClientError = (error: unknown) => {
  const { statusCode } = toErrorShape(error);
  return statusCode >= 400 && statusCode < 500;
};

export const isReleaseMarked = (error: unknown) => Boolean(error && typeof error === 'object' && (error as any)[RELEASE_CLAIM]);

/** A 5xx or unexpected error becomes `releaseClaim`; a 4xx stays as is (it is stored as `DONE`). */
export const releaseUnlessClientError = (error: unknown) => {
  const { statusCode } = toErrorShape(error);
  return statusCode >= 400 && statusCode < 500 ? error : markReleaseClaim(error);
};

export type WriteFailure = 'done' | 'release' | 'unknown';

/**
 * How a failed write ends (AD-43):
 * - a transaction committed or ended unknown → `unknown`, whatever the error
 *   (review M1: a 4xx raised after the commit is not a decided "no");
 * - otherwise nothing was written through `runMutation`: an error marked
 *   `releaseClaim` → `release`; a 4xx is a decided answer → `done`; any other
 *   error (every transaction aborted, or none started, review L5) → `release`
 *   so the same key can be retried. Writes outside `runMutation` are only the
 *   AD-45 mark-read exemption, which is idempotent by nature.
 */
export const classifyWriteFailure = (error: unknown, tracker: MutationTracker): WriteFailure => {
  if (tracker.committed > 0 || tracker.unknown > 0) return 'unknown';
  if (isReleaseMarked(error)) return 'release';
  const { statusCode } = toErrorShape(error);
  if (statusCode >= 400 && statusCode < 500) return 'done';
  return 'release';
};

export type IdempotencyScope = {
  userId: string;
  grantId: string;
  tool: string;
  idempotencyKey: string;
  /** Arguments without `idempotencyKey`. */
  args: unknown;
  /** Error for a key claimed under another grant of the same user (default `IDEMPOTENCY_KEY_REUSED`). */
  otherGrantError?: () => Error;
};

export const argsHashOf = (args: unknown) => canonicalHash(args ?? {});

type Claim = { kind: 'claimed'; id: Types.ObjectId } | { kind: 'replay'; payload: Record<string, unknown> };

const storedErrorOf = (error: ErrorShape) =>
  new HttpError(error.statusCode, error.message, error.details, error.code);

const objectId = (value: string) => (Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : null);

/** Insert-first claim; answers from an existing claim when the key was used before. */
export const claimIdempotency = async (scope: IdempotencyScope, leaseMs = getWriteLeaseMs()): Promise<Claim> => {
  const argsHash = argsHashOf(scope.args);
  const grant = objectId(scope.grantId);
  // Epic 10: the assistant has no grant; its `ai:<userId>` key is kept in `channel`.
  const channel = grant ? null : scope.grantId || null;
  const filter = { user: scope.userId, tool: scope.tool, idempotencyKey: scope.idempotencyKey };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = mcpNow();
    try {
      const created = await McpIdempotencyModel.create({
        ...filter,
        argsHash,
        grant,
        channel,
        status: 'IN_PROGRESS',
        leaseUntil: new Date(now.getTime() + leaseMs),
        expiresAt: new Date(now.getTime() + MCP_IDEMPOTENCY_TTL_MS),
      });
      return { kind: 'claimed', id: created._id };
    } catch (error) {
      if ((error as { code?: number })?.code !== 11000) throw serviceUnavailable(IDEMPOTENCY_MESSAGES.unavailable, 'IDEMPOTENCY_UNAVAILABLE');
    }

    let existing: any;
    try {
      existing = await McpIdempotencyModel.findOne(filter).lean();
    } catch {
      throw serviceUnavailable(IDEMPOTENCY_MESSAGES.unavailable, 'IDEMPOTENCY_UNAVAILABLE');
    }
    if (!existing) continue; // deleted in between (released): try again
    if (existing.expiresAt <= now) {
      // Past its 24 h but not yet removed by the TTL monitor: the key is free again.
      await McpIdempotencyModel.deleteOne({ _id: existing._id, expiresAt: { $lte: now } }).catch(() => undefined);
      continue;
    }
    // Review L1: a claim answers only the grant that made it (a revoked grant's outcome is not readable elsewhere).
    if (String(existing.grant ?? existing.channel ?? '') !== String(grant ?? channel ?? '')) {
      throw (scope.otherGrantError ?? idempotencyKeyReused)();
    }
    if (existing.argsHash !== argsHash) throw idempotencyKeyReused();
    if (existing.status === 'DONE') {
      if (existing.error) throw storedErrorOf(existing.error);
      return { kind: 'replay', payload: JSON.parse(existing.resultJson ?? '{}') };
    }
    if (existing.status === 'IN_PROGRESS') {
      if (existing.leaseUntil && existing.leaseUntil > now) throw inProgressError();
      await McpIdempotencyModel.updateOne(
        { _id: existing._id, status: 'IN_PROGRESS', leaseUntil: { $lte: now } },
        { $set: { status: 'UNKNOWN_OUTCOME', leaseUntil: null } },
      ).catch(() => undefined);
    }
    throw unknownOutcomeError();
  }
  throw serviceUnavailable(IDEMPOTENCY_MESSAGES.unavailable, 'IDEMPOTENCY_UNAVAILABLE');
};

const logSettleFailure = (id: Types.ObjectId, error: unknown) => {
  console.error('McpIdempotency settle failed:', { id: String(id), message: (error as Error)?.message });
};

/** Ends a claim; only a claim still `IN_PROGRESS` changes. Failures are logged (the lease then decides). */
export const settleClaim = async (
  id: Types.ObjectId,
  outcome: { kind: 'done'; payload: Record<string, unknown> } | { kind: 'error'; error: ErrorShape } | { kind: 'release' } | { kind: 'unknown' },
) => {
  const filter = { _id: id, status: 'IN_PROGRESS' };
  try {
    if (outcome.kind === 'release') {
      await McpIdempotencyModel.deleteOne(filter);
      return;
    }
    const set: Record<string, unknown> = { leaseUntil: null };
    if (outcome.kind === 'done') Object.assign(set, { status: 'DONE', resultJson: JSON.stringify(outcome.payload), error: null });
    else if (outcome.kind === 'error') Object.assign(set, { status: 'DONE', resultJson: null, error: outcome.error });
    else set.status = 'UNKNOWN_OUTCOME';
    await McpIdempotencyModel.updateOne(filter, { $set: set });
  } catch (error) {
    logSettleFailure(id, error);
  }
};

const storableError = (error: unknown): ErrorShape => {
  const shape = toErrorShape(error);
  return {
    statusCode: shape.statusCode,
    code: shape.code,
    message: shape.message,
    ...(shape.details !== undefined ? { details: JSON.parse(JSON.stringify(shape.details)) } : {}),
  };
};

/**
 * Claims the key, runs `work` with a mutation tracker, settles the claim and
 * returns the payload (or rethrows). A replay never calls `work`.
 */
export const runIdempotent = async (
  scope: IdempotencyScope,
  work: (tracker: MutationTracker) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> => {
  const claim = await claimIdempotency(scope);
  if (claim.kind === 'replay') return claim.payload;
  const tracker = newMutationTracker();
  try {
    // JSON form: the first answer and every replay are byte-identical (Dates become strings).
    const payload = JSON.parse(JSON.stringify(await trackMutations(tracker, () => work(tracker)))) as Record<string, unknown>;
    await settleClaim(claim.id, { kind: 'done', payload });
    return payload;
  } catch (error) {
    const failure = classifyWriteFailure(error, tracker);
    if (failure === 'done') await settleClaim(claim.id, { kind: 'error', error: storableError(error) });
    else await settleClaim(claim.id, { kind: failure });
    // Review M1: a 4xx after a commit must not read as "refused, nothing done".
    if (failure === 'unknown' && isClientError(error)) throw unknownOutcomeError();
    throw error;
  }
};

export { storableError };
