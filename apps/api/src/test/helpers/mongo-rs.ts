/**
 * Shared Mongo replica-set harness for tests that need transactions.
 *
 * Starts a single-node `MongoMemoryReplSet` (binary 8.0.x, same as
 * docker-compose) and connects the default mongoose connection to it.
 *
 *   const rs = useMongoReplSet();
 *   test('...', async (t) => { if (rs.skipIfUnavailable(t)) return; ... });
 *
 * Env:
 * - `MONGOMS_VERSION` overrides the binary version (default 8.0.38, same as docker-compose).
 * - `MONGO_RS_REQUIRED=true` turns a start failure into a test failure
 *   instead of a skip (set it in CI once the binary is cached).
 * The binary is downloaded on first use into mongodb-memory-server's cache.
 * When that is impossible (no network) the RS tests are skipped with the reason.
 */
import { after, before } from 'node:test';
import type { TestContext } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export const MONGO_RS_BINARY_VERSION = process.env.MONGOMS_VERSION || '8.0.38';
const START_TIMEOUT_MS = 10 * 60 * 1000;

export type MongoReplSetHandle = {
  /** Connection string of the running replica set, or null when unavailable. */
  readonly uri: string | null;
  /** Why the replica set could not start; null when it is running. */
  readonly unavailableReason: string | null;
  /** Calls `t.skip(reason)` and returns true when the replica set is not running. */
  skipIfUnavailable(t: TestContext): boolean;
  /** Deletes every document in every collection (keeps collections and indexes). */
  reset(): Promise<void>;
};

let replSet: MongoMemoryReplSet | null = null;

export const startMongoReplSet = async (): Promise<string> => {
  if (!replSet) {
    replSet = await MongoMemoryReplSet.create({
      binary: { version: MONGO_RS_BINARY_VERSION },
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
  }
  const uri = replSet.getUri();
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(uri, { dbName: 'ework-test', serverSelectionTimeoutMS: 10_000 });
  }
  return uri;
};

export const stopMongoReplSet = async (): Promise<void> => {
  await mongoose.disconnect();
  if (replSet) {
    await replSet.stop({ doCleanup: true, force: true });
    replSet = null;
  }
};

export const resetMongoReplSet = async (): Promise<void> => {
  const db = mongoose.connection.db;
  if (!db) return;
  const collections = await db.collections();
  await Promise.all(collections.map((collection) => collection.deleteMany({})));
};

/** Registers `before`/`after` hooks for the current test file. */
export const useMongoReplSet = (): MongoReplSetHandle => {
  let uri: string | null = null;
  let unavailableReason: string | null = 'replica set not started yet';

  before(async () => {
    try {
      uri = await startMongoReplSet();
      unavailableReason = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (process.env.MONGO_RS_REQUIRED === 'true') throw error;
      unavailableReason = `Mongo replica set ${MONGO_RS_BINARY_VERSION} unavailable (binary download or start failed): ${message}`;
      console.warn(`[mongo-rs] ${unavailableReason}`);
    }
  }, { timeout: START_TIMEOUT_MS });

  after(async () => {
    await stopMongoReplSet();
  });

  return {
    get uri() { return uri; },
    get unavailableReason() { return unavailableReason; },
    skipIfUnavailable(t) {
      if (!unavailableReason) return false;
      t.skip(unavailableReason);
      return true;
    },
    reset: resetMongoReplSet,
  };
};
