import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import { conflict, serviceUnavailable } from './http-error';
import { isMcpEnabled } from '../configs/mcp';

export type MutationSession = mongoose.ClientSession | null;

export const isTransactionUnsupported = (error: unknown) =>
  /transaction numbers are only allowed on a replica set member or mongos|transaction support is not available/i
    .test(error instanceof Error ? error.message : String(error));

export const TRANSACTION_REQUIRED_MESSAGE =
  'Cơ sở dữ liệu chưa hỗ trợ transaction nên không thể ghi khi MCP đang bật. Vui lòng liên hệ quản trị viên.';

/**
 * Outcome of every `runMutation` started inside `trackMutations` (AD-43): the
 * MCP idempotency layer deletes a claim only when every transaction of the
 * call is known to have aborted and none committed or ended unknown.
 */
export type MutationTracker = { committed: number; aborted: number; unknown: number };

const trackerStorage = new AsyncLocalStorage<MutationTracker>();

export const trackMutations = <T>(tracker: MutationTracker, fn: () => Promise<T>): Promise<T> => trackerStorage.run(tracker, fn);

export const newMutationTracker = (): MutationTracker => ({ committed: 0, aborted: 0, unknown: 0 });

/**
 * Runs a mutation and its audit in one transaction (AD-45). Every write inside
 * `operation` must pass the given session.
 *
 * On a standalone mongod (no transactions) the operation is retried once with
 * a null session, relying on the callers' locks and revision checks. That
 * fallback is refused while `MCP_ENABLED=true`: the call fails with 503.
 */
export const runMutation = async <T>(operation: (session: MutationSession) => Promise<T>): Promise<T> => {
  const tracker = trackerStorage.getStore();
  const session = await mongoose.startSession();
  // True when the error came out of `operation` (the driver then aborts: nothing committed).
  let knownAborted = false;
  try {
    let completed = false;
    let result!: T;
    await session.withTransaction(async () => {
      completed = false;
      knownAborted = false;
      try {
        result = await operation(session);
      } catch (error) {
        knownAborted = true;
        throw error;
      }
      completed = true;
    });
    if (!completed) {
      knownAborted = true;
      throw conflict('Workflow transaction did not complete.');
    }
    if (tracker) tracker.committed += 1;
    return result;
  } catch (error) {
    if (!isTransactionUnsupported(error)) {
      if (tracker) {
        if (knownAborted) tracker.aborted += 1;
        else tracker.unknown += 1;
      }
      throw error;
    }
    if (isMcpEnabled()) {
      if (tracker) tracker.aborted += 1;
      throw serviceUnavailable(TRANSACTION_REQUIRED_MESSAGE, 'TRANSACTION_REQUIRED');
    }
    try {
      const result = await operation(null);
      if (tracker) tracker.committed += 1;
      return result;
    } catch (fallbackError) {
      if (tracker) tracker.unknown += 1;
      throw fallbackError;
    }
  } finally {
    await session.endSession();
  }
};
